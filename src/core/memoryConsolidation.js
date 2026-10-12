// 🧠 记忆巩固：情景 → 语义（纯逻辑，不碰 fs / 网络，方便单测）
//
// 对应《类脑记忆生命周期设计方案（v2）》§4.5：把一串「同一件事」的情景记忆
// （episodic，用户原话）抽象成一条可复用的语义结论（semantic，第一人称/关系视角）。
//
// 本文件只负责「怎么挑、怎么分组、怎么解析模型输出」；真正的 LLM 调用与写库
// 编排在 output.js（复用 archiveDigestChain 同用户串行），落库在 memory.js。
//
// 粒度修正（硬伤 H3）：分组不走不稳定的 topicId，走**语义簇**——有 Qdrant 向量就
// 用向量近邻聚类，没有向量就退化为「字面 bigram 相似」粗分组。

const memoryLifecycle = require('./memoryLifecycle');

// 可标定参数
const DEFAULTS = {
  minClusterSize: 3,       // 一个语义簇至少几条情景记忆才值得抽象（太少会以偏概全）
  maxCandidates: 12,       // 单次最多取多少条候选喂给分组（控制开销）
  minSalience: 0.35,       // 只巩固「有点分量」的记忆，纯中性闲聊不值得沉淀为语义
  vectorSimThreshold: 0.80, // 向量余弦相似度达到此值才算同一语义簇
  lexicalSimThreshold: 0.30, // 无向量时的字面 bigram Dice 相似度阈值
  maxClustersPerRun: 2     // 单次最多巩固几个簇（防止一次刷出一堆语义记忆）
};

// 语义结论正文长度上限（超出截断，避免模型夹带解释膨胀提示词）
const MAX_SEMANTIC_LEN = 120;

// 去掉标点/空白后数有效字符（与 memory.js / memoryVectorStore 同款判定）
function effectiveLen(text) {
  return String(text || '').replace(/[\s\p{P}，。！？、~…“”‘’（）()【】《》,.!?;:'"…·-]/gu, '').length;
}

function textOf(memory) {
  return String((memory && memory.data) || '').trim();
}

// 是否为「可被巩固」的情景记忆：
//   - tier 必须是 episodic（semantic 不再重复巩固；archived 已经淡出，不回收）
//   - 没有被巩固过（consolidatedInto 空）
//   - 不是系统生成条目（正文以【开头，如滚动归档摘要）
//   - 有效字符足够长（排掉「嗯」「好啦」这类语气词）
//   - 模态：文本 + 视觉/屏幕（阶段 4 汇入，都是文字总结）可巩固；其余模态暂不处理
function isConsolidationCandidate(memory) {
  if (!memory || typeof memory.data !== 'string') return false;
  const tier = memory.tier || 'episodic';
  if (tier !== 'episodic') return false;
  if (memory.consolidatedInto) return false;
  const text = memory.data.trim();
  if (text.startsWith('【')) return false;
  if (effectiveLen(text) < 4) return false;
  const modality = memory.modality || 'text';
  if (modality !== 'text' && modality !== 'vision' && modality !== 'screen') return false;
  return true;
}

// 记忆显著性：已有 salience 就用，老数据缺字段时按 value 推初值兜底
function salienceOf(memory) {
  if (memory && memory.salience != null && Number.isFinite(Number(memory.salience))) {
    return memoryLifecycle.clamp01(memory.salience);
  }
  return memoryLifecycle.initialSalience(memory && memory.value);
}

// 挑选候选：过滤 → 按 salience（显著性）降序、同分按时间新→旧 → 截断
function selectCandidates(memories, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const list = Array.isArray(memories) ? memories : [];
  return list
    .filter(isConsolidationCandidate)
    .filter(memory => salienceOf(memory) >= cfg.minSalience)
    .sort((a, b) => {
      const diff = salienceOf(b) - salienceOf(a);
      if (diff !== 0) return diff;
      return (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0);
    })
    .slice(0, Math.max(0, cfg.maxCandidates));
}

// 相邻两字片段集合（去掉标点空白后再切）
function bigrams(text) {
  const clean = String(text || '').replace(/[\s\p{P}，。！？、~…“”‘’（）()【】《》,.!?;:'"…·-]/gu, '');
  const grams = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    grams.add(clean.slice(i, i + 2));
  }
  if (grams.size === 0 && clean.length > 0) grams.add(clean);
  return grams;
}

// Dice 系数：2|A∩B| / (|A|+|B|)，两段文本字面重合度，∈[0,1]
function diceSimilarity(a, b) {
  if (!a || !b || a.size === 0 || b.size === 0) return 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let inter = 0;
  for (const gram of small) {
    if (large.has(gram)) inter++;
  }
  return (2 * inter) / (a.size + b.size);
}

// 余弦相似度（Qdrant embedding 是 Cosine 距离，这里对齐同一度量）
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const x = Number(a[i]) || 0;
    const y = Number(b[i]) || 0;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

// 贪心聚类：逐条与已有簇的「代表」比相似度，够像就并入，否则另起新簇。
// 返回 [[item, ...], ...]，保持输入顺序
function greedyCluster(items, similar, threshold) {
  const clusters = [];
  for (const item of items) {
    let placed = false;
    for (const cluster of clusters) {
      if (similar(item, cluster.rep) >= threshold) {
        cluster.items.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ rep: item, items: [item] });
  }
  return clusters.map(cluster => cluster.items);
}

// 有向量可用时：先按向量余弦贪心聚类；没有向量的条目再尝试按字面相似并入已有簇
function clusterByVectors(items, vectors, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const vectorOf = new Map();
  items.forEach((item, index) => {
    const vector = vectors && vectors[index];
    if (Array.isArray(vector) && vector.length > 0) vectorOf.set(item, vector);
  });

  const withVector = items.filter(item => vectorOf.has(item));
  const withoutVector = items.filter(item => !vectorOf.has(item));

  const clusters = [];
  for (const item of withVector) {
    const vector = vectorOf.get(item);
    let placed = false;
    for (const cluster of clusters) {
      if (cosineSimilarity(vector, vectorOf.get(cluster.rep)) >= cfg.vectorSimThreshold) {
        cluster.items.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ rep: item, items: [item] });
  }

  for (const item of withoutVector) {
    const grams = bigrams(textOf(item));
    let placed = false;
    for (const cluster of clusters) {
      if (diceSimilarity(grams, bigrams(textOf(cluster.rep))) >= cfg.lexicalSimThreshold) {
        cluster.items.push(item);
        placed = true;
        break;
      }
    }
    if (!placed) clusters.push({ rep: item, items: [item] });
  }

  return clusters.map(cluster => cluster.items);
}

// 无向量时：纯字面 bigram Dice 贪心聚类
function clusterByText(items, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  return greedyCluster(
    items,
    (a, b) => diceSimilarity(bigrams(textOf(a)), bigrams(textOf(b))),
    cfg.lexicalSimThreshold
  );
}

// 统一入口：只要候选里有可用向量就走向量聚类，否则退化字面聚类
function clusterCandidates(items, vectors, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];
  const hasVector = Array.isArray(vectors) && vectors.some(v => Array.isArray(v) && v.length > 0);
  return hasVector ? clusterByVectors(list, vectors, opts) : clusterByText(list, opts);
}

// 簇权重：以体积为主，平均显著性做 tie-break
function clusterWeight(items) {
  if (!Array.isArray(items) || items.length === 0) return 0;
  const total = items.reduce((sum, item) => sum + salienceOf(item), 0);
  return items.length + total / items.length;
}

// 挑选够格的簇：size ≥ minClusterSize，按权重排序，截断 maxClustersPerRun
function pickClusters(clusters, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const eligible = (Array.isArray(clusters) ? clusters : [])
    .filter(cluster => Array.isArray(cluster) && cluster.length >= cfg.minClusterSize)
    .map(cluster => ({ items: cluster, weight: clusterWeight(cluster) }));
  eligible.sort((a, b) => b.weight - a.weight);
  return eligible.slice(0, Math.max(0, cfg.maxClustersPerRun)).map(entry => entry.items);
}

// 🧠 巩固透明（DB-6）：从一组记忆中反查「被巩固进 semanticId 的全部源情景记忆」。
// 复用 linkConsolidated 写下的 consolidatedInto 溯源字段，不新增审计结构；id 一律按字符串比对
function findConsolidatedSources(memories, semanticId) {
  const id = String(semanticId);
  const list = Array.isArray(memories) ? memories : [];
  return list.filter(memory => memory && memory.consolidatedInto != null
    && String(memory.consolidatedInto) === id);
}

// 🧠 巩固透明（DB-6）：把一个源情景记忆复原到「被巩固前」的状态——
// 清溯源、从 archived 回到 episodic、把 linkConsolidated 减半的 salience 还原（夹回 [0,1]）。
// 返回是否确实发生了复原（非源条目返回 false）
function restoreConsolidatedSource(memory) {
  if (!memory || typeof memory !== 'object' || !memory.consolidatedInto) return false;
  memory.consolidatedInto = null;
  memory.tier = 'episodic';
  const base = memory.salience != null ? memoryLifecycle.clamp01(memory.salience) : 0;
  memory.salience = memoryLifecycle.clamp01(base * 2);
  return true;
}

// 解析模型返回的语义结论：
//   - 去 ``` 围栏、去整体包裹的引号/书名号、去列表前缀
//   - 像 JSON（以 [ { 开头）视为跑偏，直接丢弃
//   - 只取第一行，空/过短返回 ''，过长截断
function parseConsolidationOutput(raw) {
  if (typeof raw !== 'string') return '';
  let text = raw.trim();
  if (!text) return '';
  text = text.replace(/^```[a-zA-Z]*\s*/, '').replace(/\s*```$/, '').trim();
  if (/^[[{]/.test(text)) return '';
  text = text.replace(/^[“"'「『]+/, '').replace(/[”"'」』]+$/, '').trim();
  const firstLine = text.split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || '';
  text = firstLine.replace(/^(?:[-*·]|\d+[.、)])\s*/, '').trim();
  if (!text || effectiveLen(text) < 4) return '';
  if (text.length > MAX_SEMANTIC_LEN) text = text.slice(0, MAX_SEMANTIC_LEN);
  return text;
}

module.exports = {
  DEFAULTS,
  MAX_SEMANTIC_LEN,
  effectiveLen,
  isConsolidationCandidate,
  salienceOf,
  selectCandidates,
  bigrams,
  diceSimilarity,
  cosineSimilarity,
  greedyCluster,
  clusterByVectors,
  clusterByText,
  clusterCandidates,
  pickClusters,
  findConsolidatedSources,
  restoreConsolidatedSource,
  parseConsolidationOutput
};

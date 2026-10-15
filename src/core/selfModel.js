// 🧠 自我模型：反思落地的纯逻辑（不碰 fs / 网络，方便单测）
//
// 对应《类脑记忆生命周期设计方案（v2）》§4.6：把零星的高显著记忆 / 情绪线索，
// 收敛成「关于她自己」的稳定认知条目——记忆 → 语义 → 自我认知 → 影响下一次行为。
//
// 本文件只负责「条目的规范化、去重合并、注入挑选、模型输出解析」；
// 真正的 LLM 调用与周期编排在 output.js（复用 archiveDigestChain 同用户串行），
// 灰度落地在 emotionLedger.js，落库在 memory.js（data/self_model/{key}.json）。

const DAY_MS = 24 * 60 * 60 * 1000;

const DEFAULTS = {
  maxTraits: 12,            // 单用户最多保留多少条自我认知（防无限膨胀）
  injectLimit: 3,           // 注入提示词时最多几条（与 §七「严格限条」一致）
  dedupeSimilarity: 0.6,    // bigram Dice ≥ 此值视为同一条，合并取新
  minConfidence: 0.35,      // 低于此置信度不注入（但保留在库里）
  defaultConfidence: 0.6,   // 无置信度时的默认值
  maxTraitLen: 60,          // 单条正文长度上限（超出截断，防夹带解释膨胀提示词）
  useCap: 20,               // 使用计数上限（maturity 的对数拐点，防单条线性碾压）
  halfLifeDays: 14,         // 成熟度半衰期（天）：闲置多久成熟度衰减到一半
  maturityFloor: 0.5,       // 新条目底子：未分化也留一半成熟度，保证至少被注入一次
  leaseTtlMs: 30 * DAY_MS,  // 租约有效期：超过则「过期」，不再注入（最迟回源重算）
  minMaturity: 0.2          // 成熟度下限：萎到「出厂设置」后不再注入
};

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

// 去掉标点/空白后数有效字符（与 memory.js / memoryConsolidation 同款判定）
function effectiveLen(text) {
  return String(text || '').replace(/[\s\p{P}，。！？、~…“”‘’（）()【】《》,.!?;:'"…·-]/gu, '').length;
}

// 相邻两字片段集合（去标点空白后再切）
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

// 剥掉整体包裹的引号/书名号、行首列表前缀
function stripDecoration(text) {
  return String(text || '')
    .replace(/^[“"'「『]+/, '')
    .replace(/[”"'」』]+$/, '')
    .replace(/^(?:[-*·]|\d+[.、)])\s*/, '')
    .trim();
}

// 规范化一条自我认知条目：正文有效、置信度夹到 [0,1]、补齐时间与来源。不合法返回 null
function normalizeTrait(input) {
  const source = input && typeof input === 'object' ? input : {};
  let text = typeof source.text === 'string' ? source.text.trim().replace(/\s+/g, ' ') : '';
  text = stripDecoration(text);
  if (!text || effectiveLen(text) < 4) return null;
  if (text.length > DEFAULTS.maxTraitLen) text = text.slice(0, DEFAULTS.maxTraitLen);
  return {
    text,
    confidence: clamp01(source.confidence != null ? Number(source.confidence) : DEFAULTS.defaultConfidence),
    source: source.source != null ? String(source.source) : null,
    updatedAt: Number(source.updatedAt) || Date.now(),
    useCount: Math.max(0, Math.floor(Number(source.useCount)) || 0),   // 被注入过多少次
    lastUsedAt: Number(source.lastUsedAt) || 0                        // 最近一次被注入的时间
  };
}

// 把新条目并进现有列表：字面相近（bigram Dice ≥ 阈值）的算同一条，取新覆盖旧的；
// 否则追加。最后按置信度+时间降序限条，超出的淘汰置信度最低、最旧的。
// 返回 { traits, merged }：merged=true 表示命中了已有条目做了合并
function mergeTrait(traits, trait, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const list = (Array.isArray(traits) ? traits : []).filter(Boolean).slice();
  if (!trait) return { traits: list, merged: false };

  const grams = bigrams(trait.text);
  const index = list.findIndex(item => diceSimilarity(grams, bigrams(item.text)) >= cfg.dedupeSimilarity);
  const merged = index >= 0;
  if (merged) {
    // 同一条：正文/来源取新，但「使用痕迹」累积——继承较大 useCount、取较新 lastUsedAt
    const prev = list[index] || {};
    list[index] = {
      ...trait,
      useCount: Math.max(Number(trait.useCount) || 0, Number(prev.useCount) || 0),
      lastUsedAt: Math.max(Number(trait.lastUsedAt) || 0, Number(prev.lastUsedAt) || 0)
    };
  } else {
    list.push({ ...trait });
  }
  list.sort((a, b) => {
    const diff = clamp01(b.confidence) - clamp01(a.confidence);
    if (diff !== 0) return diff;
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  });
  return { traits: list.slice(0, Math.max(1, cfg.maxTraits)), merged };
}

// 取条目最近一次「被碰到」的时间：优先 lastUsedAt，缺失回落 updatedAt
function traitTouchAt(trait) {
  const t = trait && typeof trait === 'object' ? trait : {};
  return Number(t.lastUsedAt) || Number(t.updatedAt) || 0;
}

// 成熟度（派生量，不落盘）：用进废退
//   用得多 → useNorm↑ → 长开；闲置久 → recency↓ → 萎缩
//   base = confidence × (floor + (1-floor)×useNorm)  ∈ [floor×conf, conf]
function computeTraitMaturity(trait, now = Date.now(), opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const t = normalizeTrait(trait);
  if (!t) return 0;
  const cap = Math.max(1, Number(cfg.useCap) || 1);
  const useNorm = Math.log1p(Math.min(t.useCount, cap)) / Math.log1p(cap);   // ∈ [0,1]
  const floor = clamp01(cfg.maturityFloor);
  const base = t.confidence * (floor + (1 - floor) * useNorm);
  const idleMs = Math.max(0, Number(now) - traitTouchAt(t));
  const halfLifeMs = Math.max(1, Number(cfg.halfLifeDays) || 1) * DAY_MS;
  const recency = Math.pow(0.5, idleMs / halfLifeMs);   // 真·半衰：闲置一个半衰期恰好衰减一半
  return clamp01(base * recency);
}

// 租约是否仍在有效期内（时钟回拨 / 无时间信息时保守判「活」）
function isTraitLeaseAlive(trait, now = Date.now(), opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const t = normalizeTrait(trait);
  if (!t) return false;
  const touchAt = traitTouchAt(t);
  if (!touchAt) return true;
  return (Number(now) - touchAt) < Math.max(0, Number(cfg.leaseTtlMs) || 0);
}

// 记一次「使用」：useCount+1、刷新 lastUsedAt（续租）。不可变风格，方便单测
function touchTrait(trait, now = Date.now()) {
  const t = normalizeTrait(trait);
  if (!t) return null;
  return {
    ...t,
    useCount: Math.max(0, Math.floor(Number(t.useCount)) || 0) + 1,
    lastUsedAt: Number(now) || Date.now()
  };
}

// 注入挑选：过滤低置信 → 排序 → 取前 limit 条纯文本
//   lifecycle==='live' 时：先按租约/成熟度过筛，再按 成熟度→置信度→时间 降序（用进废退）
//   否则：保持既有 置信度→时间 降序（逐字节与旧行为一致）
function selectForInjection(traits, limit = DEFAULTS.injectLimit, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const max = Number.isFinite(limit) ? limit : cfg.injectLimit;
  const items = (Array.isArray(traits) ? traits : [])
    .map(normalizeTrait)
    .filter(Boolean)
    .filter(item => item.confidence >= cfg.minConfidence);

  let ranked;
  if (cfg.lifecycle === 'live') {
    const now = Number.isFinite(opts.now) ? opts.now : Date.now();
    ranked = items
      .filter(item => isTraitLeaseAlive(item, now, cfg))
      .map(item => ({ item, maturity: computeTraitMaturity(item, now, cfg) }))
      .filter(entry => entry.maturity >= cfg.minMaturity)
      .sort((a, b) => {
        const diff = b.maturity - a.maturity;
        if (diff !== 0) return diff;
        const conf = b.item.confidence - a.item.confidence;
        if (conf !== 0) return conf;
        return (Number(b.item.updatedAt) || 0) - (Number(a.item.updatedAt) || 0);
      })
      .map(entry => entry.item);
  } else {
    ranked = items.sort((a, b) => {
      const diff = b.confidence - a.confidence;
      if (diff !== 0) return diff;
      return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
    });
  }

  return ranked.slice(0, Math.max(0, max)).map(item => item.text);
}

// 解析模型返回的自我认知：允许多行，一行一条；去围栏/引号/列表前缀，拒绝 JSON 与过短
function parseSelfTraitOutput(raw) {
  if (typeof raw !== 'string') return [];
  const text = raw.replace(/```[a-zA-Z]*/g, '').trim();
  if (!text || /^[[{]/.test(text)) return [];
  return text
    .split(/\r?\n/)
    .map(line => stripDecoration(line.trim()))
    .filter(line => line && effectiveLen(line) >= 4)
    .slice(0, 5)
    .map(line => (line.length > DEFAULTS.maxTraitLen ? line.slice(0, DEFAULTS.maxTraitLen) : line));
}

// 读取旧 JSON 时归一整份自我模型，保证老档 / 坏档不报错
function normalizeModel(parsed) {
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  const traits = Array.isArray(source.traits)
    ? source.traits.map(normalizeTrait).filter(Boolean)
    : [];
  return {
    version: 1,
    updatedAt: Number(source.updatedAt) || 0,
    traits
  };
}

module.exports = {
  DEFAULTS,
  clamp01,
  effectiveLen,
  bigrams,
  diceSimilarity,
  normalizeTrait,
  mergeTrait,
  computeTraitMaturity,
  isTraitLeaseAlive,
  touchTrait,
  selectForInjection,
  parseSelfTraitOutput,
  normalizeModel
};

'use strict';

// ☁️ 云端多用户记忆召回底座（纯逻辑：不碰 fs / 网络 / 本地单用户 store）
//
// ── 为什么单独一个文件 ────────────────────────────────────────────────
// 本地版 memory.js 是「单用户 + 全量 JSON + 每轮现算」：一个 userStore 常驻内存，
// 每轮召回都重新 tokenize 整个池子。1 万人云端照抄会撞三堵墙：
//   1) 每用户池子 1k~20k 条，每轮重建索引 20~300ms，33 msg/s 就能吃满单核；
//   2) BM25 是同步 CPU 活，单进程事件循环会被它卡住，拖慢所有连接；
//   3) 1 万人 × 每户几 MB 记忆，全量常驻内存不现实。
// 所以这里只沉淀「可复用的纯计算件」，不引用 memory.js / storage / server，
// 也不假设数据从哪来——调用方自己决定读盘、读 Redis 还是读对象存储。
//
// ── 云端版的分层（本文件只负责第 2、3 层）──────────────────────────────
//   1. 存储层：每用户一份记忆包（JSON/Redis/OSS），按需加载，LRU 控制常驻量
//   2. 索引层：每用户一个增量倒排索引（本文件的 createBm25Index）
//   3. 融合层：向量路 + 字面路按 RRF 合并（本文件的 fuseRrf）
//   4. 调度层：按用户 hash 分片到 worker / 微服务（本文件的 shardOf）
// 向量召回仍交给 Qdrant（它本身就是原生 HNSW），不在 JS 里重写。
//
// ── 和本地版的差异 ────────────────────────────────────────────────────
//   · 本地：每次召回 buildBm25Ranker(pool)，O(N) 建表 + O(N·Q) 打分
//   · 云端：索引常驻，add/remove 增量维护倒排表，查询只扫命中文档（稀疏查询通常 <5% 全量）
//   · 分词算法与 memory.js 的 tokenizeForBm25 保持一致，语料行为不变
//
// ── 当前状态：未接线 ──────────────────────────────────────────────────
// 仅是设计落地用的纯函数集合，没有任何模块 require 它，删除不影响现有链路。
// 接线时的最小用法：
//   const index = createBm25Index();
//   for (const m of userMemories) index.add(m.id, m.data);
//   const lexical = index.query(keyword, 60); // [{ id, score }]
//   const fused = fuseRrf([vectorHits, lexical]);
// 用户增删记忆时同步 index.add / index.remove 即可，不必重建整表。

// BM25 分词：中文按相邻两字、拉丁按词。与 memory.js 完全一致，保证召回口径不变
function tokenizeForBm25(text) {
  const s = String(text || '').toLowerCase();
  const tokens = s.match(/[a-z0-9_]+/g) || [];
  const cjk = s.replace(/[^\u4e00-\u9fff]/g, '');
  if (cjk.length === 1) tokens.push(cjk);
  for (let i = 0; i < cjk.length - 1; i++) tokens.push(cjk.slice(i, i + 2));
  return tokens;
}

// 用户分片：同一用户的请求恒定落到同一 shard，索引才能常驻在对应 worker 上
// 用 FNV-1a 而不是 crypto，是为了纯同步、零依赖，几十万次/秒也不心疼
function shardOf(userKey, shards = 128) {
  const s = String(userKey == null ? '' : userKey);
  let hash = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    hash ^= s.charCodeAt(i);
    hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7) + (hash << 8) + (hash << 24))) >>> 0;
  }
  return hash % Math.max(1, shards | 0);
}

// 增量倒排 BM25 索引
//
// 结构：
//   docs:     id -> { dl }                 // 文档长度（token 数）
//   postings: token -> Map(id -> tf)       // 倒排表；df 直接取 postings.get(t).size
// 复杂度：
//   add/remove: O(文档 token 数)
//   query:      O(命中候选文档数 × 查询词数)，不再遍历全部文档
function createBm25Index({ k1 = 1.2, b = 0.75 } = {}) {
  const docs = new Map();
  const postings = new Map();
  let totalDl = 0;

  function remove(id) {
    const key = String(id);
    const doc = docs.get(key);
    if (!doc) return false;
    for (const token of doc.tokens) {
      const post = postings.get(token);
      if (!post) continue;
      post.delete(key);
      if (post.size === 0) postings.delete(token);
    }
    docs.delete(key);
    totalDl -= doc.dl;
    return true;
  }

  function add(id, text) {
    const key = String(id);
    remove(key);
    const tokens = tokenizeForBm25(text);
    if (!tokens.length) return false;
    const tf = new Map();
    for (const token of tokens) tf.set(token, (tf.get(token) || 0) + 1);
    for (const [token, freq] of tf) {
      let post = postings.get(token);
      if (!post) {
        post = new Map();
        postings.set(token, post);
      }
      post.set(key, freq);
    }
    docs.set(key, { dl: tokens.length, tokens: tf.keys() });
    totalDl += tokens.length;
    return true;
  }

  function query(text, limit = 50) {
    const qTokens = [...new Set(tokenizeForBm25(text))];
    if (!qTokens.length || !docs.size) return [];
    const total = docs.size;
    const avgdl = totalDl / total || 1;
    // 只把出现在倒排表里的文档拉进候选，稀疏查询下候选量远小于 N
    const scores = new Map();
    for (const token of qTokens) {
      const post = postings.get(token);
      if (!post) continue;
      const n = post.size;
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5));
      for (const [id, freq] of post) {
        const dl = docs.get(id).dl;
        const gain = idf * (freq * (k1 + 1)) / (freq + k1 * (1 - b + b * (dl / avgdl)));
        scores.set(id, (scores.get(id) || 0) + gain);
      }
    }
    const out = [];
    for (const [id, score] of scores) out.push({ id, score });
    // 同分时按 id 倒序，和本地版「时间戳新者优先」的语义对齐（调用方可用自己的时间做二次排序）
    return out.sort((a, b2) => b2.score - a.score || (a.id < b2.id ? 1 : a.id > b2.id ? -1 : 0)).slice(0, Math.max(1, limit | 0));
  }

  return {
    add,
    remove,
    query,
    size: () => docs.size,
    stats: () => ({ docs: docs.size, terms: postings.size, avgdl: totalDl / (docs.size || 1) })
  };
}

// RRF：多路有序列表按 1/(k+rank) 融合，weightOf 可给每路乘世代/来源权重
// 与 memory.js 的 fuseRrf 行为一致，但输入统一成 { id, memory?, score }，不依赖 memory 对象形状
function fuseRrf(lists, { k = 60, weightOf = () => 1 } = {}) {
  const merged = new Map();
  for (const list of lists || []) {
    (list || []).forEach((item, index) => {
      if (!item) return;
      const id = String(item.id);
      const weight = Number(weightOf(item)) || 0;
      const contribution = weight / (k + index + 1);
      const prev = merged.get(id);
      if (prev) {
        prev.score += contribution;
        if (!prev.memory && item.memory) prev.memory = item.memory;
      } else {
        merged.set(id, { id, memory: item.memory, score: contribution });
      }
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score);
}

// 每用户记忆包的常驻缓存：1 万人不可能全量驻留，命中即用、超限淘汰最久未用的
// 不负责加载（读盘/Redis 由调用方注入 loader），保持纯逻辑
function createLruStore({ maxEntries = 2000, onEvict } = {}) {
  const limit = Math.max(1, maxEntries | 0);
  const map = new Map();

  function get(key) {
    const k = String(key);
    if (!map.has(k)) return undefined;
    const value = map.get(k);
    map.delete(k);
    map.set(k, value);
    return value;
  }

  function set(key, value) {
    const k = String(key);
    if (map.has(k)) map.delete(k);
    map.set(k, value);
    while (map.size > limit) {
      const oldest = map.keys().next().value;
      const evicted = map.get(oldest);
      map.delete(oldest);
      if (typeof onEvict === 'function') onEvict(oldest, evicted);
    }
  }

  function del(key) {
    return map.delete(String(key));
  }

  return { get, set, delete: del, size: () => map.size, maxEntries: limit };
}

module.exports = {
  tokenizeForBm25,
  shardOf,
  createBm25Index,
  fuseRrf,
  createLruStore
};

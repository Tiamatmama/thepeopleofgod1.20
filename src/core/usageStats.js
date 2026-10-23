'use strict';

// 上下文缓存命中的统一口径（只读 usage，不估算）。
// - DeepSeek：prompt_cache_hit_tokens / prompt_cache_miss_tokens
// - OpenAI 兼容通道（豆包 / Qwen 等）：prompt_tokens_details.cached_tokens
// 字段缺失时返回 null，调用方必须把 null 当「未知」而不是 0。

function toCount(value) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : null;
}

function summarizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const prompt = toCount(usage.prompt_tokens);
  const details = (usage.prompt_tokens_details && typeof usage.prompt_tokens_details === 'object')
    ? usage.prompt_tokens_details
    : {};
  let hit = toCount(usage.prompt_cache_hit_tokens);
  if (hit === null) hit = toCount(details.cached_tokens);
  if (hit === null) hit = toCount(usage.cached_tokens);
  let miss = toCount(usage.prompt_cache_miss_tokens);
  // 只给了 cached_tokens 的通道：输入里没命中的部分即 miss
  if (miss === null && hit !== null && prompt !== null && prompt >= hit) miss = prompt - hit;

  let hitRate = null;
  if (hit !== null) {
    const denom = (prompt !== null && prompt > 0) ? prompt : (miss !== null && miss + hit > 0 ? hit + miss : null);
    if (denom) hitRate = hit / denom;
  }
  return { prompt, hit, miss, hitRate };
}

// 聚合多轮 usage：缺失的调用不参与命中率，prompt 只累计真实返回的输入量
function summarizeUsageList(list) {
  const items = Array.isArray(list) ? list : [];
  let prompt = 0;
  let hit = 0;
  let miss = 0;
  let hasCache = false;
  for (const item of items) {
    const stat = summarizeUsage(item);
    if (!stat) continue;
    if (stat.prompt !== null) prompt += stat.prompt;
    if (stat.hit !== null) { hit += stat.hit; hasCache = true; }
    if (stat.miss !== null) { miss += stat.miss; hasCache = true; }
  }
  const denom = prompt > 0 ? prompt : (hasCache ? hit + miss : 0);
  return {
    prompt,
    hit,
    miss,
    hitRate: hasCache && denom > 0 ? hit / denom : null
  };
}

function formatHitRate(hitRate) {
  return Number.isFinite(hitRate) ? `${(hitRate * 100).toFixed(1)}%` : '—';
}

module.exports = { summarizeUsage, summarizeUsageList, formatHitRate };

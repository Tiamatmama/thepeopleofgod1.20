#!/usr/bin/env node
'use strict';

// 真实 usage 汇总：只读 data/coding/discussions/*.json，不估算、不改文件。
// 用法：
//   node .trae/skills/token-guard/scripts/token-report.js [--last N] [--since YYYY-MM-DD] [--json]

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../../../..');
const DIR = path.join(ROOT, 'data', 'coding', 'discussions');

function parseArgs(argv) {
  const out = { last: 0, since: '', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--json') out.json = true;
    else if (arg === '--last') out.last = Math.max(0, parseInt(argv[++i], 10) || 0);
    else if (arg === '--since') out.since = String(argv[++i] || '').trim();
    else if (arg === '--help' || arg === '-h') out.help = true;
  }
  return out;
}

function readRecords(opts) {
  if (!fs.existsSync(DIR)) return [];
  const sinceMs = opts.since ? Date.parse(`${opts.since}T00:00:00`) : NaN;
  const files = fs.readdirSync(DIR).filter((name) => name.endsWith('.json'));
  const rows = [];
  for (const name of files) {
    let data = null;
    try {
      data = JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
    } catch {
      continue;
    }
    if (!data || data.type !== 'discuss') continue;
    const createdAt = Date.parse(data.createdAt || '');
    if (Number.isFinite(sinceMs) && (!Number.isFinite(createdAt) || createdAt < sinceMs)) continue;
    const metrics = data.metrics && typeof data.metrics === 'object' ? data.metrics : null;
    const tokens = (metrics && metrics.tokens) || null;
    rows.push({
      id: data.id || name.replace(/\.json$/, ''),
      topic: String(data.topic || '').slice(0, 24),
      createdAt: data.createdAt || '',
      rounds: data.rounds || 1,
      personas: Array.isArray(data.personas) ? data.personas.length : 0,
      calls: metrics ? metrics.calls : null,
      usageMissing: metrics ? metrics.usageMissing : null,
      prompt: tokens && Number.isFinite(tokens.prompt) ? tokens.prompt : null,
      completion: tokens && Number.isFinite(tokens.completion) ? tokens.completion : null,
      total: tokens && Number.isFinite(tokens.total) ? tokens.total : null,
      cacheHit: tokens && Number.isFinite(tokens.cacheHit) ? tokens.cacheHit : null,
      cacheMiss: tokens && Number.isFinite(tokens.cacheMiss) ? tokens.cacheMiss : null,
      cacheHitRate: tokens && Number.isFinite(tokens.cacheHitRate) ? tokens.cacheHitRate : null
    });
  }
  rows.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return opts.last > 0 ? rows.slice(-opts.last) : rows;
}

function pad(value, width) {
  const text = String(value);
  const visual = [...text].reduce((acc, ch) => acc + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1), 0);
  return text + ' '.repeat(Math.max(0, width - visual));
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法: node token-report.js [--last N] [--since YYYY-MM-DD] [--json]');
    return;
  }
  const rows = readRecords(opts);
  const withMetrics = rows.filter((r) => r.total !== null);
  const legacy = rows.length - withMetrics.length;
  const sum = (key) => withMetrics.reduce((acc, r) => acc + (Number.isFinite(r[key]) ? r[key] : 0), 0);
  const withCache = rows.filter((r) => r.cacheHit !== null || r.cacheMiss !== null);
  const cacheHit = sum('cacheHit');
  const cacheMiss = sum('cacheMiss');
  const cachePrompt = cacheHit + cacheMiss;
  const summary = {
    discussions: rows.length,
    withMetrics: withMetrics.length,
    legacy,
    calls: sum('calls'),
    usageMissing: sum('usageMissing'),
    prompt: sum('prompt'),
    completion: sum('completion'),
    total: sum('total'),
    withCache: withCache.length,
    cacheHit,
    cacheMiss,
    cacheHitRate: cachePrompt > 0 ? cacheHit / cachePrompt : null
  };

  if (opts.json) {
    console.log(JSON.stringify({ summary, rows }, null, 2));
    return;
  }

  if (!rows.length) {
    console.log(`没有讨论记录：${path.relative(ROOT, DIR)}`);
    return;
  }

  console.log(`${pad('时间', 20)}${pad('议题', 26)}${pad('调用', 6)}${pad('输入', 10)}${pad('缓存命中', 12)}${pad('输出', 10)}${pad('合计', 10)}`);
  for (const r of rows) {
    console.log(
      pad((r.createdAt || '').replace('T', ' ').slice(0, 19), 20)
      + pad(r.topic, 26)
      + pad(r.calls === null ? '—' : r.calls, 6)
      + pad(r.prompt === null ? '—' : r.prompt.toLocaleString(), 10)
      + pad(r.cacheHitRate === null ? '—' : `${(r.cacheHitRate * 100).toFixed(1)}%`, 12)
      + pad(r.completion === null ? '—' : r.completion.toLocaleString(), 10)
      + pad(r.total === null ? '—' : r.total.toLocaleString(), 10)
    );
  }
  console.log('');
  console.log(`讨论 ${summary.discussions} 场（有 usage ${summary.withMetrics}，无 metrics ${summary.legacy}）`);
  console.log(`调用 ${summary.calls} 次，缺 usage ${summary.usageMissing} 次`);
  console.log(`输入 ${summary.prompt.toLocaleString()} / 输出 ${summary.completion.toLocaleString()} / 合计 ${summary.total.toLocaleString()} tokens`);
  if (summary.withCache > 0) {
    const rate = summary.cacheHitRate === null ? '—' : `${(summary.cacheHitRate * 100).toFixed(1)}%`;
    console.log(`缓存命中 ${summary.cacheHit.toLocaleString()} / 未命中 ${summary.cacheMiss.toLocaleString()}（命中率 ${rate}），有缓存数据的讨论 ${summary.withCache} 场`);
  }
}

main();

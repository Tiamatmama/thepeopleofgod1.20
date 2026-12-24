'use strict';

/**
 * 语义层的连续性检测（用真 embedding，不用手工特征）
 *
 * 问题：上一轮语气特征对「情绪是否切换」几乎零预测力（相关 -0.05，阈值退化成全判不变）。
 * 这里换成语义向量：相邻两句的 embedding 余弦距离，能否预测情绪切换？
 *
 * 三个对照：
 *   1. 相邻对距离 vs 随机对距离 —— 看语义有没有时间惯性
 *   2. 距离与「情绪是否变化」的点双列相关
 *   3. 单阈值判别准确率（对比「全判不变」的基率）
 *
 * 用法：
 *   node scripts/qwen_fallback/semantic_continuity.js --pairs 300
 * 结果缓存在 data/datasets/.semantic-embed-cache.json，重跑不重复花钱。
 */

const fs = require('fs');
const path = require('path');
const axios = require('axios');
const globalConfig = require('../../src/core/globalConfig');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-labeled.jsonl');
const CACHE = path.join(ROOT, 'data', 'datasets', '.semantic-embed-cache.json');
const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];
const CONCURRENCY = 4;

function parseArgs(argv) {
    const args = { pairs: 300, seed: 20261218 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--pairs' && argv[i + 1]) { args.pairs = Math.max(20, parseInt(argv[++i], 10) || 300); }
        else if (argv[i] === '--seed' && argv[i + 1]) { args.seed = parseInt(argv[++i], 10) || 20261218; }
    }
    return args;
}

// 可复现的伪随机，保证多次跑用同一批样本
function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function loadPairs() {
    const bySession = new Map();
    const lines = fs.readFileSync(IN, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
        const rec = JSON.parse(line);
        const text = String(rec.response || '').trim();
        const vec = rec.emotion || [];
        if (text.length < 2 || !vec.some(Boolean)) continue;
        const session = rec.session || '?';
        if (!bySession.has(session)) bySession.set(session, []);
        bySession.get(session).push({
            ts: rec.ts || 0,
            text,
            label: EMOTIONS[vec.indexOf(1)]
        });
    }
    const pairs = [];
    for (const items of bySession.values()) {
        items.sort((a, b) => a.ts - b.ts);
        for (let i = 1; i < items.length; i++) {
            pairs.push({
                a: items[i - 1].text,
                b: items[i].text,
                changed: items[i - 1].label !== items[i].label
            });
        }
    }
    return pairs;
}

function loadCache() {
    try { return JSON.parse(fs.readFileSync(CACHE, 'utf8')); } catch { return {}; }
}

function saveCache(cache) {
    const tmp = `${CACHE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, CACHE);
}

async function embedOne(text, conn, cache) {
    const key = text.slice(0, 2000);
    if (cache[key]) return cache[key];
    const res = await axios.post(
        conn.url,
        { model: conn.modelId, input: [{ type: 'text', text: key }] },
        {
            timeout: 30000,
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${conn.token}` }
        }
    );
    const data = res.data || {};
    // 豆包多模态端点返回 data 是对象（data.embedding），有的兼容端点返回数组，两种都兼容
    const vector = (data.data && data.data.embedding)
        || (Array.isArray(data.data) && data.data[0] && data.data[0].embedding)
        || (data.embeddings && data.embeddings[0])
        || null;
    if (!vector) throw new Error('响应里没有 embedding 字段');
    cache[key] = vector;
    return vector;
}

async function embedAll(texts, conn, cache, onProgress) {
    const queue = [...new Set(texts)];
    let done = 0;
    const workers = Array.from({ length: CONCURRENCY }, async () => {
        while (queue.length) {
            const text = queue.shift();
            try {
                await embedOne(text, conn, cache);
            } catch (error) {
                // 单条失败只跳过，不影响整体统计
                console.warn(`[跳过] ${error.message}`);
            }
            done += 1;
            if (onProgress && done % 50 === 0) onProgress(done, done + queue.length);
        }
    });
    await Promise.all(workers);
    saveCache(cache);
}

function cosine(a, b) {
    if (!a || !b) return null;
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
    if (!na || !nb) return null;
    return 1 - dot / (Math.sqrt(na) * Math.sqrt(nb));   // 1 - 余弦相似度 = 距离
}

function pointBiserial(xs, flags) {
    const ones = xs.filter((_, i) => flags[i]);
    const zeros = xs.filter((_, i) => !flags[i]);
    if (!ones.length || !zeros.length) return 0;
    const m1 = ones.reduce((s, v) => s + v, 0) / ones.length;
    const m0 = zeros.reduce((s, v) => s + v, 0) / zeros.length;
    const mx = xs.reduce((s, v) => s + v, 0) / xs.length;
    const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mx) ** 2, 0) / xs.length);
    if (!sd) return 0;
    const p = ones.length / xs.length;
    return (m1 - m0) / sd * Math.sqrt(p * (1 - p));
}

function bestThreshold(xs, flags) {
    const cuts = [...new Set(xs)].sort((a, b) => a - b);
    let best = { acc: 0, cut: 0 };
    for (const cut of cuts) {
        let correct = 0;
        for (let i = 0; i < xs.length; i++) if ((xs[i] >= cut) === flags[i]) correct++;
        if (correct / xs.length > best.acc) best = { acc: correct / xs.length, cut };
    }
    return best;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const conn = globalConfig.getEmbedding();
    if (!conn.token) {
        console.error('[错误] 没有配置 embedding token（data/globalConfig.json 或 EMBEDDING_BEARER_TOKEN）');
        process.exit(1);
    }

    const allPairs = loadPairs();
    const rand = mulberry32(args.seed);
    const shuffled = [...allPairs].sort(() => rand() - 0.5).slice(0, args.pairs);
    const changeRate = shuffled.filter(p => p.changed).length / shuffled.length;
    console.log(`[样本] 相邻对 ${shuffled.length}（全量 ${allPairs.length}），情绪切换率 ${(changeRate * 100).toFixed(1)}%`);

    const cache = loadCache();
    const texts = [];
    shuffled.forEach(p => { texts.push(p.a, p.b); });
    console.log(`[向量] 待算 ${new Set(texts).size} 条，命中缓存 ${texts.filter(t => cache[t.slice(0, 2000)]).length}`);
    await embedAll(texts, conn, cache, (done, remain) => console.log(`[进度] 已算 ${done}，剩 ${remain}`));

    const dists = [], flags = [], validPairs = [];
    for (const p of shuffled) {
        const d = cosine(cache[p.a.slice(0, 2000)], cache[p.b.slice(0, 2000)]);
        if (d === null) continue;
        dists.push(d);
        flags.push(p.changed);
        validPairs.push(p);
    }

    // 对照：随机配对（打乱 b 端）的语义距离
    const randDists = [];
    for (let i = 0; i < dists.length; i++) {
        const other = validPairs[Math.floor(rand() * validPairs.length)];
        const d = cosine(cache[validPairs[i].a.slice(0, 2000)], cache[other.b.slice(0, 2000)]);
        if (d !== null) randDists.push(d);
    }

    const mean = arr => arr.reduce((s, v) => s + v, 0) / arr.length;
    const best = bestThreshold(dists, flags);
    const result = {
        pairs: dists.length,
        change_rate: Number(changeRate.toFixed(4)),
        adjacent_dist: Number(mean(dists).toFixed(4)),
        random_dist: Number(mean(randDists).toFixed(4)),
        gap: Number((mean(randDists) - mean(dists)).toFixed(4)),
        corr_dist_vs_change: Number(pointBiserial(dists, flags).toFixed(4)),
        best_acc: Number(best.acc.toFixed(4)),
        best_cut: Number(best.cut.toFixed(4)),
        baseline_acc: Number(Math.max(changeRate, 1 - changeRate).toFixed(4))
    };

    const outPath = path.join(ROOT, 'data', 'datasets', 'semantic-continuity.json');
    fs.writeFileSync(outPath, JSON.stringify(result, null, 2));
    console.log('[结果] ' + JSON.stringify(result));
    console.log('[写出] ' + outPath);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

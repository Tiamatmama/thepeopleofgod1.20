'use strict';

/**
 * 按上下文重标情绪（解决「单句打标导致序列不连续」的问题）
 *
 * 背景：之前 2592 条是「只给一句回复」去判情绪，结果拼成序列后相邻互信息只有 0.09 bit，
 * 几乎等于逐句独立；而云端逐轮轨迹（带上下文）能到 0.42。差距在标注方式，不在模型。
 *
 * 做法：给每条记录补上「同会话前 2 轮」的上下文，让模型判断「她这一轮回复体现的情绪」，
 * 并明确要求：与上一轮一致时不要为了变化而变化。
 *
 * 用法：
 *   node scripts/qwen_fallback/relabel_with_context.js --limit 20   # 试跑
 *   node scripts/qwen_fallback/relabel_with_context.js              # 全量
 *
 * 产物：data/datasets/qwen06b-fallback-ctx.jsonl（含 labels / intensity / prev）
 * 缓存：data/datasets/.relabel-cache.json（断点续跑，重跑不重复花钱）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UnifiedAPI } = require('../../src/core/api');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-labeled.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-ctx.jsonl');
const CACHE = path.join(ROOT, 'data', 'datasets', '.relabel-cache.json');

const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];
const BATCH = 10;

const SYSTEM = [
    '你在给一段对话里的「她」逐轮标注情绪状态。',
    '情绪类别固定 7 种：happy 开心、sad 难过、shy 害羞、anxious 不安、jealous 吃醋、dependent 依赖、calm 平静。',
    '要结合上文判断：这一轮回复体现的是她此刻的情绪，不是这句话字面的情绪。',
    '如果她这一轮和上一轮情绪一致，就标同一个，不要为了变化而变化；只有真的变了才换。',
    '允许同时有两个情绪（最多两个）；calm 只能单独出现。',
    '输出 JSON 数组，每项 {"id":"…","labels":["…"],"intensity":0.0~1.0}，不要多余文字。'
].join('\n');

function parseArgs(argv) {
    const args = { limit: 0 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--limit' && argv[i + 1]) args.limit = Math.max(0, parseInt(argv[++i], 10) || 0);
    }
    return args;
}

function loadCache() {
    try {
        return JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    } catch (error) {
        return {};
    }
}

function saveCache(cache) {
    fs.writeFileSync(CACHE, JSON.stringify(cache));
}

// 从 buildPrompt 拼出来的提示词里取最后一句用户输入
function lastUserLine(prompt) {
    const lines = String(prompt || '').split('\n')
        .map(line => line.trim())
        .filter(line => line.startsWith('用户：'));
    if (!lines.length) return String(prompt || '').slice(-80);
    return lines[lines.length - 1].replace(/^用户：/, '').slice(0, 120);
}

function keyOf(rec) {
    return crypto.createHash('sha1')
        .update(`${rec.session || ''}|${rec.ts || 0}|${rec.response || ''}`)
        .digest('hex')
        .slice(0, 16);
}

// 拼上下文：前 2 轮（用户 + 她的回复）+ 本轮
function buildPrompt(rec, prev) {
    const parts = ['【上文】'];
    if (!prev.length) parts.push('（这段对话的开头）');
    prev.forEach(item => {
        parts.push(`用户：${lastUserLine(item.prompt)}`);
        parts.push(`她：${item.response}`);
    });
    parts.push('【这一轮】');
    parts.push(`用户：${lastUserLine(rec.prompt)}`);
    parts.push(`她：${rec.response}`);
    parts.push(`请标注「她」这一轮的情绪，id 用 ${rec.__id}。`);
    return parts.join('\n');
}

// 截断也能救回前面完整的对象
function salvage(text) {
    const out = [];
    const re = /\{[^{}]*\}/g;
    let match;
    while ((match = re.exec(String(text || '')))) {
        try {
            const obj = JSON.parse(match[0]);
            if (obj && obj.id && Array.isArray(obj.labels)) out.push(obj);
        } catch (error) {
            // 单个坏对象直接跳过
        }
    }
    return out;
}

function normalize(obj) {
    let labels = (obj.labels || []).filter(label => EMOTIONS.includes(label));
    labels = [...new Set(labels)].slice(0, 2);
    if (!labels.length) labels = ['calm'];
    if (labels.includes('calm') && labels.length > 1) labels = labels.filter(l => l !== 'calm');
    let intensity = Number(obj.intensity);
    if (!Number.isFinite(intensity)) intensity = 0.5;
    intensity = Math.min(1, Math.max(0, intensity));
    return { labels, intensity: Number(intensity.toFixed(2)) };
}

async function callBatch(api, items) {
    const body = items.map(item => buildPrompt(item.rec, item.prev)).join('\n\n---\n\n');
    const result = await api.callAPI(
        [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: `${body}\n\n只输出 JSON 数组，共 ${items.length} 项。` }
        ],
        null,
        { temperature: 0.1, maxTokens: 1200, apiChannel: 'deepseek' }
    );
    const text = (result && result.choices && result.choices[0]
        && result.choices[0].message && result.choices[0].message.content) || '';
    return salvage(text);
}

// 失败折半重试：10 → 5 → ... → 1
async function labelItems(api, items, cache, depth = 0) {
    if (!items.length) return;
    let parsed = [];
    try {
        parsed = await callBatch(api, items);
    } catch (error) {
        parsed = [];
    }
    const byId = new Map();
    parsed.forEach(obj => byId.set(String(obj.id), obj));

    const missed = [];
    items.forEach(item => {
        const hit = byId.get(item.rec.__id);
        if (hit) cache[item.key] = normalize(hit);
        else missed.push(item);
    });
    saveCache(cache);

    if (!missed.length) return;
    if (missed.length === 1 || depth >= 4) {
        missed.forEach(item => { cache[item.key] = { labels: ['calm'], intensity: 0.4, failed: true }; });
        saveCache(cache);
        return;
    }
    const mid = Math.ceil(missed.length / 2);
    await labelItems(api, missed.slice(0, mid), cache, depth + 1);
    await labelItems(api, missed.slice(mid), cache, depth + 1);
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const records = fs.readFileSync(IN, 'utf8').split(/\r?\n/)
        .filter(line => line.trim())
        .map(line => JSON.parse(line))
        .filter(rec => rec.prompt && rec.response);

    // 按会话分组并按时间排序：上下文只能来自同一段对话
    const bySession = new Map();
    records.forEach((rec, index) => {
        rec.__id = `${index}`;
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(rec);
    });

    const tasks = [];
    bySession.forEach(items => {
        items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        items.forEach((rec, i) => {
            tasks.push({ rec, prev: items.slice(Math.max(0, i - 2), i), key: keyOf(rec) });
        });
    });

    const cache = loadCache();
    const todo = tasks.filter(task => !cache[task.key]);
    const limited = args.limit ? todo.slice(0, args.limit) : todo;
    console.log(`[任务] 共 ${tasks.length} 条，已缓存 ${tasks.length - todo.length}，本轮处理 ${limited.length}（批 ${BATCH}）`);

    const api = new UnifiedAPI();
    // 并发跑：串行 258 批要十几分钟，5 路并发压到 2~3 分钟
    const CONCURRENCY = 5;
    const slices = [];
    for (let i = 0; i < limited.length; i += BATCH) {
        slices.push(limited.slice(i, i + BATCH));
    }
    let done = 0;
    let cursor = 0;
    const worker = async () => {
        while (cursor < slices.length) {
            const slice = slices[cursor++];
            await labelItems(api, slice, cache);
            done += slice.length;
            console.log(`[进度] ${Math.min(done, limited.length)}/${limited.length}`);
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    // 汇总：新标签 vs 旧标签
    const lines = [];
    let changed = 0;
    const dist = {};
    tasks.forEach(task => {
        const old = EMOTIONS[(task.rec.emotion || []).indexOf(1)] || 'calm';
        const fresh = cache[task.key] || { labels: [old], intensity: 0.4 };
        const top = fresh.labels[0];
        dist[top] = (dist[top] || 0) + 1;
        if (top !== old) changed += 1;
        lines.push(JSON.stringify({
            id: task.rec.id,
            session: task.rec.session,
            ts: task.rec.ts,
            prompt: task.rec.prompt,
            response: task.rec.response,
            labels: fresh.labels,
            intensity: fresh.intensity,
            prev_labels: fresh.labels,
            old_labels: [old]
        }));
    });
    fs.writeFileSync(OUT, `${lines.join('\n')}\n`);

    console.log('\n=== 汇总 ===');
    console.log(`新旧标签不同：${changed}/${tasks.length}（${((changed / tasks.length) * 100).toFixed(1)}%）`);
    console.log(`新分布：${JSON.stringify(dist)}`);
    console.log(`[落盘] ${OUT}`);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

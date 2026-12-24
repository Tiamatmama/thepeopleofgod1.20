'use strict';

/**
 * 二次重标：把「要不要变」变成显式判断
 *
 * 上一轮的 relabel_with_context.js 证明上下文能抬互信息（0.09 → 0.21），
 * 但游程反而变短（2.34 → 1.90）——模型会判「这一句什么情绪」，却不会判「她还在不在那个情绪里」。
 *
 * 这一版把任务改成二选一：
 *   给她上一轮的情绪标签 + 本轮上文，只回答 keep=true/false
 *   keep=true  → 沿用上一轮标签（默认倾向延续）
 *   keep=false → 才给新标签
 *
 * 输入：data/datasets/qwen06b-fallback-ctx.jsonl（上一轮的产物，作为「上一轮标签」来源）
 * 产物：data/datasets/qwen06b-fallback-keep.jsonl
 * 缓存：data/datasets/.relabel-keep-cache.json
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UnifiedAPI } = require('../../src/core/api');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-ctx.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep.jsonl');
const CACHE = path.join(ROOT, 'data', 'datasets', '.relabel-keep-cache.json');

const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];
const BATCH = 10;
const CONCURRENCY = 5;

const SYSTEM = [
    '你在判断一段对话里「她」的情绪是否延续上一轮。',
    '情绪类别：happy 开心、sad 难过、shy 害羞、anxious 不安、jealous 吃醋、dependent 依赖、calm 平静。',
    '判断标准：',
    '1. keep=true 的条件更宽松——话题延续、语气微调、强度变化但类型没变，都算延续；',
    '2. 只有出现明确的新情绪线索（比如从平静转为委屈、从害羞转为生气），才 keep=false；',
    '3. 拿不准时一律 keep=true。',
    'keep=false 时必须给出 1~2 个新标签；keep=true 时 labels 留空数组。',
    '输出 JSON 数组，每项 {"id":"…","keep":true|false,"labels":[],"intensity":0.0~1.0}，不要多余文字。'
].join('\n');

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

function lastUserLine(prompt) {
    const lines = String(prompt || '').split('\n')
        .map(line => line.trim())
        .filter(line => line.startsWith('用户：'));
    if (!lines.length) return String(prompt || '').slice(-80);
    return lines[lines.length - 1].replace(/^用户：/, '').slice(0, 120);
}

function keyOf(rec) {
    return crypto.createHash('sha1')
        .update(`keep|${rec.session || ''}|${rec.ts || 0}|${rec.response || ''}`)
        .digest('hex')
        .slice(0, 16);
}

function buildPrompt(rec, prev, prevLabel) {
    const parts = ['【上文】'];
    if (!prev.length) parts.push('（这段对话的开头）');
    prev.forEach(item => {
        parts.push(`用户：${lastUserLine(item.prompt)}`);
        parts.push(`她：${item.response}`);
    });
    parts.push(`【她上一轮的情绪】${prevLabel}`);
    parts.push('【这一轮】');
    parts.push(`用户：${lastUserLine(rec.prompt)}`);
    parts.push(`她：${rec.response}`);
    parts.push(`判断她这一轮是否延续上一轮情绪，id 用 ${rec.__id}。`);
    return parts.join('\n');
}

function salvage(text) {
    const out = [];
    const re = /\{[^{}]*\}/g;
    let match;
    while ((match = re.exec(String(text || '')))) {
        try {
            const obj = JSON.parse(match[0]);
            if (obj && obj.id !== undefined) out.push(obj);
        } catch (error) {
            // 单个坏对象跳过
        }
    }
    return out;
}

async function callBatch(api, items) {
    const body = items.map(item => buildPrompt(item.rec, item.prev, item.prevLabel)).join('\n\n---\n\n');
    const result = await api.callAPI(
        [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: `${body}\n\n只输出 JSON 数组，共 ${items.length} 项。` }
        ],
        null,
        { temperature: 0.1, maxTokens: 1000, apiChannel: 'deepseek' }
    );
    const text = (result && result.choices && result.choices[0]
        && result.choices[0].message && result.choices[0].message.content) || '';
    return salvage(text);
}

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
        if (hit) {
            let labels = (hit.labels || []).filter(label => EMOTIONS.includes(label));
            labels = [...new Set(labels)].slice(0, 2);
            if (labels.includes('calm') && labels.length > 1) labels = labels.filter(l => l !== 'calm');
            const keep = hit.keep === true || (hit.keep === undefined && labels.length === 0);
            let intensity = Number(hit.intensity);
            if (!Number.isFinite(intensity)) intensity = 0.5;
            cache[item.key] = {
                keep,
                labels: keep ? [] : (labels.length ? labels : ['calm']),
                intensity: Number(Math.min(1, Math.max(0, intensity)).toFixed(2))
            };
        } else {
            missed.push(item);
        }
    });
    saveCache(cache);

    if (!missed.length) return;
    if (missed.length === 1 || depth >= 4) {
        missed.forEach(item => { cache[item.key] = { keep: true, labels: [], intensity: 0.5, failed: true }; });
        saveCache(cache);
        return;
    }
    const mid = Math.ceil(missed.length / 2);
    await labelItems(api, missed.slice(0, mid), cache, depth + 1);
    await labelItems(api, missed.slice(mid), cache, depth + 1);
}

async function main() {
    const records = fs.readFileSync(IN, 'utf8').split(/\r?\n/)
        .filter(line => line.trim())
        .map(line => JSON.parse(line))
        .filter(rec => rec.prompt && rec.response);

    const bySession = new Map();
    records.forEach((rec, index) => {
        rec.__id = `${index}`;
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(rec);
    });

    // 按会话时间排序，逐条准备「上文 + 上一轮标签」
    const tasks = [];
    bySession.forEach(items => {
        items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        items.forEach((rec, i) => {
            const prev = items.slice(Math.max(0, i - 2), i);
            const prevLabel = i > 0 ? ((items[i - 1].labels || ['calm'])[0]) : 'calm';
            tasks.push({ rec, prev, prevLabel, key: keyOf(rec) });
        });
    });

    const cache = loadCache();
    const todo = tasks.filter(task => !cache[task.key]);
    console.log(`[任务] 共 ${tasks.length} 条，已缓存 ${tasks.length - todo.length}，本轮处理 ${todo.length}`);

    const api = new UnifiedAPI();
    const slices = [];
    for (let i = 0; i < todo.length; i += BATCH) slices.push(todo.slice(i, i + BATCH));
    let cursor = 0;
    let done = 0;
    const worker = async () => {
        while (cursor < slices.length) {
            const slice = slices[cursor++];
            await labelItems(api, slice, cache);
            done += slice.length;
            console.log(`[进度] ${Math.min(done, todo.length)}/${todo.length}`);
        }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));

    // 沿会话把 keep 串成最终标签：keep=true 就沿用上一次生效的标签
    const lines = [];
    let keeps = 0;
    bySession.forEach(items => {
        items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        let current = ['calm'];
        let currentIntensity = 0.4;
        items.forEach(rec => {
            const fresh = cache[keyOf(rec)];
            if (fresh && !fresh.keep && fresh.labels.length) {
                current = fresh.labels;
                currentIntensity = fresh.intensity;
            } else if (fresh && fresh.keep) {
                keeps += 1;
                if (fresh.intensity) currentIntensity = fresh.intensity;
            }
            lines.push(JSON.stringify({
                id: rec.id,
                session: rec.session,
                ts: rec.ts,
                prompt: rec.prompt,
                response: rec.response,
                labels: current,
                intensity: currentIntensity,
                ctx_labels: rec.labels || [],
                keep: fresh ? fresh.keep : null
            }));
        });
    });
    fs.writeFileSync(OUT, `${lines.join('\n')}\n`);
    console.log(`\n[汇总] 判为延续 ${keeps}/${tasks.length}（${((keeps / tasks.length) * 100).toFixed(1)}%）`);
    console.log(`[落盘] ${OUT}`);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

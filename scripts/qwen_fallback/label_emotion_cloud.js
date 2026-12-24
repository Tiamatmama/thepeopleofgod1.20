'use strict';

/**
 * 给兜底模型的训练样本重新打情绪标（云端模型批量标注）
 *
 * 背景：build_fallback_sft.py 用的关键词规则把 96.6% 的样本打成 calm，几乎没信息量。
 * 这里改由云端通道（走项目自己的 UnifiedAPI，复用全局 API 配置与缓存逻辑）批量重标，
 * 输出仍是 7 维多标签，字段位置不变，只把 emotion / labels / intensity 覆盖掉。
 *
 * 用法：
 *   node scripts/qwen_fallback/label_emotion_cloud.js --limit 60        # 先小批试跑
 *   node scripts/qwen_fallback/label_emotion_cloud.js                   # 全量（可断点续跑）
 *
 * 断点续跑：每批结果写进 data/datasets/.emotion-label-cache.json，重跑自动跳过已标注样本；
 * 中途 Ctrl+C 不会丢已有结果，也不会重复花钱。
 */

const fs = require('fs');
const path = require('path');
const { UnifiedAPI } = require('../../src/core/api');

const ROOT = path.join(__dirname, '..', '..');
const DATA_DIR = path.join(ROOT, 'data', 'datasets');
const DEFAULT_IN = path.join(DATA_DIR, 'qwen06b-fallback-sft.jsonl');
const DEFAULT_OUT = path.join(DATA_DIR, 'qwen06b-fallback-labeled.jsonl');
const CACHE_PATH = path.join(DATA_DIR, '.emotion-label-cache.json');

const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];

const SYSTEM_PROMPT = [
    '你是情绪标注器。我会给你若干条中文短句（角色扮演场景里的日常对话），',
    '请判断每一条**句子本身表达的情绪**。',
    '',
    '可选类别只有这 7 个，必须用英文标识：',
    'happy 开心 / sad 难过 / shy 害羞 / anxious 不安 / jealous 吃醋 / dependent 依恋 / calm 平静',
    '',
    '规则：',
    '1. 可以多选（例如同时害羞+开心），但不要超过 2 个；',
    '2. calm 只能单独出现：一旦标了其它情绪，就不要再加 calm；',
    '3. 确实没有明显情绪时只标 calm，不要硬凑；',
    '4. intensity 给 0~1 的小数，表示情绪强度；',
    '5. 只输出 JSON 数组，不要任何解释、不要代码块围栏。',
    '',
    '输出格式示例：',
    '[{"i":1,"labels":["shy","happy"],"intensity":0.6},{"i":2,"labels":["calm"],"intensity":0.2}]'
].join('\n');

function parseArgs(argv) {
    const args = { in: DEFAULT_IN, out: DEFAULT_OUT, batch: 15, limit: 0 };
    for (let i = 0; i < argv.length; i++) {
        const key = argv[i];
        const next = argv[i + 1];
        if (key === '--in' && next) { args.in = path.resolve(next); i++; }
        else if (key === '--out' && next) { args.out = path.resolve(next); i++; }
        else if (key === '--batch' && next) { args.batch = Math.max(1, Math.min(30, parseInt(next, 10) || 15)); i++; }
        else if (key === '--limit' && next) { args.limit = Math.max(0, parseInt(next, 10) || 0); i++; }
    }
    return args;
}

function readJsonl(file) {
    return fs.readFileSync(file, 'utf8')
        .split(/\r?\n/)
        .filter(line => line.trim())
        .map(line => JSON.parse(line));
}

function loadCache() {
    try {
        return JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    } catch {
        return {};
    }
}

function saveCache(cache) {
    const tmp = `${CACHE_PATH}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cache));
    fs.renameSync(tmp, CACHE_PATH);
}

// 模型输出经常被截断在数组中间（(20 条一批时尤其明显），不能要求整段是合法数组。
// 这里逐个对象回收：只要 {"i":..,"labels":[...],"intensity":..} 完整就收下，
// 截断的半截对象直接丢弃，由上层折半重试补标。
function extractObjects(text) {
    const raw = String(text || '');
    const found = [];
    const pattern = /\{[^{}]*\}/g;
    let match;
    while ((match = pattern.exec(raw)) !== null) {
        try {
            const obj = JSON.parse(match[0]);
            if (obj && obj.i !== undefined && obj.labels) found.push(obj);
        } catch {
            // 单个对象坏掉不影响其它对象
        }
    }
    return found;
}

function toVector(labels) {
    const vector = new Array(EMOTIONS.length).fill(0);
    const clean = [];
    for (const label of Array.isArray(labels) ? labels : []) {
        const name = String(label).trim().toLowerCase();
        if (!EMOTIONS.includes(name)) continue;   // 只收白名单，其余丢弃
        if (clean.includes(name)) continue;
        clean.push(name);
        vector[EMOTIONS.indexOf(name)] = 1;
    }
    if (clean.length === 0) {
        clean.push('calm');
        vector[EMOTIONS.indexOf('calm')] = 1;
    }
    return { vector, labels: clean };
}

async function labelBatch(api, items) {
    const lines = items.map((item, index) => `${index + 1}. ${item.response}`).join('\n');
    const result = await api.callAPI(
        [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: `共 ${items.length} 条：\n${lines}` }
        ],
        null,
        { temperature: 0, maxTokens: 1500 }
    );
    const content = result && result.choices && result.choices[0]
        && result.choices[0].message && result.choices[0].message.content;
    const parsed = extractObjects(content);
    if (parsed.length === 0) {
        const snippet = String(content || '').replace(/\s+/g, ' ').slice(0, 200);
        throw new Error(`一个对象都没解析出来；原文长度 ${String(content || '').length}：${snippet}`);
    }

    const byIndex = new Map();
    for (const entry of parsed) {
        const idx = parseInt(entry && entry.i, 10);
        if (!Number.isFinite(idx) || idx < 1 || idx > items.length) continue;
        const { vector, labels } = toVector(entry.labels);
        const intensity = Math.min(1, Math.max(0, Number(entry.intensity) || 0.3));
        byIndex.set(idx, { emotion: vector, labels, intensity: Number(intensity.toFixed(2)) });
    }
    return byIndex;
}

// 一批里没标到的（截断/漏项/整批失败）折半重试，最深 3 层，最后才回落到规则标签
async function labelWithRetry(api, items, cache, depth = 0) {
    try {
        const labeled = await labelBatch(api, items);
        const missing = [];
        items.forEach((item, index) => {
            const hit = labeled.get(index + 1);
            if (hit) {
                cache[item.id] = hit;
            } else {
                missing.push(item);
            }
        });
        if (missing.length && depth < 3) {
            return await labelWithRetry(api, missing, cache, depth + 1);
        }
        for (const item of missing) {
            cache[item.id] = { emotion: item.emotion, labels: item.labels, intensity: item.intensity, fallback: true };
        }
        return { ok: items.length - missing.length, failed: missing.length };
    } catch (error) {
        if (items.length > 1 && depth < 3) {
            const half = Math.ceil(items.length / 2);
            const left = await labelWithRetry(api, items.slice(0, half), cache, depth + 1);
            const right = await labelWithRetry(api, items.slice(half), cache, depth + 1);
            return { ok: left.ok + right.ok, failed: left.failed + right.failed };
        }
        for (const item of items) {
            cache[item.id] = { emotion: item.emotion, labels: item.labels, intensity: item.intensity, fallback: true };
        }
        console.warn(`[放弃] ${items.length} 条回落规则标签：${error.message}`);
        return { ok: 0, failed: items.length };
    }
}


async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(args.in)) {
        console.error(`[错误] 输入不存在: ${args.in}`);
        process.exit(1);
    }

    const records = readJsonl(args.in);
    const cache = loadCache();
    const pending = records.filter(rec => !cache[rec.id]);
    const target = args.limit > 0 ? pending.slice(0, args.limit) : pending;

    console.log(`[输入] ${args.in}`);
    console.log(`[样本] 共 ${records.length} 条，已标注 ${records.length - pending.length} 条，本轮待标 ${target.length} 条`);

    const api = new UnifiedAPI();
    let done = 0;
    let failed = 0;

    for (let offset = 0; offset < target.length; offset += args.batch) {
        const items = target.slice(offset, offset + args.batch);
        const result = await labelWithRetry(api, items, cache);
        done += result.ok;
        failed += result.failed;
        saveCache(cache);
        const percent = target.length ? Math.round(((offset + items.length) / target.length) * 100) : 100;
        console.log(`[进度] ${offset + items.length}/${target.length} (${percent}%) 成功 ${done} / 失败 ${failed}`);
    }

    const output = records.map(rec => {
        const hit = cache[rec.id];
        if (!hit) return rec;
        return {
            ...rec,
            emotion: hit.emotion,
            labels: hit.labels,
            intensity: hit.intensity,
            label_source: hit.fallback ? 'rule' : 'cloud'
        };
    });

    const tmp = `${args.out}.tmp`;
    fs.writeFileSync(tmp, output.map(rec => JSON.stringify(rec)).join('\n') + '\n');
    fs.renameSync(tmp, args.out);

    const labeled = output.filter(rec => rec.label_source === 'cloud').length;
    const dist = {};
    for (const rec of output) {
        for (const label of rec.labels || []) dist[label] = (dist[label] || 0) + 1;
    }
    console.log(`[写出] ${args.out}`);
    console.log(`[标注] 云端 ${labeled} 条 / 规则 ${output.length - labeled} 条`);
    console.log(`[分布] ${JSON.stringify(dist)}`);
    console.log(`[缓存] ${CACHE_PATH}`);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

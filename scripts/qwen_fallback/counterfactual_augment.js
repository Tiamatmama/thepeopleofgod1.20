'use strict';

/**
 * 反事实情绪增强：同一段对话，让云端按不同情绪各生成一版回复。
 *
 * 为什么需要这个：前面的验证已经确认，人工标注的数据在「表达层」不可分——
 * 同一标签下的回复彼此几乎无共性（类内相似度 0.0027 vs 类间 0.0020），
 * 词袋预测只有 15%，比多数类基线还低。换句话说，数据里根本没有
 * 「情绪不同，说法不同」的对照关系，模型学不到情绪表达。
 *
 * 这里用云端大模型补这一课：固定情境，只换情绪，产出成对的对照样本。
 * 情绪标签放在输入（条件化），回复在输出，与 localLLM.buildPrompt 的格式一致。
 *
 * 用法：
 *   node scripts/qwen_fallback/counterfactual_augment.js --limit 10    # 试跑
 *   node scripts/qwen_fallback/counterfactual_augment.js --limit 100   # 正式
 * 产物：data/datasets/counterfactual.jsonl
 * 缓存：data/datasets/.counterfactual-cache.json（断点续跑）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { UnifiedAPI } = require('../../src/core/api');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-packed.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'counterfactual.jsonl');
const CACHE = path.join(ROOT, 'data', 'datasets', '.counterfactual-cache.json');

// 6 种非平静情绪：平静太中性，作为对照时区分度最低，先不打
const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent'];
const CN = {
    happy: '开心', sad: '难过', shy: '害羞',
    anxious: '焦虑', jealous: '吃醋', dependent: '依赖'
};
// 每种情绪给「特点」而不是「例句」：试跑时给例句会被直接抄，
// 三条不同情境的 sad 全成了「算了，不想说了」，等于教模型背模板
const EMOTION_HINTS = {
    happy: '轻快、带点得意，句子短，语气上扬',
    sad: '失落、话变短，带停顿或半句咽回去',
    shy: '嘴硬别扭、口是心非，用否认的口气',
    anxious: '急、追问、不放心，句子碎',
    jealous: '吃味、发酸，刺对方一下',
    dependent: '黏人、求陪伴，带着挽留'
};
const CONCURRENCY = 5;
const TEMPERATURE = 0.9;

const SYSTEM = [
    '你在扮演一个嘴硬、话短、有脾气的角色。',
    '用户给你一段对话，你只输出这个角色接下来说的一句话。',
    '要求：15 字以内，口语，不要解释，不要加引号，不要描写动作。'
].join('');

// 情境只保留最近 2 轮，避免云端被长上下文带跑
function situationOf(prompt) {
    const lines = String(prompt || '').split('\n')
        .filter((l) => !l.startsWith('请用简短自然的中文') && !l.startsWith('当前情绪：'));
    const body = lines.filter((l) => l.trim());
    const tail = body.slice(-5);
    if (tail.length && tail[tail.length - 1].trim() === '你：') tail.pop();
    return tail.join('\n');
}

function userPrompt(situation, emotion, intensity) {
    return [
        '情境（最近对话）：',
        situation,
        '',
        `最后一条用户消息之后，轮到你说话。你现在的心情是「${CN[emotion]}」（强度 ${intensity.toFixed(1)}）。`,
        `这种心情的特点：${EMOTION_HINTS[emotion]}。`,
        '不要用「知道了」「行」「好」这类中性回复敷衍，情绪必须听得出来。',
        '只回应最后一条用户消息，不要回答更早的话题。只输出回复正文。'
    ].join('\n');
}

// 情境质量过滤：空消息、纯英文/代码、长技术说明都不适合做情绪对照——
// 试跑里就有「curiosity 工具说明」被拿来当情境，六种情绪全成了「知道了，我去试」
const TECH_MARKS = /[A-Za-z_]{6,}|https?:\/\/|\{|\}|=>/;
function usableSituation(situation) {
    const lines = String(situation || '').split('\n').filter((l) => l.trim());
    const lastUser = [...lines].reverse().find((l) => l.startsWith('用户：'));
    if (!lastUser) return false;
    const text = lastUser.slice(3).trim();
    if (text.length < 6) return false;                       // 空消息 / 太短
    const cn = (text.match(/[\u4e00-\u9fff]/g) || []).length;
    if (cn / text.length < 0.5) return false;                // 中文占比过低
    if (TECH_MARKS.test(text)) return false;                  // 技术/代码说明
    return true;
}

function loadCache() {
    try {
        return JSON.parse(fs.readFileSync(CACHE, 'utf8'));
    } catch {
        return {};
    }
}

function saveCache(cache) {
    fs.writeFileSync(CACHE, JSON.stringify(cache));
}

function parseArgs(argv) {
    const args = { limit: 10 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--limit' && argv[i + 1]) args.limit = Math.max(1, parseInt(argv[++i], 10) || 10);
    }
    return args;
}

// 抽样本：按会话取最后一条（上下文最完整），再跨会话分散
function pick(limit) {
    const bySession = new Map();
    for (const line of fs.readFileSync(IN, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (!rec.prompt || !rec.response) continue;
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(rec);
    }
    const picks = [];
    bySession.forEach((items) => {
        items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        // 从最近往前找第一条「情境合格」的样本：空消息、技术说明都跳过
        for (let i = items.length - 1; i >= 0; i--) {
            const situation = situationOf(items[i].prompt);
            if (usableSituation(situation)) {
                picks.push(items[i]);
                break;
            }
        }
    });
    return picks.slice(0, limit);
}

async function generate(api, situation, emotion, intensity, cache, key) {
    if (cache[key] && cache[key].response) return cache[key];
    const result = await api.callAPI(
        [
            { role: 'system', content: SYSTEM },
            { role: 'user', content: userPrompt(situation, emotion, intensity) }
        ],
        null,
        { callSite: 'counterfactual', temperature: TEMPERATURE, maxTokens: 60, thinking: 'disabled' }
    );
    const choice = result && result.choices && result.choices[0];
    let text = (choice && choice.message && choice.message.content || '').trim();
    // 清掉模型偶尔带上的引号、前缀与动作描写
    text = text.replace(/^["“「]|["”」]$/g, '').replace(/^(你|我)：/, '').trim();
    if (!text) return null;
    const out = { response: text };
    cache[key] = out;
    return out;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const api = new UnifiedAPI();
    const cache = loadCache();
    const rows = [];

    const samples = pick(args.limit);
    const tasks = [];
    samples.forEach((rec) => {
        const situation = situationOf(rec.prompt);
        if (!situation) return;
        EMOTIONS.forEach((emotion, idx) => {
            // 强度在 0.5~0.8 之间错开，让「同一情绪不同强度」也有对照
            const intensity = 0.5 + (idx % 4) * 0.1;
            tasks.push({ rec, situation, emotion, intensity });
        });
    });
    console.log(`[样本] ${samples.length} 个情境 × ${EMOTIONS.length} 种情绪 = ${tasks.length} 次生成`);

    let done = 0;
    let failed = 0;
    const queue = [...tasks];
    const workers = Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        while (queue.length) {
            const task = queue.shift();
            const key = crypto.createHash('sha1')
                .update(`v3|${task.situation}\x00${task.emotion}\x00${task.intensity}`)
                .digest('hex').slice(0, 16);
            try {
                const out = await generate(api, task.situation, task.emotion, task.intensity, cache, key);
                if (out && out.response) {
                    rows.push({
                        id: key,
                        session: task.rec.session,
                        situation: task.situation,
                        labels: [task.emotion],
                        intensity: Number(task.intensity.toFixed(1)),
                        response: out.response,
                        source: 'counterfactual'
                    });
                } else {
                    failed += 1;
                }
            } catch (error) {
                failed += 1;
                console.warn(`[失败] ${task.emotion} ${error.message}`);
            }
            done += 1;
            if (done % 10 === 0 || done === tasks.length) {
                console.log(`[进度] ${done}/${tasks.length}，成功 ${rows.length}，失败 ${failed}`);
            }
            saveCache(cache);
        }
    });
    await Promise.all(workers);

    rows.sort((a, b) => (a.session || '').localeCompare(b.session || '') || a.labels[0].localeCompare(b.labels[0]));

    // 质量检查：同一情境下不同情绪的回复必须真的不同，否则说明模型没在服从情绪
    const bySituation = new Map();
    rows.forEach((r) => {
        if (!bySituation.has(r.situation)) bySituation.set(r.situation, []);
        bySituation.get(r.situation).push(r);
    });
    let pairs = 0;
    let identical = 0;
    bySituation.forEach((items) => {
        for (let i = 0; i < items.length; i++) {
            for (let j = i + 1; j < items.length; j++) {
                pairs += 1;
                if (items[i].response === items[j].response) identical += 1;
            }
        }
    });

    fs.writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const stats = {
        situations: bySituation.size,
        samples: rows.length,
        failed,
        identical_pairs: identical,
        identical_rate: pairs ? Number((identical / pairs).toFixed(3)) : 0,
        by_label: rows.reduce((acc, r) => {
            acc[r.labels[0]] = (acc[r.labels[0]] || 0) + 1;
            return acc;
        }, {}),
        avg_chars: Number((rows.reduce((s, r) => s + r.response.length, 0) / Math.max(1, rows.length)).toFixed(1))
    };
    console.log('[统计] ' + JSON.stringify(stats, null, 0));
    console.log('[落盘] ' + OUT);
}

main().catch((error) => {
    console.error('[失败]', error.message);
    process.exit(1);
});

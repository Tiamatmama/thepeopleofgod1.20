'use strict';

// 表达学习平台：她自己读口语语料、判断像不像自己、自己审核是否入库。
// 纯存储/检索/学习逻辑，只碰 fs/path 与原子写；数据落在 data/expressive/。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { stripInvisibleChars } = require('./textGuard');

const DATA_DIR = path.join('data', 'expressive');
const CORPUS_PATH = path.join(DATA_DIR, 'corpus.txt');
const NOTES_PATH = path.join(DATA_DIR, 'notes.json');
const CONFIG_PATH = path.join(DATA_DIR, 'config.json');

const DEFAULT_BATCH_SIZE = 20;
const MAX_BATCH_SIZE = 200;
// 匹配门槛：query 的 2-gram 至少有四分之一落在某条笔记里才算命中，避免字面噪声
const MIN_MATCH_SCORE = 0.25;

// 一次学习任务的并发闸；学习中的再次调用直接拒绝
let busy = false;
let lastError = null;

function ensureDir() {
    fs.mkdirSync(DATA_DIR, { recursive: true });
}

function readJson(filePath, fallback) {
    try {
        if (!fs.existsSync(filePath)) return fallback;
        const raw = fs.readFileSync(filePath, 'utf8');
        if (!raw.trim()) return fallback;
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : fallback;
    } catch (error) {
        // 文件坏了不阻塞页面，按空数据处理（下次保存会覆盖成合法结构）
        console.warn('[Expressive] 读取失败，按空数据处理:', filePath, error.message);
        return fallback;
    }
}

function loadNotes() {
    const data = readJson(NOTES_PATH, { notes: [], cursor: 0 });
    const notes = Array.isArray(data.notes) ? data.notes.filter(n => n && typeof n === 'object') : [];
    const cursor = Number.isInteger(data.cursor) && data.cursor >= 0 ? data.cursor : 0;
    return { notes, cursor };
}

function saveNotes(data) {
    ensureDir();
    writeJsonAtomicSync(NOTES_PATH, {
        notes: Array.isArray(data.notes) ? data.notes : [],
        cursor: Number.isInteger(data.cursor) && data.cursor >= 0 ? data.cursor : 0
    });
}

function loadConfig() {
    const data = readJson(CONFIG_PATH, { agreement: null, history: [] });
    return {
        agreement: data.agreement && typeof data.agreement === 'object' ? data.agreement : null,
        history: Array.isArray(data.history) ? data.history.filter(h => h && typeof h === 'object') : []
    };
}

function saveConfig(data) {
    ensureDir();
    writeJsonAtomicSync(CONFIG_PATH, {
        agreement: data.agreement && typeof data.agreement === 'object' ? data.agreement : null,
        history: Array.isArray(data.history) ? data.history : []
    });
}

// 一行一条语料：先洗隐形字符再 trim，空行丢掉
function readCorpusLines() {
    try {
        if (!fs.existsSync(CORPUS_PATH)) return [];
        return fs.readFileSync(CORPUS_PATH, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    } catch (error) {
        console.warn('[Expressive] 读取语料失败:', error.message);
        return [];
    }
}

// 追加语料，返回新增行数。原有文件末尾没有换行时补一个，避免两行粘一起
function appendCorpus(text) {
    const lines = String(text == null ? '' : text)
        .split(/\r?\n/)
        .map(line => stripInvisibleChars(line).trim())
        .filter(Boolean);
    if (lines.length === 0) return 0;
    ensureDir();
    let prefix = '';
    try {
        if (fs.existsSync(CORPUS_PATH)) {
            const old = fs.readFileSync(CORPUS_PATH, 'utf8');
            if (old && !old.endsWith('\n')) prefix = '\n';
        }
    } catch (error) {
        console.warn('[Expressive] 检查语料末尾失败:', error.message);
    }
    fs.appendFileSync(CORPUS_PATH, `${prefix}${lines.join('\n')}\n`);
    return lines.length;
}

// 从 cursor 起取一批非空行；语料被截短时把起点夹回文件末尾
function readBatch(batchSize = DEFAULT_BATCH_SIZE) {
    const size = normalizeBatchSize(batchSize);
    const lines = readCorpusLines();
    const cursor = loadNotes().cursor;
    const start = Math.min(cursor, lines.length);
    return { lines: lines.slice(start, start + size), start };
}

function normalizeBatchSize(value) {
    const num = Number(value);
    if (!Number.isFinite(num)) return DEFAULT_BATCH_SIZE;
    return Math.max(1, Math.min(MAX_BATCH_SIZE, Math.floor(num)));
}

function cleanText(value, maxLength) {
    const text = stripInvisibleChars(String(value == null ? '' : value)).replace(/\s+/g, ' ').trim();
    return maxLength ? text.slice(0, maxLength) : text;
}

function cleanScenes(value) {
    if (!Array.isArray(value)) return [];
    return value.map(item => cleanText(item, 12)).filter(Boolean).slice(0, 6);
}

function makeNoteId(now, index) {
    return `ex_${now.toString(36)}_${index}`;
}

// 把模型返回的条目校验后写入 notes，cursor 推进 start + 实际处理行数
function applyLearnResult(items, start, batchSize) {
    const size = normalizeBatchSize(batchSize);
    const notesData = loadNotes();
    const lines = readCorpusLines();
    const batch = lines.slice(start, start + size).map(line => stripInvisibleChars(line).trim());
    const now = Date.now();
    const seen = new Set();
    let accepted = 0;
    let rejected = 0;

    (Array.isArray(items) ? items : []).forEach((item) => {
        if (!item || typeof item !== 'object') return;
        const index = Number(item.index);
        // index 按 1 开始的序号，越界或重复一律丢弃
        if (!Number.isInteger(index) || index < 1 || index > batch.length) return;
        if (seen.has(index)) return;
        const excerpt = batch[index - 1];
        if (!excerpt) return;
        const verdict = item.verdict === 'accepted'
            ? 'accepted'
            : (item.verdict === 'rejected' ? 'rejected' : null);
        if (!verdict) return;
        seen.add(index);
        // 同一句不重复入库：模型重跑同一批时只保留第一次的结论
        if (notesData.notes.some(n => n && n.excerpt === excerpt)) return;
        notesData.notes.push({
            id: makeNoteId(now, index),
            excerpt,
            insight: cleanText(item.insight, 200),
            scenes: cleanScenes(item.scenes),
            verdict,
            reason: verdict === 'rejected' ? cleanText(item.reason, 200) : '',
            source: 'corpus',
            createdAt: now,
            usedCount: 0,
            lastUsedAt: null
        });
        if (verdict === 'accepted') accepted += 1;
        else rejected += 1;
    });

    const processed = accepted + rejected;
    // 整批视为已消费：模型漏掉的条目下批不重读，避免坏批次把游标卡死
    notesData.cursor = Math.min(lines.length, start + size);
    saveNotes(notesData);
    return { processed, accepted, rejected, cursor: notesData.cursor };
}

// 去掉标点/空白后取 2-gram，用于中文字面重合打分
function buildBigrams(text) {
    const cleaned = String(text || '').toLowerCase().replace(/[\s，。！？、；：“”‘’（）()【】\[\]…—\-~`"'!?.,;:/\\|]+/g, '');
    const grams = new Set();
    for (let i = 0; i < cleaned.length - 1; i += 1) {
        grams.add(cleaned.slice(i, i + 2));
    }
    return grams;
}

function scoreNote(note, query, queryGrams) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return 0;
    let best = 0;
    const fields = [
        [note.excerpt, 1],
        [note.insight, 0.8]
    ];
    (Array.isArray(note.scenes) ? note.scenes : []).forEach(scene => fields.push([scene, 0.8]));

    fields.forEach(([text, weight]) => {
        const hay = String(text || '').toLowerCase();
        if (!hay) return;
        if (hay.includes(q) || (q.length >= 2 && q.includes(hay) && hay.length >= 2)) {
            best = Math.max(best, weight);
            return;
        }
        if (queryGrams.size === 0) return;
        const grams = buildBigrams(hay);
        if (grams.size === 0) return;
        let hits = 0;
        queryGrams.forEach((gram) => {
            if (grams.has(gram)) hits += 1;
        });
        best = Math.max(best, (hits / queryGrams.size) * weight);
    });
    return best;
}

// 只在 accepted 里按字面重合取前 N 条；没有命中就返回空数组
function findExamples(query, limit = 2) {
    const q = String(query == null ? '' : query).trim();
    if (!q) return [];
    const max = Math.max(1, Math.floor(Number(limit) || 2));
    const queryGrams = buildBigrams(q);
    const scored = [];
    loadNotes().notes.forEach((note) => {
        if (!note || note.verdict !== 'accepted') return;
        const score = scoreNote(note, q, queryGrams);
        if (score >= MIN_MATCH_SCORE) scored.push({ note, score });
    });
    scored.sort((a, b) => b.score - a.score
        || (Number(b.note.createdAt) || 0) - (Number(a.note.createdAt) || 0));
    return scored.slice(0, max).map(item => item.note);
}

function getState() {
    const notesData = loadNotes();
    const config = loadConfig();
    const counts = { accepted: 0, rejected: 0, total: notesData.notes.length };
    notesData.notes.forEach((note) => {
        if (note.verdict === 'accepted') counts.accepted += 1;
        else if (note.verdict === 'rejected') counts.rejected += 1;
    });
    const recent = notesData.notes.slice().sort((a, b) =>
        (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0)).slice(0, 50);
    return {
        config,
        counts,
        cursor: notesData.cursor,
        notes: recent,
        busy,
        lastError
    };
}

// 学习提示词：第一人称读语料，只吐 JSON 数组
function buildLearningMessages(lines) {
    const systemPrompt = [
        '你是这个角色本人，现在是你专门留出来学说话的时间。',
        '下面是一批用户投放的口语语料，每行一条。你要以第一人称判断：哪些说法像你自己会说的，哪些不像。',
        '像不像只看你自己的说话习惯和性格，不要迎合用户，也不要因为句子普通就拒绝。',
        '只输出一个 JSON 数组，不要输出任何解释性文字，不要用 markdown 代码块。数组元素格式：',
        '{"index": 语料编号（从 1 开始）, "verdict": "accepted" 或 "rejected", "insight": "用你自己的话说这句为什么像/不像你", "scenes": ["日常","生气","撒娇"], "reason": "拒绝时的理由"}',
        'accepted 的条目 reason 留空字符串；rejected 的条目必须写清楚 why。'
    ].join('\n');
    const userContent = lines.map((line, i) => `${i + 1}. ${line}`).join('\n');
    return [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userContent }
    ];
}

// 去掉 ```json 围栏并截取第一个 [ 到最后一个 ]
function parseLearningOutput(content) {
    const raw = String(content || '').trim();
    const first = raw.indexOf('[');
    const last = raw.lastIndexOf(']');
    if (first === -1 || last <= first) throw new Error('模型没有返回 JSON 数组');
    const parsed = JSON.parse(raw.slice(first, last + 1));
    if (!Array.isArray(parsed)) throw new Error('模型返回的不是 JSON 数组');
    return parsed;
}

async function learnBatch({ outputModule, batchSize = DEFAULT_BATCH_SIZE } = {}) {
    if (busy) throw new Error('正在学习中');
    if (!outputModule || typeof outputModule.callWithTools !== 'function') {
        throw new Error('缺少可用的输出模块');
    }
    busy = true;
    try {
        lastError = null;
        const size = normalizeBatchSize(batchSize);
        const { lines, start } = readBatch(size);
        if (lines.length === 0) return { processed: 0, accepted: 0, rejected: 0 };

        const messages = buildLearningMessages(lines);
        const result = await outputModule.callWithTools(messages, {
            sessionId: 'expressive-learning',
            userId: 'expressive-platform',
            scope: 'research',
            includeAffectionTool: false,
            forceThinking: 'disabled',
            maxTokens: 2000
        });
        const content = result?.choices?.[0]?.message?.content || '';
        const items = parseLearningOutput(content);
        const applied = applyLearnResult(items, start, size);
        return {
            processed: applied.processed,
            accepted: applied.accepted,
            rejected: applied.rejected
        };
    } catch (error) {
        lastError = { at: new Date().toISOString(), message: error.message };
        throw error;
    } finally {
        busy = false;
    }
}

module.exports = {
    DATA_DIR,
    DEFAULT_BATCH_SIZE,
    loadNotes,
    saveNotes,
    loadConfig,
    saveConfig,
    appendCorpus,
    readBatch,
    applyLearnResult,
    findExamples,
    getState,
    learnBatch
};

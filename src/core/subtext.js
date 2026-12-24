'use strict';

// 潜台词残留层（subtext）：每轮她真说出口之后，旁路再问一句
// 「刚才咽回去、没对他说出口的半句是什么」，存成一点余温。
// 下一轮回复与主动开口时只带一句，影响语气与停顿，不让她照念、不让她突然坦白。
//
// 设计口径：
// - 旁路异步、失败静默：绝不拖慢或打断主回复；
// - 落盘 data/subtext/<安全会话键>.json，按 userId 分桶；
// - 坏档先改名 .corrupt-<ts> 再重建；写盘失败回滚内存；
// - 句子上限、条数上限、时间衰减（TTL 6 小时）都先钳制，limit=0 合法；
// - 会话键先归一/哈希再拼路径，用户输入不直接拼路径。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

const DEFAULT_DIR = path.join(__dirname, '../../data/subtext');
const TTL_MS = 6 * 60 * 60 * 1000;
const MAX_ITEMS = 8;
const MAX_USERS = 30;
const MAX_LINE = 40;
const MAX_INPUT = 300;
const MAX_REPLY = 400;
const MAX_PERSONA = 600;
const MIN_HEAT = 0.35;
const MIN_PROMPT_SCORE = 0.25;
const PROMPT_LIMIT = 1;

function clampText(value, max) {
    if (value === null || value === undefined) return '';
    const text = String(value).replace(/\s+/g, ' ').trim();
    return Array.from(text).slice(0, max).join('');
}

// 会话键只允许安全字符，其余一律哈希，避免把外部输入直接拼进路径。
function safeSessionKey(sessionId) {
    const raw = String(sessionId == null ? '' : sessionId).trim();
    if (/^[A-Za-z0-9_-]{1,64}$/.test(raw)) return raw;
    return `h_${crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16)}`;
}

function normalizeLine(value) {
    let text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
    text = text.replace(/^[\s"'“”‘’「」『』]+/, '').replace(/[\s"'“”‘’「」『』]+$/, '');
    return clampText(text, MAX_LINE);
}

function lineKey(text) {
    return normalizeLine(text)
        .replace(/[\s。．.、，,；;：:！!？?…~～]+/g, '')
        .toLowerCase();
}

function effectiveScore(item, now) {
    if (!item) return 0;
    const heat = Number(item.heat);
    const at = Number(item.at);
    if (!Number.isFinite(heat) || !Number.isFinite(at)) return 0;
    const age = Number(now) - at;
    if (!Number.isFinite(age) || age < 0) return Math.max(0, Math.min(1, heat));
    if (age >= TTL_MS) return 0;
    return Math.max(0, Math.min(1, heat)) * (1 - age / TTL_MS);
}

// 让模型只做一件小事：写一句没出口的话 + 强度。输出要求单行 JSON。
function buildPrompt({ inputText, replyText, characterPrompt = '' }) {
    const persona = clampText(characterPrompt, MAX_PERSONA);
    const lines = [
        '你是下面这个角色本人，用她的口吻想事情。',
        persona ? `角色设定（节选）：\n${persona}` : '角色设定：按你刚才那句回复的语气来判断。',
        '',
        '刚才这一轮——',
        `他：${clampText(inputText, MAX_INPUT)}`,
        `你说：${clampText(replyText, MAX_REPLY)}`,
        '',
        '现在只写一句你「咽回去、没对他说出口」的话：',
        '- 第一人称、口语，20 字以内，必须和这一轮有关；',
        '- 不能复述你已经说出口的内容，不要解释，不要加引号；',
        '- 如果这轮你确实没什么藏着掖着的，line 就留空；',
        '- heat 给 0~1，表示这句话憋在心里的程度（顺口接话给低分，真憋着给高分）。',
        '只输出一行 JSON，不要代码块：{"line":"","heat":0}'
    ];
    return lines.join('\n');
}

function parseSubtext(raw) {
    const source = String(raw == null ? '' : raw).replace(/```(?:json)?/gi, '').trim();
    if (!source) return null;
    const start = source.indexOf('{');
    const end = source.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    let data;
    try {
        data = JSON.parse(source.slice(start, end + 1));
    } catch {
        return null;
    }
    if (!data || typeof data !== 'object') return null;
    const line = normalizeLine(data.line);
    const rawHeat = Number(data.heat);
    const heat = Number.isFinite(rawHeat) ? Math.max(0, Math.min(1, rawHeat)) : 0;
    return { line, heat };
}

class SubtextStore {
    constructor(options = {}) {
        this.dir = options.dir || DEFAULT_DIR;
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        const env = options.enabled !== undefined ? options.enabled : process.env.SUBTEXT_ENABLED;
        this.enabled = String(env == null ? 'true' : env).trim().toLowerCase() !== 'false';
        this.cache = new Map();
        this.inflight = new Set();
    }

    fileOf(sessionId) {
        return path.join(this.dir, `${safeSessionKey(sessionId)}.json`);
    }

    emptyData() {
        return { version: 1, users: {} };
    }

    normalizeItem(item) {
        if (!item || typeof item !== 'object') return null;
        const text = normalizeLine(item.text);
        if (!text) return null;
        const at = Number(item.at);
        if (!Number.isFinite(at) || at <= 0) return null;
        const rawHeat = Number(item.heat);
        const heat = Number.isFinite(rawHeat) ? Math.max(0, Math.min(1, rawHeat)) : 0;
        if (heat <= 0) return null;
        return {
            id: typeof item.id === 'string' && item.id ? item.id : `st_${Math.floor(at).toString(36)}`,
            text,
            heat,
            at
        };
    }

    // 坏档先隔离再重建：一条坏 JSON 不能让整个会话的余味层失效。
    load(sessionId) {
        const key = safeSessionKey(sessionId);
        if (this.cache.has(key)) return this.cache.get(key);
        let data = this.emptyData();
        const file = this.fileOf(sessionId);
        try {
            if (fs.existsSync(file)) {
                const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
                if (parsed && typeof parsed === 'object'
                    && parsed.users && typeof parsed.users === 'object' && !Array.isArray(parsed.users)) {
                    const now = this.now();
                    for (const [uid, entry] of Object.entries(parsed.users)) {
                        if (!uid || !entry || !Array.isArray(entry.items)) continue;
                        const items = entry.items
                            .map((item) => this.normalizeItem(item))
                            .filter((item) => item && effectiveScore(item, now) > 0);
                        items.sort((a, b) => a.at - b.at);
                        if (items.length) data.users[uid] = { items: items.slice(-MAX_ITEMS) };
                    }
                }
            }
        } catch {
            const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
            const backup = `${file}.corrupt-${stamp}`;
            try {
                fs.renameSync(file, backup);
                console.warn(`[潜台词] 坏档已隔离：${path.basename(backup)}`);
            } catch (error) {
                console.warn('[潜台词] 坏档隔离失败:', error.message);
            }
            data = this.emptyData();
        }
        this.cache.set(key, data);
        return data;
    }

    latestAt(entry) {
        if (!entry || !Array.isArray(entry.items) || !entry.items.length) return 0;
        return entry.items.reduce((max, item) => Math.max(max, Number(item.at) || 0), 0);
    }

    pruneUsers(data) {
        const uids = Object.keys(data.users);
        if (uids.length <= MAX_USERS) return;
        uids.sort((a, b) => this.latestAt(data.users[a]) - this.latestAt(data.users[b]));
        uids.slice(0, uids.length - MAX_USERS).forEach((uid) => delete data.users[uid]);
    }

    // 写盘失败回滚内存：宁可这一句没存上，也不要内存与磁盘两本账。
    persist(sessionId, data, previousUsers) {
        try {
            fs.mkdirSync(path.dirname(this.fileOf(sessionId)), { recursive: true });
            writeJsonAtomicSync(this.fileOf(sessionId), { version: 1, users: data.users });
            return { ok: true };
        } catch (error) {
            data.users = previousUsers;
            console.warn('[潜台词] 写盘失败，已回滚内存:', error.message);
            return { ok: false, error: error.message };
        }
    }

    remember({ sessionId, userId, text, heat, now }) {
        const data = this.load(sessionId);
        const previousUsers = JSON.parse(JSON.stringify(data.users));
        // 先清掉过期的，再合并/追加；重复句合并为提升热度，不重复占位
        for (const uid of Object.keys(data.users)) {
            const kept = (data.users[uid].items || []).filter((item) => effectiveScore(item, now) > 0);
            if (kept.length) data.users[uid] = { items: kept };
            else delete data.users[uid];
        }
        const entry = data.users[userId] || { items: [] };
        const normalized = normalizeLine(text);
        const key = lineKey(normalized);
        const existing = entry.items.find((item) => lineKey(item.text) === key);
        let item;
        if (existing) {
            existing.heat = Math.min(1, Math.max(existing.heat, heat) + 0.15);
            existing.at = now;
            existing.text = normalized;
            item = existing;
        } else {
            item = {
                id: `st_${Number(now).toString(36)}_${crypto.randomBytes(3).toString('hex')}`,
                text: normalized,
                heat,
                at: now
            };
            entry.items.push(item);
        }
        entry.items.sort((a, b) => a.at - b.at);
        entry.items = entry.items.slice(-MAX_ITEMS);
        data.users[userId] = entry;
        this.pruneUsers(data);
        const saved = this.persist(sessionId, data, previousUsers);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, item: { ...item } };
    }

    // 旁路观察一轮对话：ask 由装配处注入（core 不碰网络）。任何失败都只跳过、记日志。
    async observe(payload = {}, options = {}) {
        if (!this.enabled) return { ok: false, skipped: 'disabled' };
        const sessionId = String(payload.sessionId == null ? '' : payload.sessionId).trim();
        const userId = String(payload.userId == null ? '' : payload.userId).trim();
        const inputText = clampText(payload.inputText, MAX_INPUT);
        const replyText = clampText(payload.replyText, MAX_REPLY);
        if (!sessionId || !userId || !inputText || !replyText) {
            return { ok: false, skipped: 'empty' };
        }
        const ask = options.ask;
        if (typeof ask !== 'function') return { ok: false, skipped: 'no-ask' };
        const flightKey = `${sessionId}|${userId}`;
        if (this.inflight.has(flightKey)) return { ok: false, skipped: 'inflight' };
        this.inflight.add(flightKey);
        try {
            const raw = await ask(buildPrompt({
                inputText,
                replyText,
                characterPrompt: payload.characterPrompt
            }));
            const parsed = parseSubtext(raw);
            if (!parsed || !parsed.line) return { ok: false, skipped: 'empty-line' };
            if (parsed.heat < MIN_HEAT) return { ok: false, skipped: 'low-heat', heat: parsed.heat };
            const now = Number.isFinite(Number(payload.now)) ? Number(payload.now) : this.now();
            return this.remember({ sessionId, userId, text: parsed.line, heat: parsed.heat, now });
        } catch (error) {
            console.warn('[潜台词] 生成失败，本轮跳过:', error.message);
            return { ok: false, error: error.message };
        } finally {
            this.inflight.delete(flightKey);
        }
    }

    // 按余温从高到低列未过期条目（带 score 字段）；limit 钳制，0 合法。
    list(sessionId, userId, limit = 5, now = this.now()) {
        const sid = String(sessionId == null ? '' : sessionId).trim();
        const uid = String(userId == null ? '' : userId).trim();
        if (!sid || !uid) return [];
        const rawLimit = Number(limit);
        const size = Number.isFinite(rawLimit) ? Math.max(0, Math.min(MAX_ITEMS, Math.floor(rawLimit))) : 5;
        if (size === 0) return [];
        const data = this.load(sid);
        const entry = data.users[uid];
        if (!entry) return [];
        return entry.items
            .map((item) => ({ ...item, score: Number(effectiveScore(item, now).toFixed(4)) }))
            .filter((item) => item.score > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, size);
    }

    // 给系统提示词的段落：最多带一句，提醒别照念、别突然坦白。
    promptSection(sessionId, userId, options = {}) {
        const now = Number.isFinite(Number(options.now)) ? Number(options.now) : this.now();
        const items = this.list(sessionId, userId, 5, now)
            .filter((item) => item.score >= MIN_PROMPT_SCORE)
            .slice(0, PROMPT_LIMIT);
        if (!items.length) return '';
        const lines = ['', '【刚才咽回去的半句】'];
        items.forEach((item) => lines.push(`- 「${item.text}」`));
        lines.push('- 这是你上一回没对他说出口的话，别照念、别突然坦白，只让它影响你此刻的语气、停顿和要不要多解释一句。');
        return `${lines.join('\n')}\n`;
    }

    // 给主动开口用：只要那一句正文，没有就空串。
    promptLine(sessionId, userId, options = {}) {
        const now = Number.isFinite(Number(options.now)) ? Number(options.now) : this.now();
        const items = this.list(sessionId, userId, 5, now)
            .filter((item) => item.score >= MIN_PROMPT_SCORE)
            .slice(0, PROMPT_LIMIT);
        return items.length ? items[0].text : '';
    }

    toggle(enabled) {
        this.enabled = enabled === true;
        return this.enabled;
    }

    state() {
        return { enabled: this.enabled, sessions: this.cache.size, inflight: this.inflight.size };
    }
}

// 全进程一份：正式回复写入，下一轮提示词与主动开口读取。
const subtextStore = new SubtextStore();

module.exports = {
    subtextStore,
    SubtextStore,
    buildPrompt,
    parseSubtext,
    normalizeLine,
    lineKey,
    MAX_ITEMS,
    MAX_LINE,
    TTL_MS,
    MIN_HEAT,
    PROMPT_LIMIT
};

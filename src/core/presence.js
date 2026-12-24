'use strict';

// 在场感：让她不只会「回答」。Rust 版 src/presence.rs 的同步移植，规则逐条对齐。
//
// 四件事都在这里出规则：
// 1. 语气与主动性：别用服务式开场，有自己的判断，每轮最多提一次自己记挂的事。
// 2. 沉默与收尾：随口一句可以只回一两句（甚至不回），道别就收尾。
// 3. 主动开口：长时间没人说话，她自己起个话头（限流 + 静默时段）。
// 4. 把发起权带进对话：把没做完的事写进提示词（JS 侧暂无发起权队列，留给调用方传）。
//
// 纯规则，全部可测；只有「起话头」需要调模型，失败就跳过，不补话术。

// 允许主动开口的时段（本地时间）。
const OPEN_HOUR = 8;
// 之后不再主动开口。
const CLOSE_HOUR = 23;
// 至少安静这么久才起话头。
const IDLE_MS = 20 * 60 * 1000;
// 太久没人的会话不打扰。
const IDLE_MAX_MS = 6 * 60 * 60 * 1000;
// 同一用户两次主动开口的最小间隔。
const OPENER_GAP_MS = 4 * 60 * 60 * 1000;
// 同一用户每天最多主动开口几次。
const OPENER_DAILY_CAP = 2;
// 每轮 tick 最多开几次口，避免一次刷屏。
const OPENER_PER_TICK = 1;
// 两轮 tick 的最小间隔。
const TICK_GAP_MS = 60 * 1000;
// 沉默冷却。
const SILENCE_GAP_MS = 10 * 60 * 1000;
// 每小时最多沉默几次。
const SILENCE_HOURLY_CAP = 3;
// 单轮 tick 最多看几个会话 / 每个会话看几个用户。
const MAX_SESSIONS_PER_TICK = 50;
const MAX_USERS_PER_SESSION = 5;

const CLOSING_WORDS = [
    '晚安', '睡了', '去睡', '拜拜', '再见', '先这样', '我走了', '明天见', '下线了'
];
const QUESTION_MARKS = [
    '？', '?', '吗', '呢', '怎么', '为什么', '能不能', '要不要', '是不是', '帮我'
];
const SERVICE_OPENERS = [
    '当然可以',
    '当然啦',
    '当然',
    '没问题',
    '非常乐意',
    '很高兴能帮你',
    '很高兴为您',
    '好的呀',
    '好的呢',
    '行呀'
];
// 网页/本机通道：不能真的返回空，否则页面像卡住。
const WEB_CHANNELS = ['', 'web', 'api', 'http', 'role', 'interaction'];

// 这一轮她打算怎么「在场」。
const SilenceMode = Object.freeze({
    PLAIN: 'plain',
    BRIEF: 'brief',
    DEFER: 'defer',
    CLOSE: 'close',
    WITHHOLD: 'withhold'
});

function containsAny(text, words) {
    return words.some((word) => text.includes(word));
}

// 规则化判定：宁可多回，也不装死。所有「不回」都有上限与冷却。
// ctx：{ text, stage, verdict, channel, recentReplies, silencesInHour, isFirstTurn, hour }
function planSilence(ctx = {}) {
    const text = String(ctx.text == null ? '' : ctx.text).trim();
    const stage = String(ctx.stage == null ? '' : ctx.stage).toLowerCase();
    // 要顶回去的时候不能装没看见（JS 主链暂无立场判定，调用方默认传 accept）。
    if (ctx.verdict && ctx.verdict !== 'accept') {
        return { mode: SilenceMode.PLAIN, reason: '有立场要表达' };
    }
    // 道别：收尾。
    if (containsAny(text, CLOSING_WORDS) && !containsAny(text, QUESTION_MARKS)) {
        return { mode: SilenceMode.CLOSE, reason: '用户在道别' };
    }
    // 真在问事，就必须答。
    if (containsAny(text, QUESTION_MARKS)) {
        return { mode: SilenceMode.PLAIN, reason: '用户在问事' };
    }
    // 还生分，不装熟。
    if (stage === 'stranger' || stage === 'acquaintance') {
        return { mode: SilenceMode.PLAIN, reason: '关系还生分' };
    }
    if (ctx.isFirstTurn === true) {
        return { mode: SilenceMode.PLAIN, reason: '第一轮' };
    }
    // 深夜里短促的搭话：可以只回一句。
    const hour = Number(ctx.hour);
    if ((hour >= 22 || hour < 7) && Array.from(text).length <= 12) {
        return { mode: SilenceMode.DEFER, delayMs: 2000, reason: '这个点她有点困' };
    }
    // 随口一声：可以只回一两句，甚至先不理（有冷却与次数上限）。
    if (Array.from(text).length <= 8 && Number(ctx.recentReplies) > 0) {
        if (Number(ctx.silencesInHour) >= SILENCE_HOURLY_CAP) {
            return { mode: SilenceMode.BRIEF, reason: '沉默额度用完' };
        }
        return { mode: SilenceMode.WITHHOLD, reason: '随口一声，不必接' };
    }
    return { mode: SilenceMode.PLAIN, reason: '正常接' };
}

// 网页通道不能真的返回空：把「不回」降级成「只回一句」。
function effectiveMode(plan, channel) {
    const mode = plan && plan.mode ? plan.mode : SilenceMode.PLAIN;
    const value = String(channel == null ? '' : channel).trim().toLowerCase();
    if (WEB_CHANNELS.includes(value) && mode === SilenceMode.WITHHOLD) {
        return SilenceMode.BRIEF;
    }
    return mode;
}

// 取第一句，限制长度，去掉引号与多余空白。
function shorten(text) {
    const raw = String(text == null ? '' : text)
        .trim()
        .replace(/^"+/, '')
        .replace(/"+$/, '')
        .replace(/^「/, '')
        .replace(/」$/, '');
    let cut = '';
    let count = 0;
    for (const ch of raw) {
        cut += ch;
        count += 1;
        if ('。！？!?\n'.includes(ch)) break;
        if (count >= 24) break;
    }
    const trimmed = cut.trim();
    return trimmed || Array.from(raw).slice(0, 24).join('');
}

// 去掉服务式开场（「当然可以，」这类），去掉后为空就保留原样。
function stripServiceOpeners(text) {
    const source = String(text == null ? '' : text);
    let current = source.replace(/^\s+/, '');
    for (;;) {
        let changed = false;
        for (const opener of SERVICE_OPENERS) {
            if (!current.startsWith(opener)) continue;
            const rest = current.slice(opener.length).replace(/^[，,、：: \t~～]+/, '');
            if (rest.trim()) {
                current = rest;
                changed = true;
                break;
            }
        }
        if (!changed) break;
    }
    return current.trim() ? current : source;
}

function hhmm(hour) {
    const value = Number(hour);
    return `${String(value).padStart(2, '0')}:00`;
}

// 本地小时（0~23），给提示词与静默判断用。
function localHour() {
    return new Date().getHours();
}

// 提示词里的「说话方式 / 沉默 / 你自己记挂的事」。
function promptSection(stage, hour, intentions = []) {
    const normalizedStage = String(stage == null ? '' : stage).toLowerCase();
    const lines = [
        '',
        '【你自己的说话方式】',
        '- 别用「当然」「没问题」「很高兴」「好的呀」这类服务式开场，直接说你的反应。',
        '- 你也有判断：不同意就说理由，不用先顺着对方。',
        '- 对方只随口应一声（「嗯」「哦」「好」）时，回一两句就够，也可以反问他。'
    ];
    if (normalizedStage === 'stranger' || normalizedStage === 'acquaintance') {
        lines.push('- 你们还不到很熟，别急着自来熟，也别一次说太多。');
    }
    const value = Number(hour);
    if (value >= 22 || value < 7) {
        lines.push(`- 现在是 ${hhmm(value)}，你有点困，话可以短一些。`);
    }
    const items = Array.isArray(intentions) ? intentions.filter((item) => String(item || '').trim()) : [];
    if (items.length > 0) {
        lines.push('');
        lines.push('【你自己记挂的事】');
        items.slice(0, 2).forEach((item) => lines.push(`- ${String(item).trim()}`));
        lines.push('- 用你自己的说法提，别念成待办清单。');
        lines.push('- 可以提一嘴，也可以不说；别每轮都提，对方问起再说细节。');
    }
    return `${lines.join('\n')}\n`;
}

// 从发起权队列里挑出「她还没做完、值得提一句」的事。
// items：[{ title, why }]；标题为空的丢掉，最多两条。
function intentionLines(items = []) {
    return (Array.isArray(items) ? items : [])
        .filter((item) => item && String(item.title == null ? '' : item.title).trim())
        .slice(0, 2)
        .map((item) => {
            const title = String(item.title).trim();
            const why = String(item.why == null ? '' : item.why).trim();
            return why ? `${title}——${why}` : `${title}（你自己的事，还没做完）`;
        });
}

// 在场感状态：只看内存，不落盘（重启后限额重新算，宁可多回一次话）。
class PresenceEngine {
    constructor(options = {}) {
        const raw = options.enabled !== undefined ? options.enabled : process.env.PRESENCE_PROACTIVE;
        this.enabled = String(raw == null ? 'true' : raw).trim().toLowerCase() !== 'false';
        this.users = new Map();
        this.lastTickAt = 0;
    }

    key(sessionId, userId) {
        return `${sessionId || ''}|${userId || ''}`;
    }

    record(sessionId, userId) {
        const key = this.key(sessionId, userId);
        let record = this.users.get(key);
        if (!record) {
            record = { lastOpenerAt: 0, openers: [], silences: [], lastSilenceAt: 0 };
            this.users.set(key, record);
        }
        return record;
    }

    // 这一轮该不该沉默；只读，不改状态。
    plan(sessionId, userId, base = {}, now = Date.now()) {
        const record = this.users.get(this.key(sessionId, userId));
        const count = record
            ? record.silences.filter((stamp) => now - stamp < 3600000).length
            : 0;
        const lastAt = record ? record.lastSilenceAt : 0;
        // 冷却期内一律按「额度用完」处理，避免连续装死。
        const silencesInHour = (lastAt && now - lastAt < SILENCE_GAP_MS)
            ? SILENCE_HOURLY_CAP
            : count;
        return planSilence({ ...base, silencesInHour });
    }

    // 沉默后记账（用于冷却与每小时上限）。
    recordSilence(sessionId, userId, now = Date.now()) {
        const record = this.record(sessionId, userId);
        record.silences.push(now);
        record.silences = record.silences.filter((stamp) => now - stamp < 3600000);
        record.lastSilenceAt = now;
    }

    recordOpener(sessionId, userId, now = Date.now()) {
        const record = this.record(sessionId, userId);
        record.lastOpenerAt = now;
        record.openers.push(now);
        record.openers = record.openers.filter((stamp) => now - stamp < 86400000);
    }

    mayOpen(sessionId, userId, now = Date.now()) {
        const record = this.users.get(this.key(sessionId, userId));
        if (!record) return true;
        if (now - record.lastOpenerAt < OPENER_GAP_MS) return false;
        const today = record.openers.filter((stamp) => now - stamp < 86400000).length;
        return today < OPENER_DAILY_CAP;
    }

    // 静默时段判断（本地时间）。
    static allowedHour(hour) {
        const value = Number(hour);
        return value >= OPEN_HOUR && value < CLOSE_HOUR;
    }

    // 一轮正式回复的收口：先剥服务式开场，再按沉默判定截短/收尾。
    // 返回 { text, presence }；presence 直接挂进 output 供前端看模式与理由。
    deliverReply({ text, inputText, sessionId = '', userId = '', stage = '', verdict = 'accept',
        channel = '', recentReplies = 0, now = Date.now(), hour = localHour() } = {}) {
        const cleaned = stripServiceOpeners(String(text == null ? '' : text));
        const plan = this.plan(sessionId, userId, {
            text: inputText,
            stage,
            verdict,
            channel,
            recentReplies,
            isFirstTurn: Number(recentReplies) === 0,
            hour
        }, now);
        const mode = effectiveMode(plan, channel);
        const keepShort = mode === SilenceMode.BRIEF || mode === SilenceMode.WITHHOLD;
        const outText = keepShort ? shorten(cleaned) : cleaned;
        if (keepShort) this.recordSilence(sessionId, userId, now);
        const meta = { mode, reason: plan.reason };
        if (mode === SilenceMode.DEFER) meta.delayMs = plan.delayMs;
        return { text: outText, presence: meta };
    }

    // 后台 tick：没人说话的会话里，她自己起一个话头。
    // 依赖全部注入，core 不碰 server：sessions() 返回会话数组，getHistory/ask/deliver 由装配处给。
    async tickOpening({ sessions, getHistory, ask, deliver, intentions = [], subtextFor = null,
        now = Date.now(), hour = localHour() } = {}) {
        if (!this.enabled) return 0;
        if (!PresenceEngine.allowedHour(hour)) return 0;
        if (now - this.lastTickAt < TICK_GAP_MS) return 0;
        this.lastTickAt = now;
        const list = typeof sessions === 'function' ? (sessions() || []) : [];
        // 意图可以是数组，也可以是「每轮现取」的函数，让 tick 用上最新的待办
        const carryingList = typeof intentions === 'function' ? (intentions() || []) : intentions;
        let opened = 0;
        for (const session of list.slice(0, MAX_SESSIONS_PER_TICK)) {
            if (!session || session.isActive === false) continue;
            const userIds = Object.keys(session.users || {}).slice(0, MAX_USERS_PER_SESSION);
            for (const userId of userIds) {
                if (opened >= OPENER_PER_TICK) return opened;
                const history = (typeof getHistory === 'function' ? getHistory(session.id, userId) : []) || [];
                const last = history[history.length - 1];
                if (!last) continue;
                // 只在她说完话、对方还没接的时候开口，避免抢话。
                if (last.role !== 'assistant') continue;
                const idle = now - (Number(last.timestamp) || 0);
                if (idle < IDLE_MS || idle > IDLE_MAX_MS) continue;
                if (!this.mayOpen(session.id, userId, now)) continue;
                const recent = history.map((message) => {
                    const role = message.role === 'assistant' ? '你' : '他';
                    const body = Array.from(String(message.content == null ? '' : message.content)).slice(0, 60).join('');
                    return `${role}：${body}`;
                }).join('\n');
                const carrying = Array.isArray(carryingList) && carryingList.length
                    ? `你心里还记挂着：${carryingList.join('；')}\n`
                    : '';
                // 🗯️ 上一轮咽回去没说的那半句，主动开口时可以自然漏出一点，但不让照念
                const residual = typeof subtextFor === 'function'
                    ? String(subtextFor(session.id, userId) || '').trim()
                    : '';
                const residualLine = residual
                    ? `你心里还压着一句没说出口、也没真正放下的话：「${residual}」（别把原句念出来，让语气自然带一点）。\n`
                    : '';
                const prompt = `你们刚才聊到这里：\n${recent}\n\n${carrying}${residualLine}现在你想主动找他说一句话。只输出这一句话：15~40 字，像真人突然想到什么就来说，不要「在吗」「想你了」这种模板，不要解释，不要加引号。`;
                let content;
                try {
                    content = await ask(prompt);
                } catch (error) {
                    console.warn('[在场感] 主动开口生成失败，跳过:', error.message);
                    continue;
                }
                const text = shorten(String(content == null ? '' : content).trim());
                if (Array.from(text).length < 4) continue;
                let delivered = false;
                try {
                    delivered = (typeof deliver === 'function' ? deliver(session.id, userId, text) : false) !== false;
                } catch (error) {
                    console.warn('[在场感] 主动开口投递失败:', error.message);
                }
                if (!delivered) continue;
                this.recordOpener(session.id, userId, now);
                console.info(`[在场感] 主动开口 session=${session.id} user=${userId}`);
                opened += 1;
                break;
            }
        }
        return opened;
    }
}

// 全进程一份：正式回复与后台 tick 共用同一份计数（限额才不会被拆成两本账）。
const presence = new PresenceEngine();

module.exports = {
    presence,
    PresenceEngine,
    SilenceMode,
    planSilence,
    effectiveMode,
    shorten,
    stripServiceOpeners,
    localHour,
    promptSection,
    intentionLines,
    CLOSING_WORDS,
    QUESTION_MARKS,
    SERVICE_OPENERS,
    OPENER_GAP_MS,
    SILENCE_HOURLY_CAP
};

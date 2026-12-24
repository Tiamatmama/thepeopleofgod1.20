'use strict';

// 发起权（Rust 版 initiative.rs 的移植）：
// 让她有「自己想做、还没做完的事」这件事本身跨回合存在，并且允许她主动提一嘴。
//
// 已做：存储、限流、可逆分类、提示词供给、tick 自主执行、审批队列。
// 未做（留给下一步）：
// - LLM 自主规划（自己产草案）
// - 前端面板
//
// tick 只自动跑可逆只读步骤；不可逆（或运行期需要审批）的步骤进审批队列，
// 默认不执行。审批通过/驳回只改状态并记证据，真正执行留给用户确认后的外部入口。
//
// 落盘 data/initiative/intentions.json；坏档先备份 .corrupt-<ts> 再重建；
// 写盘失败回滚内存；标题归一化去重；limit 一律钳制，0 是合法值。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

const DEFAULT_DIR = path.join(__dirname, '../../data/initiative');
const STORE_FILE = 'intentions.json';
const MAX_ITEMS = 200;
const MAX_PENDING = 20;
const MAX_STEPS = 8;
const MAX_TITLE = 120;
const MAX_WHY = 300;
const MAX_NOTE = 200;
const MAX_ARG_BYTES = 2000;
const PROMPT_LIMIT = 2;
const MAX_APPROVALS = 50;
const MAX_PENDING_APPROVALS = 20;
const MAX_TICK_INTENTIONS = 5;
const DEFAULT_TICK_INTENTIONS = 3;
// 审批有效期：过期即作废，不能被批准，也不会触发外部动作。
const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;

// ttl 钳制：空/非数字/负数按默认，0 合法（立即过期）。
function resolveTtl(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    const num = Number(value);
    if (!Number.isFinite(num) || num < 0) return fallback;
    return Math.min(MAX_APPROVAL_TTL_MS, Math.floor(num));
}

// 不可逆动作名字黑名单：写、删、发、装、执行、推。未知工具一律按不可逆处理（保守优先）。
const IRREVERSIBLE_PATTERNS = [
    /delete|remove|unlink|rmdir/i,
    /write|save|append|create|mkdir/i,
    /exec|run|spawn|shell|command/i,
    /install|deploy|publish|push|merge/i,
    /send|post|upload|email|message/i,
    /kill|stop|restart|shutdown/i
];

// 只读类工具名（明确可逆），黑名单之外的白名单兜底。
const REVERSIBLE_PATTERNS = [
    /^(read|get|list|search|find|query|check|inspect|describe|status|view|show|fetch|web_search|code_search)/i
];

const STATUSES = ['pending', 'running', 'done', 'dropped'];
const STEP_STATUSES = ['pending', 'done', 'failed', 'awaiting_approval', 'approved', 'rejected'];
const APPROVAL_STATUSES = ['pending', 'approved', 'rejected', 'expired'];

function clampText(value, max) {
    if (value === null || value === undefined) return '';
    const text = String(value).replace(/\s+/g, ' ').trim();
    return Array.from(text).slice(0, max).join('');
}

// 归一化标题：去空白、去尾部标点，用作去重键。
function titleKey(title) {
    return clampText(title, MAX_TITLE)
        .replace(/[。．.、，,；;：:！!？?~～\s]+$/g, '')
        .toLowerCase();
}

function makeId(now) {
    return `int_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function makeApprovalId(now) {
    return `apr_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function argsKey(args) {
    try {
        return JSON.stringify(args && typeof args === 'object' ? args : {});
    } catch {
        return '{}';
    }
}

// 工具执行结果算不算失败：抛异常另算；这里识别 false/null 与带 error/success:false 的返回
function isFailureResult(result) {
    if (result === null || result === undefined || result === false) return true;
    if (typeof result === 'string') {
        try {
            const parsed = JSON.parse(result);
            if (parsed && typeof parsed === 'object') {
                if (parsed.success === false) return true;
                if (parsed.error && parsed.success !== true) return true;
            }
        } catch {
            return false;
        }
        return false;
    }
    if (typeof result === 'object') {
        if (result.success === false) return true;
        if (result.error && result.success !== true) return true;
    }
    return false;
}

// 这一步能不能自己干：显式要求审批的一律不可逆；其余按名字判断。
function classify(tool, requiresApproval) {
    const name = String(tool == null ? '' : tool).trim();
    if (!name) return 'irreversible';
    if (requiresApproval === true) return 'irreversible';
    if (IRREVERSIBLE_PATTERNS.some((rule) => rule.test(name))) return 'irreversible';
    if (REVERSIBLE_PATTERNS.some((rule) => rule.test(name))) return 'reversible';
    return 'irreversible';
}

function summarizeFailure(result) {
    if (result && typeof result === 'object' && result.error) return clampText(result.error, 80) || '工具返回失败';
    if (typeof result === 'string') {
        try {
            const parsed = JSON.parse(result);
            if (parsed && typeof parsed === 'object' && parsed.error) return clampText(parsed.error, 80) || '工具返回失败';
        } catch { /* 不是 JSON 就按原文截断 */ }
        return clampText(result, 80) || '工具返回失败';
    }
    return '工具返回失败';
}

// 步骤只收自己认识的字段：工具名、参数（序列化后限长）、备注；其余丢掉。
// preserveStatus 用于从磁盘重载时保留进度（新建/手动 seed 一律回到 pending）。
function normalizeSteps(steps, preserveStatus = false) {
    if (!Array.isArray(steps)) return [];
    const result = [];
    for (const raw of steps.slice(0, MAX_STEPS)) {
        if (!raw || typeof raw !== 'object') continue;
        const tool = clampText(raw.tool, 64);
        if (!tool) continue;
        let args = {};
        if (raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)) {
            try {
                const text = JSON.stringify(raw.args);
                if (text.length <= MAX_ARG_BYTES) args = JSON.parse(text);
            } catch {
                args = {};
            }
        }
        const status = preserveStatus && STEP_STATUSES.includes(raw.status) ? raw.status : 'pending';
        result.push({
            tool,
            args,
            note: clampText(raw.note, MAX_NOTE),
            status,
            reversibility: classify(tool, raw.requiresApproval === true)
        });
    }
    return result;
}

function normalizeApproval(raw, ttlMs = DEFAULT_APPROVAL_TTL_MS) {
    if (!raw || typeof raw !== 'object') return null;
    const tool = clampText(raw.tool, 64);
    if (!tool) return null;
    let args = {};
    if (raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args)) {
        try {
            const text = JSON.stringify(raw.args);
            if (text.length <= MAX_ARG_BYTES) args = JSON.parse(text);
        } catch {
            args = {};
        }
    }
    const createdAt = Number(raw.createdAt) || Date.now();
    const hasExpiry = raw.expiresAt !== null && raw.expiresAt !== undefined && raw.expiresAt !== ''
        && Number.isFinite(Number(raw.expiresAt)) && Number(raw.expiresAt) >= 0;
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id : makeApprovalId(Date.now()),
        intentionId: clampText(raw.intentionId, 64),
        stepIndex: Number.isInteger(raw.stepIndex) ? Math.max(0, Math.min(MAX_STEPS - 1, raw.stepIndex)) : 0,
        tool,
        args,
        note: clampText(raw.note, MAX_NOTE),
        status: APPROVAL_STATUSES.includes(raw.status) ? raw.status : 'pending',
        createdAt,
        expiresAt: hasExpiry ? Math.floor(Number(raw.expiresAt)) : createdAt + resolveTtl(ttlMs, DEFAULT_APPROVAL_TTL_MS),
        decidedAt: raw.decidedAt ? Number(raw.decidedAt) || null : null,
        reason: clampText(raw.reason, MAX_NOTE)
    };
}

class InitiativeStore {
    constructor(options = {}) {
        this.dir = options.dir || DEFAULT_DIR;
        this.file = path.join(this.dir, STORE_FILE);
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        const env = options.enabled !== undefined ? options.enabled : process.env.INITIATIVE_ENABLED;
        this.enabled = String(env == null ? 'true' : env).trim().toLowerCase() !== 'false';
        const ttlOption = options.approvalTtlMs !== undefined ? options.approvalTtlMs : process.env.APPROVAL_TTL_MS;
        this.approvalTtlMs = resolveTtl(ttlOption, DEFAULT_APPROVAL_TTL_MS);
        this.items = [];
        this.approvals = [];
        this.loadWarnings = [];
        this._ticking = false;
        this.load();
    }

    // 坏档先隔离再重建：不让一条坏 JSON 把整个发起权拖死。
    load() {
        this.items = [];
        this.approvals = [];
        this.loadWarnings = [];
        try {
            if (!fs.existsSync(this.file)) return;
            const raw = fs.readFileSync(this.file, 'utf8');
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed && parsed.items) ? parsed.items : []);
            const approvalList = Array.isArray(parsed && parsed.approvals) ? parsed.approvals : [];
            this.items = list.map((item) => this.normalizeIntention(item)).filter(Boolean).slice(0, MAX_ITEMS);
            this.approvals = approvalList
                .map((item) => normalizeApproval(item, this.approvalTtlMs))
                .filter(Boolean)
                .slice(-MAX_APPROVALS);
        } catch {
            const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
            const backup = `${this.file}.corrupt-${stamp}`;
            try {
                fs.renameSync(this.file, backup);
                this.loadWarnings.push(`坏档已隔离：${path.basename(backup)}`);
            } catch (renameError) {
                this.loadWarnings.push(`坏档隔离失败：${renameError.message}`);
            }
            this.items = [];
            this.approvals = [];
        }
    }

    normalizeIntention(item) {
        if (!item || typeof item !== 'object') return null;
        const title = clampText(item.title, MAX_TITLE);
        if (!title) return null;
        const status = STATUSES.includes(item.status) ? item.status : 'pending';
        return {
            id: typeof item.id === 'string' && item.id ? item.id : makeId(this.now()),
            title,
            why: clampText(item.why, MAX_WHY),
            // 从磁盘重载时保留步骤进度，否则重启后已做完的步骤会被重跑
            steps: Array.isArray(item.steps) ? normalizeSteps(item.steps, true) : [],
            status,
            source: typeof item.source === 'string' && item.source ? item.source : 'manual',
            createdBy: clampText(item.createdBy, 64),
            createdAt: Number(item.createdAt) || this.now(),
            updatedAt: Number(item.updatedAt) || Number(item.createdAt) || this.now(),
            evidence: Array.isArray(item.evidence) ? item.evidence.slice(-20).map((line) => clampText(line, MAX_NOTE)) : []
        };
    }

    // 深拷贝一份可回滚的快照：items 里的 steps/evidence 是会被原地改的
    snapshot() {
        return {
            items: this.items.map((item) => ({
                ...item,
                steps: item.steps.map((step) => ({ ...step })),
                evidence: item.evidence.slice()
            })),
            approvals: this.approvals.map((approval) => ({ ...approval }))
        };
    }

    restore(snapshot) {
        this.items = snapshot.items;
        this.approvals = snapshot.approvals;
    }

    // 写盘失败回滚内存：宁可这一条没存上，也不要内存与磁盘对不上。
    persist(previous) {
        try {
            // 目录按需创建：第一次发起意图时才会落 data/initiative/，没有意图就不建空目录
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            writeJsonAtomicSync(this.file, { version: 1, items: this.items, approvals: this.approvals });
            return { ok: true };
        } catch (error) {
            this.restore(previous);
            console.warn('[发起权] 写盘失败，已回滚内存:', error.message);
            return { ok: false, error: error.message };
        }
    }

    // limit 钳制：非数字/负数按默认，0 合法（返回空）。
    list(limit = 60) {
        const value = Number(limit);
        const size = Number.isFinite(value) ? Math.min(MAX_ITEMS, Math.max(0, Math.floor(value))) : 60;
        // 0 是合法值：要 0 条就返回空，别让 slice(-0) 退化成「全都要」
        if (size === 0) return [];
        return this.items.slice(-size).map((item) => ({ ...item }));
    }

    get(id) {
        const key = String(id == null ? '' : id).trim();
        if (!key) return null;
        const found = this.items.find((item) => item.id === key);
        return found ? { ...found } : null;
    }

    pendingCount() {
        return this.items.filter((item) => item.status === 'pending' || item.status === 'running').length;
    }

    // 手动发起一条意图。重复（归一化标题已存在且未完结）直接返回既有那条，不重复建。
    seed({ title, why = '', steps = [], source = 'manual', createdBy = '' } = {}) {
        if (!this.enabled) return { ok: false, error: '发起权已关闭（INITIATIVE_ENABLED=false）' };
        const normalized = clampText(title, MAX_TITLE);
        if (!normalized) return { ok: false, error: '先说清楚想做什么' };
        const key = titleKey(normalized);
        const existing = this.items.find((item) => titleKey(item.title) === key
            && (item.status === 'pending' || item.status === 'running'));
        if (existing) return { ok: true, intention: { ...existing }, duplicated: true };
        if (this.pendingCount() >= MAX_PENDING) {
            return { ok: false, error: `待办意图已满（上限 ${MAX_PENDING} 条），先了结几条` };
        }
        const now = this.now();
        const item = {
            id: makeId(now),
            title: normalized,
            why: clampText(why, MAX_WHY),
            steps: normalizeSteps(steps),
            status: 'pending',
            source: clampText(source, 32) || 'manual',
            createdBy: clampText(createdBy, 64),
            createdAt: now,
            updatedAt: now,
            evidence: []
        };
        const previous = this.snapshot();
        this.items.push(item);
        // 超上限：先淘汰最老的已完结条目，再淘汰最老的 pending
        if (this.items.length > MAX_ITEMS) {
            const finished = this.items.findIndex((entry) => entry.status === 'done' || entry.status === 'dropped');
            this.items.splice(finished >= 0 ? finished : 0, 1);
        }
        const saved = this.persist(previous);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, intention: { ...item } };
    }

    // 状态推进：只允许 pending/running ↔ done/dropped，未知状态直接拒绝。
    update(id, patch = {}) {
        const item = this.items.find((entry) => entry.id === String(id == null ? '' : id).trim());
        if (!item) return { ok: false, error: '找不到这条意图' };
        const status = patch.status === undefined ? item.status : String(patch.status);
        if (!STATUSES.includes(status)) return { ok: false, error: `未知状态 ${status}` };
        const previous = this.snapshot();
        item.status = status;
        item.updatedAt = this.now();
        if (patch.why !== undefined) item.why = clampText(patch.why, MAX_WHY);
        if (patch.note) item.evidence = [...item.evidence, clampText(patch.note, MAX_NOTE)].slice(-20);
        const saved = this.persist(previous);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, intention: { ...item } };
    }

    pushEvidence(item, line) {
        const text = clampText(line, MAX_NOTE);
        if (!text) return;
        item.evidence = [...item.evidence, text].slice(-20);
    }

    // 过期的待批就地作废：不再能被批准，也不会触发外部动作；返回本次作废的条目。
    expireStale(now = this.now()) {
        const stamp = Number.isFinite(Number(now)) ? Number(now) : this.now();
        const due = this.approvals.filter((approval) => approval.status === 'pending'
            && approval.expiresAt !== null && approval.expiresAt !== undefined
            && stamp >= Number(approval.expiresAt));
        if (!due.length) return { ok: true, expired: [] };
        const previous = this.snapshot();
        for (const approval of due) {
            approval.status = 'expired';
            approval.decidedAt = stamp;
            approval.reason = approval.reason || '已过期';
            const item = this.items.find((entry) => entry.id === approval.intentionId);
            if (item) {
                const step = item.steps[approval.stepIndex];
                if (step && (step.status === 'awaiting_approval' || step.status === 'pending')) step.status = 'rejected';
                item.updatedAt = stamp;
                this.pushEvidence(item, `审批已过期：${approval.tool}`);
                this.finalizeIntention(item);
            }
        }
        const saved = this.persist(previous);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}`, expired: [] };
        return { ok: true, expired: due.map((approval) => ({ ...approval })) };
    }

    // 审批队列：不可逆步骤在这里排队，默认只改状态不执行。
    listApprovals(limit = 50) {
        this.expireStale(this.now());
        const value = Number(limit);
        const size = Number.isFinite(value) ? Math.min(MAX_APPROVALS, Math.max(0, Math.floor(value))) : 50;
        if (size === 0) return [];
        return this.approvals.slice(-size).map((approval) => ({ ...approval }));
    }

    getApproval(id) {
        this.expireStale(this.now());
        const key = String(id == null ? '' : id).trim();
        if (!key) return null;
        const found = this.approvals.find((approval) => approval.id === key);
        return found ? { ...found } : null;
    }

    pendingApprovalCount() {
        this.expireStale(this.now());
        return this.approvals.filter((approval) => approval.status === 'pending').length;
    }

    // 只入队不落盘：由调用方（tick / approve）统一持久化并在失败时回滚
    queueApproval(item, step, stepIndex) {
        const existing = this.approvals.find((approval) => approval.status === 'pending'
            && approval.intentionId === item.id
            && approval.tool === step.tool
            && argsKey(approval.args) === argsKey(step.args));
        if (existing) return { ok: true, approval: existing, created: false };
        if (this.pendingApprovalCount() >= MAX_PENDING_APPROVALS) {
            this.pushEvidence(item, `审批队列已满，暂缓：${step.tool}`);
            return { ok: false, error: `审批队列已满（上限 ${MAX_PENDING_APPROVALS} 条）` };
        }
        const now = this.now();
        const approval = {
            id: makeApprovalId(now),
            intentionId: item.id,
            stepIndex,
            tool: step.tool,
            args: step.args && typeof step.args === 'object' ? { ...step.args } : {},
            note: step.note || '',
            // 为什么拦下来：不可逆步骤与运行期需要审批的工具都走这条路
            status: 'pending',
            createdAt: now,
            expiresAt: now + this.approvalTtlMs,
            decidedAt: null,
            reason: ''
        };
        this.approvals.push(approval);
        if (this.approvals.length > MAX_APPROVALS) {
            const decided = this.approvals.findIndex((entry) => entry.status !== 'pending');
            this.approvals.splice(decided >= 0 ? decided : 0, 1);
        }
        return { ok: true, approval, created: true };
    }

    // 外部动作借道审批队列（如工作台把成品摆到不可逆出口）：不绑意图，仍走同一份队列与落盘回滚。
    requestApproval({ tool, args = {}, note = '', ttlMs } = {}) {
        const name = clampText(tool, 64);
        if (!name) return { ok: false, error: '缺少动作名' };
        this.expireStale(this.now());
        let cleanArgs = {};
        if (args && typeof args === 'object' && !Array.isArray(args)) {
            try {
                const text = JSON.stringify(args);
                if (text.length <= MAX_ARG_BYTES) cleanArgs = JSON.parse(text);
            } catch {
                cleanArgs = {};
            }
        }
        const existing = this.approvals.find((approval) => approval.status === 'pending'
            && !approval.intentionId
            && approval.tool === name
            && argsKey(approval.args) === argsKey(cleanArgs));
        if (existing) return { ok: true, approval: { ...existing }, duplicated: true };
        if (this.pendingApprovalCount() >= MAX_PENDING_APPROVALS) {
            return { ok: false, error: `审批队列已满（上限 ${MAX_PENDING_APPROVALS} 条）` };
        }
        const previous = this.snapshot();
        const now = this.now();
        const ttl = ttlMs === undefined ? this.approvalTtlMs : resolveTtl(ttlMs, this.approvalTtlMs);
        const approval = {
            id: makeApprovalId(now),
            intentionId: '',
            stepIndex: 0,
            tool: name,
            args: cleanArgs,
            note: clampText(note, MAX_NOTE),
            status: 'pending',
            createdAt: now,
            expiresAt: now + ttl,
            decidedAt: null,
            reason: ''
        };
        this.approvals.push(approval);
        if (this.approvals.length > MAX_APPROVALS) {
            const decided = this.approvals.findIndex((entry) => entry.status !== 'pending');
            this.approvals.splice(decided >= 0 ? decided : 0, 1);
        }
        const saved = this.persist(previous);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, approval: { ...approval } };
    }

    // 所有步骤都已 done/approved：意图收口为 done。
    finalizeIntention(item) {
        if (!item.steps.length) return false;
        const resolved = item.steps.every((step) => step.status === 'done' || step.status === 'approved');
        if (!resolved || item.status === 'done') return false;
        item.status = 'done';
        item.updatedAt = this.now();
        this.pushEvidence(item, '所有步骤已了结');
        return true;
    }

    // 批准/驳回：只推进审批与步骤状态并记证据，不直接代跑不可逆工具。
    decideApproval(id, approved, reason = '') {
        this.expireStale(this.now());
        const approval = this.approvals.find((entry) => entry.id === String(id == null ? '' : id).trim());
        if (!approval) return { ok: false, error: '找不到这条审批' };
        if (approval.status === 'expired') {
            return { ok: false, error: '审批已过期', expired: true, approval: { ...approval } };
        }
        if (approval.status !== 'pending') {
            return { ok: false, error: `这条审批已经处理过（${approval.status}）` };
        }
        const previous = this.snapshot();
        approval.status = approved ? 'approved' : 'rejected';
        approval.decidedAt = this.now();
        approval.reason = clampText(reason, MAX_NOTE);
        const item = this.items.find((entry) => entry.id === approval.intentionId);
        if (item) {
            const step = item.steps[approval.stepIndex];
            if (step && (step.status === 'awaiting_approval' || step.status === 'pending')) {
                step.status = approved ? 'approved' : 'rejected';
            }
            item.updatedAt = this.now();
            const suffix = approval.reason ? `（${approval.reason}）` : '';
            this.pushEvidence(item, `${approved ? '已批准' : '已驳回'}：${approval.tool}${suffix}`);
            this.finalizeIntention(item);
        }
        const saved = this.persist(previous);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return {
            ok: true,
            approval: { ...approval },
            intention: item ? { ...item } : null
        };
    }

    approve(id, reason = '') {
        return this.decideApproval(id, true, reason);
    }

    reject(id, reason = '') {
        return this.decideApproval(id, false, reason);
    }

    // 20 秒 tick 的自主执行：
    // - 只自动跑 reversible 且运行期不需要审批的只读步骤；
    // - 不可逆/需审批的步骤入审批队列，不执行；
    // - 单条失败只记证据与日志，不中断同批其它意图；
    // - 有开关、并发保护、每轮条数上限（0 合法）。
    async tick({ execute, maxIntentions = DEFAULT_TICK_INTENTIONS, needsApproval } = {}) {
        if (!this.enabled) return { ok: false, skipped: 'disabled', ran: 0, executed: 0, queued: 0, failed: 0 };
        if (this._ticking) return { ok: false, skipped: 'busy', ran: 0, executed: 0, queued: 0, failed: 0 };
        if (typeof execute !== 'function') {
            return { ok: false, skipped: 'no-executor', ran: 0, executed: 0, queued: 0, failed: 0 };
        }
        const rawLimit = Number(maxIntentions);
        const limit = Number.isFinite(rawLimit)
            ? Math.min(MAX_TICK_INTENTIONS, Math.max(0, Math.floor(rawLimit)))
            : DEFAULT_TICK_INTENTIONS;
        const summary = { ok: true, ran: 0, executed: 0, queued: 0, failed: 0, skipped: '' };
        if (limit === 0) return summary;
        this.expireStale(this.now());

        const firstUnresolved = (item) => item.steps.find((step) => step.status !== 'done' && step.status !== 'approved');
        const targetIds = this.items
            .filter((item) => (item.status === 'pending' || item.status === 'running')
                && item.steps.length > 0
                && firstUnresolved(item)
                && firstUnresolved(item).status === 'pending')
            .slice(0, limit)
            .map((item) => item.id);

        this._ticking = true;
        try {
            for (const id of targetIds) {
                const item = this.items.find((entry) => entry.id === id);
                if (!item || (item.status !== 'pending' && item.status !== 'running')) continue;
                const stepIndex = item.steps.findIndex((step) => step.status !== 'done' && step.status !== 'approved');
                const step = item.steps[stepIndex];
                if (!step || step.status !== 'pending') continue;

                const previous = this.snapshot();
                summary.ran += 1;
                if (item.status !== 'running') {
                    item.status = 'running';
                    item.updatedAt = this.now();
                }

                let blocked = step.reversibility !== 'reversible';
                if (!blocked && typeof needsApproval === 'function') {
                    try {
                        blocked = needsApproval(step.tool, step.args) === true;
                    } catch (error) {
                        // 审批判定自己出错时保守处理：宁可入队，不要盲跑
                        blocked = true;
                    }
                }

                if (blocked) {
                    step.reversibility = 'irreversible';
                    const queued = this.queueApproval(item, step, stepIndex);
                    if (queued.ok) {
                        step.status = 'awaiting_approval';
                        if (queued.created) summary.queued += 1;
                    } else {
                        summary.failed += 1;
                    }
                } else {
                    try {
                        const result = await execute(step.tool, step.args);
                        if (isFailureResult(result)) {
                            step.status = 'failed';
                            summary.failed += 1;
                            this.pushEvidence(item, `自动执行失败：${step.tool}：${summarizeFailure(result)}`);
                        } else {
                            step.status = 'done';
                            summary.executed += 1;
                            this.pushEvidence(item, `自动完成：${step.tool}`);
                        }
                    } catch (error) {
                        step.status = 'failed';
                        summary.failed += 1;
                        this.pushEvidence(item, `自动执行异常：${step.tool}：${error.message}`);
                        console.warn(`[发起权] 步骤 ${step.tool} 执行失败:`, error.message);
                    }
                }

                item.updatedAt = this.now();
                this.finalizeIntention(item);
                const saved = this.persist(previous);
                if (!saved.ok) summary.failed += 1;
            }
        } finally {
            this._ticking = false;
        }
        return summary;
    }

    // 给提示词用的那几条：未完结、有标题，最多两条（与 presence 的上限一致）。
    pendingForPrompt(limit = PROMPT_LIMIT) {
        const value = Number(limit);
        const size = Number.isFinite(value) ? Math.min(PROMPT_LIMIT, Math.max(0, Math.floor(value))) : PROMPT_LIMIT;
        if (size === 0) return [];
        return this.items
            .filter((item) => (item.status === 'pending' || item.status === 'running') && item.title)
            .slice(-size)
            .map((item) => ({ title: item.title, why: item.why }));
    }

    toggle(enabled) {
        this.enabled = enabled === true;
        return this.enabled;
    }

    state() {
        this.expireStale(this.now());
        const counts = { pending: 0, running: 0, done: 0, dropped: 0 };
        this.items.forEach((item) => { counts[item.status] = (counts[item.status] || 0) + 1; });
        const approvalCounts = { pending: 0, approved: 0, rejected: 0 };
        this.approvals.forEach((approval) => {
            approvalCounts[approval.status] = (approvalCounts[approval.status] || 0) + 1;
        });
        return {
            enabled: this.enabled,
            count: this.items.length,
            counts,
            approvals: { total: this.approvals.length, counts: approvalCounts },
            limits: {
                maxItems: MAX_ITEMS,
                maxPending: MAX_PENDING,
                maxSteps: MAX_STEPS,
                promptLimit: PROMPT_LIMIT,
                maxApprovals: MAX_APPROVALS,
                maxPendingApprovals: MAX_PENDING_APPROVALS,
                tickIntentions: MAX_TICK_INTENTIONS,
                approvalTtlMs: this.approvalTtlMs
            },
            warnings: this.loadWarnings.slice()
        };
    }
}

// 全进程一份：正式回复读它取提示词，路由写它落盘。
const initiativeStore = new InitiativeStore();

module.exports = {
    initiativeStore,
    InitiativeStore,
    classify,
    normalizeSteps,
    titleKey,
    MAX_ITEMS,
    MAX_PENDING,
    MAX_STEPS,
    MAX_APPROVALS,
    MAX_PENDING_APPROVALS,
    DEFAULT_APPROVAL_TTL_MS,
    PROMPT_LIMIT
};

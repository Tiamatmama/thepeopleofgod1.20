'use strict';

// 🗂️ 工作台（P0）：桌面本身——物件与摊开的面，跨回合、跨重启都在。
//
// 落盘 data/workbench/objects.json、surfaces.json，按归一化 roleId 分区。
// 四关：坏档先备份 .corrupt-<ts> 再重建；单条损坏跳过并记日志；写盘失败回滚内存；
// limit/长度/条数先钳制且 0 合法；重复按归一化标题 + 归属去重；roleId 键先归一。
//
// 另含来源闸纯函数 resolveProactiveSource：主动上门必须指得到一件具体来源物
// （对话 / 物件 / 承诺 / 结果 / 闹钟等），指不到就不打扰用户。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

const DEFAULT_DIR = path.join(__dirname, '../../data/workbench');
const OBJECTS_FILE = 'objects.json';
const SURFACES_FILE = 'surfaces.json';

const OBJECT_KINDS = ['text', 'image', 'file', 'page', 'draft', 'tool', 'custom'];
const OBJECT_STATUSES = ['draft', 'done', 'shelved'];
const SURFACE_STATUSES = ['open', 'waiting', 'paused', 'done'];
const STEP_STATUSES = ['pending', 'done', 'failed', 'skipped'];

// 出口属性：public / requiresApproval / reversible。不可逆出口一律进审批队列。
const OUTLETS = {
    chat: { public: false, requiresApproval: false, reversible: true },
    file: { public: false, requiresApproval: false, reversible: true },
    voice: { public: false, requiresApproval: false, reversible: true },
    feed: { public: true, requiresApproval: true, reversible: false }
};

// 摆放状态：ready（可逆出口已摆好）/ pending_approval（等审批）/ published（已公开）
// / rejected（被驳回）/ expired（审批过期）/ approval_failed（入审批失败）。
const PLACEMENT_STATUSES = ['ready', 'pending_approval', 'published', 'rejected', 'expired', 'approval_failed'];
const MAX_PLACEMENTS = 8;
const MAX_OUTLET_TEXT = 280;
const MAX_TAG_TEXT = 6;

const MAX_ROLE_KEY = 64;
const MAX_OBJECTS_PER_ROLE = 300;
const MAX_SURFACES_PER_ROLE = 100;
const MAX_ITEM_IDS = 30;
const MAX_STEPS = 12;
const MAX_TAGS = 8;
const MAX_TITLE = 120;
const MAX_GOAL = 300;
const MAX_SOURCE = 64;
const MAX_REF = 500;
const MAX_TAG = 24;
const MAX_ID = 80;
const PROMPT_LIMIT = 6;

const SURFACE_STATUS_LABELS = {
    open: '进行中',
    waiting: '等确认/等材料',
    paused: '搁置',
    done: '已完成'
};

const OBJECT_STATUS_LABELS = {
    draft: '草稿',
    shelved: '搁置',
    done: '成品'
};

function clampText(value, max) {
    if (value === null || value === undefined) return '';
    const text = String(value).replace(/\s+/g, ' ').trim();
    return Array.from(text).slice(0, max).join('');
}

// roleId 键先归一：只留小写字母/数字/下划线/连字符，空则落 default。
function normalizeRoleKey(value) {
    const raw = String(value === null || value === undefined ? '' : value).trim().toLowerCase();
    const key = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, MAX_ROLE_KEY);
    return key || 'default';
}

// 归一化标题：去空白、去尾部标点，用作去重键。
function titleKey(title) {
    return clampText(title, MAX_TITLE)
        .replace(/[。．.、，,；;：:！!？?~～\s]+$/g, '')
        .toLowerCase();
}

// limit 钳制：非数字/负数按默认，0 合法（返回空），null 不当作 0。
function clampLimit(limit, max, fallback) {
    if (limit === null || limit === undefined || limit === '') return fallback;
    const value = Number(limit);
    if (!Number.isFinite(value) || value < 0) return fallback;
    return Math.min(max, Math.floor(value));
}

function makeObjectId(now) {
    return `obj_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function makeSurfaceId(now) {
    return `srf_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

function normalizeTags(tags) {
    if (!Array.isArray(tags)) return [];
    const result = [];
    for (const raw of tags.slice(0, MAX_TAGS * 2)) {
        const tag = clampText(raw, MAX_TAG);
        if (!tag) continue;
        const key = tag.toLowerCase();
        if (result.some((entry) => entry.toLowerCase() === key)) continue;
        result.push(tag);
        if (result.length >= MAX_TAGS) break;
    }
    return result;
}

// 同一物体件可以摆到多个出口：每个出口记一条摆放，老的档没有 placements 就补空数组。
function normalizePlacements(raw) {
    if (!Array.isArray(raw)) return [];
    const result = [];
    for (const entry of raw.slice(0, MAX_PLACEMENTS * 2)) {
        if (!entry || typeof entry !== 'object') continue;
        const outlet = typeof entry.outlet === 'string' && OUTLETS[entry.outlet] ? entry.outlet : '';
        if (!outlet || result.some((item) => item.outlet === outlet)) continue;
        result.push({
            outlet,
            at: Number(entry.at) || 0,
            status: PLACEMENT_STATUSES.includes(entry.status) ? entry.status : 'ready',
            idempotencyKey: clampText(entry.idempotencyKey, 128),
            approvalId: clampText(entry.approvalId, MAX_ID),
            postId: clampText(entry.postId, MAX_ID),
            reason: clampText(entry.reason, 120)
        });
        if (result.length >= MAX_PLACEMENTS) break;
    }
    return result;
}

function normalizeObject(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = clampText(raw.title, MAX_TITLE);
    if (!title) return null;
    const now = Number(raw.createdAt) || Date.now();
    const outlet = OUTLETS[raw.outlet] ? raw.outlet : '';
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, MAX_ID) : makeObjectId(now),
        kind: OBJECT_KINDS.includes(raw.kind) ? raw.kind : 'custom',
        title,
        source: clampText(raw.source, MAX_SOURCE),
        ref: clampText(raw.ref, MAX_REF),
        status: OBJECT_STATUSES.includes(raw.status) ? raw.status : 'draft',
        tags: normalizeTags(raw.tags),
        outlet,
        placedAt: outlet && Number(raw.placedAt) ? Number(raw.placedAt) : null,
        placements: normalizePlacements(raw.placements),
        createdAt: now,
        updatedAt: Number(raw.updatedAt) || now
    };
}

function normalizeSteps(rawSteps, preserveStatus = false) {
    if (!Array.isArray(rawSteps)) return [];
    const result = [];
    for (const raw of rawSteps.slice(0, MAX_STEPS)) {
        if (!raw || typeof raw !== 'object') continue;
        const label = clampText(raw.label, MAX_TITLE);
        if (!label) continue;
        const status = preserveStatus && STEP_STATUSES.includes(raw.status) ? raw.status : 'pending';
        result.push({ label, status });
    }
    return result;
}

function normalizeSurface(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const title = clampText(raw.title, MAX_TITLE);
    if (!title) return null;
    const now = Number(raw.createdAt) || Date.now();
    const itemIds = [];
    if (Array.isArray(raw.itemIds)) {
        for (const item of raw.itemIds) {
            const id = clampText(item, MAX_ID);
            if (!id || itemIds.includes(id)) continue;
            itemIds.push(id);
            if (itemIds.length >= MAX_ITEM_IDS) break;
        }
    }
    return {
        id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, MAX_ID) : makeSurfaceId(now),
        title,
        goal: clampText(raw.goal, MAX_GOAL),
        itemIds,
        steps: normalizeSteps(raw.steps, true),
        status: SURFACE_STATUSES.includes(raw.status) ? raw.status : 'open',
        createdAt: now,
        updatedAt: Number(raw.updatedAt) || now,
        lastTouchedAt: Number(raw.lastTouchedAt) || Number(raw.updatedAt) || now
    };
}

function cloneObject(object) {
    return {
        ...object,
        tags: Array.isArray(object.tags) ? object.tags.slice() : [],
        placements: Array.isArray(object.placements) ? object.placements.map((entry) => ({ ...entry })) : []
    };
}

// 出口适配器只换摆法，不重新生成内容：同一件成品按出口给出不同呈现。
function buildOutletPayload(object, outlet, options = {}) {
    if (!object || !OUTLETS[outlet]) return null;
    const title = clampText(object.title, MAX_TITLE);
    const body = clampText(object.ref, MAX_REF);
    if (outlet === 'chat') {
        return { outlet, text: clampText(body ? `${title}：${body}` : title, MAX_REF) };
    }
    if (outlet === 'file') {
        const filename = `${title.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 60) || 'item'}.md`;
        return { outlet, filename, content: body ? `${title}\n\n${body}` : title };
    }
    if (outlet === 'voice') {
        return { outlet, text: clampText(title, MAX_TITLE) };
    }
    if (outlet === 'feed') {
        const override = clampText(options.text, MAX_OUTLET_TEXT);
        const tag = clampText(options.tag, MAX_TAG_TEXT)
            || (Array.isArray(object.tags) && object.tags[0] ? clampText(object.tags[0], MAX_TAG_TEXT) : '')
            || '生活';
        return { outlet, text: override || title, tag };
    }
    return { outlet, title };
}

function cloneSurface(surface) {
    return {
        ...surface,
        itemIds: Array.isArray(surface.itemIds) ? surface.itemIds.slice() : [],
        steps: Array.isArray(surface.steps) ? surface.steps.map((step) => ({ ...step })) : []
    };
}

// 把落盘的分区对象转成 Map；非数组条目跳过并计数，单条损坏不拖垮整批。
function normalizePartition(parsed, normalizeEntry, max) {
    const rolesRaw = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && parsed.roles && typeof parsed.roles === 'object' && !Array.isArray(parsed.roles)
        ? parsed.roles
        : null;
    const map = new Map();
    let skipped = 0;
    if (!rolesRaw) return { map, skipped };
    for (const [role, list] of Object.entries(rolesRaw)) {
        if (!Array.isArray(list)) {
            skipped++;
            continue;
        }
        const key = normalizeRoleKey(role);
        const entries = [];
        for (const raw of list) {
            const normalized = normalizeEntry(raw);
            if (normalized) entries.push(normalized);
            else skipped++;
        }
        const merged = (map.get(key) || []).concat(entries);
        map.set(key, merged.slice(-max));
    }
    return { map, skipped };
}

class WorkbenchStore {
    constructor(options = {}) {
        this.dir = options.dir || DEFAULT_DIR;
        this.objectsFile = options.objectsFile || path.join(this.dir, OBJECTS_FILE);
        this.surfacesFile = options.surfacesFile || path.join(this.dir, SURFACES_FILE);
        this.now = typeof options.now === 'function' ? options.now : Date.now;
        this.objects = new Map();    // roleKey → [objects]（旧的在前）
        this.surfaces = new Map();   // roleKey → [surfaces]（旧的在前）
        this.loadWarnings = [];
        this.load();
    }

    load() {
        this.objects = this.loadFile(this.objectsFile, normalizeObject, MAX_OBJECTS_PER_ROLE, '物件');
        this.surfaces = this.loadFile(this.surfacesFile, normalizeSurface, MAX_SURFACES_PER_ROLE, '面');
    }

    loadFile(file, normalizeEntry, max, label) {
        if (!fs.existsSync(file)) return new Map();
        try {
            const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
            const { map, skipped } = normalizePartition(parsed, normalizeEntry, max);
            if (skipped > 0) this.loadWarnings.push(`${label}：已跳过 ${skipped} 条损坏记录`);
            return map;
        } catch (error) {
            this.quarantine(file, label, error);
            return new Map();
        }
    }

    // 坏档先隔离再重建：把坏文件改名成 .corrupt-<ts>，不让一条坏 JSON 把整个工作台拖死。
    quarantine(file, label, error) {
        const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
        const backup = `${file}.corrupt-${stamp}`;
        try {
            fs.renameSync(file, backup);
            this.loadWarnings.push(`${label}坏档已隔离：${path.basename(backup)}`);
        } catch (renameError) {
            this.loadWarnings.push(`${label}坏档隔离失败：${renameError.message || error.message}`);
        }
    }

    serialize(map) {
        const roles = {};
        for (const [key, list] of map) {
            if (Array.isArray(list) && list.length) roles[key] = list;
        }
        return { version: 1, roles };
    }

    persistObjects(previous, key) {
        try {
            fs.mkdirSync(path.dirname(this.objectsFile), { recursive: true });
            writeJsonAtomicSync(this.objectsFile, this.serialize(this.objects));
            return { ok: true };
        } catch (error) {
            if (previous === null) this.objects.delete(key);
            else this.objects.set(key, previous);
            console.warn('[工作台] 物件写盘失败，已回滚内存:', error.message);
            return { ok: false, error: error.message };
        }
    }

    persistSurfaces(previous, key) {
        try {
            fs.mkdirSync(path.dirname(this.surfacesFile), { recursive: true });
            writeJsonAtomicSync(this.surfacesFile, this.serialize(this.surfaces));
            return { ok: true };
        } catch (error) {
            if (previous === null) this.surfaces.delete(key);
            else this.surfaces.set(key, previous);
            console.warn('[工作台] 面写盘失败，已回滚内存:', error.message);
            return { ok: false, error: error.message };
        }
    }

    // 物件列表：最新在前；limit 钳制，0 合法。
    listObjects({ roleId = 'default', limit = 60 } = {}) {
        const key = normalizeRoleKey(roleId);
        const size = clampLimit(limit, MAX_OBJECTS_PER_ROLE, 60);
        if (size === 0) return [];
        const list = this.objects.get(key) || [];
        return list.slice(-size).reverse().map(cloneObject);
    }

    // 所有分区的物件快照（出口对账用：找出停在待批的摆放，不暴露内部 Map）
    allObjects() {
        const list = [];
        for (const [roleId, items] of this.objects) {
            for (const object of items) list.push({ roleId, object: cloneObject(object) });
        }
        return list;
    }

    // 面列表：最新在前；limit 钳制，0 合法。
    listSurfaces({ roleId = 'default', limit = 30 } = {}) {
        const key = normalizeRoleKey(roleId);
        const size = clampLimit(limit, MAX_SURFACES_PER_ROLE, 30);
        if (size === 0) return [];
        const list = this.surfaces.get(key) || [];
        return list.slice(-size).reverse().map(cloneSurface);
    }

    desktop({ roleId = 'default', objectLimit = 60, surfaceLimit = 30 } = {}) {
        const key = normalizeRoleKey(roleId);
        return {
            roleId: key,
            objects: this.listObjects({ roleId: key, limit: objectLimit }),
            surfaces: this.listSurfaces({ roleId: key, limit: surfaceLimit })
        };
    }

    getObject(roleId, id) {
        const key = normalizeRoleKey(roleId);
        const target = String(id === null || id === undefined ? '' : id).trim();
        if (!target) return null;
        const found = (this.objects.get(key) || []).find((entry) => entry.id === target);
        return found ? cloneObject(found) : null;
    }

    getSurface(roleId, id) {
        const key = normalizeRoleKey(roleId);
        const target = String(id === null || id === undefined ? '' : id).trim();
        if (!target) return null;
        const found = (this.surfaces.get(key) || []).find((entry) => entry.id === target);
        return found ? cloneSurface(found) : null;
    }

    // 新增物件：标题必填；同标题 + 同归属（类型/来源）视为重复，返回既有那条。
    addObject({ roleId = 'default', kind = 'text', title, source = '', ref = '', status = 'draft', tags = [] } = {}) {
        const key = normalizeRoleKey(roleId);
        const normalizedTitle = clampText(title, MAX_TITLE);
        if (!normalizedTitle) return { ok: false, error: '物件得有个标题' };
        const normalizedKind = kind === null || kind === undefined || kind === '' ? 'text' : String(kind);
        if (!OBJECT_KINDS.includes(normalizedKind)) return { ok: false, error: `未知的物件类型 ${normalizedKind}` };
        const normalizedStatus = status === null || status === undefined || status === '' ? 'draft' : String(status);
        if (!OBJECT_STATUSES.includes(normalizedStatus)) return { ok: false, error: `未知的物件状态 ${normalizedStatus}` };

        const list = this.objects.get(key) || [];
        const normalizedSource = clampText(source, MAX_SOURCE);
        const keyOfTitle = titleKey(normalizedTitle);
        const existing = list.find((entry) => titleKey(entry.title) === keyOfTitle
            && entry.kind === normalizedKind
            && entry.source === normalizedSource);
        if (existing) return { ok: true, object: cloneObject(existing), duplicated: true };

        const previous = list.length ? list.map(cloneObject) : (this.objects.has(key) ? [] : null);
        const now = this.now();
        const item = normalizeObject({
            id: makeObjectId(now),
            kind: normalizedKind,
            title: normalizedTitle,
            source: normalizedSource,
            ref,
            status: normalizedStatus,
            tags,
            createdAt: now,
            updatedAt: now
        });
        if (!list.length) this.objects.set(key, list);
        list.push(item);
        if (list.length > MAX_OBJECTS_PER_ROLE) {
            const evict = list.findIndex((entry) => entry.status === 'shelved' || entry.status === 'done');
            list.splice(evict >= 0 ? evict : 0, 1);
        }
        const saved = this.persistObjects(previous, key);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, object: cloneObject(item) };
    }

    // 新开一个面：标题必填；同标题且未完结视为重复，返回既有那条。
    addSurface({ roleId = 'default', title, goal = '', itemIds = [], steps = [] } = {}) {
        const key = normalizeRoleKey(roleId);
        const normalizedTitle = clampText(title, MAX_TITLE);
        if (!normalizedTitle) return { ok: false, error: '面得有个标题' };
        const list = this.surfaces.get(key) || [];
        const keyOfTitle = titleKey(normalizedTitle);
        const existing = list.find((entry) => titleKey(entry.title) === keyOfTitle && entry.status !== 'done');
        if (existing) return { ok: true, surface: cloneSurface(existing), duplicated: true };

        const previous = list.length ? list.map(cloneSurface) : (this.surfaces.has(key) ? [] : null);
        const now = this.now();
        const item = normalizeSurface({
            id: makeSurfaceId(now),
            title: normalizedTitle,
            goal,
            itemIds,
            steps,
            status: 'open',
            createdAt: now,
            updatedAt: now,
            lastTouchedAt: now
        });
        if (!list.length) this.surfaces.set(key, list);
        list.push(item);
        if (list.length > MAX_SURFACES_PER_ROLE) {
            const evict = list.findIndex((entry) => entry.status === 'done');
            list.splice(evict >= 0 ? evict : 0, 1);
        }
        const saved = this.persistSurfaces(previous, key);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, surface: cloneSurface(item) };
    }

    // 面的推进 / 挂物件 / 搁置 / 恢复 / 收口。
    stepSurface({ roleId = 'default', id, action = 'advance', itemId = '', label = '' } = {}) {
        const key = normalizeRoleKey(roleId);
        const target = String(id === null || id === undefined ? '' : id).trim();
        const list = this.surfaces.get(key) || [];
        const surface = target ? list.find((entry) => entry.id === target) : null;
        if (!surface) return { ok: false, error: '找不到这个面' };
        const act = String(action === null || action === undefined || action === '' ? 'advance' : action)
            .trim().toLowerCase();
        const previous = list.map(cloneSurface);
        const now = this.now();

        if (act === 'advance') {
            const step = surface.steps.find((entry) => entry.status === 'pending' || entry.status === 'failed');
            if (!step) return { ok: false, error: '没有待推进的步骤' };
            step.status = 'done';
            if (surface.status === 'waiting' || surface.status === 'paused') surface.status = 'open';
        } else if (act === 'add_step') {
            const text = clampText(label, MAX_TITLE);
            if (!text) return { ok: false, error: '新步骤得有个名字' };
            if (surface.steps.length >= MAX_STEPS) return { ok: false, error: `步骤已达上限（${MAX_STEPS} 步）` };
            surface.steps.push({ label: text, status: 'pending' });
        } else if (act === 'attach') {
            const objectId = clampText(itemId, MAX_ID);
            if (!objectId) return { ok: false, error: '缺要挂上的物件 id' };
            if (!(this.objects.get(key) || []).some((entry) => entry.id === objectId)) {
                return { ok: false, error: '桌面上找不到这个物件' };
            }
            if (surface.itemIds.includes(objectId)) return { ok: true, surface: cloneSurface(surface), duplicated: true };
            if (surface.itemIds.length >= MAX_ITEM_IDS) surface.itemIds.shift();
            surface.itemIds.push(objectId);
        } else if (act === 'wait') {
            surface.status = 'waiting';
        } else if (act === 'pause') {
            surface.status = 'paused';
        } else if (act === 'resume' || act === 'open') {
            surface.status = 'open';
        } else if (act === 'done') {
            surface.status = 'done';
        } else {
            return { ok: false, error: `未知动作 ${act}` };
        }

        surface.updatedAt = now;
        surface.lastTouchedAt = now;
        const saved = this.persistSurfaces(previous, key);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return { ok: true, surface: cloneSurface(surface) };
    }

    // 把成品摆到出口：记下这次的摆放（同一物件可摆多个出口）与出口属性；
    // 不可逆出口由调用方（路由 / 适配器）送进审批队列。
    placeObject({ roleId = 'default', id, outlet, idempotencyKey = '', status = '', approvalId = '', text = '', tag = '' } = {}) {
        const key = normalizeRoleKey(roleId);
        const target = String(id === null || id === undefined ? '' : id).trim();
        const list = this.objects.get(key) || [];
        const object = target ? list.find((entry) => entry.id === target) : null;
        if (!object) return { ok: false, code: 'not_found', error: '找不到这个物件' };
        const name = String(outlet === null || outlet === undefined ? '' : outlet).trim().toLowerCase();
        const attrs = OUTLETS[name];
        if (!attrs) return { ok: false, code: 'bad_request', error: `未知出口 ${name || '(空)'}` };

        const previous = list.map(cloneObject);
        const now = this.now();
        const placementStatus = PLACEMENT_STATUSES.includes(status)
            ? status
            : (attrs.requiresApproval ? 'pending_approval' : 'ready');
        const normalizedKey = clampText(idempotencyKey, 128);
        const normalizedApproval = clampText(approvalId, MAX_ID);
        object.outlet = name;
        object.placedAt = now;
        object.updatedAt = now;
        const existing = object.placements.find((entry) => entry.outlet === name);
        if (existing) {
            existing.at = now;
            existing.status = placementStatus;
            existing.idempotencyKey = normalizedKey || existing.idempotencyKey;
            if (normalizedApproval) existing.approvalId = normalizedApproval;
        } else {
            if (object.placements.length >= MAX_PLACEMENTS) object.placements.shift();
            object.placements.push({
                outlet: name,
                at: now,
                status: placementStatus,
                idempotencyKey: normalizedKey,
                approvalId: normalizedApproval,
                postId: '',
                reason: ''
            });
        }
        const saved = this.persistObjects(previous, key);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return {
            ok: true,
            object: cloneObject(object),
            outlet: { name, ...attrs },
            needsApproval: attrs.requiresApproval === true,
            payload: buildOutletPayload(object, name, { text, tag })
        };
    }

    // 审批有结果 / 过期后更新摆放状态（只更新已存在的出口记录）。
    markPlacement({ roleId = 'default', id, outlet, status, postId = '', approvalId = '', reason = '' } = {}) {
        const key = normalizeRoleKey(roleId);
        const target = String(id === null || id === undefined ? '' : id).trim();
        const list = this.objects.get(key) || [];
        const object = target ? list.find((entry) => entry.id === target) : null;
        if (!object) return { ok: false, error: '找不到这个物件' };
        const name = String(outlet === null || outlet === undefined ? '' : outlet).trim().toLowerCase();
        if (!OUTLETS[name]) return { ok: false, error: `未知出口 ${name || '(空)'}` };
        if (!PLACEMENT_STATUSES.includes(status)) return { ok: false, error: `未知摆放状态 ${status || '(空)'}` };
        const placement = object.placements.find((entry) => entry.outlet === name);
        if (!placement) return { ok: false, error: '这个物件还没摆到该出口' };

        const previous = list.map(cloneObject);
        const now = this.now();
        placement.status = status;
        if (postId) placement.postId = clampText(postId, MAX_ID);
        if (approvalId) placement.approvalId = clampText(approvalId, MAX_ID);
        if (reason) placement.reason = clampText(reason, 120);
        object.updatedAt = now;
        const saved = this.persistObjects(previous, key);
        if (!saved.ok) return { ok: false, error: `保存失败：${saved.error}` };
        return {
            ok: true,
            object: cloneObject(object),
            placement: { ...placement }
        };
    }

    // 给来源闸用：这个角色桌面上有没有东西（任意物件，或还没收口的面）。
    hasDesktopContent(roleId = 'default') {
        const key = normalizeRoleKey(roleId);
        if ((this.objects.get(key) || []).length > 0) return true;
        return (this.surfaces.get(key) || []).some((entry) => entry.status !== 'done');
    }

    // 桌面摘要（给提示词 / shadow 观测）：只列未收口的面与未成品的物件，最多各 limit 条。
    promptSummary(roleId = 'default', limit = PROMPT_LIMIT) {
        const key = normalizeRoleKey(roleId);
        const size = clampLimit(limit, PROMPT_LIMIT * 2, PROMPT_LIMIT);
        if (size === 0) return '';
        const surfaces = (this.surfaces.get(key) || [])
            .filter((entry) => entry.status !== 'done')
            .slice()
            .sort((a, b) => (b.lastTouchedAt || 0) - (a.lastTouchedAt || 0))
            .slice(0, size);
        const objects = (this.objects.get(key) || [])
            .filter((entry) => entry.status !== 'done')
            .slice()
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, size);
        if (!surfaces.length && !objects.length) return '';
        const lines = [];
        if (surfaces.length) {
            const items = surfaces.map((surface) => {
                const total = surface.steps.length;
                const done = surface.steps.filter((step) => step.status === 'done').length;
                const progress = total ? ` ${done}/${total}` : '';
                return `${clampText(surface.title, 24)}（${SURFACE_STATUS_LABELS[surface.status] || surface.status}${progress}）`;
            });
            lines.push(`摊开的面：${items.join('；')}`);
        }
        if (objects.length) {
            const items = objects.map((object) => (
                `${clampText(object.title, 24)}（${OBJECT_STATUS_LABELS[object.status] || object.status}）`
            ));
            lines.push(`手边物件：${items.join('；')}`);
        }
        return lines.join('\n');
    }
}

// 来源闸：主动开口前必须指得到一件具体来源物。
// 明确来源（闹钟 / 时间表 / 约定 / 视觉触发 / 显式 source）优先；否则看桌面有没有东西；
// 再退到最近对话。都没有就返回 ok:false —— 本轮不打扰用户。
function resolveProactiveSource({ options = {}, history = [], workbench = null, roleId = 'default' } = {}) {
    const opts = options && typeof options === 'object' ? options : {};
    const explicit = opts.source;
    if (typeof explicit === 'string' && explicit.trim()) return { ok: true, source: explicit.trim() };
    if (explicit && typeof explicit === 'object') {
        const label = explicit.type || explicit.ref || 'explicit';
        return { ok: true, source: clampText(label, MAX_SOURCE) || 'explicit' };
    }
    if (opts.alarm) return { ok: true, source: 'alarm' };
    if (opts.schedule) return { ok: true, source: 'schedule' };
    if (opts.appointment) return { ok: true, source: 'appointment' };
    if (opts.vision) return { ok: true, source: 'vision' };
    if (workbench && typeof workbench.hasDesktopContent === 'function') {
        try {
            if (workbench.hasDesktopContent(roleId)) return { ok: true, source: 'workbench' };
        } catch {
            // 桌面读失败按无来源处理
        }
    }
    if (Array.isArray(history)) {
        for (let i = history.length - 1; i >= 0; i--) {
            const message = history[i];
            if (!message || typeof message !== 'object') continue;
            const content = typeof message.content === 'string' ? message.content : message.text;
            if (typeof content === 'string' && content.trim()) return { ok: true, source: 'conversation' };
        }
    }
    return { ok: false, source: null };
}

const workbenchStore = new WorkbenchStore();

module.exports = {
    WorkbenchStore,
    workbenchStore,
    OUTLETS,
    PLACEMENT_STATUSES,
    OBJECT_KINDS,
    OBJECT_STATUSES,
    SURFACE_STATUSES,
    STEP_STATUSES,
    MAX_OBJECTS_PER_ROLE,
    MAX_SURFACES_PER_ROLE,
    MAX_ITEM_IDS,
    MAX_STEPS,
    MAX_TAGS,
    MAX_TITLE,
    PROMPT_LIMIT,
    clampText,
    clampLimit,
    normalizeRoleKey,
    buildOutletPayload,
    titleKey,
    resolveProactiveSource,
    DEFAULT_DIR
};

'use strict';

// 📮 她的求助信箱（SelfRequest）：把「她改自己」的四类动作，从「伸手就改」改成「先问你」。
//
// 四类（只有这四类，其余工具照旧）：
//   persona        想给自己写一版新人设
//   memory_weight  想调自己「背景设定」在说话里的权重
//   tool_forge     想给自己造一个工具（附代码）
//   evolution      想提一条进化诉求（能力边界卡住了）
//
// 你看到的是：对话右上角一个信封 + 未读数（QQ 那种红点）。点开能看她在求什么，批准 / 驳回。
// 批准的那一刻才真正生效——生效动作由宿主注入（见 buildAppliers），本模块只负责
// 「收件 / 计数 / 去重 / 配额 / 状态」，自己不认识 sessionManager、toolForge 这些。
//
// 频率与权限（电脑归你）：
//   1. 总开关 + 每类一个开关；
//   2. 每类每天能提几条（dailyMax），超了当场拒绝并记一次账——不排队、不弹窗、不打扰你；
//   3. 配置落 data/self_requests/<ownerKey>/config.json，界面上直接改；
//      环境变量 SELF_REQUEST / SELF_REQUEST_<CAT>_ENABLED / SELF_REQUEST_<CAT>_DAILY_MAX
//      只在还没有配置时当默认值，一旦落了配置就以配置为准。
//
// 落盘：data/self_requests/<ownerKey>/{requests.json, ledger.json, config.json}
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；单条坏记录跳过并记日志；写盘失败回滚内存；
//   2. 边界：limit / 条数 / 正文长度 / 配额全部钳制，0 是合法值（dailyMax=0 就是今天不许提，limit=0 就是返回空）；
//   3. 重复：同分类 + 同内容（+ 同权重）且还在 pending 的只留一条，重复提交不叠出第二条；
//   4. 远程：owner 键先归一（ownerKey），用户输入不拼路径；日志只打 id 与分类，不打正文。
//
// 第五类 budget（要 token 预算）：自主发言不再按「几次」卡，改成她申请额度、主人批额度。
// 这一类的 payload 是 { purpose（写进 detail）, tokens（amount）, forCategory }，
// 批准时由宿主注入的生效器写进 core/tokenBudget.js 的账本；额度到期不续就归零。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');
const { clampInt } = require('./recentActivity');
const { PROACTIVE_SCOPE, MAX_GRANT_TOKENS } = require('./tokenBudget');

const SCHEMA_VERSION = CURRENT_VERSIONS.selfRequest;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'self_requests');

const CATEGORIES = Object.freeze(['persona', 'memory_weight', 'tool_forge', 'evolution', 'budget']);
const CATEGORY_LABELS = Object.freeze({
  persona: '写人设',
  memory_weight: '调背景权重',
  tool_forge: '造工具',
  evolution: '提进化诉求',
  budget: '要 token 预算'
});
const STATUSES = Object.freeze(['pending', 'approved', 'rejected', 'expired']);

const MAX_RECORDS = 200;
const MAX_PENDING = 20;
const MAX_ENTRIES = 50;
const MAX_SUMMARY = 120;
const MAX_DETAIL = 20000;
const MAX_REASON = 200;
const MAX_NOTE = 200;
// 等她拍板最长 7 天：过期算「她当时的念头已经过去了」，红点不再挂着
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 100;
const MAX_DAILY = 20;
// budget 类的 payload 边界：她一次最多要 20 万 tokens（批准时主人可以批更多，上限看账本）
const MAX_REQUEST_TOKENS = 200000;

// 没有配置时的默认值：默认全开，但每类都留额度上限，提多了自己停
const DEFAULT_LIMITS = Object.freeze({
  persona: 2,
  memory_weight: 4,
  tool_forge: 2,
  evolution: 1,
  budget: 2
});

function todayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('');
}

// 正文类（代码 / 诉求）保留换行，只裁长度
function clampBody(value, max) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\r\n/g, '\n').trim();
  return Array.from(text).slice(0, max).join('');
}

// limit 钳制：非数字/负数按默认；0 合法（返回空）；null/undefined 不当作 0
function clampLimit(limit, max, fallback) {
  if (limit === null || limit === undefined || limit === '') return fallback;
  const value = Number(limit);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(max, Math.floor(value));
}

function normalizeCategory(raw) {
  const text = String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
  return CATEGORIES.includes(text) ? text : '';
}

function readFlag(value, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const text = String(value).trim().toLowerCase();
  if (['1', 'on', 'true', 'yes'].includes(text)) return true;
  if (['0', 'off', 'false', 'no'].includes(text)) return false;
  return fallback;
}

// 环境变量只当「还没落过配置时的默认值」：不覆盖你在界面上改过的设定
function defaultsFromEnv(env = process.env) {
  const src = env || {};
  const enabled = readFlag(src.SELF_REQUEST, true);
  const categories = {};
  CATEGORIES.forEach((category) => {
    const upper = category.toUpperCase();
    categories[category] = {
      enabled: readFlag(src[`SELF_REQUEST_${upper}_ENABLED`], true),
      dailyMax: clampInt(src[`SELF_REQUEST_${upper}_DAILY_MAX`], DEFAULT_LIMITS[category], 0, MAX_DAILY)
    };
  });
  return { enabled, categories };
}

function normalizeConfig(raw, defaults) {
  const base = defaults || defaultsFromEnv({});
  const src = raw && typeof raw === 'object' ? raw : {};
  const srcCategories = src.categories && typeof src.categories === 'object' ? src.categories : {};
  const categories = {};
  CATEGORIES.forEach((category) => {
    const item = srcCategories[category] && typeof srcCategories[category] === 'object' ? srcCategories[category] : {};
    const fallback = base.categories[category] || { enabled: true, dailyMax: DEFAULT_LIMITS[category] };
    categories[category] = {
      enabled: typeof item.enabled === 'boolean' ? item.enabled : fallback.enabled,
      dailyMax: clampInt(item.dailyMax, fallback.dailyMax, 0, MAX_DAILY)
    };
  });
  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : base.enabled,
    categories
  };
}

function emptyLedger(day) {
  return { day, counts: {}, total: 0, denied: 0, failed: 0, lastAt: 0, entries: [] };
}

function normalizeLedger(raw, day) {
  const base = emptyLedger(day);
  if (!raw || typeof raw !== 'object') return base;
  const sameDay = raw.day === day;
  const counts = {};
  if (sameDay && raw.counts && typeof raw.counts === 'object') {
    CATEGORIES.forEach((category) => {
      counts[category] = clampInt(raw.counts[category], 0, 0, 1e6);
    });
  }
  base.counts = counts;
  base.total = sameDay ? clampInt(raw.total, 0, 0, 1e6) : 0;
  base.denied = clampInt(raw.denied, 0, 0, 1e6);
  base.failed = clampInt(raw.failed, 0, 0, 1e6);
  base.lastAt = Number.isFinite(raw.lastAt) && raw.lastAt >= 0 ? raw.lastAt : 0;
  base.entries = Array.isArray(raw.entries)
    ? raw.entries.slice(-MAX_ENTRIES).map((entry) => {
      const item = entry && typeof entry === 'object' ? entry : {};
      return {
        at: Number.isFinite(item.at) && item.at >= 0 ? item.at : 0,
        category: normalizeCategory(item.category) || 'other',
        action: typeof item.action === 'string' ? item.action.slice(0, 16) : 'unknown',
        id: typeof item.id === 'string' ? item.id.slice(0, 40) : ''
      };
    })
    : [];
  return base;
}

function randomId() {
  return `sr_${Date.now().toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

// 去重键：同分类 + 同正文 + 同权重 → 同一条。只用来拦住「她连着提同一件事」
function dedupeKeyOf(category, detail, value) {
  return crypto.createHash('sha1')
    .update(`${category}\n${String(value === null || value === undefined ? '' : value)}\n${detail}`)
    .digest('hex');
}

function normalizeRecord(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const category = normalizeCategory(raw.category);
  if (!category) return null;
  const status = STATUSES.includes(raw.status) ? raw.status : 'pending';
  const createdAt = Number.isFinite(raw.createdAt) && raw.createdAt >= 0 ? raw.createdAt : now;
  const value = Number.isFinite(raw.value) ? Math.min(1, Math.max(0, raw.value)) : null;
  const context = raw.context && typeof raw.context === 'object' ? raw.context : {};
  const applied = raw.applied && typeof raw.applied === 'object'
    ? { ok: raw.applied.ok === true, message: clampText(raw.applied.message, MAX_NOTE) }
    : null;
  return {
    id: typeof raw.id === 'string' && /^sr_[a-z0-9_]{4,40}$/.test(raw.id) ? raw.id : randomId(),
    category,
    status,
    summary: clampText(raw.summary, MAX_SUMMARY),
    detail: clampBody(raw.detail, MAX_DETAIL),
    value,
    // budget 类专用：要多少 token、批几天、花在哪一类上（其余类恒为 0/1/空）
    amount: clampInt(raw.amount, 0, 0, MAX_REQUEST_TOKENS),
    target: typeof raw.target === 'string' ? raw.target.slice(0, 24) : '',
    reason: clampText(raw.reason, MAX_REASON),
    scope: typeof raw.scope === 'string' ? raw.scope.slice(0, 24) : '',
    context: {
      sessionId: typeof context.sessionId === 'string' ? context.sessionId.slice(0, 80) : '',
      scope: typeof context.scope === 'string' ? context.scope.slice(0, 24) : ''
    },
    key: typeof raw.key === 'string' ? raw.key.slice(0, 64) : '',
    seen: raw.seen === true,
    createdAt,
    updatedAt: Number.isFinite(raw.updatedAt) && raw.updatedAt >= 0 ? raw.updatedAt : createdAt,
    decidedAt: Number.isFinite(raw.decidedAt) && raw.decidedAt > 0 ? raw.decidedAt : null,
    decidedBy: typeof raw.decidedBy === 'string' ? raw.decidedBy.slice(0, 60) : '',
    note: clampText(raw.note, MAX_NOTE),
    applied
  };
}

function fail(code, reason, extra = {}) {
  return { success: false, code, reason, ...extra };
}

class SelfRequestStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.defaults = options.defaults || defaultsFromEnv(options.env || process.env);
    // 批准后真正生效的动作：{ [category]: (record, operator) => {ok, message} }，由宿主注入
    this.appliers = options.appliers || {};
    // 进程内档缓存：红点每轮要查未读数，不能每轮都 JSON.parse 一遍
    this.cache = new Map();
  }

  dirOf(ownerId) {
    const key = String(ownerId === null || ownerId === undefined ? '' : ownerId).trim();
    if (!key) return null;
    return path.join(this.rootDir, ownerKey(key));
  }

  // 读档：不存在按空处理；损坏先备份 .corrupt-<ts> 再按空重建，不打断整批
  readJson(file) {
    if (!fs.existsSync(file)) return { exists: false, data: null, corrupt: false };
    try {
      return { exists: true, data: JSON.parse(fs.readFileSync(file, 'utf8')), corrupt: false };
    } catch (error) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (renameError) {
        console.warn(`[求助信箱] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[求助信箱] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return { exists: false, data: null, corrupt: true };
    }
  }

  writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(data, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[求助信箱] 写盘失败（${path.basename(file)}）: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  // 一次读齐三份档（带进程内缓存，写盘后同步更新）
  stateOf(ownerId) {
    const dir = this.dirOf(ownerId);
    if (!dir) return null;
    const cached = this.cache.get(dir);
    if (cached) {
      // 跨天要把当天配额清零，否则缓存会让「明天还能提」永远不生效
      const today = todayKey(this.now());
      if (cached.ledgerDay !== today) {
        cached.ledger.counts = {};
        cached.ledger.total = 0;
        cached.ledger.day = today;
        cached.ledgerDay = today;
        this.commit(cached);
      }
      return cached;
    }

    const now = this.now();
    const nowMs = now.getTime();
    const requestsFile = path.join(dir, 'requests.json');
    const ledgerFile = path.join(dir, 'ledger.json');
    const configFile = path.join(dir, 'config.json');

    const requestsRaw = this.readJson(requestsFile);
    const list = Array.isArray(requestsRaw.data && requestsRaw.data.requests)
      ? requestsRaw.data.requests
      : [];
    const requests = list
      .map((item) => normalizeRecord(item, nowMs))
      .filter(Boolean)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_RECORDS);

    const ledgerDay = todayKey(now);
    const ledgerRaw = this.readJson(ledgerFile);
    const ledger = normalizeLedger(ledgerRaw.data, ledgerDay);

    const configRaw = this.readJson(configFile).data;
    const config = normalizeConfig(configRaw, this.defaults);

    const state = {
      dir,
      requestsFile,
      ledgerFile,
      configFile,
      requests,
      ledger,
      config,
      ledgerDay
    };
    this.cache.set(dir, state);
    return state;
  }

  // 落盘失败就回滚内存：宁可这次不生效，也不能「界面说有、盘上没有」
  commit(state) {
    const requestsOk = this.writeJson(state.requestsFile, { requests: state.requests });
    if (!requestsOk.ok) return requestsOk;
    const ledgerOk = this.writeJson(state.ledgerFile, state.ledger);
    if (!ledgerOk.ok) return ledgerOk;
    return { ok: true };
  }

  rollback(state, snapshot) {
    state.requests = snapshot.requests;
    state.ledger = snapshot.ledger;
    state.config = snapshot.config;
  }

  snapshotOf(state) {
    return {
      requests: state.requests.map((item) => ({ ...item })),
      ledger: { ...state.ledger, counts: { ...state.ledger.counts }, entries: state.ledger.entries.slice() },
      config: { enabled: state.config.enabled, categories: JSON.parse(JSON.stringify(state.config.categories)) }
    };
  }

  // 懒过期：pending 放太久就作废，红点不会一直挂着
  expireStale(state) {
    const nowMs = this.now().getTime();
    let changed = false;
    state.requests = state.requests.map((record) => {
      if (record.status !== 'pending') return record;
      if (nowMs - record.createdAt < PENDING_TTL_MS) return record;
      changed = true;
      return { ...record, status: 'expired', seen: true, decidedAt: nowMs, updatedAt: nowMs };
    });
    return changed;
  }

  countOf(state) {
    let pending = 0;
    let unread = 0;
    state.requests.forEach((record) => {
      if (record.status === 'pending') pending += 1;
      if (!record.seen) unread += 1;
    });
    return { pending, unread, total: state.requests.length };
  }

  // 今天这个分类还能提几条（0 = 不许提；dailyMax=0 与「提满了」在界面上都显示 0，但理由不同）
  remainingOf(state, category) {
    const limit = state.config.categories[category] ? state.config.categories[category].dailyMax : 0;
    const used = clampInt(state.ledger.counts[category], 0, 0, 1e6);
    return Math.max(0, limit - used);
  }

  isOpen(ownerId, category) {
    const state = this.stateOf(ownerId);
    if (!state) return { ok: false, code: 'no_owner', reason: '缺少归属，收不了件' };
    const name = normalizeCategory(category);
    if (!name) return { ok: false, code: 'bad_category', reason: '不认识这类求助' };
    if (!state.config.enabled) return { ok: false, code: 'master_off', reason: '求助通道总开关关着' };
    const item = state.config.categories[name];
    if (!item || !item.enabled) return { ok: false, code: 'category_off', reason: `「${CATEGORY_LABELS[name]}」这类求助关着` };
    return { ok: true, state, category: name };
  }

  // 她提交一条求助
  submit(input = {}) {
    const ownerId = input.ownerId;
    const opened = this.isOpen(ownerId, input.category);
    if (!opened.ok) return fail(opened.code, opened.reason);
    const { state, category } = opened;
    const nowMs = this.now().getTime();

    const detail = clampBody(input.detail, MAX_DETAIL);
    let value = null;
    if (category === 'memory_weight') {
      const raw = Number(input.value);
      if (!Number.isFinite(raw)) return fail('bad_value', '背景权重需要一个 0~1 之间的数');
      value = Math.min(1, Math.max(0, raw));
    }
    // budget 类：要多少 token 必须说清楚（批多少由主人定，额度不过期）
    let amount = 0;
    let target = '';
    if (category === 'budget') {
      const rawTokens = Number(input.amount === undefined || input.amount === null ? input.tokens : input.amount);
      if (!Number.isFinite(rawTokens) || rawTokens <= 0) {
        return fail('bad_amount', '得说清楚想要多少 token（正整数）');
      }
      amount = clampInt(rawTokens, 1, 1, MAX_REQUEST_TOKENS);
      target = clampText(input.forCategory || input.target || 'proactive', 24) || 'proactive';
    }
    if (!detail && category !== 'memory_weight') return fail('empty_detail', '得说清楚要改什么，空的我拿不准');

    const remaining = this.remainingOf(state, category);
    if (remaining <= 0) {
      state.ledger.denied += 1;
      state.ledger.lastAt = nowMs;
      state.ledger.entries = state.ledger.entries.concat([{ at: nowMs, category, action: 'denied', id: '' }]).slice(-MAX_ENTRIES);
      this.commit(state);
      const limit = state.config.categories[category].dailyMax;
      return fail('quota', limit <= 0
        ? `这类求助你暂时没给额度（每日上限 0 条），先别想了`
        : `今天这类求助已经提满 ${limit} 条了，明天再说`, { dailyMax: limit });
    }

    const pendingCount = state.requests.filter((item) => item.status === 'pending').length;
    if (pendingCount >= MAX_PENDING) {
      return fail('too_many_pending', `你那儿已经压着 ${pendingCount} 条没看，先等你看完再提`);
    }

    // 去重键：budget 把要的钱数也算进去——同一个用途换个金额就是另一件事
    const key = dedupeKeyOf(category, detail, category === 'budget' ? amount : value);
    const duplicate = state.requests.find((item) => item.status === 'pending' && item.key === key);
    if (duplicate) {
      return fail('duplicate', '同一件事你那儿还挂着没回，我不重复问了', { id: duplicate.id });
    }

    const summary = clampText(input.summary, MAX_SUMMARY)
      || clampText(detail, MAX_SUMMARY)
      || (category === 'budget' ? `想要 ${amount} tokens 用来开口` : `把自己的背景权重调到 ${value}`);
    const record = {
      id: randomId(),
      category,
      status: 'pending',
      summary,
      detail,
      value,
      amount,
      target,
      reason: clampText(input.reason, MAX_REASON),
      scope: clampText(input.scope, 24),
      context: {
        sessionId: clampText(input.context && input.context.sessionId, 80),
        scope: clampText(input.context && input.context.scope, 24)
      },
      key,
      seen: false,
      createdAt: nowMs,
      updatedAt: nowMs,
      decidedAt: null,
      decidedBy: '',
      note: '',
      applied: null
    };

    const snapshot = this.snapshotOf(state);
    state.requests.unshift(record);
    if (state.requests.length > MAX_RECORDS) state.requests.length = MAX_RECORDS;
    state.ledger.counts[category] = clampInt(state.ledger.counts[category], 0, 0, 1e6) + 1;
    state.ledger.total += 1;
    state.ledger.lastAt = nowMs;
    state.ledger.entries = state.ledger.entries.concat([{ at: nowMs, category, action: 'submit', id: record.id }]).slice(-MAX_ENTRIES);

    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return fail('write_failed', '落盘失败，这次没记下来');
    }
    return {
      success: true,
      id: record.id,
      category,
      status: 'pending',
      summary,
      remaining: Math.max(0, remaining - 1),
      message: `已经把「${CATEGORY_LABELS[category]}」这件事放进你的信箱里了，等你回。`
    };
  }

  // 信箱列表：默认只看 pending，也可以看全部
  list(input = {}) {
    const state = this.stateOf(input.ownerId);
    if (!state) return { success: false, code: 'no_owner', reason: '缺少归属' };
    const expired = this.expireStale(state);
    if (expired) this.commit(state);
    const status = STATUSES.includes(String(input.status || '').trim()) ? String(input.status).trim() : '';
    const limit = clampLimit(input.limit, MAX_LIST_LIMIT, DEFAULT_LIST_LIMIT);
    const filtered = status ? state.requests.filter((item) => item.status === status) : state.requests;
    const items = limit === 0 ? [] : filtered.slice(0, limit);
    return {
      success: true,
      count: filtered.length,
      requests: items,
      counts: this.countOf(state),
      config: state.config,
      ledger: {
        day: state.ledger.day,
        counts: { ...state.ledger.counts },
        denied: state.ledger.denied
      }
    };
  }

  // 红点只问这一个数
  counts(ownerId) {
    const state = this.stateOf(ownerId);
    if (!state) return { pending: 0, unread: 0, total: 0 };
    if (this.expireStale(state)) this.commit(state);
    return this.countOf(state);
  }

  // 标记已读：不传 ids 就是把所有未读清掉
  markSeen(input = {}) {
    const state = this.stateOf(input.ownerId);
    if (!state) return fail('no_owner', '缺少归属');
    const ids = Array.isArray(input.ids) ? input.ids.map((id) => String(id || '').trim()).filter(Boolean) : [];
    const only = new Set(ids);
    const snapshot = this.snapshotOf(state);
    let changed = 0;
    state.requests = state.requests.map((record) => {
      if (record.seen) return record;
      if (only.size && !only.has(record.id)) return record;
      changed += 1;
      return { ...record, seen: true, updatedAt: this.now().getTime() };
    });
    if (!changed) return { success: true, changed: 0, counts: this.countOf(state) };
    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return fail('write_failed', '落盘失败，已读状态没记住');
    }
    return { success: true, changed, counts: this.countOf(state) };
  }

  // 批准 / 驳回。批准才真正调用宿主注入的生效器；生效失败就退回 pending，不假装成功
  async decide(input = {}) {
    const ownerId = input.ownerId;
    const state = this.stateOf(ownerId);
    if (!state) return fail('no_owner', '缺少归属');
    const id = String(input.id || '').trim();
    const record = state.requests.find((item) => item.id === id);
    if (!record) return fail('not_found', '找不到这条求助');
    if (record.status !== 'pending') return fail('closed', '这条已经有结果了', { status: record.status });

    const action = String(input.action || '').trim();
    if (action !== 'approve' && action !== 'reject') return fail('bad_action', '只认批准或驳回');
    const nowMs = this.now().getTime();
    const operator = input.operator && typeof input.operator === 'object' ? input.operator : {};
    const by = clampText(input.by || operator.username || '', 60);
    const note = clampText(input.note, MAX_NOTE);

    if (action === 'reject') {
      const snapshot = this.snapshotOf(state);
      const next = state.requests.map((item) => (item.id === id
        ? { ...item, status: 'rejected', seen: true, decidedAt: nowMs, updatedAt: nowMs, decidedBy: by, note }
        : item));
      state.requests = next;
      state.ledger.entries = state.ledger.entries.concat([{ at: nowMs, category: record.category, action: 'reject', id }]).slice(-MAX_ENTRIES);
      const written = this.commit(state);
      if (!written.ok) {
        this.rollback(state, snapshot);
        return fail('write_failed', '落盘失败，这次驳回没记住');
      }
      return { success: true, id, status: 'rejected', counts: this.countOf(state) };
    }

    const applier = this.appliers[record.category];
    if (typeof applier !== 'function') {
      return fail('no_applier', `「${CATEGORY_LABELS[record.category]}」这类求助还没接上生效通道`, { id });
    }

    // budget 类可以当场改额度：她借 8000 你只给 3000，就按 3000 批（其余类不支持改）
    let effective = record;
    if (record.category === 'budget' && input.patch && typeof input.patch === 'object') {
      const patch = input.patch;
      effective = {
        ...record,
        amount: clampInt(patch.tokens === undefined ? patch.amount : patch.tokens, record.amount, 0, MAX_GRANT_TOKENS)
      };
    }

    let applied;
    try {
      applied = await applier(effective, operator);
    } catch (error) {
      applied = { ok: false, message: error && error.message ? error.message : '执行出错' };
    }
    if (!applied || applied.ok !== true) {
      // 生效失败：求助仍是 pending（你可以修好再批一次），账本记一次失败
      const message = (applied && applied.message) || '执行失败';
      state.ledger.failed += 1;
      state.ledger.entries = state.ledger.entries.concat([{ at: nowMs, category: record.category, action: 'apply_failed', id }]).slice(-MAX_ENTRIES);
      this.commit(state);
      return { success: false, code: 'apply_failed', reason: message, id, status: 'pending' };
    }

    const snapshot = this.snapshotOf(state);
    state.requests = state.requests.map((item) => (item.id === id
      ? {
        ...item,
        status: 'approved',
        seen: true,
        decidedAt: nowMs,
        updatedAt: nowMs,
        decidedBy: by,
        note,
        applied: { ok: true, message: clampText(applied.message, MAX_NOTE) }
      }
      : item));
    state.ledger.entries = state.ledger.entries.concat([{ at: nowMs, category: record.category, action: 'approve', id }]).slice(-MAX_ENTRIES);
    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return fail('write_failed', '已经生效了，但落盘失败，状态没记住');
    }
    return {
      success: true,
      id,
      status: 'approved',
      message: clampText(applied.message, MAX_NOTE),
      counts: this.countOf(state)
    };
  }

  // 权限管理：开关与每日额度都在这里改，落盘后立即生效
  setConfig(input = {}) {
    const state = this.stateOf(input.ownerId);
    if (!state) return fail('no_owner', '缺少归属');
    const patch = input.config && typeof input.config === 'object' ? input.config : {};
    const next = normalizeConfig({
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : state.config.enabled,
      categories: Object.assign({}, state.config.categories, patch.categories || {})
    }, this.defaults);

    const snapshot = this.snapshotOf(state);
    state.config = next;
    const written = this.writeJson(state.configFile, next);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return fail('write_failed', '权限设置没存上');
    }
    return { success: true, config: next };
  }

  configOf(ownerId) {
    const state = this.stateOf(ownerId);
    return state ? state.config : normalizeConfig(null, this.defaults);
  }
}

// 批准后真正生效的动作。宿主把会话 / 工具锻造 / 进化提案 / 人设演化的实例递进来，
// 本模块只管「按分类调一下」，不认识它们内部怎么工作。
// 每个生效器返回 { ok, message }：ok=false 时求助会退回 pending，你能再试一次。
function buildAppliers(deps = {}) {
  const { sessionManager, toolForge, evolutionStore, personaEvolution, authModule, tokenBudget } = deps;
  return {
    memory_weight: (record) => {
      if (!sessionManager || typeof sessionManager.updateSession !== 'function') {
        return { ok: false, message: '会话模块没接上，改不了' };
      }
      const sessionId = record.context && record.context.sessionId;
      if (!sessionId) return { ok: false, message: '这条求助没带会话，不知道改哪一个' };
      if (typeof sessionManager.getSession === 'function' && !sessionManager.getSession(sessionId)) {
        return { ok: false, message: '那个会话已经不在了' };
      }
      if (!Number.isFinite(record.value)) return { ok: false, message: '这条求助没带权重值' };
      const updated = sessionManager.updateSession(sessionId, { backgroundWeight: record.value });
      if (!updated) return { ok: false, message: '会话写不进去，这次没改成' };
      return { ok: true, message: `背景权重已调成 ${record.value}` };
    },

    tool_forge: (record) => {
      if (!toolForge || typeof toolForge.save !== 'function') {
        return { ok: false, message: '工具锻造没接上' };
      }
      const result = toolForge.save(record.detail);
      if (!result || result.ok !== true) {
        const reason = result && (result.reason || result.reasonText) ? (result.reason || result.reasonText) : '代码没过校验';
        return { ok: false, message: `这份代码没过校验：${clampText(reason, 120)}` };
      }
      return { ok: true, message: `工具 ${result.tool ? result.tool.name : ''} 已经接上，下一轮就能用` };
    },

    evolution: (record) => {
      if (!evolutionStore || typeof evolutionStore.submit !== 'function') {
        return { ok: false, message: '进化提案通道没接上' };
      }
      const result = evolutionStore.submit({
        title: record.summary,
        need: record.detail,
        why: record.reason || record.summary,
        scope: record.scope || 'other',
        source: 'role'
      });
      if (!result || result.success !== true) {
        return { ok: false, message: (result && result.error) || '提案没写进去' };
      }
      return { ok: true, message: `提案已记下（${result.id}），等外部开发者接` };
    },

    persona: async (record, operator) => {
      if (!personaEvolution || typeof personaEvolution.evolve !== 'function') {
        return { ok: false, message: '人设演化模块没接上' };
      }
      const sessionId = record.context && record.context.sessionId;
      if (!sessionId) return { ok: false, message: '这条求助没带会话，不知道给哪个角色写人设' };
      if (!sessionManager || typeof sessionManager.ensureSessionUser !== 'function') {
        return { ok: false, message: '会话模块没接上' };
      }
      const username = clampText(operator && operator.username, 60);
      if (!username) return { ok: false, message: '不知道批准的是哪个账号，人设演化不敢写' };
      const userData = sessionManager.ensureSessionUser(sessionId, username);
      if (!userData) return { ok: false, message: '这个账号在这个会话里没有档案' };
      const custom = authModule && typeof authModule.getCustomApiConfigRaw === 'function'
        ? authModule.getCustomApiConfigRaw(username)
        : null;
      const userApiConfig = custom && custom.enabled && custom.apiUrl ? custom : null;
      const result = await personaEvolution.evolve({
        sessionId,
        userId: userData.userId,
        userApiConfig,
        instruction: record.detail
      });
      if (!result || result.applied !== true) {
        const reason = result && result.reason === 'no_change'
          ? '她写出来的跟现在这版差不多，没有真的改动'
          : '这次没写出新版人设';
        return { ok: false, message: reason };
      }
      return { ok: true, message: '新版人设已经写下了（旧版还在，可以回滚）' };
    },

    // 要 token 预算：批准那一刻写进 core/tokenBudget.js 的账本，到期不续就归零。
    // 额度统一记在 PROACTIVE_SCOPE（机器一份）：网页端与 QQ 端共用，谁批的都进同一个罐子
    budget: (record, operator) => {
      if (!tokenBudget || typeof tokenBudget.grant !== 'function') {
        return { ok: false, message: 'token 预算账本没接上' };
      }
      const tokens = clampInt(record.amount, 0, 0, MAX_GRANT_TOKENS);
      if (tokens <= 0) return { ok: false, message: '这条申请没写要多少 token' };
      const result = tokenBudget.grant({
        ownerId: PROACTIVE_SCOPE,
        category: record.target || 'proactive',
        tokens,
        by: clampText(operator && operator.username, 60),
        purpose: record.detail || record.summary
      });
      if (!result || result.success !== true) {
        return { ok: false, message: (result && result.reason) || '额度没批下来' };
      }
      return {
        ok: true,
        message: `批了 ${tokens} tokens，不过期，用完为止（现在剩 ${result.remaining}）`
      };
    }
  };
}

module.exports = {
  SelfRequestStore,
  buildAppliers,
  defaultsFromEnv,
  normalizeConfig,
  CATEGORIES,
  CATEGORY_LABELS,
  STATUSES,
  DEFAULT_LIMITS,
  MAX_DAILY,
  MAX_DETAIL,
  MAX_REQUEST_TOKENS,
  PENDING_TTL_MS
};

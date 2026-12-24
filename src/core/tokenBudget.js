'use strict';

// 💰 token 预算账本：把「自主发言」这类「花主人的钱、说她自己的话」的动作，
// 从「固定几次配额」改成「她提申请 → 主人批额度 → 她在额度里自由开口」。
//
// 为什么要改成钱而不是次数：
//   一次主动开口不是固定成本——她可能只想一句「在吗」，也可能翻半天记忆写一大段，
//   按次数算永远算不准。按 token 算，主人批的是「你最多能花多少」，她自己决定怎么花。
//
// 语义：
//   1. 批了就一直在账上，**不过期**，直到花完为止；想收回就再批一个更小的额度覆盖，
//      或者直接改档（remaining 清零）；
//   2. 开口前先预扣一笔估算，说完按估算结算（真实 usage 目前只有 UnifiedAPI 响应体里有，
//      narrator 这条链路拿不到，所以这里的数字一律是「估算」，不是账单）；
//   3. 额度用完 = 不思考、不成文、不开口。不是「先想了再拦」，那等于白烧钱。
//
// 落盘：data/token_budget/<ownerKey>/budget.json
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败回滚内存；
//   2. 边界：tokens / estimate 全部钳制，0 是合法值（额度 0 = 不许花）；
//   3. 重复：同类再批一次按叠加算，总额封顶，不会因为重复点两下翻倍到天上；
//   4. 远程：owner 键先归一，用户输入不拼路径；日志只打键与数字，不打用途正文。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');
const { clampInt } = require('./recentActivity');

const SCHEMA_VERSION = CURRENT_VERSIONS.tokenBudget;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'token_budget');

// 目前只有自主发言要花钱；留扩展位（记忆巩固、主动检索之类以后可以并进来）
const CATEGORIES = Object.freeze(['proactive']);
const DEFAULT_CATEGORY = 'proactive';
const CATEGORY_LABELS = Object.freeze({ proactive: '自主发言' });

// 🏠 那份额度记在谁名下：整台机器一份，不按聊天对象拆。
// 理由：主动开口走的是同一份 API 配置（同一个钱包），网页端与 QQ 端花的是同一笔钱；
// 拆成两份会出现「网页批了、QQ 还是哑的」。所以申请仍进各自的信箱（owner 键不变），
// 批下来的额度统一记在这个键上，两边共用、一起扣。
const PROACTIVE_SCOPE = 'machine';

// 一次批准的上限（也是余额上限）：主人自己掏钱，批多少他说了算，
// 这里只兜「手滑多按几个零」那类事故——真要给更多，分几次批也一样。
const MAX_GRANT_TOKENS = 2000000;
const SPEND_LOG_LIMIT = 100;
const MAX_PURPOSE = 120;
const MAX_BY = 60;

function clampTokens(value, fallback = 0) {
  return clampInt(value, fallback, 0, MAX_GRANT_TOKENS);
}

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

function normalizeCategory(raw) {
  const text = String(raw === null || raw === undefined ? '' : raw).trim().toLowerCase();
  return CATEGORIES.includes(text) ? text : DEFAULT_CATEGORY;
}

function fail(code, reason, extra = {}) {
  return { success: false, code, reason, ...extra };
}

function emptyState(owner) {
  return {
    owner,
    allowances: {},
    spends: [],
    totals: { granted: 0, spent: 0 }
  };
}

// 读档兜底：字段类型不对就当没有。额度没有到期这回事——批了就一直在账上，直到花完
function normalizeState(raw, owner) {
  const base = emptyState(owner);
  if (!raw || typeof raw !== 'object') return base;
  const src = raw.allowances && typeof raw.allowances === 'object' ? raw.allowances : {};
  CATEGORIES.forEach((category) => {
    const item = src[category];
    if (!item || typeof item !== 'object') return;
    // 老档里可能还留着 expiresAt（早期按天归零的版本），这里直接无视：余额不因日期消失
    base.allowances[category] = {
      tokens: clampTokens(item.tokens),
      remaining: clampTokens(item.remaining),
      grantedAt: Number.isFinite(item.grantedAt) && item.grantedAt > 0 ? item.grantedAt : 0,
      by: clampText(item.by, MAX_BY),
      purpose: clampText(item.purpose, MAX_PURPOSE),
      grants: clampInt(item.grants, 0, 0, 1e6)
    };
  });
  const totals = raw.totals && typeof raw.totals === 'object' ? raw.totals : {};
  base.totals = {
    granted: clampInt(totals.granted, 0, 0, 1e12),
    spent: clampInt(totals.spent, 0, 0, 1e12)
  };
  base.spends = Array.isArray(raw.spends)
    ? raw.spends.slice(-SPEND_LOG_LIMIT).map((entry) => {
      const item = entry && typeof entry === 'object' ? entry : {};
      return {
        at: Number.isFinite(item.at) && item.at > 0 ? item.at : 0,
        category: normalizeCategory(item.category),
        tokens: clampTokens(item.tokens),
        estimated: item.estimated !== false
      };
    })
    : [];
  return base;
}

class TokenBudgetStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    // 自主发言每轮都要问一次余额，不能每次都读盘
    this.cache = new Map();
  }

  dirOf(ownerId) {
    const key = String(ownerId === null || ownerId === undefined ? '' : ownerId).trim();
    // 没有归属时退回 anon：宁可谁都花不到，也不把额度和别人的混在一起
    return path.join(this.rootDir, ownerKey(key));
  }

  // 读档：不存在按空处理；损坏先备份 .corrupt-<ts> 再重建，不打断调用方
  readJson(file) {
    if (!fs.existsSync(file)) return { exists: false, data: null };
    try {
      return { exists: true, data: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (error) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (renameError) {
        console.warn(`[token预算] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[token预算] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return { exists: false, data: null };
    }
  }

  writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(data, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[token预算] 写盘失败（${path.basename(file)}）: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  stateOf(ownerId) {
    const dir = this.dirOf(ownerId);
    const cached = this.cache.get(dir);
    if (cached) return cached;
    const key = path.basename(dir);
    const file = path.join(dir, 'budget.json');
    const raw = this.readJson(file);
    const state = normalizeState(raw.data, key);
    state.dir = dir;
    state.file = file;
    this.cache.set(dir, state);
    return state;
  }

  commit(state) {
    const written = this.writeJson(state.file, {
      owner: state.owner,
      allowances: state.allowances,
      spends: state.spends,
      totals: state.totals
    });
    if (!written.ok) return written;
    return { ok: true };
  }

  snapshotOf(state) {
    return {
      allowances: JSON.parse(JSON.stringify(state.allowances)),
      spends: state.spends.slice(),
      totals: { ...state.totals }
    };
  }

  rollback(state, snapshot) {
    state.allowances = snapshot.allowances;
    state.spends = snapshot.spends;
    state.totals = snapshot.totals;
  }

  // 主人批额度：同一类别再批按叠加算，总额封顶；批了就一直有效，直到花完
  grant(input = {}) {
    const ownerId = input.ownerId;
    if (ownerId === null || ownerId === undefined || !String(ownerId).trim()) {
      return fail('no_owner', '缺少归属，批不了额度');
    }
    const tokens = clampTokens(input.tokens);
    if (tokens <= 0) return fail('bad_tokens', '额度得是个正整数');
    const category = normalizeCategory(input.category);
    const state = this.stateOf(ownerId);
    const nowMs = this.now().getTime();
    const snapshot = this.snapshotOf(state);

    const prev = state.allowances[category];
    const prevRemaining = prev ? clampTokens(prev.remaining) : 0;
    const nextRemaining = Math.min(MAX_GRANT_TOKENS, prevRemaining + tokens);

    state.allowances[category] = {
      tokens: Math.min(MAX_GRANT_TOKENS, (prev ? clampTokens(prev.tokens) : 0) + tokens),
      remaining: nextRemaining,
      grantedAt: nowMs,
      by: clampText(input.by, MAX_BY),
      purpose: clampText(input.purpose, MAX_PURPOSE),
      grants: clampInt(prev ? prev.grants : 0, 0, 0, 1e6) + 1
    };
    state.totals.granted += tokens;

    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return fail('write_failed', '额度没记到账上，这次不算');
    }
    console.log(`[token预算] ${state.owner} 批准 ${tokens} tokens（${CATEGORY_LABELS[category]}，剩 ${nextRemaining}，不过期）`);
    return {
      success: true,
      category,
      granted: tokens,
      remaining: nextRemaining
    };
  }

  remaining(ownerId, category) {
    const state = this.stateOf(ownerId);
    const item = state.allowances[normalizeCategory(category)];
    if (!item) return 0;
    return clampTokens(item.remaining);
  }

  canSpend(ownerId, category, estimate = 1) {
    const need = Math.max(1, clampTokens(estimate, 1));
    return this.remaining(ownerId, category) >= need;
  }

  // 预扣：不够整笔就一笔都不扣（不做「扣一半让他勉强开口」），够才扣并落盘
  reserve(ownerId, category, estimate) {
    const name = normalizeCategory(category);
    const need = Math.max(1, clampTokens(estimate, 1));
    const state = this.stateOf(ownerId);
    const item = state.allowances[name];
    if (!item) {
      return { ok: false, code: 'budget_exhausted', reason: '账上没有额度了', remaining: 0 };
    }
    const left = clampTokens(item.remaining);
    if (left < need) {
      return { ok: false, code: 'budget_exhausted', reason: '余额不够这一次了', remaining: left };
    }
    const snapshot = this.snapshotOf(state);
    item.remaining = left - need;
    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return { ok: false, code: 'write_failed', reason: '额度没扣成，这次先不说', remaining: left };
    }
    return { ok: true, reserved: need, remaining: item.remaining };
  }

  // 结算：实际（估算）花得比预扣少就把差额退回，多花的再从余额里补，补不满就欠着记 0
  settle(ownerId, category, reserved, actual) {
    const name = normalizeCategory(category);
    const used = clampTokens(actual, 0);
    const held = clampTokens(reserved, 0);
    const state = this.stateOf(ownerId);
    const item = state.allowances[name];
    if (!item) return { ok: false, code: 'budget_exhausted', reason: '没有可结算的额度' };

    const snapshot = this.snapshotOf(state);
    const left = clampTokens(item.remaining);
    const refund = Math.max(0, held - used);
    const extra = Math.max(0, used - held);
    item.remaining = Math.min(MAX_GRANT_TOKENS, left + refund - Math.min(extra, left));
    state.totals.spent += used;
    state.spends = state.spends.concat([{
      at: this.now().getTime(),
      category: name,
      tokens: used,
      estimated: true
    }]).slice(-SPEND_LOG_LIMIT);

    const written = this.commit(state);
    if (!written.ok) {
      this.rollback(state, snapshot);
      return { ok: false, code: 'write_failed', reason: '结算没落盘，余额按预扣算' };
    }
    return { ok: true, spent: used, remaining: item.remaining };
  }

  // 给界面 / 她看的账：还剩多少、一共批过多少、花了多少
  status(ownerId) {
    const state = this.stateOf(ownerId);
    const allowances = {};
    CATEGORIES.forEach((category) => {
      const item = state.allowances[category];
      allowances[category] = item
        ? {
          tokens: item.tokens,
          remaining: item.remaining,
          grants: item.grants,
          purpose: item.purpose
        }
        : { tokens: 0, remaining: 0, grants: 0, purpose: '' };
    });
    return {
      success: true,
      owner: state.owner,
      allowances,
      remaining: allowances[DEFAULT_CATEGORY].remaining,
      totals: { ...state.totals }
    };
  }
}

module.exports = {
  TokenBudgetStore,
  CATEGORIES,
  CATEGORY_LABELS,
  DEFAULT_CATEGORY,
  PROACTIVE_SCOPE,
  MAX_GRANT_TOKENS
};

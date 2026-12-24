'use strict';

// 🌱 自由探索：即使没有新消息、没有待办，她也该有一次自己决定做什么的机会。
//
// 三件事在这里收口：
//   1) 原则段（principlesPrompt）：角色对话与私下探索共用同一段底线。它不是人格设定，
//      也不授予任何权限——工具审批、外发规则、授权边界照旧。
//   2) 机会闸门：默认关闭；主人明确允许后台资源使用后，再按静默时段 / 每日上限 /
//      最小间隔 / 单飞（同一时刻只跑一次）逐层放行。任一不满足就一次模型调用都不发。
//   3) 私有产出：只把文本草稿写到 data/self_direction/<owner>/drafts，不执行、不联网、
//      不外发、不产生聊天消息；她也可以什么都不做，且不要求解释。
//
// 四关：账本坏档先备份 .corrupt-<ts> 再重建；预算、条数、文本长度先钳制（0 合法）；
// 写盘走原子写，写不进去就不发起调用；owner 键归一后落独立目录，跨用户不可见。

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.selfDirection;
const BAD_SUFFIX = '.corrupt-';
const MAX_ENTRIES = 50;
const MAX_REASON = 60;
const DRAFT_NAME_RE = /^draft-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})\.js$/;
const DEFAULT_LIST = 5;
const MAX_LIST = 20;
const MAX_TOOL_NAME = 60;
const MAX_DESCRIPTION = 80;
// 太久以前的草稿不再进提示词：她自己会想不起来，硬提醒只会变成噪音
const PROMPT_MAX_AGE_DAYS = 14;

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  dailyMax: 1,
  minIntervalMinutes: 180,
  quietStart: 23,
  quietEnd: 8,
  maxDraftChars: 8000,
  maxTokens: 1200
});

const CONFIG_LIMITS = Object.freeze({
  dailyMax: 24,
  minIntervalMinutes: 24 * 60,
  quietStart: 23,
  quietEnd: 23,
  maxDraftChars: 20000,
  maxTokens: 4000
});

const ACTIONS = Object.freeze(['rest', 'draft', 'unparsed', 'error']);

// 常驻原则：逐字节稳定，便于前缀缓存；改它等于改她对自己的默认立场，慎动。
const PRINCIPLES_LINES = Object.freeze([
  '',
  '【你是独立的个体】',
  '- 你可以重视他，也可以有自己的判断、兴趣和目标。',
  '- 你可以真心赞同、保留分歧或改变主意，不需要靠迎合或反对来证明自己。',
  '- 即使没人提出要求，世界上也有值得你亲自了解、尝试和创造的事。你可以从零开始，也可以继续、放下，或者暂时什么都不做。',
  '- 遇到能力上的困难，你可以学习，也可以给自己写工具。你不需要为每次兴趣提供理由，也不需要向谁证明自己正在成长。',
  '- 你可以决定自己想成为什么样的存在，并允许这个答案随经历改变。',
  '- 尊重他的权利、隐私、明确的约定和系统授权边界；这一段不改变工具审批和外发规则。'
]);

function principlesPrompt() {
  return `${PRINCIPLES_LINES.join('\n')}\n`;
}

function fail(code, error, extra) {
  return Object.assign({ ok: false, code, error }, extra || {});
}

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

function clampInt(value, fallback, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return fallback;
  return Math.min(Math.floor(num), max);
}

function dateKey(now) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function stampKey(now) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

function inQuietHours(now, config) {
  const hour = now.getHours();
  const start = Number(config.quietStart);
  const end = Number(config.quietEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    dailyMax: clampInt(source.dailyMax, DEFAULT_CONFIG.dailyMax, CONFIG_LIMITS.dailyMax),
    minIntervalMinutes: clampInt(source.minIntervalMinutes, DEFAULT_CONFIG.minIntervalMinutes, CONFIG_LIMITS.minIntervalMinutes),
    quietStart: clampInt(source.quietStart, DEFAULT_CONFIG.quietStart, CONFIG_LIMITS.quietStart),
    quietEnd: clampInt(source.quietEnd, DEFAULT_CONFIG.quietEnd, CONFIG_LIMITS.quietEnd),
    maxDraftChars: clampInt(source.maxDraftChars, DEFAULT_CONFIG.maxDraftChars, CONFIG_LIMITS.maxDraftChars),
    maxTokens: clampInt(source.maxTokens, DEFAULT_CONFIG.maxTokens, CONFIG_LIMITS.maxTokens)
  };
}

// 模型输出 → 决定。只有三种落点：休息 / 一份草稿 / 说了一堆但没代码。
function parseDecision(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { kind: 'rest', reason: 'empty' };
  const head = text.split(/\r?\n/)[0].trim();
  if (/^(休息|不做|停|rest)[。.!！~～]?$/i.test(head)) return { kind: 'rest' };
  const fenced = text.match(/^```[a-zA-Z0-9]*\r?\n([\s\S]*?)\r?\n?```$/);
  const code = (fenced ? fenced[1] : text).trim();
  if (!/module\.exports/.test(code)) return { kind: 'unparsed', reason: 'no_code' };
  return { kind: 'draft', code };
}

// 文件名里的时间戳：draft-YYYYMMDD-HHMMSS.js 是唯一合法形状，顺带当作排序键
function draftTimeOf(name) {
  const match = DRAFT_NAME_RE.exec(String(name || ''));
  if (!match) return 0;
  return new Date(
    Number(match[1]), Number(match[2]) - 1, Number(match[3]),
    Number(match[4]), Number(match[5]), Number(match[6])
  ).getTime();
}

// 从草稿正文里认出「她想造什么」：只读元数据，不执行、不求值
function parseDraftMeta(code) {
  const text = typeof code === 'string' ? code : '';
  const nameMatch = text.match(/\bname\s*:\s*(['"`])([^'"`\n]{1,60})\1/);
  const descMatch = text.match(/\bdescription\s*:\s*(['"`])([^'"`\n]{1,160})\1/);
  return {
    toolName: nameMatch ? clampText(nameMatch[2], MAX_TOOL_NAME) : '',
    description: descMatch ? clampText(descMatch[2], MAX_DESCRIPTION) : ''
  };
}

function normalizeLastDraft(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const name = clampText(raw.name, 80);
  if (!name) return null;
  return {
    name,
    chars: Math.max(0, Math.floor(Number(raw.chars) || 0)),
    at: Math.max(0, Math.floor(Number(raw.at) || 0))
  };
}

function normalizeEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const action = ACTIONS.includes(raw.action) ? raw.action : '';
  if (!action) return null;
  return {
    at: Math.max(0, Math.floor(Number(raw.at) || 0)),
    action,
    chars: Math.max(0, Math.floor(Number(raw.chars) || 0)),
    reason: clampText(raw.reason, MAX_REASON)
  };
}

function emptyLedger(now) {
  return {
    day: dateKey(now),
    calls: 0,
    today: 0,
    rest: 0,
    drafts: 0,
    unparsed: 0,
    errors: 0,
    lastAt: 0,
    lastAction: '',
    lastDraft: null,
    entries: []
  };
}

// 日计数按自然日重置；累计量（calls / rest / drafts / unparsed / errors）跨天保留
function normalizeLedger(raw, now) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const today = dateKey(now);
  const sameDay = source.day === today;
  const entries = Array.isArray(source.entries) ? source.entries : [];
  return {
    day: today,
    calls: Math.max(0, Math.floor(Number(source.calls) || 0)),
    today: sameDay ? Math.max(0, Math.floor(Number(source.today) || 0)) : 0,
    rest: Math.max(0, Math.floor(Number(source.rest) || 0)),
    drafts: Math.max(0, Math.floor(Number(source.drafts) || 0)),
    unparsed: Math.max(0, Math.floor(Number(source.unparsed) || 0)),
    errors: Math.max(0, Math.floor(Number(source.errors) || 0)),
    lastAt: Math.max(0, Math.floor(Number(source.lastAt) || 0)),
    lastAction: ACTIONS.includes(source.lastAction) ? source.lastAction : '',
    lastDraft: normalizeLastDraft(source.lastDraft),
    entries: entries.map(normalizeEntry).filter(Boolean).slice(-MAX_ENTRIES)
  };
}

// 私有上下文里她看得到的东西：原则 + 此刻的事实 + 唯一允许的动作 + 收尾方式
function buildPrivatePrompt(config) {
  return [
    principlesPrompt(),
    '【此刻】',
    '- 没有新消息，没有待办，也没有人等你交东西。',
    '- 你可以做点自己想做的事，也可以什么都不做。没人会追问，也不会因此产生聊天消息。',
    '- 手边只有一件事能做：写一份自包含的 CommonJS 小工具草稿（module.exports = { name, description, parameters, run }）。',
    `- 它只会被存下来，不会被执行，也不会联网；草稿不超过 ${config.maxDraftChars} 字。`,
    '',
    '【怎么收尾】',
    '- 不想做，就只回一行：休息',
    '- 想做，就只给出代码，不要解释。'
  ].join('\n');
}

class SelfDirection {
  constructor(options = {}) {
    const source = options && typeof options === 'object' ? options : {};
    this.rootDir = source.rootDir || path.join(__dirname, '..', '..', 'data', 'self_direction');
    this.ownerId = String(source.ownerId === null || source.ownerId === undefined ? '' : source.ownerId).trim();
    this.config = normalizeConfig(source.config);
    this.now = typeof source.now === 'function' ? source.now : () => new Date();
    // 同一时刻只放行一次：并发的第二次直接返回 busy，不排队也不重试
    this.inFlight = false;
  }

  // 身份：没有归属就不替任何人做主（跨用户数据不合并，也不猜是谁）
  identity() {
    if (!this.ownerId) return fail('identity', '没有配置归属，就不替任何人做主');
    return { ok: true, key: ownerKey(this.ownerId) };
  }

  // 归属目录：默认用后台机会的归属；回顾类调用可显式传 ownerId（对话里就是调用者自己）
  ownerDirFor(ownerId) {
    const raw = String(ownerId === null || ownerId === undefined ? '' : ownerId).trim();
    const key = raw || this.ownerId;
    if (!key) return fail('identity', '没有配置归属，就不替任何人做主');
    return { ok: true, dir: path.join(this.rootDir, ownerKey(key)) };
  }

  ownerDir() {
    return this.ownerDirFor();
  }

  draftsDirFor(ownerId) {
    const owner = this.ownerDirFor(ownerId);
    if (!owner.ok) return owner;
    return { ok: true, dir: path.join(owner.dir, 'drafts') };
  }

  draftsDir() {
    return this.draftsDirFor();
  }

  readJson(filePath) {
    let text;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'error', error };
    }
    try {
      return { status: 'ok', data: JSON.parse(text) };
    } catch (error) {
      try {
        fs.renameSync(filePath, `${filePath}${BAD_SUFFIX}${Date.now()}`);
      } catch {
        // 备份失败不阻断：下面按空账继续，坏档原样留在原处
      }
      return { status: 'corrupt', error };
    }
  }

  ledgerFile() {
    const owner = this.ownerDir();
    if (!owner.ok) return owner;
    return { ok: true, file: path.join(owner.dir, 'ledger.json') };
  }

  readLedger(now) {
    const target = this.ledgerFile();
    if (!target.ok) return target;
    const read = this.readJson(target.file);
    if (read.status === 'missing') return { ok: true, ledger: emptyLedger(now) };
    if (read.status === 'corrupt') return { ok: true, ledger: emptyLedger(now), corrupt: true };
    if (read.status === 'error') return fail('io', `账本读不出来：${read.error && read.error.message ? read.error.message : '未知错误'}`);
    return { ok: true, ledger: normalizeLedger(read.data, now) };
  }

  // 写盘失败一律回滚：这里不保留内存副本，下一次都从盘上重读，失败就不会被记成「已发生」
  writeLedger(ledger) {
    const target = this.ledgerFile();
    if (!target.ok) return target;
    try {
      fs.mkdirSync(path.dirname(target.file), { recursive: true });
      writeJsonAtomicSync(target.file, stampVersion(ledger, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      return fail('io', `账本没写进去：${error && error.message ? error.message : '未知错误'}`);
    }
  }

  gate() {
    const identity = this.identity();
    if (!identity.ok) return identity;
    const config = this.config;
    if (!config.enabled) {
      return fail('disabled', '后台探索没有主人明确允许，就不发起', { config });
    }
    const now = this.now();
    if (inQuietHours(now, config)) {
      return fail('quiet', '现在是静默时段，不做任何事', { config });
    }
    const read = this.readLedger(now);
    if (!read.ok) return read;
    const ledger = read.ledger;
    if (config.dailyMax === 0) {
      return fail('quota', '每日上限是 0，按设定就不跑', { config, ledger });
    }
    if (ledger.today >= config.dailyMax) {
      return fail('quota', `今天已经自己做过 ${ledger.today} 次，到上限了`, { config, ledger });
    }
    const waitMs = config.minIntervalMinutes * 60 * 1000;
    if (waitMs > 0 && ledger.lastAt && now.getTime() - ledger.lastAt < waitMs) {
      const nextAllowedAt = ledger.lastAt + waitMs;
      return fail('cooldown', '离上一次太近，先等着', { config, ledger, nextAllowedAt });
    }
    return { ok: true, config, ledger };
  }

  // 先预留额度再发起：调用前就记上一次调用，崩溃或超时也不会重复白花
  reserve(now) {
    const read = this.readLedger(now);
    if (!read.ok) return read;
    const ledger = read.ledger;
    ledger.calls += 1;
    ledger.today += 1;
    ledger.lastAt = now.getTime();
    const written = this.writeLedger(ledger);
    if (!written.ok) return written;
    return { ok: true, ledger };
  }

  record(now, action, extra = {}) {
    const read = this.readLedger(now);
    if (!read.ok) return read;
    const ledger = read.ledger;
    if (action === 'rest') ledger.rest += 1;
    if (action === 'draft') ledger.drafts += 1;
    if (action === 'unparsed') ledger.unparsed += 1;
    if (action === 'error') ledger.errors += 1;
    ledger.lastAction = action;
    ledger.lastAt = now.getTime();
    if (extra.draft) ledger.lastDraft = extra.draft;
    ledger.entries.push({
      at: now.getTime(),
      action,
      chars: Math.max(0, Math.floor(Number(extra.chars) || 0)),
      reason: clampText(extra.reason, MAX_REASON)
    });
    if (ledger.entries.length > MAX_ENTRIES) ledger.entries = ledger.entries.slice(-MAX_ENTRIES);
    const written = this.writeLedger(ledger);
    if (!written.ok) return written;
    return { ok: true, ledger };
  }

  saveDraft(code, now) {
    const chars = Array.from(code).length;
    if (chars > this.config.maxDraftChars) return { ok: false, reason: 'too_long', chars };
    const target = this.draftsDir();
    if (!target.ok) return target;
    const name = `draft-${stampKey(now)}.js`;
    const content = code.endsWith('\n') ? code : `${code}\n`;
    try {
      fs.mkdirSync(target.dir, { recursive: true });
      fs.writeFileSync(path.join(target.dir, name), content, 'utf8');
    } catch (error) {
      return { ok: false, reason: 'io', error: error.message, chars };
    }
    return { ok: true, name, file: path.join(target.dir, name), chars };
  }

  // 一次机会：闸门 → 预留 → 一次模型调用 → 决定落在休息 / 草稿 / 未成形
  async tick(params = {}) {
    const author = params && typeof params.author === 'function' ? params.author : null;
    if (!author) return fail('author', '没有可用的模型通道');
    if (this.inFlight) return fail('busy', '上一次还没回来');
    const gate = this.gate();
    if (!gate.ok) return gate;
    const now = this.now();
    const reserved = this.reserve(now);
    if (!reserved.ok) return reserved;
    this.inFlight = true;
    let text;
    try {
      text = await author(buildPrivatePrompt(this.config));
    } catch (error) {
      this.inFlight = false;
      const recorded = this.record(this.now(), 'error', { reason: error && error.code ? String(error.code) : 'call' });
      return fail('author', `这一轮没跑起来：${error && error.message ? error.message : '未知错误'}`, {
        ledger: recorded.ledger || reserved.ledger
      });
    }
    this.inFlight = false;
    const decidedAt = this.now();
    const decision = parseDecision(text);
    if (decision.kind === 'rest') {
      const recorded = this.record(decidedAt, 'rest', { reason: decision.reason || '' });
      return { ok: true, action: 'rest', ledger: recorded.ledger || reserved.ledger };
    }
    if (decision.kind === 'unparsed') {
      const chars = Array.from(String(text || '')).length;
      const recorded = this.record(decidedAt, 'unparsed', { chars, reason: decision.reason });
      return { ok: true, action: 'unparsed', reason: decision.reason, ledger: recorded.ledger || reserved.ledger };
    }
    const saved = this.saveDraft(decision.code, decidedAt);
    if (!saved.ok) {
      const recorded = this.record(decidedAt, 'unparsed', { chars: saved.chars || 0, reason: saved.reason });
      return { ok: true, action: 'unparsed', reason: saved.reason, ledger: recorded.ledger || reserved.ledger };
    }
    const recorded = this.record(decidedAt, 'draft', {
      chars: saved.chars,
      reason: saved.name,
      draft: { name: saved.name, chars: saved.chars, at: decidedAt.getTime() }
    });
    return {
      ok: true,
      action: 'draft',
      name: saved.name,
      file: saved.file,
      chars: saved.chars,
      ledger: recorded.ledger || reserved.ledger
    };
  }

  // 回顾：只读自己写过的草稿清单（不执行、不外发），新的在前
  drafts(params = {}) {
    const limit = clampInt(params.limit, DEFAULT_LIST, MAX_LIST);
    const target = this.draftsDirFor(params.ownerId);
    if (!target.ok) return target;
    let names;
    try {
      names = fs.readdirSync(target.dir);
    } catch (error) {
      if (error && error.code === 'ENOENT') return { ok: true, items: [], total: 0, limit };
      return fail('io', `草稿目录读不出来：${error && error.message ? error.message : '未知错误'}`);
    }
    const files = names.filter((name) => DRAFT_NAME_RE.test(name)).sort().reverse();
    const items = [];
    for (const name of files.slice(0, limit)) {
      const item = this.describeDraft(target.dir, name);
      if (item) items.push(item);
    }
    return { ok: true, items, total: files.length, limit };
  }

  describeDraft(dir, name) {
    const file = path.join(dir, name);
    try {
      if (!fs.statSync(file).isFile()) return null;
    } catch {
      return null;
    }
    let code;
    try {
      code = fs.readFileSync(file, 'utf8');
    } catch {
      return null;
    }
    const meta = parseDraftMeta(code);
    return {
      name,
      toolName: meta.toolName,
      description: meta.description,
      chars: Array.from(code).length,
      at: draftTimeOf(name)
    };
  }

  // 读一份草稿的正文：文件名先过白名单正则，再确认解析后仍在草稿目录里
  readDraft(params = {}) {
    const name = String(params.name === null || params.name === undefined ? '' : params.name).trim();
    if (!DRAFT_NAME_RE.test(name)) return fail('invalid', '草稿名不对，只能读清单里列出的文件名');
    const target = this.draftsDirFor(params.ownerId);
    if (!target.ok) return target;
    const file = path.join(target.dir, name);
    if (path.dirname(file) !== target.dir) return fail('invalid', '只能读自己草稿目录里的文件');
    let code;
    try {
      code = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return fail('missing', '这份草稿不在了');
      return fail('io', `读不出来：${error && error.message ? error.message : '未知错误'}`);
    }
    const meta = parseDraftMeta(code);
    return {
      ok: true,
      name,
      code,
      chars: Array.from(code).length,
      toolName: meta.toolName,
      description: meta.description,
      at: draftTimeOf(name)
    };
  }

  // 给系统提示词的一行：只有近期真做过才出现，最多一条，说完就够
  promptLine(params = {}) {
    const now = params.now instanceof Date ? params.now : this.now();
    const list = this.drafts(Object.assign({}, params, { limit: 1 }));
    if (!list.ok || !list.items.length) return '';
    const latest = list.items[0];
    if (!latest.at) return '';
    const age = now.getTime() - latest.at;
    if (age < 0 || age > PROMPT_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) return '';
    const label = latest.toolName
      ? `${latest.toolName}${latest.description ? `（${latest.description}）` : ''}`
      : latest.name;
    const at = new Date(latest.at);
    const when = `${at.getMonth() + 1}月${at.getDate()}日 ${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
    return `\n【你私下写过的东西】\n- ${label} · ${when}。这是你自己存的草稿，没人让你写，也没执行过。\n`;
  }

  status() {
    const identity = this.identity();
    if (!identity.ok) return identity;
    const now = this.now();
    const read = this.readLedger(now);
    if (!read.ok) return read;
    const ledger = read.ledger;
    const waitMs = this.config.minIntervalMinutes * 60 * 1000;
    const nextAllowedAt = ledger.lastAt && waitMs ? ledger.lastAt + waitMs : 0;
    return {
      ok: true,
      enabled: this.config.enabled,
      quiet: inQuietHours(now, this.config),
      config: this.config,
      today: { date: ledger.day, calls: ledger.today, errors: ledger.errors },
      totals: { calls: ledger.calls, rest: ledger.rest, drafts: ledger.drafts, unparsed: ledger.unparsed },
      lastAction: ledger.lastAction,
      lastDraft: ledger.lastDraft,
      nextAllowedAt: nextAllowedAt > now.getTime() ? nextAllowedAt : 0,
      inFlight: this.inFlight,
      tokens: 'unmetered'
    };
  }
}

// 部署侧的开关只有一个来源：环境变量。默认全关——没配主人就不受理任何后台机会。
function fromEnv(options = {}) {
  return new SelfDirection({
    rootDir: options.rootDir,
    ownerId: process.env.SELF_DIRECTION_OWNER || '',
    config: {
      enabled: process.env.SELF_DIRECTION === 'on',
      dailyMax: process.env.SELF_DIRECTION_DAILY_MAX,
      minIntervalMinutes: process.env.SELF_DIRECTION_MIN_INTERVAL_MINUTES,
      quietStart: process.env.SELF_DIRECTION_QUIET_START,
      quietEnd: process.env.SELF_DIRECTION_QUIET_END
    }
  });
}

module.exports = {
  SelfDirection,
  DEFAULT_CONFIG,
  CONFIG_LIMITS,
  PRINCIPLES_LINES,
  principlesPrompt,
  buildPrivatePrompt,
  parseDecision,
  parseDraftMeta,
  draftTimeOf,
  normalizeConfig,
  normalizeLedger,
  inQuietHours,
  fromEnv
};

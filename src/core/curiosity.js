'use strict';

// 🔭 好奇心台：她自己选一个开放问题、在副本上做小实验、把有效的方法记下来。
//
// 三件事在这里收口：
//   1) 开关与预算闸门：默认关闭；日轮次 / 副本数 / 工具调用数 / 最小间隔全部可调，0 即禁用；
//      随时能停（当天不再放行），停了要有明确理由回给她。
//   2) 实验副本：从某个项目的某一版复制出一个新项目，原画一个字不动。
//   3) 方法库：把「怎么做的、证据是哪两版、有多大把握、留不留」记下来，之后能按问题召回。
//
// 计量口径（重要）：token 用量目前拿不到 provider 的 usage，所以这里只记「轮次 / 副本 / 工具调用」
// 这些可数的量；状态里 tokens 一律标 unmetered，不假装有精确 token 预算。
//
// 四关：配置与账本坏档回默认并备份 .corrupt-<ts>；单条方法坏掉只跳过；读-改-写走文件锁；
// 预算、条数、文本先钳制；owner 键归一后落独立目录，跨用户不可见。

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { withFileLock } = require('../storage/writeLock');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.curiosity;
const BAD_SUFFIX = '.corrupt-';

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  dailyRounds: 6,
  dailyCopies: 4,
  dailyToolCalls: 30,
  minIntervalMinutes: 30,
  quietStart: 23,
  quietEnd: 7
});

const CONFIG_LIMITS = Object.freeze({
  dailyRounds: 24,
  dailyCopies: 12,
  dailyToolCalls: 200,
  minIntervalMinutes: 24 * 60,
  quietStart: 23,
  quietEnd: 23
});

const MAX_METHODS = 200;
const MAX_QUESTION = 300;
const MAX_METHOD_TEXT = 600;
const MAX_NOTE = 200;
const MAX_TITLE = 60;
const LEDGER_ENTRIES = 50;
const DEFAULT_RECALL = 5;
const MAX_RECALL = 20;

function fail(code, error, extra) {
  return Object.assign({ ok: false, code, error }, extra || {});
}

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

// 整数参数：缺省用默认；0 合法；负数/NaN/非有限一律报错，不静默兜底
function clampInt(value, fallback, max, name) {
  if (value === null || value === undefined || value === '') return { ok: true, value: fallback };
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${name} 需要是非负整数，收到「${value}」` };
  }
  return { ok: true, value: Math.min(Math.floor(num), max) };
}

function dateKey(now) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

function inQuietHours(now, config) {
  const hour = now.getHours();
  const start = Number(config.quietStart);
  const end = Number(config.quietEnd);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return false;
  return start < end ? (hour >= start && hour < end) : (hour >= start || hour < end);
}

function quarantine(filePath) {
  try {
    fs.renameSync(filePath, `${filePath}${BAD_SUFFIX}${Date.now()}`);
    return true;
  } catch {
    return false;
  }
}

// 方法去重键：问题 + 做法归一化后拼一起
function methodKey(question, method) {
  const norm = (text) => String(text || '').replace(/[。．.、，,；;：:！!？?~～\s"“”'‘’]+/g, '').toLowerCase();
  return `${norm(question)}|${norm(method)}`;
}

function normalizeConfig(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const config = { enabled: source.enabled === true };
  for (const key of ['dailyRounds', 'dailyCopies', 'dailyToolCalls', 'minIntervalMinutes', 'quietStart', 'quietEnd']) {
    const parsed = Number(source[key]);
    config[key] = Number.isFinite(parsed) && parsed >= 0
      ? Math.min(Math.floor(parsed), CONFIG_LIMITS[key])
      : DEFAULT_CONFIG[key];
  }
  return config;
}

function normalizeMethods(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  for (const item of raw.slice(0, MAX_METHODS * 2)) {
    if (!item || typeof item !== 'object') continue;
    const question = clampText(item.question, MAX_QUESTION);
    const method = clampText(item.method, MAX_METHOD_TEXT);
    if (!question || !method) continue;
    result.push({
      id: clampText(item.id, 40) || methodKey(question, method).slice(0, 40),
      key: clampText(item.key, MAX_METHOD_TEXT) || methodKey(question, method),
      question,
      method,
      projectId: clampText(item.projectId, 64),
      fromRevision: Number(item.fromRevision) || 0,
      toRevision: Number(item.toRevision) || 0,
      confidence: Number.isFinite(Number(item.confidence))
        ? Math.max(0, Math.min(1, Number(item.confidence)))
        : 0.5,
      kept: item.kept === true,
      at: Number(item.at) || 0,
      uses: Math.max(0, Math.floor(Number(item.uses) || 0))
    });
    if (result.length >= MAX_METHODS) break;
  }
  return result;
}

function normalizeLedger(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    rounds: Math.max(0, Math.floor(Number(source.rounds) || 0)),
    copies: Math.max(0, Math.floor(Number(source.copies) || 0)),
    toolCalls: Math.max(0, Math.floor(Number(source.toolCalls) || 0)),
    bytes: Math.max(0, Math.floor(Number(source.bytes) || 0)),
    unmetered: Math.max(0, Math.floor(Number(source.unmetered) || 0)),
    stoppedAt: Number(source.stoppedAt) || 0,
    lastExperimentAt: Number(source.lastExperimentAt) || 0,
    entries: Array.isArray(source.entries) ? source.entries.slice(-LEDGER_ENTRIES) : []
  };
}

class CuriosityDesk {
  constructor(options = {}) {
    this.rootDir = options.rootDir || path.join(__dirname, '../../data/curiosity');
    this.projects = options.projects || null;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
  }

  ownerDir(ownerId) {
    return path.join(this.rootDir, ownerKey(ownerId));
  }

  configPath(ownerId) {
    return path.join(this.ownerDir(ownerId), 'config.json');
  }

  ledgerPath(ownerId, now) {
    return path.join(this.ownerDir(ownerId), `ledger-${dateKey(now)}.json`);
  }

  methodsPath(ownerId) {
    return path.join(this.ownerDir(ownerId), 'methods.json');
  }

  resolveIdentity(params = {}) {
    const ownerId = String(params.ownerId === null || params.ownerId === undefined ? '' : params.ownerId).trim();
    if (!ownerId) return fail('identity', '缺少调用者身份');
    return { ok: true, ownerId, personaId: params.personaId === 'ai' ? 'ai' : 'role' };
  }

  readJson(filePath) {
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      return { status: 'ok', data: JSON.parse(raw) };
    } catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing' };
      quarantine(filePath);
      return { status: 'corrupt', error: error.message };
    }
  }

  configOf(ownerId) {
    const read = this.readJson(this.configPath(ownerId));
    return normalizeConfig(read.status === 'ok' ? read.data : null);
  }

  // 改开关/预算：只认白名单字段，其余忽略；写盘失败回滚内存（配置每次都从盘读，天然无残留）
  setConfig(ownerId, patch = {}) {
    const identity = this.resolveIdentity({ ownerId });
    if (!identity.ok) return identity;
    const current = this.configOf(identity.ownerId);
    const next = Object.assign({}, current);
    if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
    for (const key of ['dailyRounds', 'dailyCopies', 'dailyToolCalls', 'minIntervalMinutes', 'quietStart', 'quietEnd']) {
      if (patch[key] === undefined) continue;
      const clamped = clampInt(patch[key], current[key], CONFIG_LIMITS[key], key);
      if (!clamped.ok) return fail('invalid', clamped.error);
      next[key] = clamped.value;
    }
    try {
      fs.mkdirSync(this.ownerDir(identity.ownerId), { recursive: true });
      writeJsonAtomicSync(this.configPath(identity.ownerId), stampVersion(next, SCHEMA_VERSION));
    } catch (error) {
      return fail('io', `配置没写进去：${error.message}`);
    }
    return { ok: true, config: next };
  }

  ledgerOf(ownerId) {
    const read = this.readJson(this.ledgerPath(ownerId, this.now()));
    return normalizeLedger(read.status === 'ok' ? read.data : null);
  }

  writeLedger(ownerId, ledger) {
    fs.mkdirSync(this.ownerDir(ownerId), { recursive: true });
    writeJsonAtomicSync(this.ledgerPath(ownerId, this.now()), stampVersion(ledger, SCHEMA_VERSION));
  }

  // 预算闸门：开关 → 当天已停 → 轮次/副本上限 → 最小间隔
  gate(ownerId, kind) {
    const identity = this.resolveIdentity({ ownerId });
    if (!identity.ok) return identity;
    const config = this.configOf(identity.ownerId);
    if (!config.enabled) {
      return fail('disabled', '好奇心还没开。要自己开起来，得由用户明确打开之后再动手', { config });
    }
    const ledger = this.ledgerOf(identity.ownerId);
    if (ledger.stoppedAt) {
      return fail('stopped', '今天已经被叫停了，明天再说', { config, ledger });
    }
    if (kind === 'experiment') {
      if (config.dailyRounds === 0 || config.dailyCopies === 0) {
        return fail('quota', '今天的实验额度是 0，按设定就是不跑', { config, ledger });
      }
      if (ledger.rounds >= config.dailyRounds) {
        return fail('quota', `今天已经做了 ${ledger.rounds} 轮实验，到上限了`, { config, ledger });
      }
      if (ledger.copies >= config.dailyCopies) {
        return fail('quota', `今天已经复制了 ${ledger.copies} 份副本，到上限了`, { config, ledger });
      }
      const nowMs = this.now().getTime();
      const waitMs = config.minIntervalMinutes * 60 * 1000;
      if (waitMs > 0 && ledger.lastExperimentAt && nowMs - ledger.lastExperimentAt < waitMs) {
        const nextAllowedAt = ledger.lastExperimentAt + waitMs;
        return fail('cooldown', '两次实验之间要隔一会儿，别连着刷', { config, ledger, nextAllowedAt });
      }
      if (ledger.toolCalls >= config.dailyToolCalls) {
        return fail('quota', `今天在好奇心上的工具调用已经 ${ledger.toolCalls} 次，到上限了`, { config, ledger });
      }
    }
    return { ok: true, config, ledger };
  }

  status(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    const now = this.now();
    const config = this.configOf(identity.ownerId);
    const ledger = this.ledgerOf(identity.ownerId);
    const methods = this.methodsOf(identity.ownerId);
    const waitMs = config.minIntervalMinutes * 60 * 1000;
    const nextAllowedAt = ledger.lastExperimentAt && waitMs ? ledger.lastExperimentAt + waitMs : 0;
    return {
      ok: true,
      enabled: config.enabled,
      stopped: !!ledger.stoppedAt,
      quiet: inQuietHours(now, config),
      config,
      today: {
        date: dateKey(now),
        rounds: ledger.rounds,
        copies: ledger.copies,
        toolCalls: ledger.toolCalls,
        bytes: ledger.bytes,
        unmetered: ledger.unmetered
      },
      remaining: {
        rounds: Math.max(0, config.dailyRounds - ledger.rounds),
        copies: Math.max(0, config.dailyCopies - ledger.copies),
        toolCalls: Math.max(0, config.dailyToolCalls - ledger.toolCalls)
      },
      nextAllowedAt: nextAllowedAt > now.getTime() ? nextAllowedAt : 0,
      methods: { total: methods.length, kept: methods.filter(item => item.kept).length },
      lastMethod: methods.slice().sort((a, b) => b.at - a.at)[0] || null,
      tokens: 'unmetered'
    };
  }

  // 从某个项目的某一版复制出一个实验副本：原项目一个字节都不动
  experiment(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    const question = clampText(params.question, MAX_QUESTION);
    if (!question) return fail('invalid', '实验要针对一个具体问题，question 是空的');
    const sourceProjectId = clampText(params.sourceProjectId, 64);
    if (!sourceProjectId) return fail('invalid', '要从哪个项目的哪一版复制？sourceProjectId 必填');
    if (!this.projects) return fail('io', '创作项目存储未装配，没法复制');

    const gate = this.gate(identity.ownerId, 'experiment');
    if (!gate.ok) return gate;

    const snapshot = this.projects.readSnapshot({
      ownerId: identity.ownerId,
      personaId: identity.personaId,
      projectId: sourceProjectId,
      revision: params.sourceRevision
    });
    if (!snapshot.ok) return fail(snapshot.code || 'invalid', snapshot.error);

    const started = this.projects.start({
      ownerId: identity.ownerId,
      personaId: identity.personaId,
      title: `实验：${Array.from(question).slice(0, MAX_TITLE - 3).join('')}`,
      strokes: snapshot.strokes,
      author: 'experiment'
    });
    if (!started.ok) return fail(started.code || 'io', started.error);

    const bytes = Buffer.byteLength(JSON.stringify(snapshot.strokes), 'utf8');
    this.charge(identity.ownerId, { rounds: 1, copies: 1, bytes, action: 'experiment', projectId: started.projectId });

    return {
      ok: true,
      projectId: started.projectId,
      revision: started.revision,
      copiedFrom: { projectId: snapshot.projectId, revision: snapshot.revision, strokeCount: snapshot.strokes.length },
      quiet: inQuietHours(this.now(), gate.config),
      remaining: {
        rounds: Math.max(0, gate.config.dailyRounds - (gate.ledger.rounds + 1)),
        copies: Math.max(0, gate.config.dailyCopies - (gate.ledger.copies + 1))
      }
    };
  }

  // 把方法记下来：问题、做法、证据（哪两版）、把握、留不留
  record(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    const question = clampText(params.question, MAX_QUESTION);
    const method = clampText(params.method, MAX_METHOD_TEXT);
    if (!question) return fail('invalid', '缺 question：这条方法解决的是哪个问题');
    if (!method) return fail('invalid', '缺 method：具体怎么做的');
    const gate = this.gate(identity.ownerId, 'record');
    if (!gate.ok) return gate;

    const key = methodKey(question, method);
    const now = this.now().getTime();
    const methods = this.methodsOf(identity.ownerId);
    let stored = methods.find(item => item.key === key) || null;
    if (stored) {
      stored.question = question;
      stored.method = method;
      stored.confidence = Number.isFinite(Number(params.confidence))
        ? Math.max(0, Math.min(1, Number(params.confidence)))
        : stored.confidence;
      stored.kept = params.kept === true ? true : stored.kept;
      stored.at = now;
    } else {
      if (methods.length >= MAX_METHODS) {
        return fail('quota', `方法库已经 ${MAX_METHODS} 条，先删掉用不上的`);
      }
      stored = {
        id: `m_${now.toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
        key,
        question,
        method,
        projectId: clampText(params.projectId, 64),
        fromRevision: Number(params.fromRevision) || 0,
        toRevision: Number(params.toRevision) || 0,
        confidence: Number.isFinite(Number(params.confidence))
          ? Math.max(0, Math.min(1, Number(params.confidence)))
          : 0.5,
        kept: params.kept === true,
        at: now,
        uses: 0
      };
      methods.push(stored);
    }

    try {
      fs.mkdirSync(this.ownerDir(identity.ownerId), { recursive: true });
      writeJsonAtomicSync(this.methodsPath(identity.ownerId), stampVersion({ methods }, SCHEMA_VERSION));
    } catch (error) {
      return fail('io', `方法没写进去：${error.message}`);
    }
    this.charge(identity.ownerId, { toolCalls: 1, action: 'record' });
    return { ok: true, method: stored, total: methods.length };
  }

  // 召回：按问题/做法里的关键词找以前有效的方法，命中就记一次使用
  recall(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    const limit = clampInt(params.limit, DEFAULT_RECALL, MAX_RECALL, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const query = clampText(params.query, MAX_QUESTION).toLowerCase();
    const methods = this.methodsOf(identity.ownerId);
    const tokens = query ? this.tokensOf(query) : [];

    const scored = methods
      .map((item) => {
        const haystack = `${item.question} ${item.method}`.toLowerCase();
        let score = 0;
        if (!query) score = 1;
        else if (haystack.includes(query)) score = 10;
        else {
          for (const token of tokens) {
            if (token.length >= 2 && haystack.includes(token)) score += 1;
          }
        }
        // 「认定有效」只在对上关键词之后加权，不能把完全无关的方法也捞出来
        if (score > 0 && item.kept) score += 0.5;
        return { item, score };
      })
      .filter(entry => entry.score > 0)
      .sort((a, b) => b.score - a.score || b.item.at - a.item.at)
      .slice(0, limit.value);

    if (!scored.length) {
      return { ok: true, count: 0, methods: [], message: '以前没记过这类的做法。' };
    }
    // 命中即记使用次数，便于之后看哪些方法真被复用
    const hitIds = new Set(scored.map(entry => entry.item.id));
    let dirty = false;
    for (const item of methods) {
      if (!hitIds.has(item.id)) continue;
      item.uses += 1;
      dirty = true;
    }
    if (dirty) {
      try {
        writeJsonAtomicSync(this.methodsPath(identity.ownerId), stampVersion({ methods }, SCHEMA_VERSION));
      } catch {
        // 使用计数写不进去不影响召回结果
      }
    }
    this.charge(identity.ownerId, { toolCalls: 1, action: 'recall' });
    return { ok: true, count: scored.length, methods: scored.map(entry => entry.item) };
  }

  // 选择什么都不做：也记一笔，免得「今天没动静」被当成异常
  skip(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    this.charge(identity.ownerId, { toolCalls: 1, action: 'skip', note: clampText(params.note, MAX_NOTE) });
    return { ok: true, note: clampText(params.note, MAX_NOTE) };
  }

  // 立即停止：当天闸门一律拒绝，直到第二天
  stop(params = {}) {
    const identity = this.resolveIdentity(params);
    if (!identity.ok) return identity;
    const ledger = this.ledgerOf(identity.ownerId);
    ledger.stoppedAt = this.now().getTime();
    ledger.entries = ledger.entries.concat([{
      at: ledger.stoppedAt,
      action: 'stop',
      note: clampText(params.reason, MAX_NOTE)
    }]).slice(-LEDGER_ENTRIES);
    try {
      this.writeLedger(identity.ownerId, ledger);
    } catch (error) {
      return fail('io', `停止没记上：${error.message}`);
    }
    return { ok: true, stoppedAt: ledger.stoppedAt };
  }

  // —— 内部 ——

  methodsOf(ownerId) {
    const read = this.readJson(this.methodsPath(ownerId));
    if (read.status !== 'ok') return [];
    return normalizeMethods(read.data && read.data.methods);
  }

  tokensOf(query) {
    const tokens = new Set();
    for (const word of String(query).split(/[^a-z0-9_]+/)) {
      if (word) tokens.add(word);
    }
    const zh = String(query).replace(/[^\u4e00-\u9fa5]/g, '');
    for (let i = 0; i + 1 < zh.length; i++) tokens.add(zh.slice(i, i + 2));
    return Array.from(tokens);
  }

  // 记账：读-改-写在一个锁里；写失败不影响本次动作已发生的事实，只记 warning
  charge(ownerId, delta = {}) {
    const ledgerPath = this.ledgerPath(ownerId, this.now());
    try {
      fs.mkdirSync(this.ownerDir(ownerId), { recursive: true });
      withFileLock(ledgerPath, () => {
        const read = this.readJson(ledgerPath);
        const ledger = normalizeLedger(read.status === 'ok' ? read.data : null);
        ledger.rounds += Math.max(0, Number(delta.rounds) || 0);
        ledger.copies += Math.max(0, Number(delta.copies) || 0);
        ledger.toolCalls += Math.max(0, Number(delta.toolCalls) || 0);
        ledger.bytes += Math.max(0, Number(delta.bytes) || 0);
        if (delta.action === 'experiment') ledger.lastExperimentAt = this.now().getTime();
        ledger.entries = ledger.entries.concat([{
          at: this.now().getTime(),
          action: clampText(delta.action, 20),
          projectId: clampText(delta.projectId, 64),
          bytes: Math.max(0, Number(delta.bytes) || 0),
          note: clampText(delta.note, MAX_NOTE)
        }]).slice(-LEDGER_ENTRIES);
        this.writeLedger(ownerId, ledger);
      });
    } catch (error) {
      // 账本写不进去只影响预算显示，不把已经发生的实验回滚
      this.lastChargeError = error.message;
    }
  }
}

module.exports = {
  CuriosityDesk,
  DEFAULT_CONFIG,
  MAX_METHODS,
  inQuietHours,
  methodKey,
  normalizeConfig,
  normalizeMethods,
  dateKey
};

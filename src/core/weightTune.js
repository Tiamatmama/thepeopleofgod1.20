'use strict';

// 自调权重（lazy 激活）：进程启动满 lazyAfterMinutes 后，在「有互动 + 非静默 + 额度未满 + 空闲」时，
// 让角色自己把「对某个对象的权重」微调一步。
// 规则（对应方案）：
//   1. lazy：未到点一次模型调用都不发；所有检查都是廉价字段读；
//   2. 对象由排序定（24h 带时间戳消息数 → 最近时间 → 键），不让模型挑；
//   3. 单次只动一个对象、步长封顶、可升可降、夹在 [weightMin, weightMax]；
//   4. 产出只认一行 JSON（delta + 一句理由）或「不动」；非法输出不落盘；
//   5. 理由只进账本（审计），不进下一轮 prompt；权重文件只存数值；
//   6. 先预留额度再发起（防崩溃重复花额度）；权重写盘失败不生效。
// 持久化：data/weight_tune/<ownerKey>/{weights.json, ledger.json}，原子写、坏档 .corrupt-<ts> 备份后重建。
// 开关：WEIGHT_TUNE=on 且 WEIGHT_TUNE_OWNER=<角色身份>，默认关闭。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');
const { principlesPrompt } = require('./selfDirection');
const { collectRecentActivity, clampInt } = require('./recentActivity');

const SCHEMA_VERSION = CURRENT_VERSIONS.weightTune;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'weight_tune');
const MAX_REASON_CHARS = 60;
const MAX_LEDGER_ENTRIES = 50;
const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const TARGET_KEY_PATTERN = /^[a-z0-9_-]{1,80}$/;
// 原型链上的键名不允许作为对象键落盘/回填，防原型污染
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DEFAULT_CONFIG = Object.freeze({
  enabled: false,
  lazyAfterMinutes: 30,
  minIntervalHours: 24,
  dailyMax: 1,
  quietStart: 23,
  quietEnd: 8,
  stepCap: 0.05,
  weightMin: 0.05,
  weightMax: 1,
  defaultWeight: 0.5,
  // 时效半衰期（小时）：权重不是常量，长期没来往就向 defaultWeight 回归；0 = 不衰减
  halfLifeHours: 168,
  minActiveMessages: 3,
  maxTokens: 200
});

function clampNumber(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function normalizeConfig(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_CONFIG;
  const config = {
    enabled: src.enabled === true,
    lazyAfterMinutes: clampInt(src.lazyAfterMinutes, d.lazyAfterMinutes, 0, 1440),
    minIntervalHours: clampNumber(src.minIntervalHours, d.minIntervalHours, 0, 720),
    dailyMax: clampInt(src.dailyMax, d.dailyMax, 0, 24),
    quietStart: clampInt(src.quietStart, d.quietStart, 0, 23),
    quietEnd: clampInt(src.quietEnd, d.quietEnd, 0, 23),
    stepCap: clampNumber(src.stepCap, d.stepCap, 0, 0.5),
    weightMin: clampNumber(src.weightMin, d.weightMin, 0, 1),
    weightMax: clampNumber(src.weightMax, d.weightMax, 0, 1),
    halfLifeHours: clampNumber(src.halfLifeHours, d.halfLifeHours, 0, 8760),
    minActiveMessages: clampInt(src.minActiveMessages, d.minActiveMessages, 0, 10000),
    maxTokens: clampInt(src.maxTokens, d.maxTokens, 50, 1000)
  };
  if (config.weightMin > config.weightMax) {
    config.weightMin = d.weightMin;
    config.weightMax = d.weightMax;
  }
  config.defaultWeight = clampNumber(src.defaultWeight, d.defaultWeight, config.weightMin, config.weightMax);
  return config;
}

// 静默时段（含 start，不含 end；start === end 视为不静默；跨午夜时分成两段）
function inQuietHours(date, config) {
  const hour = date.getHours();
  const start = config.quietStart;
  const end = config.quietEnd;
  if (start === end) return false;
  if (start > end) return hour >= start || hour < end;
  return hour >= start && hour < end;
}

function todayKey(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function clampReason(text) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, MAX_REASON_CHARS);
}

function emptyLedger(day) {
  return { day, calls: 0, today: 0, tuned: 0, skipped: 0, unparsed: 0, errors: 0, lastAt: 0, entries: [] };
}

function normalizeLedger(raw, day) {
  const base = emptyLedger(day);
  if (!raw || typeof raw !== 'object') return base;
  const sameDay = raw.day === day;
  base.calls = clampInt(raw.calls, 0, 0, 1e9);
  base.today = sameDay ? clampInt(raw.today, 0, 0, 1e9) : 0;
  base.tuned = clampInt(raw.tuned, 0, 0, 1e9);
  base.skipped = clampInt(raw.skipped, 0, 0, 1e9);
  base.unparsed = clampInt(raw.unparsed, 0, 0, 1e9);
  base.errors = clampInt(raw.errors, 0, 0, 1e9);
  base.lastAt = Number.isFinite(raw.lastAt) && raw.lastAt >= 0 ? raw.lastAt : 0;
  base.entries = Array.isArray(raw.entries)
    ? raw.entries.slice(-MAX_LEDGER_ENTRIES).map((entry) => {
      const item = entry && typeof entry === 'object' ? entry : {};
      const key = typeof item.targetKey === 'string' && TARGET_KEY_PATTERN.test(item.targetKey) && !FORBIDDEN_KEYS.has(item.targetKey)
        ? item.targetKey
        : '';
      return {
        at: Number.isFinite(item.at) && item.at >= 0 ? item.at : 0,
        action: typeof item.action === 'string' ? item.action.slice(0, 16) : 'unknown',
        targetKey: key,
        delta: Number.isFinite(item.delta) ? item.delta : 0,
        weight: Number.isFinite(item.weight) ? item.weight : null,
        reason: typeof item.reason === 'string' ? item.reason.slice(0, MAX_REASON_CHARS) : ''
      };
    })
    : [];
  return base;
}

function normalizeWeights(raw, config) {
  const out = { targets: {} };
  const targets = raw && raw.targets && typeof raw.targets === 'object' ? raw.targets : null;
  if (!targets) return out;
  Object.entries(targets).forEach(([key, value]) => {
    if (!TARGET_KEY_PATTERN.test(key) || FORBIDDEN_KEYS.has(key)) return;
    if (!value || typeof value !== 'object') return;
    const weight = clampNumber(value.weight, config.defaultWeight, config.weightMin, config.weightMax);
    const updatedAt = Number.isFinite(value.updatedAt) && value.updatedAt >= 0 ? value.updatedAt : null;
    out.targets[key] = { weight, updatedAt };
  });
  return out;
}

function buildPrompt({ config, target, currentWeight, now }) {
  const ago = Number.isFinite(target.lastAt)
    ? Math.max(0, Math.round((now - target.lastAt) / 60000))
    : null;
  return [
    principlesPrompt(),
    '',
    '【此刻】',
    '- 现在没有人跟你说话，也没有人等你回答。这是一次安静的独处。',
    `- 你心里对某个人此刻的看重程度是 ${currentWeight.toFixed(2)}（0~1）。它不是你讨不讨谁高兴，而是你愿意把多少心思分给这个人。`,
    '- 最近 24 小时里，你们之间带时间戳的来往：',
    `  - 带时间戳的消息 ${target.total} 条（对方 ${target.user} 条，你 ${target.assistant} 条）`,
    ago === null ? '- 最近一次来往时间未知' : `- 最近一次来往在 ${ago} 分钟前`,
    `- 你可以让这个数值稍微动一点，也可以不动。只改这一个，单次最多 ±${config.stepCap}。`,
    '- 别只看开心或不开心，也别为了迎合谁；按你自己的感受来。',
    '',
    '【怎么收尾】',
    '- 不想动，就只回一行：不动',
    '- 想动，就只回一行 JSON，不要多余解释：{"delta": -0.03, "reason": "不超过60字的一句理由"}',
    `- delta 是 -${config.stepCap} 到 ${config.stepCap} 之间的数。`
  ].join('\n');
}

// 解析模型产出：只认「不动」或一行 JSON；其余一律判废，绝不猜
function parseDecision(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return { kind: 'unparsed', reason: 'empty' };
  const firstLine = text.split(/\r?\n/)[0].trim();
  if (/^(不动|休息|不做|不改|skip)[。.!！~～]?$/i.test(firstLine)) return { kind: 'skip' };
  const fenced = text.match(/```[a-zA-Z0-9_-]*\r?\n?([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  let obj = null;
  try {
    obj = JSON.parse(body);
  } catch {
    const match = body.match(/\{[\s\S]*\}/);
    if (match) {
      try {
        obj = JSON.parse(match[0]);
      } catch {
        obj = null;
      }
    }
  }
  if (!obj || typeof obj !== 'object') return { kind: 'unparsed', reason: 'no-json' };
  const delta = Number(obj.delta);
  if (!Number.isFinite(delta)) return { kind: 'unparsed', reason: 'bad-delta' };
  return { kind: 'tune', delta, reason: clampReason(obj.reason) };
}

function fail(reason, message, extra = {}) {
  return { ok: false, reason, message, ...extra };
}

class WeightTuner {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.ownerId = typeof options.ownerId === 'string' ? options.ownerId.trim() : '';
    this.config = normalizeConfig(options.config);
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    this.startedAt = Number.isFinite(options.startedAt) ? options.startedAt : this.now().getTime();
    this.activityDirs = Array.isArray(options.activityDirs) ? options.activityDirs : null;
    this.windowMs = Number.isFinite(options.windowMs) ? options.windowMs : DEFAULT_WINDOW_MS;
    this.inFlight = false;
    // 权重档进程内缓存：快层每轮都要读权重，不能每轮都 JSON.parse 一遍
    this.weightsCache = null;
  }

  ownerDir() {
    if (!this.ownerId) return null;
    return path.join(this.rootDir, ownerKey(this.ownerId));
  }

  weightsPath() {
    const dir = this.ownerDir();
    return dir ? path.join(dir, 'weights.json') : null;
  }

  ledgerPath() {
    const dir = this.ownerDir();
    return dir ? path.join(dir, 'ledger.json') : null;
  }

  // 读档：不存在按空处理；损坏先备份 .corrupt-<ts> 再按空重建，不中断流程
  readJsonFile(file) {
    if (!fs.existsSync(file)) return { exists: false, data: null, corrupt: false };
    try {
      return { exists: true, data: JSON.parse(fs.readFileSync(file, 'utf8')), corrupt: false };
    } catch (error) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (renameError) {
        console.warn(`[自调权重] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[自调权重] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return { exists: false, data: null, corrupt: true };
    }
  }

  writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(data, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      return { ok: false, message: error.message };
    }
  }

  // 档的「探活指纹」：mtime + size。别的进程改过同一档也能看见（多进程共写场景）；
  // 失败一律回 'missing'，让调用方按空档处理，不抛错打断情绪更新。
  fileStamp(file) {
    try {
      const stat = fs.statSync(file);
      return `${stat.mtimeMs}:${stat.size}`;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn(`[自调权重] 读取 ${path.basename(file)} 状态失败: ${error.message}`);
      }
      return 'missing';
    }
  }

  // 读档带缓存：指纹没变就直接复用已归一化的结果。
  // 坏档只在这里备份重建一次，之后指纹为 'missing' 命中缓存，不会每轮重命名一次 .corrupt-*。
  readWeights() {
    const file = this.weightsPath();
    if (!file) return { ok: false, reason: 'identity' };
    const stamp = this.fileStamp(file);
    if (this.weightsCache && this.weightsCache.stamp === stamp) {
      return { ok: true, weights: this.weightsCache.weights, corrupt: false };
    }
    const loaded = this.readJsonFile(file);
    const weights = normalizeWeights(loaded.data, this.config);
    this.weightsCache = { stamp: this.fileStamp(file), weights };
    return { ok: true, weights, corrupt: loaded.corrupt };
  }

  // 时效衰减：只作用于消费（倍率），不改落盘值。
  // 无 updatedAt 的老档按原值（保守，不凭空改写历史）；halfLifeHours <= 0 视为不衰减。
  decayedWeight(entry) {
    if (!entry || !Number.isFinite(entry.weight)) return null;
    const halfLife = this.config.halfLifeHours;
    const weight = entry.weight;
    if (!(halfLife > 0)) return weight;
    const updatedAt = Number.isFinite(entry.updatedAt) ? entry.updatedAt : null;
    if (updatedAt === null) return weight;
    const nowTs = this.now().getTime();
    if (!Number.isFinite(nowTs)) return weight;
    const ageHours = Math.max(0, nowTs - updatedAt) / 3600000;
    if (ageHours <= 0) return weight;
    const base = this.config.defaultWeight;
    // 指数衰减：每过一个半衰期，偏离默认值的部分减半；结果是两者的凸组合，天然落在区间内
    return base + (weight - base) * Math.pow(0.5, ageHours / halfLife);
  }

  // 供快慢层等消费点按对话对象取当前权重：未开启 / 缺归属 / 缺对象返回 null（消费方按中性处理）；
  // 开启了但该对象还没调过，返回 defaultWeight(0.5，同样对应中性倍率 1.0)
  weightFor(userId) {
    if (!this.ownerDir()) return null;
    if (!this.config.enabled) return null;
    const uid = String(userId || '').trim();
    if (!uid) return null;
    const loaded = this.readWeights();
    if (!loaded.ok) return null;
    const entry = loaded.weights.targets[ownerKey(uid)];
    const weight = this.decayedWeight(entry);
    return weight === null ? this.config.defaultWeight : weight;
  }

  // 门控：任一层不满足直接返回，不发起模型调用、不花额度
  gate() {
    if (!this.ownerDir()) return fail('identity', '缺少归属（WEIGHT_TUNE_OWNER），不发起');
    const config = this.config;
    if (!config.enabled) return fail('disabled', '自调权重未开启（WEIGHT_TUNE=on 才启用）');
    const now = this.now();
    if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return fail('clock', '时钟不可用');
    if (inQuietHours(now, config)) return fail('quiet', '静默时段，不打扰');
    const lazyMs = config.lazyAfterMinutes * 60 * 1000;
    const elapsed = now.getTime() - this.startedAt;
    if (elapsed < lazyMs) {
      return fail('lazy', `进程启动未满 ${config.lazyAfterMinutes} 分钟`, {
        config,
        readyAt: this.startedAt + lazyMs,
        waitMs: lazyMs - elapsed
      });
    }
    const day = todayKey(now);
    const ledgerLoaded = this.readJsonFile(this.ledgerPath());
    const ledger = normalizeLedger(ledgerLoaded.data, day);
    if (config.dailyMax <= 0) return fail('quota', '每日上限为 0', { config, ledger });
    if (ledger.today >= config.dailyMax) return fail('quota', '今日额度已用完', { config, ledger });
    const minGapMs = config.minIntervalHours * 3600 * 1000;
    if (ledger.lastAt > 0 && now.getTime() - ledger.lastAt < minGapMs) {
      return fail('cooldown', '两次调整的最小间隔未到', { config, ledger, nextAllowedAt: ledger.lastAt + minGapMs });
    }
    const activity = collectRecentActivity({
      now: now.getTime(),
      windowMs: this.windowMs,
      dirs: this.activityDirs || undefined
    });
    const eligible = activity.targets.filter((item) => item.total >= config.minActiveMessages);
    if (!eligible.length) {
      return fail('empty', '最近 24 小时没有带时间戳的活跃对象，跳过不花额度', { config, ledger, stats: activity.stats });
    }
    // 对象由排序定：total 降序 → 最近时间降序 → 键升序（collectRecentActivity 已排好）
    const target = eligible[0];
    const loaded = this.readWeights();
    if (!loaded.ok) return fail('io', '权重档读取失败', { config, ledger });
    const stored = loaded.weights.targets[target.targetKey];
    const currentWeight = stored && Number.isFinite(stored.weight) ? stored.weight : config.defaultWeight;
    return { ok: true, config, now, day, ledger, weights: loaded.weights, target, currentWeight, stats: activity.stats };
  }

  // 先预留额度：调用还没发就先记账，崩溃重启也不会把同一份额度花两遍
  reserve(now, day, ledger) {
    const next = { ...ledger, day, calls: ledger.calls + 1, today: ledger.today + 1, lastAt: now.getTime() };
    const written = this.writeJson(this.ledgerPath(), next);
    if (!written.ok) return { ok: false, message: written.message };
    return { ok: true, ledger: next };
  }

  record(ledger, bucket, entry) {
    const next = { ...ledger, entries: Array.isArray(ledger.entries) ? ledger.entries.slice() : [] };
    next[bucket] = (Number.isFinite(ledger[bucket]) ? ledger[bucket] : 0) + 1;
    if (entry) next.entries = [...next.entries, entry].slice(-MAX_LEDGER_ENTRIES);
    const written = this.writeJson(this.ledgerPath(), next);
    if (!written.ok) console.warn(`[自调权重] 账本更新失败: ${written.message}`);
    return next;
  }

  async tick(params = {}) {
    const author = typeof params.author === 'function' ? params.author : null;
    if (!author) return fail('author', '缺少模型调用通道');
    if (this.inFlight) return fail('busy', '上一次还没结束');
    this.inFlight = true;
    try {
      const gate = this.gate();
      if (!gate.ok) return gate;
      const { config, now, day, ledger, weights, target, currentWeight } = gate;
      const reserved = this.reserve(now, day, ledger);
      if (!reserved.ok) return fail('io', '额度预留写盘失败，不发起', { config, ledger });

      let raw = '';
      try {
        raw = await author(buildPrompt({ config, target, currentWeight, now: now.getTime() }));
      } catch (error) {
        this.record(reserved.ledger, 'errors', {
          at: now.getTime(), action: 'error', targetKey: target.targetKey,
          delta: 0, weight: currentWeight, reason: clampReason(error.message)
        });
        return fail('author', `模型调用失败: ${error.message}`, { config, ledger: reserved.ledger });
      }

      const decision = parseDecision(raw);
      if (decision.kind === 'skip') {
        this.record(reserved.ledger, 'skipped', null);
        return { ok: true, action: 'skip', targetKey: target.targetKey };
      }
      if (decision.kind !== 'tune') {
        this.record(reserved.ledger, 'unparsed', {
          at: now.getTime(), action: 'unparsed', targetKey: target.targetKey,
          delta: 0, weight: currentWeight, reason: decision.reason || 'unparsed'
        });
        return { ok: true, action: 'unparsed', targetKey: target.targetKey, reason: decision.reason || 'unparsed' };
      }

      // 步长封顶（超了截断，小了原样）+ 夹在允许区间内
      const boundedDelta = Math.max(-config.stepCap, Math.min(config.stepCap, decision.delta));
      const nextWeight = clampNumber(currentWeight + boundedDelta, currentWeight, config.weightMin, config.weightMax);
      const applied = Number((nextWeight - currentWeight).toFixed(6));
      const nextTargets = { ...weights.targets };
      nextTargets[target.targetKey] = { weight: nextWeight, updatedAt: now.getTime() };
      const written = this.writeJson(this.weightsPath(), { updatedAt: now.getTime(), targets: nextTargets });
      if (!written.ok) {
        this.record(reserved.ledger, 'errors', {
          at: now.getTime(), action: 'error', targetKey: target.targetKey,
          delta: 0, weight: currentWeight, reason: 'weights-write-failed'
        });
        return fail('io', `权重落盘失败，未生效: ${written.message}`, { config, ledger: reserved.ledger });
      }
      // 本进程刚写过：清缓存，下一轮按新指纹重读（同 mtime 精度不够时也不吃旧值）
      this.weightsCache = null;
      this.record(reserved.ledger, 'tuned', {
        at: now.getTime(), action: 'tune', targetKey: target.targetKey,
        delta: applied, weight: nextWeight, reason: decision.reason
      });
      return { ok: true, action: 'tune', targetKey: target.targetKey, delta: applied, from: currentWeight, to: nextWeight, reason: decision.reason };
    } finally {
      this.inFlight = false;
    }
  }
}

// 部署侧唯一开关来源：环境变量（默认关）
function fromEnv(options = {}) {
  return new WeightTuner({
    rootDir: options.rootDir,
    ownerId: process.env.WEIGHT_TUNE_OWNER || '',
    config: {
      enabled: process.env.WEIGHT_TUNE === 'on',
      lazyAfterMinutes: process.env.WEIGHT_TUNE_LAZY_MINUTES,
      minIntervalHours: process.env.WEIGHT_TUNE_MIN_INTERVAL_HOURS,
      dailyMax: process.env.WEIGHT_TUNE_DAILY_MAX,
      quietStart: process.env.WEIGHT_TUNE_QUIET_START,
      quietEnd: process.env.WEIGHT_TUNE_QUIET_END,
      stepCap: process.env.WEIGHT_TUNE_STEP_CAP,
      halfLifeHours: process.env.WEIGHT_TUNE_HALF_LIFE_HOURS
    },
    startedAt: Number.isFinite(options.startedAt) ? options.startedAt : Date.now(),
    now: options.now,
    activityDirs: options.activityDirs,
    windowMs: options.windowMs
  });
}

module.exports = {
  WeightTuner,
  DEFAULT_CONFIG,
  DEFAULT_DIR: STORAGE_DIR,
  MAX_REASON_CHARS,
  MAX_LEDGER_ENTRIES,
  normalizeConfig,
  normalizeLedger,
  normalizeWeights,
  inQuietHours,
  buildPrompt,
  parseDecision,
  clampReason,
  fromEnv
};

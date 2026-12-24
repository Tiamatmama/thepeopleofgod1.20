'use strict';

// 最近活动收集（纯读取）：只认「带合法时间戳、且在 24h 窗口内」的会话消息，
// 给自调权重等后台 skill 当事实输入用——没时间戳的旧档/坏档一律不进，避免拿旧记录浪费 token。
// 四关：
//   异常：单个坏档跳过并记日志（只打文件名，不打印绝对路径），不中断整批；
//   边界：窗口、单会话扫描条数、每档输出上限先钳制；0 是合法值，不用 `||` 兜底；
//   重复：同一对象（归一后的 userId/QQ 键）跨会话合并成一条；
//   远程：只输出计数与时间，不输出任何原话；对象键先过 ownerKey 归一，不进路径。
const fs = require('fs');
const path = require('path');
const { ownerKey } = require('../storage/creativeProjectStore');

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PER_SESSION = 200;
const MAX_PER_SESSION = 2000;
// 允许的时钟偏差：超过 now + 5 分钟的条目视为「未来时间戳」（时钟回拨/脏数据），丢弃
const FUTURE_SKEW_MS = 5 * 60 * 1000;
const DATA_ROOT = path.join(__dirname, '..', '..', 'data');
const DEFAULT_ACTIVITY_DIRS = [path.join(DATA_ROOT, 'sessions'), path.join(DATA_ROOT, 'qq_sessions')];

function clampInt(value, fallback, min, max) {
  if (value === null || value === undefined || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

// 解析时间戳：数字毫秒或 ISO/日期字符串；解析不了返回 null。
// 0 是合法时间值（1970-01-01），不在这里丢，交给窗口判定自然排除。
function parseTimestamp(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? value : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const num = Number(trimmed);
      return Number.isFinite(num) ? num : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

// 过滤一段会话历史：先取末 maxPerSession 条（控 token），再按时间戳筛。
// 返回 kept（只留 role + ts）和丢弃原因计数。
function filterRecentMessages(history, now, options = {}) {
  const nowTs = Number.isFinite(now) ? now : Date.now();
  const windowMs = clampInt(options.windowMs, DEFAULT_WINDOW_MS, 0, MAX_WINDOW_MS);
  const maxPerSession = clampInt(options.maxPerSession, DEFAULT_MAX_PER_SESSION, 1, MAX_PER_SESSION);
  const list = Array.isArray(history) ? history : [];
  const tail = list.slice(-maxPerSession);
  const kept = [];
  const dropped = { missing: 0, outOfWindow: 0, future: 0, otherRole: 0 };
  tail.forEach((message) => {
    if (!message || typeof message !== 'object') {
      dropped.missing += 1;
      return;
    }
    const role = message.role === 'user' || message.role === 'assistant' ? message.role : null;
    if (!role) {
      dropped.otherRole += 1;
      return;
    }
    const ts = parseTimestamp(message.timestamp);
    if (ts === null) {
      dropped.missing += 1;
      return;
    }
    if (ts > nowTs + FUTURE_SKEW_MS) {
      dropped.future += 1;
      return;
    }
    if (nowTs - ts > windowMs) {
      dropped.outOfWindow += 1;
      return;
    }
    kept.push({ role, ts });
  });
  return { kept, dropped, scanned: tail.length };
}

function emptyTarget(targetKey) {
  return {
    targetKey,
    total: 0,
    user: 0,
    assistant: 0,
    firstAt: null,
    lastAt: null,
    sessions: []
  };
}

// 扫描会话目录，把「带合法时间戳且 24h 内」的消息按对象聚合。
// 返回 { ok, now, windowMs, targets: [...按活跃度降序], stats }
function collectRecentActivity(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const windowMs = clampInt(options.windowMs, DEFAULT_WINDOW_MS, 0, MAX_WINDOW_MS);
  const maxPerSession = clampInt(options.maxPerSession, DEFAULT_MAX_PER_SESSION, 1, MAX_PER_SESSION);
  const dirs = Array.isArray(options.dirs) && options.dirs.length ? options.dirs : DEFAULT_ACTIVITY_DIRS;
  const bucket = new Map();
  const stats = {
    dirs: 0,
    files: 0,
    badFiles: 0,
    skippedSessions: 0,
    dropped: { missing: 0, outOfWindow: 0, future: 0, otherRole: 0 }
  };

  dirs.forEach((dir) => {
    let names;
    try {
      names = fs.readdirSync(dir);
      stats.dirs += 1;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        console.warn(`[最近活动] 跳过不可读目录（${path.basename(dir)}）: ${error.message}`);
      }
      return;
    }
    names.filter((name) => name.endsWith('.json')).sort().forEach((name) => {
      const file = path.join(dir, name);
      stats.files += 1;
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        stats.badFiles += 1;
        console.warn(`[最近活动] 跳过损坏档 ${name}: ${error.message}`);
        return;
      }
      const users = parsed && parsed.users && typeof parsed.users === 'object' ? parsed.users : null;
      if (!users) {
        stats.skippedSessions += 1;
        return;
      }
      Object.entries(users).forEach(([rawUid, user]) => {
        const history = user && Array.isArray(user.conversationHistory) ? user.conversationHistory : null;
        if (!history) return;
        const result = filterRecentMessages(history, now, { windowMs, maxPerSession });
        Object.keys(stats.dropped).forEach((key) => {
          stats.dropped[key] += result.dropped[key] || 0;
        });
        if (!result.kept.length) return;
        const uid = String(rawUid || '').trim();
        if (!uid) return;
        const targetKey = ownerKey(uid);
        const entry = bucket.get(targetKey) || emptyTarget(targetKey);
        result.kept.forEach((item) => {
          entry.total += 1;
          if (item.role === 'user') entry.user += 1;
          else entry.assistant += 1;
          if (entry.firstAt === null || item.ts < entry.firstAt) entry.firstAt = item.ts;
          if (entry.lastAt === null || item.ts > entry.lastAt) entry.lastAt = item.ts;
        });
        if (!entry.sessions.includes(name)) entry.sessions.push(name);
        bucket.set(targetKey, entry);
      });
    });
  });

  const targets = Array.from(bucket.values()).sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    const lastDiff = (b.lastAt || 0) - (a.lastAt || 0);
    if (lastDiff !== 0) return lastDiff;
    return a.targetKey.localeCompare(b.targetKey);
  });
  stats.sessions = targets.reduce((sum, item) => sum + item.sessions.length, 0);

  return { ok: true, now, windowMs, targets, stats };
}

module.exports = {
  DEFAULT_WINDOW_MS,
  MAX_WINDOW_MS,
  FUTURE_SKEW_MS,
  DEFAULT_MAX_PER_SESSION,
  DEFAULT_ACTIVITY_DIRS,
  clampInt,
  parseTimestamp,
  filterRecentMessages,
  collectRecentActivity
};

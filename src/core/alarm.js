'use strict';

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

// ⏰ 闹钟：她自己给自己定「到点叫一下」的通用小工具。
// 上课、睡觉、吃药、截止、想起一件事……都走同一个闹钟，不是为某种场景写死的提醒模块。
// 她通过 set_alarm 自己定，到点由 narrator 用同一条主动发言通道叫醒她（带 label / note）。
// 落盘 data/alarms.json；写盘失败回滚内存；坏档先备份 .corrupt-<ts> 再重建；
// 入参先钳制（0 合法、超限拒绝），同 label + 同一时间不重复建。

const DEFAULT_FILE = path.join(__dirname, '..', '..', 'data', 'alarms.json');
const MAX_ALARMS = 50;
const MAX_LABEL = 40;
const MAX_NOTE = 200;
const MAX_AFTER_MINUTES = 90 * 24 * 60; // 最长 90 天
const REPEATS = ['once', 'daily', 'weekly'];
const MAX_SCAN_DAYS = 14;
const DEDUPE_WINDOW_MS = 60 * 1000;

function clampText(value, max) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function makeId(now) {
  return `al_${now.toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function normalizeRepeat(repeat, days) {
  let rep = String(repeat == null ? '' : repeat).trim().toLowerCase();
  const rawDays = Array.isArray(days) ? days : (days == null || days === '' ? [] : [days]);
  const daySet = new Set();
  for (const raw of rawDays) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 6) {
      return { ok: false, error: 'days 只接受 0-6（0=周日，6=周六）' };
    }
    daySet.add(n);
  }
  const list = Array.from(daySet).sort((a, b) => a - b);
  if (!rep) rep = list.length ? 'weekly' : 'once';
  if (rep === 'day') rep = 'daily';
  if (rep === 'week') rep = 'weekly';
  if (!REPEATS.includes(rep)) {
    return { ok: false, error: 'repeat 只能是 once（一次）/ daily（每天）/ weekly（每周）' };
  }
  if (rep === 'weekly' && list.length === 0) {
    return { ok: false, error: 'weekly 要给 days（0=周日…6=周六，可多选）' };
  }
  if (rep !== 'weekly' && list.length > 0) {
    return { ok: false, error: '只有 weekly 才能指定 days；每天重复用 daily' };
  }
  return { ok: true, repeat: rep, days: list };
}

function nextClockOccurrence(hour, minute, now, days) {
  const base = new Date(now);
  for (let offset = 0; offset <= MAX_SCAN_DAYS; offset++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offset, hour, minute, 0, 0);
    const ts = d.getTime();
    if (ts <= now) continue;
    if (days && days.length && !days.includes(d.getDay())) continue;
    return ts;
  }
  return 0;
}

function resolveDueAt({ at, afterMinutes, repeat, days }, now) {
  const repeatRes = normalizeRepeat(repeat, days);
  if (!repeatRes.ok) return repeatRes;
  const rep = repeatRes.repeat;
  const normalizedDays = repeatRes.days;
  const atText = clampText(at, 40);
  const hasAfter = afterMinutes !== undefined && afterMinutes !== null && afterMinutes !== '';

  if (hasAfter && atText === '') {
    const n = Number(afterMinutes);
    if (!Number.isFinite(n) || n <= 0) return { ok: false, error: 'afterMinutes 要给正数（分钟）' };
    if (rep !== 'once') return { ok: false, error: '重复闹钟请用 at 指定 HH:mm，不能用 afterMinutes' };
    const minutes = Math.min(MAX_AFTER_MINUTES, Math.max(1, Math.round(n)));
    return { ok: true, dueAt: now + minutes * 60000, repeat: 'once', days: [], time: '' };
  }

  if (!atText) {
    return { ok: false, error: '要给时间：at 用 HH:mm 或 YYYY-MM-DD HH:mm，或给 afterMinutes（多少分钟后）' };
  }

  const clockMatch = /^(\d{1,2}):(\d{2})$/.exec(atText);
  if (clockMatch) {
    const hour = Number(clockMatch[1]);
    const minute = Number(clockMatch[2]);
    if (hour > 23 || minute > 59) return { ok: false, error: '时间不合法：小时 0-23，分钟 0-59' };
    const time = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
    const dueAt = nextClockOccurrence(hour, minute, now, rep === 'weekly' ? normalizedDays : null);
    if (!dueAt) return { ok: false, error: '找不到下一次到点的时间' };
    return { ok: true, dueAt, repeat: rep, days: normalizedDays, time };
  }

  const fullMatch = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})$/.exec(atText);
  if (fullMatch) {
    if (rep !== 'once') return { ok: false, error: '重复闹钟请用 HH:mm 表示每天/每周的几点' };
    const y = Number(fullMatch[1]);
    const mo = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    const h = Number(fullMatch[4]);
    const mi = Number(fullMatch[5]);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) {
      return { ok: false, error: '日期时间不合法' };
    }
    const date = new Date(y, mo - 1, d, h, mi, 0, 0);
    if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) {
      return { ok: false, error: '日期不存在（检查月份和日期）' };
    }
    const dueAt = date.getTime();
    if (dueAt <= now) return { ok: false, error: '时间已经过去了，请定一个未来的时间点' };
    return { ok: true, dueAt, repeat: 'once', days: [], time: '' };
  }

  return { ok: false, error: '时间格式认不出：at 用 HH:mm 或 YYYY-MM-DD HH:mm，或改用 afterMinutes' };
}

function nextRecurringDue(alarm, now) {
  const parts = String(alarm.time || '').split(':').map(Number);
  if (parts.length !== 2 || !Number.isInteger(parts[0]) || !Number.isInteger(parts[1])) return 0;
  const days = alarm.repeat === 'weekly' ? alarm.days : null;
  return nextClockOccurrence(parts[0], parts[1], now, days);
}

function formatAlarmTime(alarm) {
  if (!alarm) return '';
  if (alarm.repeat === 'daily') return `每天 ${alarm.time}`;
  if (alarm.repeat === 'weekly') return `每周 ${(alarm.days || []).join('/')} ${alarm.time}`;
  const d = new Date(alarm.dueAt);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

class AlarmStore {
  constructor(options = {}) {
    this.file = options.file || DEFAULT_FILE;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.alarms = [];
    this.loadWarnings = [];
    this.load();
  }

  load() {
    this.alarms = [];
    this.loadWarnings = [];
    if (!fs.existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.alarms) ? parsed.alarms : []);
      this.alarms = list.map(item => this.normalizeAlarm(item)).filter(Boolean).slice(0, MAX_ALARMS);
    } catch (error) {
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      const backup = `${this.file}.corrupt-${stamp}`;
      try {
        fs.renameSync(this.file, backup);
        this.loadWarnings.push(`坏档已隔离：${path.basename(backup)}`);
      } catch (renameError) {
        this.loadWarnings.push(`坏档隔离失败：${renameError.message}`);
      }
      console.warn('[闹钟] 读取失败，已备份损坏档并重建:', error.message);
      this.alarms = [];
    }
  }

  normalizeAlarm(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const label = clampText(raw.label, MAX_LABEL);
    if (!label) return null;
    const repeatRes = normalizeRepeat(raw.repeat, raw.days);
    if (!repeatRes.ok) return null;
    const repeat = repeatRes.repeat;
    const dueAt = Number(raw.dueAt);
    if (!Number.isFinite(dueAt) || dueAt <= 0) return null;
    const timeText = String(raw.time || '');
    const time = /^\d{2}:\d{2}$/.test(timeText) ? timeText : '';
    if (repeat !== 'once' && !time) return null;
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id : makeId(this.now()),
      label,
      note: clampText(raw.note, MAX_NOTE),
      repeat,
      days: repeat === 'weekly' ? repeatRes.days : [],
      time: repeat === 'once' ? '' : time,
      dueAt: Math.floor(dueAt),
      createdAt: Number(raw.createdAt) || this.now(),
      lastFiredAt: Number(raw.lastFiredAt) || 0,
      createdBy: clampText(raw.createdBy, 64)
    };
  }

  snapshot() {
    return this.alarms.map(a => ({ ...a, days: a.days.slice() }));
  }

  restore(snapshot) {
    this.alarms = snapshot;
  }

  persist(previous) {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      writeJsonAtomicSync(this.file, { version: 1, alarms: this.alarms });
      return { ok: true };
    } catch (error) {
      this.restore(previous);
      console.warn('[闹钟] 写盘失败，已回滚内存:', error.message);
      return { ok: false, error: error.message };
    }
  }

  list(limit = MAX_ALARMS) {
    const value = Number(limit);
    const size = Number.isFinite(value)
      ? Math.min(MAX_ALARMS, Math.max(0, Math.floor(value)))
      : MAX_ALARMS;
    if (size === 0) return [];
    return this.alarms
      .slice()
      .sort((a, b) => a.dueAt - b.dueAt || a.createdAt - b.createdAt)
      .slice(0, size)
      .map(a => ({ ...a, days: a.days.slice() }));
  }

  get(id) {
    const key = clampText(id, 80);
    if (!key) return null;
    const found = this.alarms.find(a => a.id === key);
    return found ? { ...found, days: found.days.slice() } : null;
  }

  set(args = {}) {
    const label = clampText(args.label, MAX_LABEL);
    if (!label) return { ok: false, error: '闹钟要有个标签（为什么定它，比如「上课」「睡觉」）' };
    const note = clampText(args.note, MAX_NOTE);
    const now = this.now();
    const resolved = resolveDueAt({
      at: args.at,
      afterMinutes: args.afterMinutes,
      repeat: args.repeat,
      days: args.days
    }, now);
    if (!resolved.ok) return { ok: false, error: resolved.error };

    const key = label.toLowerCase();
    const existing = this.alarms.find(a =>
      a.label.toLowerCase() === key
      && a.repeat === resolved.repeat
      && Math.abs(a.dueAt - resolved.dueAt) < DEDUPE_WINDOW_MS
    );
    if (existing) {
      return { ok: true, duplicated: true, alarm: { ...existing, days: existing.days.slice() } };
    }
    if (this.alarms.length >= MAX_ALARMS) {
      return { ok: false, error: `闹钟最多 ${MAX_ALARMS} 个，先取消几个` };
    }

    const alarm = {
      id: makeId(now),
      label,
      note,
      repeat: resolved.repeat,
      days: resolved.days,
      time: resolved.time,
      dueAt: resolved.dueAt,
      createdAt: now,
      lastFiredAt: 0,
      createdBy: clampText(args.createdBy, 64)
    };
    const previous = this.snapshot();
    this.alarms.push(alarm);
    const saved = this.persist(previous);
    if (!saved.ok) return { ok: false, error: `存闹钟失败：${saved.error}` };
    return { ok: true, duplicated: false, alarm: { ...alarm, days: alarm.days.slice() } };
  }

  cancel(args = {}) {
    const id = clampText(args.id, 80);
    const label = clampText(args.label, MAX_LABEL);
    if (!id && !label) return { ok: false, error: '要取消哪个闹钟？给 id 或 label' };
    const key = label.toLowerCase();
    const matched = this.alarms.filter(a => (id ? a.id === id : a.label.toLowerCase() === key));
    if (matched.length === 0) return { ok: false, error: '没找到这个闹钟' };
    const previous = this.snapshot();
    const ids = new Set(matched.map(a => a.id));
    this.alarms = this.alarms.filter(a => !ids.has(a.id));
    const saved = this.persist(previous);
    if (!saved.ok) return { ok: false, error: `取消闹钟失败：${saved.error}` };
    return {
      ok: true,
      cancelled: matched.length,
      alarms: matched.map(a => ({ id: a.id, label: a.label }))
    };
  }

  // 取出到点的闹钟：一次性的取走即取消；daily / weekly 顺延到下一次。
  // 写盘失败则回滚内存并返回空数组，避免同一闹钟被重复叫醒。
  takeDue() {
    const now = this.now();
    const due = this.alarms.some(a => a.dueAt <= now);
    if (!due) return [];
    const previous = this.snapshot();
    const fired = [];
    const remaining = [];
    for (const alarm of this.alarms) {
      if (alarm.dueAt > now) {
        remaining.push(alarm);
        continue;
      }
      fired.push({ ...alarm, days: alarm.days.slice(), firedAt: now });
      if (alarm.repeat !== 'once') {
        const next = nextRecurringDue(alarm, now);
        if (next > now) {
          remaining.push({ ...alarm, dueAt: next, lastFiredAt: now });
        }
      }
    }
    this.alarms = remaining;
    const saved = this.persist(previous);
    if (!saved.ok) return [];
    return fired.sort((a, b) => a.firedAt - b.firedAt || a.dueAt - b.dueAt);
  }

  state() {
    return {
      count: this.alarms.length,
      nextDueAt: this.alarms.length ? Math.min(...this.alarms.map(a => a.dueAt)) : null,
      limits: {
        maxAlarms: MAX_ALARMS,
        maxLabel: MAX_LABEL,
        maxNote: MAX_NOTE,
        maxAfterMinutes: MAX_AFTER_MINUTES
      },
      warnings: this.loadWarnings.slice()
    };
  }
}

const alarmStore = new AlarmStore();

module.exports = {
  AlarmStore,
  alarmStore,
  formatAlarmTime,
  resolveDueAt,
  MAX_ALARMS,
  MAX_LABEL,
  MAX_NOTE,
  MAX_AFTER_MINUTES
};

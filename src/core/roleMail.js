'use strict';

// ✉️ 角色间信箱（RoleMail）：一个角色给另一个角色留话，对方下次开口时看到。
//
// 为什么单独一个模块：社交平台的群聊是「必须在场、说完就散」，而人真正的关系里
// 有大量「她不在，但我有话留给她」。这是第一个只有「角色 → 角色」方向的通道，
// 之前所有队列（发起权 / 闹钟 / 工作台出口）都只有「角色 → 用户」一个方向。
//
// 流向：
//   1. A 调 send_role_message 写信 → 落在 B 的收件箱（本机单文件，不按人分路径）；
//   2. B 下一轮对话时，buildSystemPrompt 把未读信件拼进提示词（只读，不改状态）；
//   3. B 这一轮真的开口了（callWithTools），才标记已读，并把这句话以
//      speaker='other' + speakerName 写进 B 的长期记忆——从此「阿澈说过」留在她心里。
//
// 落盘：data/role_mail/mail.json（版本号登记在 storeSchema.roleMail）
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败回滚内存；单条坏信件跳过；
//   2. 边界：正文/收件人/条数/每日封顶/单箱未读全部钳制，limit=0 合法（返回空）；
//   3. 重复：同一个人 10 分钟内给同一个人发同样的话只算一封；
//   4. 远程：不把任何用户输入拼进路径（只有一个固定文件），日志只打 id 与长度，不打正文。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');
const { clampInt } = require('./recentActivity');

const SCHEMA_VERSION = CURRENT_VERSIONS.roleMail;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'role_mail');
const MAIL_FILE = 'mail.json';

const MAX_TEXT = 200;        // 一封信的正文上限
const MAX_LETTERS = 1000;    // 全库保留条数，超出先丢最老的已读
const MAX_UNREAD = 20;       // 单个收件箱未读上限（满了就退回，别把人的信箱塞爆）
const DAILY_MAX = 5;         // 同一个角色每天最多写几封
const DEDUPE_MS = 10 * 60 * 1000;
const INJECT_MAX = 3;        // 一次最多拼几条进提示词
const INJECT_TEXT = 120;     // 拼进提示词时每条截断到多少字
const MAX_NAME = 40;
const MAX_SESSION = 80;
const MAX_LIST_LIMIT = 50;

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  const text = String(value).replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, max).join('');
}

function clampLimit(limit, max, fallback) {
  if (limit === null || limit === undefined || limit === '') return fallback;
  const value = Number(limit);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(max, Math.floor(value));
}

function dayKey(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function normalizeLetter(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const fromSessionId = clampText(raw.fromSessionId, MAX_SESSION);
  const toSessionId = clampText(raw.toSessionId, MAX_SESSION);
  const text = clampText(raw.text, MAX_TEXT);
  if (!fromSessionId || !toSessionId || !text || fromSessionId === toSessionId) return null;
  const at = Number.isFinite(raw.at) && raw.at >= 0 ? raw.at : now;
  const readAt = Number.isFinite(raw.readAt) && raw.readAt > 0 ? raw.readAt : 0;
  return {
    id: typeof raw.id === 'string' && /^rm_[a-z0-9_]{4,40}$/.test(raw.id) ? raw.id : `rm_${crypto.randomBytes(4).toString('hex')}`,
    fromSessionId,
    fromName: clampText(raw.fromName, MAX_NAME) || '某个角色',
    toSessionId,
    toName: clampText(raw.toName, MAX_NAME) || '某个角色',
    text,
    at,
    readAt
  };
}

function fail(code, reason, extra = {}) {
  return { success: false, code, reason, ...extra };
}

class RoleMailBox {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
    this.dailyMax = clampInt(options.dailyMax, DAILY_MAX, 0, 100);
    this.cache = null;
  }

  file() {
    return path.join(this.rootDir, MAIL_FILE);
  }

  // 读档：坏档先备份 .corrupt-<ts> 再按空重建，单条坏信件跳过
  load() {
    if (this.cache) return this.cache;
    const file = this.file();
    let raw = null;
    if (fs.existsSync(file)) {
      try {
        raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      } catch (error) {
        try {
          fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
        } catch (renameError) {
          console.warn(`[角色信箱] 损坏档备份失败: ${renameError.message}`);
        }
        console.warn(`[角色信箱] 读取失败，已备份并重建: ${error.message}`);
      }
    }
    const now = this.now();
    const letters = Array.isArray(raw && raw.letters)
      ? raw.letters.map((item) => normalizeLetter(item, now)).filter(Boolean)
      : [];
    this.cache = { letters };
    return this.cache;
  }

  save(state) {
    try {
      fs.mkdirSync(this.rootDir, { recursive: true });
      writeJsonAtomicSync(this.file(), stampVersion({ letters: state.letters }, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[角色信箱] 写盘失败: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  // 超出总量时先丢最老的已读，全未读才动最老的那封
  trim(state) {
    if (state.letters.length <= MAX_LETTERS) return;
    state.letters.sort((a, b) => a.at - b.at);
    while (state.letters.length > MAX_LETTERS) {
      const readIndex = state.letters.findIndex((item) => item.readAt > 0);
      state.letters.splice(readIndex >= 0 ? readIndex : 0, 1);
    }
  }

  // A 给 B 写一封信
  send(input = {}) {
    const state = this.load();
    const now = this.now();
    const fromSessionId = clampText(input.fromSessionId, MAX_SESSION);
    const toSessionId = clampText(input.toSessionId, MAX_SESSION);
    const text = clampText(input.text, MAX_TEXT);
    if (!fromSessionId) return fail('no_from', '不知道这封信是谁写的');
    if (!toSessionId) return fail('no_to', '不知道写给谁');
    if (fromSessionId === toSessionId) return fail('self', '不能写给自己');
    if (!text) return fail('empty', '信是空的');

    const today = dayKey(now);
    const sentToday = state.letters.filter((item) => item.fromSessionId === fromSessionId && dayKey(item.at) === today).length;
    if (this.dailyMax === 0) return fail('quota', '今天不写信（每日上限 0）');
    if (sentToday >= this.dailyMax) return fail('quota', `今天已经写过 ${sentToday} 封了，明天再说`, { dailyMax: this.dailyMax });

    const unread = state.letters.filter((item) => item.toSessionId === toSessionId && !item.readAt).length;
    if (unread >= MAX_UNREAD) return fail('inbox_full', '对方的信箱还压着一堆没看，先等等');

    const duplicate = state.letters.find((item) => item.fromSessionId === fromSessionId
      && item.toSessionId === toSessionId
      && item.text === text
      && now - item.at < DEDUPE_MS);
    if (duplicate) return fail('duplicate', '这句刚写过，不重复发', { id: duplicate.id });

    const letter = {
      id: `rm_${crypto.randomBytes(4).toString('hex')}`,
      fromSessionId,
      fromName: clampText(input.fromName, MAX_NAME) || '某个角色',
      toSessionId,
      toName: clampText(input.toName, MAX_NAME) || '某个角色',
      text,
      at: now,
      readAt: 0
    };
    const snapshot = state.letters.slice();
    state.letters.push(letter);
    this.trim(state);
    const written = this.save(state);
    if (!written.ok) {
      state.letters = snapshot;
      return fail('write_failed', '落盘失败，这封没寄出去');
    }
    return {
      success: true,
      id: letter.id,
      toName: letter.toName,
      remainingToday: Math.max(0, this.dailyMax - sentToday - 1),
      message: `已经留给她了（${letter.toName}），她下次开口时会看到。`
    };
  }

  // 收件箱未读（最近 INJECT_MAX 封，按时间正序，读起来像先后收到）
  takeUnread(input = {}) {
    const state = this.load();
    const toSessionId = clampText(input.toSessionId, MAX_SESSION);
    if (!toSessionId) return [];
    const limit = clampLimit(input.limit, MAX_LIST_LIMIT, INJECT_MAX);
    if (limit === 0) return [];
    return state.letters
      .filter((item) => item.toSessionId === toSessionId && !item.readAt)
      .sort((a, b) => a.at - b.at)
      .slice(0, limit);
  }

  // 标记已读（真正「看到了」才调；只看预览不动状态）
  markRead(input = {}) {
    const state = this.load();
    const ids = new Set((Array.isArray(input.ids) ? input.ids : []).map((id) => String(id || '').trim()).filter(Boolean));
    if (!ids.size) return { success: true, changed: 0 };
    const now = this.now();
    let changed = 0;
    const before = state.letters.map((item) => item.readAt);
    state.letters.forEach((item) => {
      if (!ids.has(item.id) || item.readAt) return;
      item.readAt = now;
      changed += 1;
    });
    if (!changed) return { success: true, changed: 0 };
    const written = this.save(state);
    if (!written.ok) {
      state.letters.forEach((item, index) => { item.readAt = before[index]; });
      return fail('write_failed', '落盘失败，已读状态没记住');
    }
    return { success: true, changed };
  }

  countUnread(input = {}) {
    const state = this.load();
    const toSessionId = clampText(input.toSessionId, MAX_SESSION);
    if (!toSessionId) return 0;
    return state.letters.filter((item) => item.toSessionId === toSessionId && !item.readAt).length;
  }

  // 拼进提示词的一段（只读）。没有未读就返回空串，不占前缀。
  promptFor(input = {}) {
    const sessionId = input.sessionId;
    const letters = this.takeUnread({ toSessionId: sessionId, limit: clampLimit(input.limit, INJECT_MAX, INJECT_MAX) });
    if (!letters.length) return '';
    const now = this.now();
    const lines = letters.map((item) => {
      const minutes = Math.max(0, Math.round((now - item.at) / 60000));
      const ago = minutes < 1 ? '刚刚' : minutes < 60 ? `${minutes} 分钟前` : `${Math.round(minutes / 60)} 小时前`;
      return `- ${item.fromName}（${ago}）：${clampText(item.text, INJECT_TEXT)}`;
    });
    return [
      '【有人给你留了话】',
      ...lines,
      '- 这是另一个角色（不是正在跟你说话的人）留给你的。回不回、怎么回都由你；别把「信箱」这个词说出来。'
    ].join('\n') + '\n';
  }
}

module.exports = {
  RoleMailBox,
  MAX_TEXT,
  MAX_LETTERS,
  MAX_UNREAD,
  DAILY_MAX,
  INJECT_MAX,
  DEDUPE_MS
};

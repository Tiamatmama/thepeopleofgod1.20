'use strict';

// 🕳️ 先放过去的未知：一处"这次用不着展开、但确实不知道"的连接，她可以先记一笔就继续往前走；
// 等哪一次她真把它说清楚了，再划掉。
//
// 为什么值得单独记（而不是并进关系档）：
//   1. 关系档记的是「已经认下的结论」，这里记的是「放行了但还没弄明白的东西」——两者相反；
//   2. 「第一次能说出它」不等于「第一次碰到它」：这份记录只留下她自己的痕迹与时间差，
//      不替她推断、不补写动机、也不评价她记没记住；
//   3. 她可以不写。不写就是没有——空档一个字都不注入，行为与没有这个模块时逐字节一致。
//
// 落盘：data/gaps/<roleKey>/<userKey>.json，一份档 = { gaps: [...] }
//   gap = { id, text, usedFor, openedAt, closedAt, closedText }
//     text        她自己写的那句「先放过去的是什么」
//     usedFor     这次是拿它去做了什么判断（可空）
//     openedAt    首次放行的时刻（重复记同一条不覆盖它）
//     closedAt    她第一次把它说清楚的时刻（0 = 还没）
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败清缓存、不假装写成功；
//   2. 边界：正文 / 用途 / 说法都按码点钳制，未闭合最多 12 条、总条数 60，超了丢最老；
//   3. 重复：同一条按归一化正文合并（只更新用途，不叠加两条一样的），闭合按原文匹配；
//   4. 远程：roleKey / userKey 都先归一，用户输入不拼路径；日志只打键，不打正文。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.gapNote;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'gaps');

const MAX_TEXT = 120;          // 一条「先放过去的是什么」
const MAX_USED = 60;           // 这次拿它做了什么判断
const MAX_CLOSED_TEXT = 120;   // 后来她怎么把它说清楚的
const MAX_OPEN = 12;           // 同时挂着的未知最多几条，超了丢最老的
const MAX_KEEP = 60;           // 总条数上限（含已划掉的）
const PROMPT_OPEN = 3;         // 每轮注入几条还没弄明白的
const PROMPT_CLOSED = 1;       // 再捎一条「后来想明白了」，让她记得自己有过这种经历
const MAX_PROMPT_CHARS = 420;  // 注入总字数上限

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

// 归一化正文：去空白 + 小写，「他为什么 走」和「他为什么走」算同一条
function gapKey(text) {
  return String(text === null || text === undefined ? '' : text).replace(/\s+/g, '').toLowerCase();
}

function toPositiveInt(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.floor(num) : 0;
}

function statMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function normalizeGap(raw, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const text = clampText(item.text, MAX_TEXT);
  if (!text) return null;
  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 24) : `gap-${index + 1}`,
    text,
    usedFor: clampText(item.usedFor, MAX_USED),
    openedAt: toPositiveInt(item.openedAt),
    closedAt: toPositiveInt(item.closedAt),
    closedText: clampText(item.closedText, MAX_CLOSED_TEXT)
  };
}

// 读档兜底：坏条目直接丢；同一条只留一份（未闭合优先，其次取较早放行的那次）
function normalizeState(raw) {
  const out = { gaps: [] };
  if (!raw || typeof raw !== 'object') return out;
  const seen = new Map();
  const list = Array.isArray(raw.gaps) ? raw.gaps : [];
  for (let i = 0; i < list.length; i += 1) {
    const gap = normalizeGap(list[i], i);
    if (!gap) continue;
    const key = gapKey(gap.text);
    const prev = seen.get(key);
    if (!prev) {
      seen.set(key, gap);
      continue;
    }
    // 同一条被记了两次：留「关于它的事实」最全的那份，不制造两个平行条目
    const merged = {
      ...prev,
      usedFor: prev.usedFor || gap.usedFor,
      closedAt: prev.closedAt || gap.closedAt,
      closedText: prev.closedText || gap.closedText,
      openedAt: Math.min(prev.openedAt || gap.openedAt, gap.openedAt || prev.openedAt)
    };
    seen.set(key, merged);
  }
  out.gaps = Array.from(seen.values()).slice(-MAX_KEEP);
  return out;
}

function isOpen(gap) {
  return !!gap && !gap.closedAt;
}

class GapNoteStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    // 每轮开提示词都要读一次，别每次读盘；缓存带 mtime，别的进程改过就能看见
    this.cache = new Map();
  }

  fileOf(roleId, userId) {
    const role = String(roleId === null || roleId === undefined ? '' : roleId).trim();
    const user = String(userId === null || userId === undefined ? '' : userId).trim();
    if (!role || !user) return null;
    return path.join(this.rootDir, ownerKey(role), `${ownerKey(user)}.json`);
  }

  readJson(file) {
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (renameError) {
        console.warn(`[未知] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[未知] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return null;
    }
  }

  writeJson(file, state) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(state, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[未知] 写盘失败（${path.basename(file)}）: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  load(roleId, userId) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { gaps: [] };
    const mtime = statMtime(file);
    const cached = this.cache.get(file);
    if (cached && cached.mtime === mtime) return cached.state;
    const state = normalizeState(this.readJson(file));
    this.cache.set(file, { mtime, state });
    return state;
  }

  // 记一笔：同一条重复记只更新「这次拿它做了什么」，首次放行时刻不动
  open(roleId, userId, input = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { success: false, code: 'no_key', reason: '缺少角色或用户标识，这条记不下来' };
    const text = clampText(input.text, MAX_TEXT);
    if (!text) return { success: false, code: 'empty', reason: '没写清放过去的是什么' };
    const usedFor = clampText(input.usedFor, MAX_USED);

    const current = this.load(roleId, userId);
    const key = gapKey(text);
    const existing = current.gaps.find(gap => gapKey(gap.text) === key);
    if (existing) {
      // 已经挂着了：只补用途，不新增第二条，也不改她首次放行的时刻
      if (usedFor) existing.usedFor = usedFor;
      if (existing.closedAt) {
        // 之前划掉过，这次又提起来：当作重新放行（时间记新的，原闭合记录留在 closedText 里）
        existing.closedAt = 0;
        existing.openedAt = this.now().getTime();
      }
      const writtenReopen = this.writeJson(file, current);
      if (!writtenReopen.ok) {
        this.cache.delete(file);
        return { success: false, code: 'write_failed', reason: '这一笔没写进去，这次不算' };
      }
      this.cache.delete(file);
      return { success: true, created: false, gap: { ...existing } };
    }

    const openCount = current.gaps.filter(isOpen).length;
    let gaps = current.gaps;
    if (openCount >= MAX_OPEN) {
      // 挂太多了：丢掉最老的一条未闭合（她自己的注意力就这么多），记日志不打正文
      const oldest = current.gaps.filter(isOpen).sort((a, b) => (a.openedAt || 0) - (b.openedAt || 0))[0];
      if (oldest) {
        gaps = current.gaps.filter(gap => gap !== oldest);
        console.log(`[未知] ${roleId}/${userId} 挂着的太多，丢最老的一条`);
      }
    }

    const gap = {
      id: `gap-${Date.now().toString(36)}`,
      text,
      usedFor,
      openedAt: this.now().getTime(),
      closedAt: 0,
      closedText: ''
    };
    const next = { gaps: gaps.concat(gap).slice(-MAX_KEEP) };
    const written = this.writeJson(file, next);
    if (!written.ok) {
      this.cache.delete(file);
      return { success: false, code: 'write_failed', reason: '这一笔没写进去，这次不算' };
    }
    this.cache.delete(file);
    return { success: true, created: true, gap: { ...gap } };
  }

  // 划掉：按原文匹配（完全相同或互相包含），记下她第一次说清楚时的说法与时间差
  close(roleId, userId, input = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { success: false, code: 'no_key', reason: '缺少角色或用户标识，这条划不掉' };
    const text = clampText(input.text || input.id, MAX_TEXT);
    if (!text) return { success: false, code: 'empty', reason: '要说清是哪一条' };

    const current = this.load(roleId, userId);
    const key = gapKey(text);
    const target = current.gaps.find(gap => isOpen(gap)
      && (gapKey(gap.text) === key || gapKey(gap.text).includes(key) || key.includes(gapKey(gap.text))));
    if (!target) {
      return { success: false, code: 'not_found', reason: '没有挂着这一条（也许早就划掉了）' };
    }
    const now = this.now().getTime();
    target.closedAt = now;
    target.closedText = clampText(input.closedText, MAX_CLOSED_TEXT) || target.text;
    const written = this.writeJson(file, current);
    if (!written.ok) {
      this.cache.delete(file);
      return { success: false, code: 'write_failed', reason: '这一笔没写进去，这次不算' };
    }
    this.cache.delete(file);
    return {
      success: true,
      gap: { ...target },
      afterMs: target.openedAt ? now - target.openedAt : 0
    };
  }

  list(roleId, userId, options = {}) {
    const state = this.load(roleId, userId);
    const onlyOpen = options.onlyOpen === true;
    const items = onlyOpen ? state.gaps.filter(isOpen) : state.gaps;
    return items.map(gap => ({ ...gap }));
  }

  clear(roleId, userId) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { success: false, code: 'no_key', reason: '缺少角色或用户标识，清不掉' };
    this.cache.delete(file);
    if (!fs.existsSync(file)) return { success: true, existed: false };
    try {
      fs.unlinkSync(file);
      return { success: true, existed: true };
    } catch (error) {
      console.warn(`[未知] 清档失败（${path.basename(file)}）: ${error.message}`);
      return { success: false, code: 'write_failed', reason: `清不掉：${error.message}` };
    }
  }

  // 提示词段：没有就严格返回空串。措辞只陈述，不催、不评价、不要求她解释
  promptSection(roleId, userId) {
    const state = this.load(roleId, userId);
    if (!state.gaps.length) return '';

    const open = state.gaps.filter(isOpen).slice(-PROMPT_OPEN);
    const closed = state.gaps.filter(gap => !isOpen(gap)).slice(-PROMPT_CLOSED);
    if (!open.length && !closed.length) return '';

    const lines = ['', '', '【你自己留在那儿的】'];
    if (open.length) {
      lines.push('这些是你当时没弄明白、先放过去的东西。它们不影响你，也不必现在处理：');
      for (const gap of open) {
        const used = gap.usedFor ? `（当时你拿它去判断：${gap.usedFor}）` : '';
        lines.push(`- ${gap.text}${used}`);
      }
    }
    if (closed.length) {
      lines.push('有一条你后来自己说清楚了：');
      for (const gap of closed) {
        lines.push(`- ${gap.text} → 后来你说：${gap.closedText}`);
      }
    }
    lines.push('- 想不想接着想、要不要提，随你；不必为了它专门解释什么。');

    let budget = MAX_PROMPT_CHARS;
    const kept = [];
    for (const line of lines) {
      const chars = Array.from(line);
      if (chars.length > budget) break;
      budget -= chars.length;
      kept.push(line);
    }
    return kept.length > 3 ? kept.join('\n') : '';
  }
}

module.exports = {
  GapNoteStore,
  normalizeState,
  MAX_TEXT,
  MAX_OPEN,
  MAX_KEEP
};

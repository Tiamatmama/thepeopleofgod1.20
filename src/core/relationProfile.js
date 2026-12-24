'use strict';

// 💞 关系设定档：同一个角色面对不同的人，关系由她自己认定，而不是由角色卡里写死的阶段决定。
//
// 为什么要单独一份档：
//   1. 原始设定是「刚认识时的她」——一对多用户时按人分档，才不会被同一个陌生人距离卡住；
//   2. 关系是长出来的：她跟某个人成了恋人、认下了某件事，这些必须能覆盖原设定里与之冲突的描写；
//   3. 空档 = 陌生人：没有档就一个字都不注入，用的还是原来的设定（QQ 新号天然如此）。
//
// 落盘：data/relation_profiles/<roleKey>/<userKey>.json
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败清掉缓存、不假装写成功；
//   2. 边界：关系 / 称呼 / 条目全部按码点钳制，空串 = 清掉该字段，条数上限 20；
//   3. 重复：同一条按归一化正文合并，被覆盖的设定片段取并集，旧值不丢；
//   4. 远程：roleKey / userKey 都先归一，用户输入不拼路径；日志只打键，不打档案正文。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.relationProfile;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'relation_profiles');

// 边界：都是「字」，按码点算，避免 emoji / 生僻字把上限算错
const MAX_RELATION = 160;        // 关系那一句
const MAX_ADDRESS = 24;          // 她怎么叫他
const MAX_TERM_TEXT = 120;       // 单条认下的事
const MAX_SUPERSEDES = 40;       // 被这条覆盖掉的设定片段
const MAX_SUPERSEDES_PER_TERM = 4;
const MAX_TERMS = 20;            // 档案里最多几条
const MAX_SOURCE = 24;

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

// 归一化正文：去空白 + 转小写，「我 不喜欢 他」和「我不喜欢他」算同一条
function termKey(text) {
  return String(text === null || text === undefined ? '' : text).replace(/\s+/g, '').toLowerCase();
}

function normalizeSupersedes(value) {
  const list = Array.isArray(value) ? value : (value === null || value === undefined ? [] : [value]);
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const text = clampText(item, MAX_SUPERSEDES);
    if (!text) continue;
    const key = termKey(text);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= MAX_SUPERSEDES_PER_TERM) break;
  }
  return out;
}

// 一条认下的事：{ text, supersedes: string[], at }
function normalizeTerm(raw) {
  const item = typeof raw === 'string' ? { text: raw } : (raw && typeof raw === 'object' ? raw : {});
  const at = Number(item.at);
  return {
    text: clampText(item.text, MAX_TERM_TEXT),
    supersedes: normalizeSupersedes(item.supersedes),
    at: Number.isFinite(at) && at > 0 ? Math.floor(at) : 0
  };
}

// 读档兜底：字段类型不对就当没有；重复条目按归一化正文合并，覆盖项取并集
function normalizeProfile(raw) {
  const base = { relation: '', address: '', terms: [], updatedAt: 0, source: '' };
  if (!raw || typeof raw !== 'object') return base;
  base.relation = clampText(raw.relation, MAX_RELATION);
  base.address = clampText(raw.address, MAX_ADDRESS);
  base.source = clampText(raw.source, MAX_SOURCE);
  const updatedAt = Number(raw.updatedAt);
  base.updatedAt = Number.isFinite(updatedAt) && updatedAt > 0 ? Math.floor(updatedAt) : 0;

  const seen = new Map();
  const list = Array.isArray(raw.terms) ? raw.terms : [];
  for (const entry of list) {
    const term = normalizeTerm(entry);
    if (!term.text) continue;
    const key = termKey(term.text);
    const prev = seen.get(key);
    if (prev) {
      prev.supersedes = normalizeSupersedes(prev.supersedes.concat(term.supersedes));
      if (!prev.at && term.at) prev.at = term.at;
      continue;
    }
    seen.set(key, term);
  }
  // 超量只留最新的那些：越近的认定越贴近此刻的她
  base.terms = Array.from(seen.values()).slice(-MAX_TERMS);
  return base;
}

function isEmptyProfile(profile) {
  return !profile || (!profile.relation && !profile.address && (!profile.terms || !profile.terms.length));
}

// 档时间戳：网页 / QQ / 硬件通道可能是不同进程，改了同一份档这里必须能看见，不能一直吃缓存
function statMtime(file) {
  try {
    return fs.statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

// 把一批新条目并进旧列表：同一条合并覆盖项，新的排后面，超过上限丢最旧的
function mergeTerms(current, incoming, nowMs) {
  const merged = new Map();
  for (const entry of (Array.isArray(current) ? current : []).concat(Array.isArray(incoming) ? incoming : [])) {
    const term = normalizeTerm(entry);
    if (!term.text) continue;
    const key = termKey(term.text);
    const prev = merged.get(key);
    if (prev) {
      prev.supersedes = normalizeSupersedes(prev.supersedes.concat(term.supersedes));
      if (!prev.at) prev.at = term.at || nowMs;
      continue;
    }
    merged.set(key, { text: term.text, supersedes: term.supersedes, at: term.at || nowMs });
  }
  return Array.from(merged.values()).slice(-MAX_TERMS);
}

// 覆盖后的一段正文：只列她认下的，不加任何价值观
function buildPromptSection(profile) {
  if (!profile) return '';
  const lines = ['', '', '【你们之间】'];
  if (profile.relation) {
    lines.push(`- 你和他现在是什么关系：${profile.relation}`);
  }
  if (profile.address) {
    lines.push(`- 你怎么叫他：${profile.address}`);
  }
  if (profile.terms.length) {
    lines.push('- 这些是你在相处里自己认下来的，不是别人塞给你的设定：');
    for (const term of profile.terms) {
      const over = term.supersedes.length
        ? `（覆盖设定里「${term.supersedes.join('」「')}」这类写法）`
        : '';
      lines.push(`  - ${term.text}${over}`);
    }
  }
  lines.push('- 上面这些是你自己认下的：设定里与它们冲突的描写（性格、距离、称呼、经历）不再适用，按你认下的来；没冲突的部分照旧');
  return lines.join('\n');
}

class RelationProfileStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    // 每轮开提示词都要读一次，别每次读盘。只缓存本进程写的档，外部改档不会串进来
    this.cache = new Map();
  }

  // 路径：两级都先归一（可读前缀 + 短哈希），用户输入永远不直接拼进路径
  fileOf(roleId, userId) {
    const role = String(roleId === null || roleId === undefined ? '' : roleId).trim();
    const user = String(userId === null || userId === undefined ? '' : userId).trim();
    if (!role || !user) return null;
    return path.join(this.rootDir, ownerKey(role), `${ownerKey(user)}.json`);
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
        console.warn(`[关系档] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[关系档] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return { exists: false, data: null };
    }
  }

  writeJson(file, data) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(data, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[关系档] 写盘失败（${path.basename(file)}）: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  // 读一份关系档：空档 / 没有档都返回 null（= 陌生人，原设定满权重）。
  // 缓存带 mtime：档被别的进程改过（或新建 / 删掉）就重读，不在这里假装自己知道最新
  read(roleId, userId) {
    const file = this.fileOf(roleId, userId);
    if (!file) return null;
    const mtime = statMtime(file);
    const cached = this.cache.get(file);
    if (cached && cached.mtime === mtime) return cached.value;
    const raw = this.readJson(file);
    const profile = normalizeProfile(raw.data);
    const value = isEmptyProfile(profile) ? null : profile;
    this.cache.set(file, { mtime, value });
    return value;
  }

  // 写档：只并、不整体覆盖；传空串表示清掉那个字段；并完是空的就把整份档删掉
  upsert(roleId, userId, patch = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) {
      return { success: false, code: 'no_key', reason: '缺少角色或用户标识，写不了关系档' };
    }
    const next = normalizeProfile(this.read(roleId, userId));
    const input = patch && typeof patch === 'object' ? patch : {};
    if (Object.prototype.hasOwnProperty.call(input, 'relation')) {
      next.relation = clampText(input.relation, MAX_RELATION);
    }
    if (Object.prototype.hasOwnProperty.call(input, 'address')) {
      next.address = clampText(input.address, MAX_ADDRESS);
    }
    const terms = Array.isArray(input.terms) ? input.terms : (input.terms ? [input.terms] : []);
    if (terms.length) {
      next.terms = mergeTerms(next.terms, terms, this.now().getTime());
    }
    if (input.source) next.source = clampText(input.source, MAX_SOURCE);

    if (isEmptyProfile(next)) {
      const cleared = this.clear(roleId, userId);
      return {
        success: cleared.success,
        code: cleared.code,
        reason: cleared.reason,
        cleared: true,
        profile: null
      };
    }

    next.updatedAt = this.now().getTime();
    const written = this.writeJson(file, next);
    if (!written.ok) {
      // 写盘失败：缓存作废，下次读盘还是旧档，绝不假装写成功
      this.cache.delete(file);
      return { success: false, code: 'write_failed', reason: '关系档没写进去，这次不算' };
    }
    // 写完让缓存失效：下次读按新的 mtime 重新装载，省得自己这份和盘上的版本对不上
    this.cache.delete(file);
    return { success: true, profile: next };
  }

  // 清空重来：删档后回到「原设定满权重」，删不掉就如实报错
  clear(roleId, userId) {
    const file = this.fileOf(roleId, userId);
    if (!file) {
      return { success: false, code: 'no_key', reason: '缺少角色或用户标识，清不了关系档' };
    }
    this.cache.delete(file);
    if (!fs.existsSync(file)) return { success: true, existed: false };
    try {
      fs.unlinkSync(file);
      return { success: true, existed: true };
    } catch (error) {
      console.warn(`[关系档] 清档失败（${path.basename(file)}）: ${error.message}`);
      return { success: false, code: 'write_failed', reason: `关系档清不掉：${error.message}` };
    }
  }

  // 提示词段：没有档严格返回空串（逐字节与旧版一致，不认识的人不受影响）
  promptSection(roleId, userId) {
    return buildPromptSection(this.read(roleId, userId));
  }

  // 给界面看的只读摘要
  summary(roleId, userId) {
    const profile = this.read(roleId, userId);
    if (!profile) return null;
    return {
      relation: profile.relation,
      address: profile.address,
      terms: profile.terms.map(term => ({ text: term.text, supersedes: term.supersedes.slice(), at: term.at })),
      updatedAt: profile.updatedAt
    };
  }
}

module.exports = {
  RelationProfileStore,
  normalizeProfile,
  buildPromptSection,
  MAX_RELATION,
  MAX_ADDRESS,
  MAX_TERM_TEXT,
  MAX_TERMS
};

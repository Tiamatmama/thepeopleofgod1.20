'use strict';

// 🎬 剧情集：双方合计每 28 条对话，她用自己的口吻写一小段「这一阵我们之间发生了什么」。
//
// 为什么要跟已有的归档摘要分开：
//   1. 归档摘要（memory 的 archiveSummary）是客观压缩，永远只有一条、不断被覆写，越老的越淡；
//   2. 剧情集是主观回忆，一段一集、各自留着——以后能翻出「第一次见面那天」「那次吵架」；
//   3. 它要长期留着给记忆用：既按最近的几集注入，也能被当下话题召回更早的某一集。
//
// 落盘：data/episodes/<roleKey>/<userKey>.json，一份档 = { covered, episodes[] }
//   covered = 已经记到第几条对话（按双方合计的消息计数），游标推进即代表这段不会再重记
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败清缓存、游标与集一起不生效；
//   2. 边界：区间、条数、标题与正文字数全部钳制；空正文不落档，也不推进游标（交给上层决定跳过）；
//   3. 重复：同一区间（fromSeq 相同）只留一集，后来的内容替换旧的，条目上限 200 集丢最老；
//   4. 远程：roleKey / userKey 都先归一，用户输入不拼路径；日志只打键，不打剧情正文。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const { ownerKey } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.episodeLog;
const STORAGE_DIR = path.join(__dirname, '..', '..', 'data', 'episodes');

// 一集覆盖多少条对话（双方合计）：14 个来回。默认 28，可用 EPISODE_MESSAGE_SIZE 调
const DEFAULT_EPISODE_SIZE = 28;
function resolveEpisodeSize(raw) {
  if (raw === null || raw === undefined || String(raw).trim() === '') return DEFAULT_EPISODE_SIZE;
  const num = Number(raw);
  if (!Number.isFinite(num)) return DEFAULT_EPISODE_SIZE;
  // 太密等于每几轮就一次模型调用，太疏就记不成一段：两头都钳住
  return Math.min(200, Math.max(8, Math.floor(num)));
}
const EPISODE_SIZE = resolveEpisodeSize(process.env.EPISODE_MESSAGE_SIZE);
const MAX_EPISODES = 200;            // 一个人最多留多少集（约 5600 条对话），超了压成「更早」一行
const MAX_CHRONICLE = 500;           // 被挤掉的最老那些集，压成这一行留着，别让早年凭空消失
const MAX_TEXT = 600;                // 单集正文上限（码点）
const MAX_TITLE = 30;                // 单集标题上限（码点）
const MAX_PROMPT_EPISODES = 3;       // 每轮固定注入最近几集
const MAX_PROMPT_MATCHED = 2;        // 另外按当下话题召回几集
const MAX_PROMPT_CHARS = 900;        // 注入总字数上限，别让回忆挤掉当下

function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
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

// 被条数上限挤掉的最老几集：压成一行「更早那些日子」，别让早年凭空消失
function foldChronicle(previous, dropped) {
  const piece = (Array.isArray(dropped) ? dropped : [])
    .map((episode) => {
      const label = episode.title || Array.from(episode.text).slice(0, 16).join('');
      const date = episode.at ? new Date(episode.at) : null;
      const stamp = date && !Number.isNaN(date.getTime()) ? `${date.getMonth() + 1}月${date.getDate()}日` : '';
      const body = label ? `${stamp}${label}` : stamp;
      return body.trim();
    })
    .filter(Boolean)
    .join('；');
  if (!piece) return clampText(previous, MAX_CHRONICLE);
  const merged = previous ? `${previous}；${piece}` : piece;
  return Array.from(merged).slice(0, MAX_CHRONICLE).join('');
}

// 一集：{ id, fromSeq, toSeq, count, title, text, at, source }
function normalizeEpisode(raw, fallbackSeq) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const fromSeq = toPositiveInt(item.fromSeq) || fallbackSeq;
  const toSeq = toPositiveInt(item.toSeq) || (fromSeq ? fromSeq + EPISODE_SIZE - 1 : 0);
  const text = clampText(item.text, MAX_TEXT);
  if (!fromSeq || !toSeq || toSeq < fromSeq || !text) return null;
  const at = toPositiveInt(item.at);
  return {
    id: typeof item.id === 'string' && item.id.trim() ? item.id.trim().slice(0, 24) : `ep-${fromSeq}`,
    fromSeq,
    toSeq,
    count: toSeq - fromSeq + 1,
    title: clampText(item.title, MAX_TITLE),
    text,
    at: at || 0,
    source: clampText(item.source, 16) || 'model'
  };
}

// 读档兜底：内容坏了就当没这一集；同一区间只留一条（后来的替换旧的）
function normalizeState(raw) {
  const out = { covered: 0, episodes: [], chronicle: '' };
  if (!raw || typeof raw !== 'object') return out;

  out.chronicle = clampText(raw.chronicle, MAX_CHRONICLE);

  const byRange = new Map();
  for (const entry of (Array.isArray(raw.episodes) ? raw.episodes : [])) {
    const episode = normalizeEpisode(entry, 0);
    if (!episode) continue;
    byRange.set(episode.fromSeq, episode);
  }
  out.episodes = Array.from(byRange.values())
    .sort((a, b) => a.fromSeq - b.fromSeq)
    .slice(-MAX_EPISODES);

  const lastToSeq = out.episodes.length ? out.episodes[out.episodes.length - 1].toSeq : 0;
  // 游标至少覆盖到最后一集的结尾，防止档被手改后反复重记同一段
  out.covered = Math.max(toPositiveInt(raw.covered), lastToSeq);
  return out;
}

class EpisodeLogStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || STORAGE_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
    // 每轮开提示词都要读一次，别每次读盘。只缓存本进程写的档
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
        console.warn(`[剧情集] 损坏档备份失败（${path.basename(file)}）: ${renameError.message}`);
      }
      console.warn(`[剧情集] 读取 ${path.basename(file)} 失败，已备份并重建: ${error.message}`);
      return null;
    }
  }

  writeJson(file, state) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeJsonAtomicSync(file, stampVersion(state, SCHEMA_VERSION));
      return { ok: true };
    } catch (error) {
      console.warn(`[剧情集] 写盘失败（${path.basename(file)}）: ${error.message}`);
      return { ok: false, message: error.message };
    }
  }

  // 缓存带 mtime：网页 / QQ / 硬件通道可能是不同进程，别人记下的那一集这里要能看见
  load(roleId, userId) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { covered: 0, episodes: [], chronicle: '' };
    const mtime = statMtime(file);
    const cached = this.cache.get(file);
    if (cached && cached.mtime === mtime) return cached.state;
    const state = normalizeState(this.readJson(file));
    this.cache.set(file, { mtime, state });
    return state;
  }

  // 已经记到第几条：上层据此判断还差几条才凑够一集
  coveredCount(roleId, userId) {
    return this.load(roleId, userId).covered;
  }

  list(roleId, userId, limit = MAX_EPISODES) {
    const state = this.load(roleId, userId);
    const count = Number.isFinite(Number(limit)) && Number(limit) >= 0 ? Math.floor(Number(limit)) : MAX_EPISODES;
    const items = count === 0 ? [] : state.episodes.slice(-count);
    return items.map(episode => ({ ...episode }));
  }

  // 记一集：同一区间覆盖旧的，游标推进到 toSeq；写盘失败整笔不生效
  record(roleId, userId, input = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) {
      return { success: false, code: 'no_key', reason: '缺少角色或用户标识，这一集记不下来' };
    }
    const current = this.load(roleId, userId);
    const episode = normalizeEpisode({
      ...input,
      at: input.at || this.now().getTime()
    }, 0);
    if (!episode) {
      return { success: false, code: 'empty', reason: '这一集没有正文，不当成一集' };
    }

    const episodes = current.episodes.filter(item => item.fromSeq !== episode.fromSeq);
    episodes.push(episode);
    episodes.sort((a, b) => a.fromSeq - b.fromSeq);

    const kept = episodes.slice(-MAX_EPISODES);
    const dropped = episodes.slice(0, Math.max(0, episodes.length - MAX_EPISODES));
    const next = {
      covered: Math.max(current.covered, episode.toSeq),
      episodes: kept,
      chronicle: dropped.length ? foldChronicle(current.chronicle, dropped) : current.chronicle
    };
    const written = this.writeJson(file, next);
    if (!written.ok) {
      this.cache.delete(file);
      return { success: false, code: 'write_failed', reason: '这一集没写进去，下次还要重记' };
    }
    // 写完让缓存失效：下次按新的 mtime 重读，与盘上保持一致
    this.cache.delete(file);
    return { success: true, episode: { ...episode }, dropped: dropped.length };
  }

  // 跳过一段（内容已经不在窗口里 / 重试到上限）：只推进游标，不留空集
  advanceCovered(roleId, userId, toSeq) {
    const file = this.fileOf(roleId, userId);
    const target = toPositiveInt(toSeq);
    if (!file || !target) return { success: false, code: 'no_key', reason: '缺少角色、用户或区间' };
    const current = this.load(roleId, userId);
    if (target <= current.covered) return { success: true, covered: current.covered };
    const next = { covered: target, episodes: current.episodes.slice(), chronicle: current.chronicle };
    const written = this.writeJson(file, next);
    if (!written.ok) {
      this.cache.delete(file);
      return { success: false, code: 'write_failed', reason: '游标没推进去，下次还会重试这一段' };
    }
    this.cache.delete(file);
    return { success: true, covered: target };
  }

  // 按当下话题召回更早的某一集：双字重合足够多才算，宁缺毋滥
  matchEpisodes(episodes, query, exclude) {
    const text = String(query === null || query === undefined ? '' : query).replace(/\s+/g, '');
    if (text.length < 4) return [];
    const grams = new Set();
    for (let i = 0; i < text.length - 1; i += 1) grams.add(text.slice(i, i + 2));
    if (grams.size === 0) return [];

    const scored = [];
    for (const episode of episodes) {
      if (exclude.has(episode.fromSeq)) continue;
      const body = `${episode.title}${episode.text}`;
      let hits = 0;
      for (const gram of grams) {
        if (body.includes(gram)) hits += 1;
      }
      // 太短的句子很容易蒙中：至少两个字对得上，且占总双字的比例够，才当成同一件事
      if (hits >= 2 && hits / grams.size >= 0.15) scored.push({ episode, hits });
    }
    scored.sort((a, b) => b.hits - a.hits);
    return scored.slice(0, MAX_PROMPT_MATCHED).map(item => item.episode);
  }

  // 提示词段：最近几集 + 当下话题召回的一两集，按时间先后排，总字数封顶
  promptSection(roleId, userId, options = {}) {
    const state = this.load(roleId, userId);
    if (!state.episodes.length && !state.chronicle) return '';

    const recent = state.episodes.slice(-MAX_PROMPT_EPISODES);
    const seen = new Set(recent.map(episode => episode.fromSeq));
    const matched = this.matchEpisodes(state.episodes, options.query, seen);
    const picked = matched.concat(recent).sort((a, b) => a.fromSeq - b.fromSeq);

    const lines = [];
    let budget = MAX_PROMPT_CHARS;
    // 更早的日子已经压成一行了：先给它一个位置，再放具体的几集
    if (state.chronicle) {
      const line = `- 更早那些日子，只记得这些：${state.chronicle}`;
      const chars = Array.from(line);
      budget -= chars.length;
      lines.push(chars.length > MAX_PROMPT_CHARS ? chars.slice(0, MAX_PROMPT_CHARS).join('') : line);
    }
    for (const episode of picked) {
      if (budget <= 0) break;
      const date = episode.at ? new Date(episode.at) : null;
      const stamp = date && !Number.isNaN(date.getTime())
        ? `（${date.getMonth() + 1}月${date.getDate()}日）`
        : '';
      const head = episode.title ? `${stamp}${episode.title}：` : stamp;
      const line = `- ${head}${episode.text}`;
      const chars = Array.from(line);
      if (chars.length > budget) {
        // 预算不够就截断这一集，后面的不再塞（宁可少说，也不把当下挤掉）
        lines.push(chars.slice(0, Math.max(0, budget)).join(''));
        break;
      }
      budget -= chars.length;
      lines.push(line);
    }
    if (!lines.some(Boolean)) return '';

    return [
      '',
      '',
      '【你们一起走过的这些段】',
      '下面这些是你自己回想起来的几段相处，按时间从早到晚。它们是你自己的记忆，不是别人讲给你的设定：',
      ...lines.filter(Boolean),
      '- 细节或许记岔了，但大致是这样。说起来的时候按这些回忆来，不必逐条复述。'
    ].join('\n');
  }
}

module.exports = {
  EpisodeLogStore,
  normalizeState,
  normalizeEpisode,
  resolveEpisodeSize,
  EPISODE_SIZE,
  MAX_EPISODES,
  MAX_TEXT,
  MAX_TITLE,
  MAX_CHRONICLE
};

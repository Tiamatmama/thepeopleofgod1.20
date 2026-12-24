'use strict';

// 🎬→🧠 剧情集 → 语义记忆「候选清单」（O5）。
//
// 为什么不做自动写入：剧情集是她自己写的口吻回忆，一条里常常混着好几件事、还有情绪。
// 直接并进记忆主链路等于让她的回忆自我复制，越滚越像，所以这里只把「可能值得长期记住」
// 的段落摊出来，等人看过再决定要不要手工录。本文件不 require 任何记忆/输出模块。
//
// 落盘：data/episode-candidates/<roleKey>/<userKey>.json = { generatedAt, candidates[] }
// 四关：
//   1. 异常：坏档先备份 .corrupt-<ts> 再重建；写盘失败如实返回，不假装写过；单集缺字段跳过；
//   2. 边界：limit / minChars 先钳制（0 是合法值：limit=0 就是不导），正文按码点截断；
//   3. 重复：候选 id 由区间定，同区间同正文只留一条，重复导出幂等；
//   4. 远程：roleKey / userKey 先归一，用户输入不拼路径；日志只打键不打正文。
const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

const OUT_DIR = path.join(__dirname, '..', '..', 'data', 'episode-candidates');
const MAX_CANDIDATES = 200;    // 一个人最多留多少条候选，超了丢最老
const CANDIDATE_TEXT = 200;    // 单条候选正文上限（码点）
const DEFAULT_LIMIT = 20;      // 一次最多新出几条，免得一次摊出上百条没人看
const DEFAULT_MIN_CHARS = 40;  // 太短的一集（"今天挺好"）不值得当记忆候选

function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isInteger(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

function normalizeText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('').trim();
}

// 候选档文件名只做清洗不再哈希：传进来的键常常已经是剧情集目录名（已归一过的键），
// 再哈希一次会算出另一份路径，读旧候选时就对不上了
function safeKey(value) {
  const raw = String(value === null || value === undefined ? '' : value).trim();
  if (!raw) return '';
  return raw.replace(/[^A-Za-z0-9._@\-\u4e00-\u9fff]/g, '_').slice(0, 64);
}

// 候选 id 跟剧情集区间绑死：同一段只想出一次候选
function candidateId(episode) {
  return `ep-${Number(episode.fromSeq) || 0}-${Number(episode.toSeq) || 0}`;
}

// 纯函数：给一组剧情集，产出候选清单（不改原数组、不落盘）
function buildCandidates(episodes, options = {}) {
  const limit = clampInt(options.limit, DEFAULT_LIMIT, 0, MAX_CANDIDATES);
  const minChars = clampInt(options.minChars, DEFAULT_MIN_CHARS, 0, 1000);
  if (limit === 0) return [];

  const out = [];
  const seen = new Set();
  const list = Array.isArray(episodes) ? episodes : [];
  // 从早到晚走一遍：老的先出候选，人工看的时候顺序和相处顺序一致
  for (const raw of list) {
    const episode = raw && typeof raw === 'object' ? raw : {};
    const text = normalizeText(episode.text, CANDIDATE_TEXT);
    if (!text) continue;
    if (Array.from(text).length < minChars) continue;
    const id = candidateId(episode);
    const key = `${id}|${text.replace(/\s+/g, '')}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id,
      source: 'episode',
      fromSeq: Number(episode.fromSeq) || 0,
      toSeq: Number(episode.toSeq) || 0,
      at: Number(episode.at) || 0,
      title: normalizeText(episode.title, 30),
      text,
      reason: '剧情集里她自己写的一段，是否提炼成一条长期记忆由人定'
    });
  }
  return out.slice(-limit);
}

class EpisodeCandidateExporter {
  // episodes：EpisodeLogStore；rootDir：候选档输出目录（测试可换临时目录）
  constructor(options = {}) {
    this.episodes = options.episodes || null;
    this.rootDir = options.rootDir || OUT_DIR;
    this.now = typeof options.now === 'function' ? options.now : () => new Date();
  }

  fileOf(roleId, userId) {
    const role = safeKey(roleId);
    const user = safeKey(userId);
    if (!role || !user) return null;
    return path.join(this.rootDir, role, `${user}.json`);
  }

  // 读旧候选：读不动就备份成 .corrupt-<ts> 再当空档，不让一条坏档堵住导出
  readExisting(file) {
    if (!fs.existsSync(file)) return [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(raw && raw.candidates) ? raw.candidates.filter(item => item && item.id) : [];
    } catch (error) {
      try {
        fs.renameSync(file, `${file}.corrupt-${Date.now()}`);
      } catch (renameError) {
        console.warn(`[剧情候选] 坏档备份失败（${path.basename(file)}）: ${renameError.code || '未知错误'}`);
      }
      console.warn(`[剧情候选] 读旧候选失败，已备份重建（${path.basename(file)}）: ${error.code || '未知错误'}`);
      return [];
    }
  }

  // 导出某个 角色×用户 的候选：只读剧情集、只写候选档，绝不碰记忆主链路
  exportFor(roleId, userId, options = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { ok: false, code: 'no_key', added: 0, total: 0, candidates: [], file: null };
    if (!this.episodes) return { ok: false, code: 'no_episodes', added: 0, total: 0, candidates: [], file };
    return this.exportFromEpisodes(roleId, userId, this.episodes.list(roleId, userId, MAX_CANDIDATES), options);
  }

  // 已经拿到剧集数组时直接导（脚本按目录名读档就走这里，避免键再归一一次对不上）
  exportFromEpisodes(roleId, userId, episodes, options = {}) {
    const file = this.fileOf(roleId, userId);
    if (!file) return { ok: false, code: 'no_key', added: 0, total: 0, candidates: [], file: null };

    const fresh = buildCandidates(episodes, options);
    const existing = this.readExisting(file);
    const known = new Set(existing.map(item => item.id));
    const added = fresh.filter(item => !known.has(item.id));
    const merged = existing.concat(added).slice(-MAX_CANDIDATES);

    if (added.length > 0 && options.dryRun !== true) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        writeJsonAtomicSync(file, { generatedAt: this.now().getTime(), candidates: merged });
      } catch (error) {
        console.warn(`[剧情候选] 写盘失败（${path.basename(file)}）: ${error.code || '未知错误'}`);
        return { ok: false, code: 'write_failed', added: 0, total: existing.length, candidates: [], file };
      }
    }
    return { ok: true, added: added.length, total: merged.length, candidates: added, file };
  }
}

module.exports = {
  EpisodeCandidateExporter,
  buildCandidates,
  candidateId,
  clampInt,
  normalizeText,
  safeKey,
  MAX_CANDIDATES,
  CANDIDATE_TEXT,
  DEFAULT_LIMIT,
  DEFAULT_MIN_CHARS,
  OUT_DIR
};

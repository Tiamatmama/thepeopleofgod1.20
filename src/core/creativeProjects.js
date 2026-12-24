'use strict';

// 🎨 创作项目：版本化画作 + 断点 + 恢复。
//
// 一个项目 = 一串不可变快照（rev_N）+ 一份清单（head / 修订索引 / 幂等回执）。
// 落盘细节在 storage/creativeProjectStore.js；这里只管校验、版本决策、幂等、冲突、配额。
//
// 四关：
//  异常 — 单项目坏档跳过并记 warning；写快照失败时不写清单（提交点唯一）；
//         坏档先备份 .corrupt-<ts> 再隔离。
//  边界 — strokes/点数/文本/limit/预算全部先钳制；0 合法；缺省用默认，负数与非有限值报参数错误。
//  重复 — 同一 requestId + 同一内容返回原结果；内容与 head 相同且断点未变则不新增修订。
//  远程 — ownerId/personaId 从调用上下文取，键先归一；跨用户/跨人格不合并、不互相可见。

const crypto = require('crypto');
const { CreativeProjectStore, safeProjectId } = require('../storage/creativeProjectStore');
const { CURRENT_VERSIONS, stampVersion } = require('../storage/storeSchema');

const SCHEMA_VERSION = CURRENT_VERSIONS.creativeProject;

// 与 canvas_draw / 画板母本一致：坐标系固定 1200×750
const BOARD_WIDTH = 1200;
const BOARD_HEIGHT = 750;
const COORD_LIMIT = 10000;

const MAX_TITLE = 120;
const MAX_TEXT = 500;
const MAX_STROKE_TEXT = 200;
const MAX_STROKES = 10000;
const MAX_POINTS = 100000;
const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MAX_OWNER_BYTES = 100 * 1024 * 1024;
const MAX_PROJECTS = 200;
const MAX_REVISIONS = 500;
const MAX_RECEIPTS = 50;
const DEFAULT_LIST = 10;
const MAX_LIST = 50;
const DEFAULT_GEOMETRY_POINTS = 2000;
const MAX_GEOMETRY_POINTS = 20000;
const COLOR_PATTERN = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,20})$/;

const PERSONAS = new Set(['role', 'ai']);

// 悬着的问题（unfinished thoughts）：挂在项目上，下次打开同一项目时被想起来。
// 不做全局注入——她只在自己回到那幅画的时候才看见它们。
const MAX_QUESTIONS = 50;
const MAX_QUESTION_TEXT = 300;
const QUESTION_PREVIEW = 3;
const QUESTION_STATUSES = ['open', 'deferred', 'resolved', 'dropped'];

function fail(code, error, extra) {
  return Object.assign({ ok: false, code, error }, extra || {});
}

function makeProjectId(now) {
  return `prj_${now.toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

// 问题去重键：归一化正文（去空白与标点、小写）。同一个疑问换标点重问不算新问题
function questionKey(text) {
  return clampText(text, MAX_QUESTION_TEXT)
    .replace(/[。．.、，,；;：:！!？?~～\s"“”'‘’（）()【】\[\]]+/g, '')
    .toLowerCase();
}

function makeQuestionId(seed) {
  return `q_${Number(seed).toString(36)}_${crypto.randomBytes(3).toString('hex')}`;
}

// 问题归一：坏条目跳过、文本钳制、按上限截断；id/key 缺失时按确定性规则补齐
function normalizeQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  for (const item of raw.slice(0, MAX_QUESTIONS * 2)) {
    if (!item || typeof item !== 'object') continue;
    const text = clampText(item.text, MAX_QUESTION_TEXT);
    if (!text) continue;
    const at = Number(item.at) || 0;
    result.push({
      id: clampText(item.id, 40) || makeQuestionId(at || result.length + 1),
      key: clampText(item.key, MAX_QUESTION_TEXT) || questionKey(text),
      text,
      revision: Number.isInteger(Number(item.revision)) && Number(item.revision) > 0 ? Number(item.revision) : 0,
      at,
      lastSeenAt: Number(item.lastSeenAt) || at,
      times: Math.max(1, Math.floor(Number(item.times) || 1)),
      status: QUESTION_STATUSES.includes(item.status) ? item.status : 'open',
      resolution: clampText(item.resolution, MAX_TEXT)
    });
    if (result.length >= MAX_QUESTIONS) break;
  }
  return result;
}

// 文本归一：压空白、截断（按字符不是字节，避免多字节被切坏）
function clampText(value, max) {
  if (value === null || value === undefined) return '';
  return Array.from(String(value).replace(/\s+/g, ' ').trim()).slice(0, max).join('');
}

// 整数参数：缺省/空串用默认；0 合法；负数、NaN、Infinity 与非整数一律报错（不静默兜底）
function clampIntParam(value, fallback, max, name) {
  if (value === null || value === undefined || value === '') return { ok: true, value: fallback };
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return { ok: false, error: `${name} 需要是非负整数，收到「${value}」` };
  }
  const int = Math.floor(num);
  return { ok: true, value: Math.min(int, max) };
}

function resolveIdentity(params = {}) {
  const ownerId = String(params.ownerId === null || params.ownerId === undefined ? '' : params.ownerId).trim();
  if (!ownerId) return fail('identity', '缺少调用者身份，无法确定这些画属于谁');
  const personaId = PERSONAS.has(params.personaId) ? params.personaId : 'role';
  return { ok: true, ownerId, personaId };
}

function normalizePoint(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number(raw.x);
  const y = Number(raw.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (Math.abs(x) > COORD_LIMIT || Math.abs(y) > COORD_LIMIT) return null;
  const point = { x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 };
  const pressure = Number(raw.p);
  if (Number.isFinite(pressure) && pressure > 0 && pressure <= 2) {
    point.p = Math.round(pressure * 100) / 100;
  }
  return point;
}

// 归一画板笔迹：坏点丢弃、空笔画丢弃；返回被丢掉的笔数便于告知调用者
function normalizeStrokes(rawStrokes) {
  if (rawStrokes === null || rawStrokes === undefined) return { strokes: [], points: 0, dropped: 0 };
  if (!Array.isArray(rawStrokes)) {
    return { error: 'strokes 需要是数组，每项是一笔' };
  }
  if (rawStrokes.length > MAX_STROKES) {
    return { error: `一笔一笔记一共超过 ${MAX_STROKES} 笔上限，请分次保存` };
  }
  const strokes = [];
  let points = 0;
  let dropped = 0;
  for (const raw of rawStrokes) {
    if (!raw || typeof raw !== 'object') {
      dropped++;
      continue;
    }
    const rawPoints = Array.isArray(raw.points) ? raw.points : [];
    const normalized = rawPoints.map(normalizePoint).filter(Boolean);
    const text = clampText(raw.text, MAX_STROKE_TEXT);
    if (!normalized.length) {
      dropped++;
      continue;
    }
    const stroke = {
      color: COLOR_PATTERN.test(String(raw.color || '')) ? String(raw.color) : '#1a202c',
      baseWidth: (() => {
        const width = Number(raw.baseWidth);
        return Number.isFinite(width) && width > 0 && width <= 64 ? Math.round(width * 100) / 100 : 3;
      })(),
      points: normalized
    };
    if (text) {
      stroke.text = text;
      const size = Number(raw.fontSize);
      stroke.fontSize = Number.isFinite(size) && size > 0 && size <= 200 ? Math.round(size) : 32;
    }
    points += normalized.length;
    if (points > MAX_POINTS) {
      return { error: `总点数超过 ${MAX_POINTS}，请拆成多次保存` };
    }
    strokes.push(stroke);
  }
  return { strokes, points, dropped };
}

// 内容指纹：键顺序固定，保证同一批笔迹得到同一个哈希
function hashStrokes(strokes) {
  const stable = strokes.map(stroke => ({
    color: stroke.color,
    baseWidth: stroke.baseWidth,
    text: stroke.text || '',
    fontSize: stroke.fontSize || 0,
    points: stroke.points.map(point => [point.x, point.y, point.p || 0])
  }));
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 24);
}

// 断点归一：索引钳到该修订的实际笔数，文本截断
function normalizeCheckpoint(raw, strokeCount) {
  if (!raw || typeof raw !== 'object') return null;
  const checkpoint = {
    strokeIndex: (() => {
      const num = Number(raw.strokeIndex);
      if (!Number.isFinite(num) || num < 0) return strokeCount;
      return Math.min(Math.floor(num), strokeCount);
    })(),
    stoppingPoint: clampText(raw.stoppingPoint, MAX_TEXT),
    stuckAt: clampText(raw.stuckAt, MAX_TEXT),
    next: clampText(raw.next, MAX_TEXT),
    note: clampText(raw.note, MAX_TEXT)
  };
  const empty = !checkpoint.stoppingPoint && !checkpoint.stuckAt && !checkpoint.next && !checkpoint.note;
  return empty ? null : checkpoint;
}

function sameCheckpoint(a, b) {
  const norm = (item) => (item
    ? [item.strokeIndex, item.stoppingPoint, item.stuckAt, item.next, item.note].join('\u0001')
    : '');
  return norm(a) === norm(b);
}

// 快照里的最后一笔末点：让她「从哪儿接」有个确切坐标
function finalEndpoint(strokes) {
  for (let i = strokes.length - 1; i >= 0; i--) {
    const points = Array.isArray(strokes[i].points) ? strokes[i].points : [];
    if (points.length) {
      const last = points[points.length - 1];
      return { strokeIndex: i + 1, x: last.x, y: last.y };
    }
  }
  return null;
}

class CreativeProjects {
  constructor(options = {}) {
    this.store = options.store || new CreativeProjectStore(options.storeOptions || {});
    this.now = typeof options.now === 'function' ? options.now : () => Date.now();
  }

  get warnings() {
    return this.store.warnings;
  }

  // —— 建项目：可选带着一批笔迹开工（比如从已有画板选中导入）——
  start(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;

    const title = clampText(params.title, MAX_TITLE) || '未命名';
    const normalized = normalizeStrokes(params.strokes);
    if (normalized.error) return fail('invalid', normalized.error);

    const ownerDir = this.store.ownerDir(identity.ownerId);
    const existing = this.store.listManifests(identity.ownerId);
    if (existing.length >= MAX_PROJECTS) {
      return fail('quota', `名下项目已达 ${MAX_PROJECTS} 个上限，先归档一些再开新的`);
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const projectId = makeProjectId(this.now());
      const dir = this.store.projectDir(identity.ownerId, projectId);
      if (!dir) continue;
      const created = this.store.withLock(dir, () => {
        if (this.store.readManifest(dir).status !== 'missing') return null;
        const at = this.now();
        const hash = hashStrokes(normalized.strokes);
        const bytes = this.store.writeRevision(dir, 1, {
          schemaVersion: SCHEMA_VERSION,
          projectId,
          n: 1,
          width: BOARD_WIDTH,
          height: BOARD_HEIGHT,
          at,
          strokes: normalized.strokes
        });
        const checkpoint = normalizeCheckpoint(params.checkpoint, normalized.strokes.length);
        const manifest = stampVersion({
          id: projectId,
          ownerId: identity.ownerId,
          personaId: identity.personaId,
          title,
          createdAt: at,
          updatedAt: at,
          head: 1,
          revisions: [{
            n: 1,
            at,
            parent: null,
            source: null,
            author: clampText(params.author, 40) || identity.personaId,
            strokeCount: normalized.strokes.length,
            pointCount: normalized.points,
            bytes,
            hash,
            checkpoint
          }],
          receipts: {}
        }, SCHEMA_VERSION);
        this.store.writeManifest(dir, manifest);
        return { manifest, bytes };
      });
      if (!created) continue;
      return {
        ok: true,
        projectId,
        revision: 1,
        title,
        strokeCount: normalized.strokes.length,
        droppedStrokes: normalized.dropped,
        bytes: created.bytes,
        schemaVersion: SCHEMA_VERSION
      };
    }
    return fail('io', '没能建出新项目目录，稍后重试');
  }

  // —— 找项目：按标题包含过滤，按最近改动倒序 ——
  find(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const limit = clampIntParam(params.limit, DEFAULT_LIST, MAX_LIST, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const keyword = clampText(params.title, MAX_TITLE).toLowerCase();

    const rows = this.store.listManifests(identity.ownerId)
      .filter(row => row.manifest.personaId === identity.personaId)
      .filter(row => !keyword || String(row.manifest.title || '').toLowerCase().includes(keyword))
      .sort((a, b) => Number(b.manifest.updatedAt || 0) - Number(a.manifest.updatedAt || 0))
      .slice(0, limit.value)
      .map((row) => {
        const head = this.headRevision(row.manifest);
        return {
          projectId: row.manifest.id,
          title: row.manifest.title,
          revision: row.manifest.head,
          strokeCount: head ? head.strokeCount : 0,
          updatedAt: row.manifest.updatedAt,
          next: head && head.checkpoint ? head.checkpoint.next : ''
        };
      });
    return { ok: true, count: rows.length, projects: rows, warnings: this.warnings.slice(-5) };
  }

  // —— 打开：摘要 / 历史 / 几何分页 ——
  open(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');

    const read = this.store.readManifest(dir);
    if (read.status === 'missing') return fail('not_found', '没有这个项目');
    if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
    const manifest = read.manifest;
    const guard = this.guardOwner(manifest, identity);
    if (guard) return guard;

    const view = ['summary', 'history', 'geometry'].includes(params.view) ? params.view : 'summary';
    if (view === 'history') return this.openHistory(manifest, params);

    const requested = Number(params.revision);
    const revisionNumber = Number.isInteger(requested) && requested > 0 ? requested : manifest.head;
    const snapshot = this.store.readRevision(dir, revisionNumber);
    if (snapshot.status !== 'ok') {
      return fail('not_found', `修订 ${revisionNumber} 读不出来（${snapshot.status}）`);
    }
    const entry = (manifest.revisions || []).find(item => Number(item.n) === revisionNumber) || {};
    const strokes = snapshot.revision.strokes;
    const summary = {
      ok: true,
      projectId: manifest.id,
      title: manifest.title,
      requestedRevision: revisionNumber,
      currentRevision: manifest.head,
      stale: revisionNumber !== manifest.head,
      width: snapshot.revision.width || BOARD_WIDTH,
      height: snapshot.revision.height || BOARD_HEIGHT,
      strokeCount: strokes.length,
      checkpoint: entry.checkpoint || null,
      finalEndpoint: finalEndpoint(strokes),
      updatedAt: manifest.updatedAt,
      // 悬着的问题：打开这个项目时自己想起来「当初卡在哪没想透」，只带前几条，不刷屏
      openQuestions: this.openQuestionPreview(manifest)
    };
    if (view === 'geometry') return this.openGeometry(summary, strokes, params);
    return summary;
  }

  openHistory(manifest, params = {}) {
    const limit = clampIntParam(params.limit, DEFAULT_LIST, MAX_LIST, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const cursor = clampIntParam(params.cursor, manifest.head + 1, manifest.head + 1, 'cursor');
    if (!cursor.ok) return fail('invalid', cursor.error);
    const revisions = (manifest.revisions || [])
      .filter(item => Number(item.n) < cursor.value)
      .sort((a, b) => Number(b.n) - Number(a.n))
      .slice(0, limit.value);
    const nextCursor = revisions.length === limit.value
      ? Number(revisions[revisions.length - 1].n)
      : 0;
    return {
      ok: true,
      projectId: manifest.id,
      title: manifest.title,
      currentRevision: manifest.head,
      revisions: revisions.map(item => ({
        revision: Number(item.n),
        at: item.at,
        parent: item.parent || null,
        source: item.source || null,
        author: item.author || '',
        strokeCount: item.strokeCount || 0,
        next: item.checkpoint ? item.checkpoint.next : '',
        stuckAt: item.checkpoint ? item.checkpoint.stuckAt : ''
      })),
      nextCursor
    };
  }

  // 几何分页：默认只回前若干点，避免一次把整幅画塞进上下文
  openGeometry(summary, strokes, params = {}) {
    const limit = clampIntParam(params.limit, DEFAULT_GEOMETRY_POINTS, MAX_GEOMETRY_POINTS, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const cursor = clampIntParam(params.cursor, 0, MAX_POINTS, 'cursor');
    if (!cursor.ok) return fail('invalid', cursor.error);

    const totalPoints = strokes.reduce((sum, stroke) => sum + stroke.points.length, 0);
    const page = [];
    let index = 0;
    let taken = 0;
    let nextCursor = 0;

    for (let i = 0; i < strokes.length; i++) {
      const stroke = strokes[i];
      const points = [];
      for (let j = 0; j < stroke.points.length; j++) {
        if (index < cursor.value) {
          index++;
          continue;
        }
        if (taken >= limit.value) break;
        points.push(stroke.points[j]);
        index++;
        taken++;
      }
      if (points.length) {
        page.push({
          strokeIndex: i + 1,
          color: stroke.color,
          baseWidth: stroke.baseWidth,
          text: stroke.text || '',
          fromPoint: index - points.length,
          points
        });
      }
      if (taken >= limit.value) break;
    }
    if (index < totalPoints) nextCursor = index;

    return Object.assign({}, summary, {
      view: 'geometry',
      totalPoints,
      cursor: cursor.value,
      strokes: page,
      nextCursor
    });
  }

  // —— 保存：在指定基线上追加笔迹，产生新修订 ——
  save(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');

    const normalized = normalizeStrokes(params.strokes);
    if (normalized.error) return fail('invalid', normalized.error);
    if (!normalized.strokes.length) {
      return fail('invalid', '这次没有要画的新笔迹；只改断点请用同一个 requestId 重发或直接记断点');
    }

    const expected = Number(params.expectedRevision);
    if (!Number.isInteger(expected) || expected <= 0) {
      return fail('invalid', 'expectedRevision 必须是你读到的当前修订号（project_open 返回的 currentRevision）');
    }
    const requestId = clampText(params.requestId, 80);
    if (!requestId) return fail('invalid', '缺少 requestId；同一个 requestId 重发不会写出第二个修订');

    return this.store.withLock(dir, () => {
      const read = this.store.readManifest(dir);
      if (read.status === 'missing') return fail('not_found', '没有这个项目');
      if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
      const manifest = read.manifest;
      const guard = this.guardOwner(manifest, identity);
      if (guard) return guard;

      const hash = hashStrokes(normalized.strokes);
      const receipt = manifest.receipts && manifest.receipts[requestId];
      if (receipt) {
        if (receipt.hash !== hash) {
          return fail('conflict', '这个 requestId 之前用在不同内容上；换个 requestId 再发', {
            currentRevision: manifest.head
          });
        }
        return {
          ok: true,
          duplicate: true,
          committed: false,
          projectId,
          revision: Number(receipt.n),
          currentRevision: manifest.head
        };
      }

      if (Number(manifest.head) !== expected) {
        return fail('conflict', `修订已经变了：你读到 ${expected}，现在是 ${manifest.head}。重新 project_open 再基于新版本画`, {
          currentRevision: manifest.head,
          requestedRevision: expected
        });
      }

      const base = this.store.readRevision(dir, manifest.head);
      if (base.status !== 'ok') {
        return fail('corrupt', `当前修订 ${manifest.head} 的快照读不出来（${base.status}）`);
      }
      const baseStrokes = base.revision.strokes;
      const merged = baseStrokes.concat(normalized.strokes);
      const checkpoint = normalizeCheckpoint(params.checkpoint, merged.length);
      const headEntry = (manifest.revisions || []).find(item => Number(item.n) === Number(manifest.head)) || null;

      // 内容没变、断点也没变：不写新修订，省一次快照
      if (hash === (headEntry && headEntry.hash)) {
        if (sameCheckpoint(headEntry.checkpoint, checkpoint)) {
          return {
            ok: true,
            duplicate: true,
            committed: false,
            projectId,
            revision: Number(manifest.head),
            currentRevision: Number(manifest.head)
          };
        }
        headEntry.checkpoint = checkpoint;
        manifest.updatedAt = this.now();
        manifest.receipts = this.rememberReceipt(manifest.receipts, requestId, {
          n: Number(manifest.head),
          hash,
          at: manifest.updatedAt
        });
        this.store.writeManifest(dir, manifest);
        return {
          ok: true,
          duplicate: true,
          committed: true,
          checkpointOnly: true,
          projectId,
          revision: Number(manifest.head),
          currentRevision: Number(manifest.head),
          checkpoint
        };
      }

      const revisions = Array.isArray(manifest.revisions) ? manifest.revisions : [];
      if (revisions.length >= MAX_REVISIONS) {
        return fail('quota', `这个项目已有 ${MAX_REVISIONS} 个修订，先归档旧版本再继续`);
      }

      const at = this.now();
      const nextRevision = Number(manifest.head) + 1;
      const totalPoints = merged.reduce((sum, stroke) => sum + stroke.points.length, 0);
      if (totalPoints > MAX_POINTS) {
        return fail('invalid', `总点数会超过 ${MAX_POINTS}，请拆成多个项目或先精简笔迹`);
      }

      const payload = {
        schemaVersion: SCHEMA_VERSION,
        projectId,
        n: nextRevision,
        width: BOARD_WIDTH,
        height: BOARD_HEIGHT,
        at,
        strokes: merged
      };
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      if (bytes > MAX_SNAPSHOT_BYTES) {
        return fail('quota', `这一版快照 ${bytes} 字节，超过单版 ${MAX_SNAPSHOT_BYTES} 字节上限`);
      }
      const usedBytes = this.store.ownerBytes(identity.ownerId);
      const previousBytes = headEntry && headEntry.bytes ? Number(headEntry.bytes) : 0;
      if (usedBytes + Math.max(0, bytes - previousBytes) > MAX_OWNER_BYTES) {
        return fail('quota', `名下创作已占用 ${usedBytes} 字节，再加这一版会超过 ${MAX_OWNER_BYTES} 字节上限；先导出或归档旧项目`);
      }

      // 先写快照（崩溃只会留下没人引用的孤儿），再原子替换清单作为唯一提交点
      this.store.writeRevision(dir, nextRevision, payload);
      const entry = {
        n: nextRevision,
        at,
        parent: Number(manifest.head),
        source: null,
        author: clampText(params.author, 40) || identity.personaId,
        strokeCount: merged.length,
        pointCount: totalPoints,
        bytes,
        hash,
        checkpoint
      };
      manifest.head = nextRevision;
      manifest.updatedAt = at;
      manifest.revisions = revisions.concat([entry]);
      manifest.receipts = this.rememberReceipt(manifest.receipts, requestId, { n: nextRevision, hash, at });
      this.store.writeManifest(dir, manifest);
      this.reclaimOrphans(dir, manifest);

      return {
        ok: true,
        duplicate: false,
        committed: true,
        projectId,
        revision: nextRevision,
        currentRevision: nextRevision,
        strokeCount: merged.length,
        addedStrokes: normalized.strokes.length,
        droppedStrokes: normalized.dropped,
        checkpoint,
        finalEndpoint: finalEndpoint(merged)
      };
    });
  }

  // —— 恢复：把旧修订复制成新的当前版本（历史不删）——
  restore(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');

    const source = Number(params.sourceRevision);
    if (!Number.isInteger(source) || source <= 0) {
      return fail('invalid', 'sourceRevision 必须是要恢复到的那个修订号');
    }
    const expected = Number(params.expectedRevision);
    if (!Number.isInteger(expected) || expected <= 0) {
      return fail('invalid', 'expectedRevision 必须是当前修订号，避免覆盖别人刚提交的版本');
    }
    const requestId = clampText(params.requestId, 80);
    if (!requestId) return fail('invalid', '缺少 requestId；同一个 requestId 重发不会写出第二个修订');

    return this.store.withLock(dir, () => {
      const read = this.store.readManifest(dir);
      if (read.status === 'missing') return fail('not_found', '没有这个项目');
      if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
      const manifest = read.manifest;
      const guard = this.guardOwner(manifest, identity);
      if (guard) return guard;

      const receipt = manifest.receipts && manifest.receipts[requestId];
      if (receipt) {
        if (Number(receipt.source) !== source) {
          return fail('conflict', '这个 requestId 之前用于别的恢复操作；换个 requestId 再发', {
            currentRevision: manifest.head
          });
        }
        return {
          ok: true, duplicate: true, committed: false, projectId,
          revision: Number(receipt.n), currentRevision: manifest.head
        };
      }
      if (Number(manifest.head) !== expected) {
        return fail('conflict', `修订已经变了：你读到 ${expected}，现在是 ${manifest.head}`, {
          currentRevision: manifest.head,
          requestedRevision: expected
        });
      }

      const snapshot = this.store.readRevision(dir, source);
      if (snapshot.status !== 'ok') {
        return fail('not_found', `修订 ${source} 读不出来（${snapshot.status}）`);
      }
      const revisions = Array.isArray(manifest.revisions) ? manifest.revisions : [];
      if (revisions.length >= MAX_REVISIONS) {
        return fail('quota', `这个项目已有 ${MAX_REVISIONS} 个修订，先归档旧版本再继续`);
      }
      const sourceEntry = revisions.find(item => Number(item.n) === source) || null;
      const strokes = snapshot.revision.strokes;
      const at = this.now();
      const nextRevision = Number(manifest.head) + 1;
      const payload = {
        schemaVersion: SCHEMA_VERSION,
        projectId,
        n: nextRevision,
        width: snapshot.revision.width || BOARD_WIDTH,
        height: snapshot.revision.height || BOARD_HEIGHT,
        at,
        strokes
      };
      const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
      const usedBytes = this.store.ownerBytes(identity.ownerId);
      if (usedBytes + bytes > MAX_OWNER_BYTES) {
        return fail('quota', `名下创作已占用 ${usedBytes} 字节，恢复这一版会超过 ${MAX_OWNER_BYTES} 字节上限`);
      }

      this.store.writeRevision(dir, nextRevision, payload);
      const entry = {
        n: nextRevision,
        at,
        parent: Number(manifest.head),
        source,
        author: clampText(params.author, 40) || identity.personaId,
        strokeCount: strokes.length,
        pointCount: strokes.reduce((sum, stroke) => sum + stroke.points.length, 0),
        bytes,
        hash: hashStrokes(strokes),
        checkpoint: normalizeCheckpoint(params.checkpoint, strokes.length)
          || (sourceEntry ? sourceEntry.checkpoint : null)
      };
      manifest.head = nextRevision;
      manifest.updatedAt = at;
      manifest.revisions = revisions.concat([entry]);
      manifest.receipts = this.rememberReceipt(manifest.receipts, requestId, {
        n: nextRevision,
        hash: entry.hash,
        at,
        source
      });
      this.store.writeManifest(dir, manifest);
      this.reclaimOrphans(dir, manifest);

      return {
        ok: true,
        duplicate: false,
        committed: true,
        projectId,
        revision: nextRevision,
        restoredFrom: source,
        strokeCount: strokes.length,
        checkpoint: entry.checkpoint,
        finalEndpoint: finalEndpoint(strokes)
      };
    });
  }

  // 读某一版的完整笔迹（不经过分页）：只给同模块/实验复制这类内部用途
  readSnapshot(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');
    const read = this.store.readManifest(dir);
    if (read.status === 'missing') return fail('not_found', '没有这个项目');
    if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
    const manifest = read.manifest;
    const guard = this.guardOwner(manifest, identity);
    if (guard) return guard;
    const requested = Number(params.revision);
    const revision = Number.isInteger(requested) && requested > 0 ? requested : Number(manifest.head);
    const snapshot = this.store.readRevision(dir, revision);
    if (snapshot.status !== 'ok') {
      return fail('not_found', `修订 ${revision} 读不出来（${snapshot.status}）`);
    }
    return {
      ok: true,
      projectId,
      title: manifest.title,
      revision,
      currentRevision: Number(manifest.head),
      width: snapshot.revision.width || BOARD_WIDTH,
      height: snapshot.revision.height || BOARD_HEIGHT,
      strokes: snapshot.revision.strokes
    };
  }

  // —— 悬着的问题：挂在项目上，回到这幅画时才被想起来 ——

  askQuestion(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');
    const text = clampText(params.text, MAX_QUESTION_TEXT);
    if (!text) return fail('invalid', '要挂的问题不能是空的');

    return this.store.withLock(dir, () => {
      const read = this.store.readManifest(dir);
      if (read.status === 'missing') return fail('not_found', '没有这个项目');
      if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
      const manifest = read.manifest;
      const guard = this.guardOwner(manifest, identity);
      if (guard) return guard;

      const at = this.now();
      const questions = normalizeQuestions(manifest.questions);
      const key = questionKey(text);
      const existing = questions.find(item => item.status === 'open' && item.key === key);
      if (existing) {
        // 同一个疑问又冒出来：只加次数和最近出现时间，不堆第二条
        existing.lastSeenAt = at;
        existing.times += 1;
        manifest.questions = questions;
        manifest.updatedAt = at;
        this.store.writeManifest(dir, manifest);
        return { ok: true, duplicate: true, question: existing, openCount: this.countOpen(questions) };
      }

      const openCount = this.countOpen(questions);
      if (openCount >= MAX_QUESTIONS) {
        return fail('quota', `这个项目已经挂着 ${MAX_QUESTIONS} 个没想透的问题，先收掉一些再挂新的`);
      }
      const requested = Number(params.revision);
      const revision = Number.isInteger(requested) && requested > 0
        ? Math.min(requested, Number(manifest.head) || 1)
        : Number(manifest.head) || 1;
      const question = {
        id: makeQuestionId(at),
        key,
        text,
        revision,
        at,
        lastSeenAt: at,
        times: 1,
        status: 'open',
        resolution: ''
      };
      questions.push(question);
      manifest.questions = questions;
      manifest.updatedAt = at;
      this.store.writeManifest(dir, manifest);
      return { ok: true, duplicate: false, question, openCount: openCount + 1 };
    });
  }

  listQuestions(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');
    const limit = clampIntParam(params.limit, DEFAULT_LIST, MAX_LIST, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const status = params.status === 'all' || QUESTION_STATUSES.includes(params.status)
      ? params.status
      : 'open';

    const read = this.store.readManifest(dir);
    if (read.status === 'missing') return fail('not_found', '没有这个项目');
    if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
    const manifest = read.manifest;
    const guard = this.guardOwner(manifest, identity);
    if (guard) return guard;

    const all = normalizeQuestions(manifest.questions);
    const picked = (status === 'all' ? all : all.filter(item => item.status === status))
      .sort((a, b) => Number(b.lastSeenAt || b.at) - Number(a.lastSeenAt || a.at))
      .slice(0, limit.value);
    return {
      ok: true,
      projectId,
      title: manifest.title,
      status,
      count: picked.length,
      openCount: this.countOpen(all),
      questions: picked
    };
  }

  // 收掉 / 搁一边 / 重新打开：只改状态与一句结论，不删历史
  setQuestionStatus(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const projectId = safeProjectId(params.projectId);
    if (!projectId) return fail('invalid', '项目 id 不合法');
    const dir = this.store.projectDir(identity.ownerId, projectId);
    if (!dir) return fail('invalid', '项目 id 不合法');
    const questionId = clampText(params.questionId, 40);
    if (!questionId) return fail('invalid', '缺少 questionId');
    const status = QUESTION_STATUSES.includes(params.status) ? params.status : 'resolved';

    return this.store.withLock(dir, () => {
      const read = this.store.readManifest(dir);
      if (read.status === 'missing') return fail('not_found', '没有这个项目');
      if (read.status === 'corrupt') return fail('corrupt', '项目清单坏了，已隔离；数据需要人工确认');
      const manifest = read.manifest;
      const guard = this.guardOwner(manifest, identity);
      if (guard) return guard;

      const questions = normalizeQuestions(manifest.questions);
      const target = questions.find(item => item.id === questionId);
      if (!target) return fail('not_found', '没有这个问题');
      const at = this.now();
      target.status = status;
      target.lastSeenAt = at;
      if (status === 'resolved' || status === 'dropped') {
        target.resolvedAt = at;
        target.resolution = clampText(params.resolution, MAX_TEXT);
      }
      manifest.questions = questions;
      manifest.updatedAt = at;
      this.store.writeManifest(dir, manifest);
      return { ok: true, question: target, openCount: this.countOpen(questions) };
    });
  }

  // 跨项目找「反复卡住的地方」：同一句话在多个项目里都还挂着，或一条被问了很多次。
  // 这是「该给自己造个工具」的信号源——只看 open 的，收掉的不算。
  recurringProblems(params = {}) {
    const identity = resolveIdentity(params);
    if (!identity.ok) return identity;
    const limit = clampIntParam(params.limit, DEFAULT_LIST, MAX_LIST, 'limit');
    if (!limit.ok) return fail('invalid', limit.error);
    const minProjects = clampIntParam(params.minProjects, 2, 10, 'minProjects');
    if (!minProjects.ok) return fail('invalid', minProjects.error);
    const minTimes = clampIntParam(params.minTimes, 3, 50, 'minTimes');
    if (!minTimes.ok) return fail('invalid', minTimes.error);

    const buckets = new Map();
    let scanned = 0;
    for (const row of this.store.listManifests(identity.ownerId)) {
      if (row.manifest.personaId && row.manifest.personaId !== identity.personaId) continue;
      const questions = normalizeQuestions(row.manifest.questions).filter(item => item.status === 'open');
      scanned += questions.length;
      if (scanned > 1000) break;
      for (const question of questions) {
        const bucket = buckets.get(question.key) || {
          key: question.key,
          text: question.text,
          projects: new Set(),
          totalTimes: 0,
          lastSeenAt: 0
        };
        bucket.projects.add(row.manifest.id);
        bucket.totalTimes += question.times;
        bucket.lastSeenAt = Math.max(bucket.lastSeenAt, Number(question.lastSeenAt) || Number(question.at) || 0);
        if (Array.from(question.text).length > Array.from(bucket.text).length) bucket.text = question.text;
        buckets.set(question.key, bucket);
      }
    }

    const items = Array.from(buckets.values())
      .filter(bucket => bucket.projects.size >= minProjects.value || bucket.totalTimes >= minTimes.value)
      .sort((a, b) => b.projects.size - a.projects.size || b.totalTimes - a.totalTimes)
      .slice(0, limit.value)
      .map(bucket => ({
        key: bucket.key,
        text: bucket.text,
        projectCount: bucket.projects.size,
        projectIds: Array.from(bucket.projects).slice(0, 5),
        totalTimes: bucket.totalTimes,
        lastSeenAt: bucket.lastSeenAt
      }));
    return {
      ok: true,
      count: items.length,
      scannedQuestions: scanned,
      minProjects: minProjects.value,
      minTimes: minTimes.value,
      items
    };
  }

  // —— 内部工具 ——

  countOpen(questions) {
    return (questions || []).filter(item => item.status === 'open').length;
  }

  // 只带最近几条给 project_open 的摘要，避免把整本疑问册倒进上下文
  openQuestionPreview(manifest) {
    const open = normalizeQuestions(manifest.questions)
      .filter(item => item.status === 'open')
      .sort((a, b) => Number(b.lastSeenAt || b.at) - Number(a.lastSeenAt || a.at));
    if (!open.length) return { count: 0, items: [], more: 0 };
    return {
      count: open.length,
      items: open.slice(0, QUESTION_PREVIEW).map(item => ({
        id: item.id,
        text: item.text,
        revision: item.revision,
        times: item.times,
        // 反复冒出两次以上 = 这里真的卡住了，值得想想是不是缺个工具
        recurring: item.times >= 2
      })),
      more: Math.max(0, open.length - QUESTION_PREVIEW)
    };
  }

  headRevision(manifest) {
    const revisions = Array.isArray(manifest.revisions) ? manifest.revisions : [];
    return revisions.find(item => Number(item.n) === Number(manifest.head)) || null;
  }

  // 归属校验：owner/persona 任何一项不匹配都当「没有这个项目」，不泄露存在性
  guardOwner(manifest, identity) {
    if (!manifest || manifest.ownerId !== identity.ownerId) {
      return fail('not_found', '没有这个项目');
    }
    if (manifest.personaId && manifest.personaId !== identity.personaId) {
      return fail('not_found', '没有这个项目');
    }
    return null;
  }

  rememberReceipt(receipts, requestId, payload) {
    const next = Object.assign({}, receipts || {});
    next[requestId] = payload;
    const keys = Object.keys(next);
    if (keys.length > MAX_RECEIPTS) {
      keys.sort((a, b) => Number(next[a].at || 0) - Number(next[b].at || 0));
      for (const key of keys.slice(0, keys.length - MAX_RECEIPTS)) delete next[key];
    }
    return next;
  }

  // 孤儿回收：快照写了但清单没提交（崩溃），下次保存时在锁内清掉，只删超出 head 的
  reclaimOrphans(dir, manifest) {
    const known = new Set((manifest.revisions || []).map(item => Number(item.n)));
    for (const n of this.store.listRevisionNumbers(dir)) {
      if (n > Number(manifest.head) && !known.has(n)) {
        this.store.removeRevision(dir, n);
      }
    }
  }
}

module.exports = {
  CreativeProjects,
  normalizeStrokes,
  normalizeCheckpoint,
  hashStrokes,
  finalEndpoint,
  clampIntParam,
  questionKey,
  MAX_QUESTIONS,
  BOARD_WIDTH,
  BOARD_HEIGHT,
  MAX_SNAPSHOT_BYTES,
  MAX_OWNER_BYTES,
  DEFAULT_LIST,
  MAX_LIST
};

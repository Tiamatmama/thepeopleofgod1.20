'use strict';

// 编程人格进化：落盘层（只碰 fs，不做任何判断）。
//
// 目录结构（默认 data/persona-evolution，data/ 已 gitignore）：
//   lessons.jsonl        一行一条教训；撤销用 tombstone（type=revoke），不删历史
//   proposals/<id>.json  待审/已生效补丁
//   state.json           { version, active: { personaId: {...} }, history: [] }
//   audit.jsonl          谁在什么时候记录/提案/放行/回滚
//
// 生效原则：补丁一律先落 pending-human；approve 是「人已经看过」的显式动作。
// 读取侧（activeBlock）吞掉所有异常：进化数据坏了绝不能拖垮讨论主链。

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const {
  PERSONA_IDS,
  normalizeLesson,
  buildProposal
} = require('./personaEvolution');

const DEFAULT_DIR = path.join(__dirname, '..', '..', 'data', 'persona-evolution');
const PROPOSAL_ID_RE = /^pev-[a-z0-9-]+$/i;

function makeId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

class PersonaEvolutionStore {
  constructor(options = {}) {
    const opts = options || {};
    this.dir = opts.dir || (opts.root ? path.join(opts.root, 'data', 'persona-evolution') : DEFAULT_DIR);
  }

  lessonsFile() { return path.join(this.dir, 'lessons.jsonl'); }
  proposalsDir() { return path.join(this.dir, 'proposals'); }
  stateFile() { return path.join(this.dir, 'state.json'); }
  auditFile() { return path.join(this.dir, 'audit.jsonl'); }

  ensureDir() {
    fs.mkdirSync(this.proposalsDir(), { recursive: true });
  }

  readJson(file, fallback) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return fallback;
    }
  }

  readState() {
    const raw = this.readJson(this.stateFile(), null);
    const state = (raw && typeof raw === 'object') ? raw : {};
    return {
      version: 1,
      active: (state.active && typeof state.active === 'object') ? state.active : {},
      history: Array.isArray(state.history) ? state.history : []
    };
  }

  writeState(state) {
    this.ensureDir();
    writeJsonAtomicSync(this.stateFile(), state);
  }

  audit(event, detail = {}) {
    try {
      this.ensureDir();
      fs.appendFileSync(this.auditFile(), `${JSON.stringify({ at: Date.now(), event, ...detail })}\n`, 'utf8');
    } catch {
      // 审计写失败不阻断主操作
    }
  }

  // 追加一条已确认失误；校验失败直接抛错（CLI 退出码 2）。
  appendLesson(input, { persona, now } = {}) {
    const lesson = normalizeLesson(input, persona, { now });
    lesson.id = lesson.id || makeId('les');
    this.ensureDir();
    if (this.listLessons(lesson.personaId).some((item) => item.id === lesson.id)) {
      throw new Error(`教训 id 已存在：${lesson.id}`);
    }
    fs.appendFileSync(this.lessonsFile(), `${JSON.stringify({ type: 'lesson', ...lesson })}\n`, 'utf8');
    this.audit('lesson-recorded', {
      id: lesson.id,
      personaId: lesson.personaId,
      focusIndex: lesson.focusIndex,
      source: lesson.source
    });
    return lesson;
  }

  // 撤销一条教训（追加 tombstone，不重写文件）
  revokeLesson(id, { by = '', now = Date.now() } = {}) {
    const target = String(id || '').trim();
    if (!target) throw new Error('revoke 需要 lesson id');
    this.ensureDir();
    fs.appendFileSync(this.lessonsFile(), `${JSON.stringify({ type: 'revoke', id: target, at: now, by: String(by || '') })}\n`, 'utf8');
    this.audit('lesson-revoked', { id: target, by: String(by || '') });
    return { success: true, id: target };
  }

  // 读全量教训：单行损坏只跳过该行，不影响其余数据
  listLessons(personaId = '') {
    let text;
    try {
      text = fs.readFileSync(this.lessonsFile(), 'utf8');
    } catch {
      return [];
    }
    const revoked = new Set();
    const byId = new Map();
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      if (!row || typeof row !== 'object') continue;
      if (row.type === 'revoke') {
        revoked.add(String(row.id || ''));
        continue;
      }
      if (row.type !== 'lesson' || !row.id) continue;
      byId.set(String(row.id), row);
    }
    const wanted = String(personaId || '').trim().toLowerCase();
    return Array.from(byId.values())
      .filter((row) => !wanted || row.personaId === wanted)
      .map((row) => ({ ...row, revoked: revoked.has(String(row.id)) }))
      .sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0));
  }

  createProposal(personaId, { persona, now = Date.now() } = {}) {
    const pid = String(personaId || '').trim().toLowerCase();
    if (!PERSONA_IDS.includes(pid)) throw new Error(`不认识的编程人格：${pid || '(空)'}`);
    if (!persona || persona.id !== pid) throw new Error(`人格定义与 personaId 不一致：${pid}`);
    const proposal = buildProposal({
      id: makeId('pev'),
      persona,
      lessons: this.listLessons(pid),
      now
    });
    this.ensureDir();
    writeJsonAtomicSync(path.join(this.proposalsDir(), `${proposal.id}.json`), proposal);
    this.audit('proposal-created', {
      id: proposal.id,
      personaId: pid,
      verdict: proposal.verdict,
      status: proposal.status,
      lessons: proposal.lessonIds.length
    });
    return proposal;
  }

  readProposal(id) {
    const key = String(id || '').trim();
    if (!PROPOSAL_ID_RE.test(key) || path.basename(key) !== key) {
      throw new Error(`非法 proposal id：${id}`);
    }
    const proposal = this.readJson(path.join(this.proposalsDir(), `${key}.json`), null);
    if (!proposal || proposal.id !== key) throw new Error(`找不到 proposal：${key}`);
    return proposal;
  }

  // 人审放行：只有 verdict=pass 且 status=pending-human 的补丁能生效。
  approve(proposalId, { approvedBy = '', now = Date.now() } = {}) {
    const owner = String(approvedBy || '').trim();
    if (!owner) throw new Error('approve 必须记录 approvedBy（谁拍的板）');
    const proposal = this.readProposal(proposalId);
    if (proposal.verdict !== 'pass') throw new Error(`补丁未通过结构闸（verdict=${proposal.verdict}），不能生效`);
    if (proposal.status !== 'pending-human') throw new Error(`补丁状态是 ${proposal.status}，不是待审`);

    const state = this.readState();
    const previous = state.active[proposal.personaId] || null;
    if (previous) {
      state.history.push({ ...previous, supersededAt: new Date(now).toISOString() });
    }
    state.active[proposal.personaId] = {
      proposalId: proposal.id,
      block: proposal.patch.block,
      lessonIds: proposal.lessonIds.slice(),
      focusOrder: proposal.focusOrder.slice(),
      appliedAt: new Date(now).toISOString(),
      approvedBy: owner
    };
    proposal.status = 'active';
    proposal.appliedAt = state.active[proposal.personaId].appliedAt;
    proposal.approvedBy = owner;

    this.ensureDir();
    writeJsonAtomicSync(path.join(this.proposalsDir(), `${proposal.id}.json`), proposal);
    this.writeState(state);
    this.audit('proposal-approved', { id: proposal.id, personaId: proposal.personaId, approvedBy: owner });
    return proposal;
  }

  rollback(personaId, { by = '', now = Date.now() } = {}) {
    const pid = String(personaId || '').trim().toLowerCase();
    const state = this.readState();
    const active = state.active[pid];
    if (!active) return { success: false, error: `人格 ${pid} 没有生效中的补丁` };
    state.history.push({ ...active, rolledBackAt: new Date(now).toISOString(), rolledBackBy: String(by || '') });
    delete state.active[pid];
    this.writeState(state);
    // 提案文件同步标记，避免「已回滚」的补丁在档案里仍显示 active。
    try {
      const proposal = this.readProposal(active.proposalId);
      proposal.status = 'rolled-back';
      proposal.rolledBackAt = new Date(now).toISOString();
      proposal.rolledBackBy = String(by || '');
      writeJsonAtomicSync(path.join(this.proposalsDir(), `${proposal.id}.json`), proposal);
    } catch {
      // 档案更新失败不影响回滚本身
    }
    this.audit('proposal-rolled-back', { personaId: pid, proposalId: active.proposalId, by: String(by || '') });
    return { success: true, personaId: pid, proposalId: active.proposalId };
  }

  activePatch(personaId) {
    const pid = String(personaId || '').trim().toLowerCase();
    return this.readState().active[pid] || null;
  }

  // 提示注入入口：任何异常都退回空串，保证讨论主链不受影响
  activeBlock(personaId) {
    try {
      const active = this.activePatch(personaId);
      return active && typeof active.block === 'string' ? active.block : '';
    } catch {
      return '';
    }
  }

  status() {
    const state = this.readState();
    return {
      dir: this.dir,
      personas: PERSONA_IDS.map((personaId) => {
        const lessons = this.listLessons(personaId);
        const active = state.active[personaId] || null;
        return {
          personaId,
          lessons: lessons.length,
          revoked: lessons.filter((lesson) => lesson.revoked).length,
          active: active ? { proposalId: active.proposalId, appliedAt: active.appliedAt, approvedBy: active.approvedBy } : null
        };
      }),
      history: state.history.length
    };
  }
}

module.exports = { PersonaEvolutionStore, DEFAULT_DIR };

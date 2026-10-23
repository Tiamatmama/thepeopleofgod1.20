'use strict';

// 角色自写新版人设（性格发展方向 B）：
// 以「当前设定 + 最近的相处 + 从相处里长出来的认识」为素材，让角色自己写下下一版人设与一封信。
// 落库仍走 sessionManager.updateSession —— 同名/近名视为同一角色的演化，旧记忆只降权不删档。

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync, writeFileAtomicSync } = require('../storage/atomicWrite');

const HISTORY_LIMIT = 40;
const SEMANTIC_LIMIT = 10;
const SELF_TRAIT_LIMIT = 10;
const MESSAGE_MAX_LEN = 240;
const FIELD_MAX_LEN = 1200;
const LETTER_MAX_LEN = 800;

class PersonaEvolution {
  constructor({ sessionManager, memoryModule, outputModule, storagePath = null } = {}) {
    this.sessionManager = sessionManager || null;
    this.memoryModule = memoryModule || null;
    this.outputModule = outputModule || null;
    this.archiveDir = path.join(storagePath || path.join(__dirname, '../../data'), 'persona_archive');
  }

  async evolve({ sessionId, userId, userApiConfig = null, instruction = '' } = {}) {
    if (!this.sessionManager) {
      throw new Error('会话模块未装配');
    }
    const session = this.sessionManager.getSession(sessionId);
    if (!session) {
      throw new Error('会话不存在');
    }
    if (!this.outputModule || typeof this.outputModule.callModelOnce !== 'function') {
      throw new Error('输出模块未装配，暂时无法让她写下自己');
    }

    const characterConfig = session.characterConfig || {};
    if (!String(characterConfig.name || '').trim()) {
      throw new Error('这个角色还没有名字，先补一份人设再让她写');
    }

    const persona = this.sessionManager.getPersona(sessionId);
    const scopedUserId = this.sessionManager.getScopedUserId(sessionId, userId);
    const material = this.collectMaterial({ sessionId, userId, scopedUserId });
    const messages = this.buildMessages({ characterConfig, material, instruction });

    const result = await this.outputModule.callModelOnce(messages, [], userApiConfig, { temperature: 0.5 });
    const raw = result?.choices?.[0]?.message?.content || '';
    const draft = this.parseDraft(raw, characterConfig, instruction);
    if (!draft) {
      return { applied: false, reason: 'parse_failed', raw: String(raw).slice(0, 500) };
    }

    const oldVersion = Number(persona?.version) || 1;
    const archiveFile = this.archiveDraft({
      sessionId,
      version: oldVersion,
      persona,
      characterConfig,
      draft,
      instruction
    });

    const changed = ['name', 'age', 'personality', 'background'].some(field =>
      String(draft[field] == null ? '' : draft[field]).trim()
        !== String(characterConfig[field] == null ? '' : characterConfig[field]).trim()
    );
    if (!changed) {
      return {
        applied: false,
        reason: 'no_change',
        letter: draft.letter,
        characterConfig,
        persona,
        archiveFile
      };
    }

    const updated = this.sessionManager.updateSession(sessionId, {
      name: draft.name,
      age: draft.age,
      personality: draft.personality,
      background: draft.background
    });
    const letterFile = this.archiveLetter(sessionId, (Number(updated?.persona?.version) || oldVersion + 1), draft.letter);

    return {
      applied: true,
      letter: draft.letter,
      characterConfig: updated?.characterConfig || draft,
      persona: updated?.persona || null,
      previousVersion: oldVersion,
      version: Number(updated?.persona?.version) || oldVersion + 1,
      archiveFile,
      letterFile
    };
  }

  // 素材：当前设定（调用方给）、最近相处、语义结论、自我认知、称呼
  collectMaterial({ sessionId, userId, scopedUserId }) {
    const material = { history: [], semantics: [], selfTraits: [], address: null };
    try {
      material.history = this.sessionManager.getConversationHistory(sessionId, userId, HISTORY_LIMIT) || [];
    } catch (error) {
      console.warn('[PersonaEvolution] 读取最近相处失败:', error.message);
    }
    if (this.memoryModule) {
      try {
        const entries = this.memoryModule.getSemanticMemoryEntries(scopedUserId, SEMANTIC_LIMIT);
        material.semantics = (Array.isArray(entries) ? entries : []).map(item => item.data);
      } catch (error) {
        console.warn('[PersonaEvolution] 读取语义记忆失败:', error.message);
      }
      try {
        material.selfTraits = this.memoryModule.getSelfTraits(scopedUserId, SELF_TRAIT_LIMIT) || [];
      } catch (error) {
        console.warn('[PersonaEvolution] 读取自我认知失败:', error.message);
      }
      try {
        if (typeof this.memoryModule.getAddress === 'function') {
          material.address = this.memoryModule.getAddress(scopedUserId);
        }
      } catch (error) {
        console.warn('[PersonaEvolution] 读取称呼失败:', error.message);
      }
    }
    return material;
  }

  buildMessages({ characterConfig, material, instruction }) {
    const system = `你正在为自己写下一版人设。你不是在写客服说明，而是在一段真实的相处之后，回头看清自己变成了什么样，再决定接下来要成为怎样的人。

要求：
1. 新的人设必须从旧人设自然长出来：保留名字和承认的过往，可以改想法、改态度、改在意的东西，但不能凭空变成另一个人。
2. 只写你真正从相处里体会到的变化，不要为了显得深刻而编造事件。
3. 输出严格 JSON，不要代码围栏、不要多余解释，字段如下：
{"name":"姓名","age":"年龄","personality":"性格（300-600字，第一人称或描述式，写清你在意什么、怎么对待亲近的人、有什么改不掉的地方）","background":"背景与经历（300-600字，包含旧的经历里仍然成立的部份，以及这段相处新留下的痕迹）","letter":"写给对方的一封信（150-300字，第一人称，说清你觉得自己哪里变了、想继续怎么相处；不要罗列设定，不要提系统或AI）"}
4. name 必须与当前姓名完全一致，除非用户在补充要求里明确要求改名。`;

    const addressName = material.address?.roleCallsUser
      ? `你平时叫他「${material.address.roleCallsUser}」。`
      : '';
    const selfLines = (material.selfTraits || []).map(text => `- ${text}`).join('\n');
    const semanticLines = (material.semantics || []).map(text => `- ${text}`).join('\n');
    const historyLines = (material.history || [])
      .filter(msg => msg && typeof msg.content === 'string' && msg.content.trim())
      .slice(-HISTORY_LIMIT)
      .map(msg => `${msg.role === 'assistant' ? '你' : '对方'}：${this.clip(msg.content)}`)
      .join('\n');

    const userParts = [
      '【当前人设】',
      `姓名：${characterConfig.name || ''}`,
      `年龄：${characterConfig.age || ''}`,
      `性格：${characterConfig.personality || ''}`,
      `背景：${characterConfig.background || ''}`,
      addressName ? `\n【称呼】${addressName}` : '',
      selfLines ? `\n【你对自己已经看清的部分】\n${selfLines}` : '',
      semanticLines ? `\n【你从相处里沉淀下来的认识】\n${semanticLines}` : '',
      historyLines ? `\n【最近的相处片段】\n${historyLines}` : '',
      instruction ? `\n【这次写的时候，特别想往这个方向写】\n${String(instruction).trim()}` : '',
      '\n请据此写下你的下一版人设与那封信，只输出 JSON。'
    ];

    return [
      { role: 'system', content: system },
      { role: 'user', content: userParts.filter(Boolean).join('\n') }
    ];
  }

  clip(text) {
    const clean = String(text || '').replace(/\s+/g, ' ').trim();
    return clean.length > MESSAGE_MAX_LEN ? `${clean.slice(0, MESSAGE_MAX_LEN)}…` : clean;
  }

  parseDraft(raw, characterConfig, instruction) {
    const text = String(raw || '').replace(/```[a-zA-Z]*/g, '').trim();
    if (!text) return null;
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start === -1 || end <= start) return null;
    let parsed;
    try {
      parsed = JSON.parse(text.slice(start, end + 1));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;

    const take = (value, fallback = '') => String(value == null ? fallback : value).trim();
    const oldName = take(characterConfig.name);
    let name = take(parsed.name) || oldName;
    // 模型偶尔会自作主张改名：只有用户明确要求时才接受，否则锁回旧名，避免误触发「换代」
    if (name !== oldName && !/改名|换个名字|改叫|名字改|改个名/.test(String(instruction || ''))) {
      name = oldName;
    }

    const personality = take(parsed.personality);
    const background = take(parsed.background);
    if (!personality && !background) return null;

    return {
      name,
      age: take(parsed.age, characterConfig.age || ''),
      personality: personality.slice(0, FIELD_MAX_LEN),
      background: background.slice(0, FIELD_MAX_LEN),
      letter: take(parsed.letter).slice(0, LETTER_MAX_LEN)
    };
  }

  archiveDraft({ sessionId, version, persona, characterConfig, draft, instruction }) {
    const dir = path.join(this.archiveDir, this.safeSegment(sessionId));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `v${version}-${Date.now()}.json`);
    writeJsonAtomicSync(file, {
      archivedAt: Date.now(),
      version,
      persona: persona || null,
      characterConfig,
      draft,
      instruction: String(instruction || '')
    });
    return file;
  }

  archiveLetter(sessionId, version, letter) {
    if (!letter) return '';
    const dir = path.join(this.archiveDir, this.safeSegment(sessionId));
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `letter-v${version}.md`);
    writeFileAtomicSync(file, `${letter}\n`);
    return file;
  }

  safeSegment(value) {
    const raw = String(value == null ? '' : value).trim();
    return raw && raw !== '.' && raw !== '..' && !/[/\\]/.test(raw) ? raw : 'unknown';
  }
}

module.exports = PersonaEvolution;

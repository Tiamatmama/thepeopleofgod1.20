const path = require('path');

// 编程团队（多人格方案讨论 + 各自抓点监控）😀
// 主控是「她」（沿用角色的名字与语气），下挂一组「专业知识人格」：每个都带一份固定抓点清单，
// 讨论时各从自己专业视角挑刺，主控最后归纳收敛。跟社会人格（追求者/黑粉那类）完全分开，
// 这里是干工程活用的专业脑。模型调用走一个独立的 UnifiedAPI 实例，跟主聊链路隔开。

// 默认巡检间隔：10 分钟看一眼运行日志，没失败就闭嘴
const DEFAULT_PATROL_MS = 10 * 60 * 1000;

// 专业知识人格：id 稳定，focus 就是「抓点」清单，监控与讨论共用；
// style 是说话风格（让讨论有辨识度）；skillId 是绑定的内部技能包（发言前把技能要点喂给 ta）
const PERSONAS = [
  {
    id: 'architect',
    name: '架构师',
    title: '系统架构',
    skillId: 'api-design',
    style: '说话像画图，张口就是「边界 / 契约 / 依赖方向」，习惯先定接口再谈实现。',
    duty: '看整体骨架，不陷入细节：模块边界、依赖方向、抽象是否合理。',
    focus: [
      '职责划分：每个模块是否只做一件事，边界是否清晰',
      '耦合与依赖：有没有循环依赖、隐式全局状态、跨层直接调用',
      '扩展性：加一个需求要改几处，是否开闭原则',
      '接口设计：函数签名/数据结构是否稳定、可理解、可复用',
      '一致性：是否与既有代码的抽象层次与风格一致'
    ]
  },
  {
    id: 'security',
    name: '安全审查',
    title: '安全',
    skillId: 'security-audit',
    style: '语速快、爱抬杠，开口就是「这里能被利用」，对「理论上安全」零容忍。',
    duty: '只盯可利用的风险，不堆安全名词。',
    focus: [
      '注入：命令拼接、SQL 拼接、模板/表达式注入、原型污染',
      '越权：身份校验、资源归属校验、能否用别人的 id 读到别人的数据',
      '路径：用户可控路径是否被约束，能否 ..\\ 穿越逃逸',
      '密钥：硬编码 token/密码、日志与错误里回显敏感字段',
      '外部数据：抓取内容是否被当指令执行、是否未校验就落库或执行'
    ]
  },
  {
    id: 'performance',
    name: '性能优化',
    title: '性能与资源',
    skillId: 'refactor',
    style: '冷静、只认证据，口头禅「有 benchmark 吗」，反对一切没数据支撑的优化。',
    duty: '只看有证据的性能问题，不做无依据的优化。',
    focus: [
      '时间复杂度：循环里套重复查询/重复计算',
      'IO 与网络：串行可并行、重复读同一文件、缺批量',
      '内存：大对象常驻、无界缓存、未释放的引用',
      '并发：竞态、锁粒度、共享状态被并发修改',
      '资源释放：文件/连接/进程/定时器/监听器是否清理'
    ]
  },
  {
    id: 'qa',
    name: '测试工程师',
    title: '测试与质量',
    skillId: 'test-writing',
    style: '爱较真，总在问「怎么才能把它弄坏」，专挑边界和失败路径。',
    duty: '从「怎么把它弄坏」的角度看，关注可验证性。',
    focus: [
      '边界条件：空值、0、负数、超长、单元素、并发',
      '错误路径：异常是否被正确处理，失败时状态是否一致',
      '可复现：缺陷能否用最小输入稳定复现',
      '断言有效性：测试是否真的在测行为，而非测实现细节',
      '回归风险：这次改动最容易碰坏哪块既有功能'
    ]
  },
  {
    id: 'product',
    name: '产品负责人',
    title: '需求与交付',
    skillId: null,
    style: '不站技术立场，只反复追问「这是不是我们真正要的」，盯着验收标准和范围。',
    duty: '守住「做的是不是对的」，不替代工程判断。',
    focus: [
      '目标对齐：实现是否解决了原始问题，有没有跑偏',
      '验收标准：怎样算完成，是否可判定',
      '范围：有没有夹带未被要求的功能（过度设计）',
      '可用性：错误提示、失败回退对使用者是否友好',
      '成本取舍：这个复杂度值不值得，有没有更小的解法'
    ]
  }
];

function personaById(id) {
  const key = String(id || '').trim().toLowerCase();
  return PERSONAS.find(p => p.id === key || p.name.toLowerCase() === key) || null;
}

const SKILL_SNIPPET_LIMIT = 1200; // 单个技能要点最多喂这么多字，防止上下文膨胀

class CodingTeam {
  // coding: CodingCenter（讨论/巡检落盘）；skills: SkillLibrary（给人格带技能）；
  // api: 独立 UnifiedAPI（纯文本讨论，不需要工具循环）；sessionManager: 取主控的名字
  constructor({ coding, skills, api, sessionManager }) {
    this.coding = coding;
    this.skills = skills;
    this.api = api;
    this.sessionManager = sessionManager;
    this._skillCache = {};
    this.patrolTimer = null;
    this.patrolCursor = 0; // 已巡检到的最新运行时间戳，避免重复报警
  }

  listPersonas() {
    return PERSONAS.map(p => ({
      id: p.id,
      name: p.name,
      title: p.title,
      style: p.style,
      focus: p.focus,
      skillId: p.skillId,
      skillName: this.loadPersonaSkill(p) ? p.skillId : ''
    }));
  }

  orchestratorName(sessionId) {
    try {
      const name = sessionId && this.sessionManager ? this.sessionManager.getSessionName({ sessionId }) : '';
      return name || '她';
    } catch (error) {
      return '她';
    }
  }

  // 读取某个人格绑定的技能要点（带缓存，避免每次讨论都重扫目录）
  loadPersonaSkill(persona) {
    if (!persona || !persona.skillId || !this.skills) return null;
    const key = persona.skillId;
    if (Object.prototype.hasOwnProperty.call(this._skillCache, key)) return this._skillCache[key];
    let loaded = null;
    try {
      const result = this.skills.load(key);
      if (result && result.success) {
        loaded = {
          name: result.name,
          instructions: String(result.instructions || '').slice(0, SKILL_SNIPPET_LIMIT)
        };
      }
    } catch (error) {
      loaded = null;
    }
    this._skillCache[key] = loaded;
    return loaded;
  }

  // 人格的系统提示：先立专业身份与风格，再给抓点，带上绑定技能，最后给讨论纪律
  buildPersonaPrompt(persona) {
    const lines = [
      `你是编程团队里的「${persona.name}」（${persona.title}）。${persona.duty}`,
      `你的说话风格：${persona.style}`,
      '你的固定抓点（只从这几个角度看问题，别人格的角度不重复操心）：',
      persona.focus.map((f, i) => `${i + 1}. ${f}`).join('\n')
    ];
    const skill = this.loadPersonaSkill(persona);
    if (skill) {
      lines.push(`你可以参照内部技能「${skill.name}」的做法（要点如下，不必逐条复述）：\n${skill.instructions}`);
    }
    lines.push([
      '讨论纪律：',
      '- 先判断，再给依据；不确定的地方明说「需确认」，不许编造代码事实或运行结果。',
      '- 发言要短、要具体，能落到「改哪里、怎么改」；不写空泛的正确话。',
      '- 你可以反对别人格的结论，但必须给出理由，不许为反对而反对。',
      '- 只谈本议题，不发散。'
    ].join('\n'));
    return lines.join('\n');
  }

  buildOrchestratorPrompt(name, personaNames) {
    return `你是${name}，编程团队的主控，负责组织方案讨论并收敛结论。
团队成员：${personaNames.join('、')}。
你的职责：让每个成员从自己的专业抓点把话说透，找出分歧，最后给出可执行的收敛结论。
纪律：不抹平分歧——把真正没谈拢的点单独列出来；结论必须落到「下一步做什么」；不许编造任何成员没说过的观点。`;
  }

  async call(messages, temperature = 0.5) {
    const result = await this.api.callAPI(messages, null, { temperature });
    return String(result?.choices?.[0]?.message?.content || '').trim();
  }

  // 把 transcript 拼成可读记录，供后续发言/归纳引用
  transcriptBlock(transcript) {
    return transcript.map((t) => {
      const tag = t.kind === 'vote' ? '表决' : (t.kind === 'rebuttal' ? '定向反驳' : `第${t.round}轮`);
      const to = t.toName ? `→${t.toName}` : '';
      return `[${tag}·${t.persona}${to}] ${t.text}`;
    }).join('\n');
  }

  // 组织一场多人格讨论：提案 → 各人格按抓点发言 → 定向反驳 → 立场表决 → 主控归纳
  // topic 必填；context 可贴代码/方案原文；personaIds 不传则全员；rounds 讨论轮数；
  // rebuttals 指定「谁反驳谁」；vote 是否做立场表决
  async discuss({ topic, context = '', personaIds = null, rounds = 1, rebuttals = [], vote = true, sessionId = '' } = {}) {
    const title = String(topic || '').trim();
    if (!title) throw new Error('讨论议题（topic）不能为空');
    const members = Array.isArray(personaIds) && personaIds.length
      ? personaIds.map(personaById).filter(Boolean)
      : PERSONAS.slice();
    if (!members.length) throw new Error('没有可用的团队成员');
    const roundCount = Math.max(1, Math.min(parseInt(rounds, 10) || 1, 3));
    const name = this.orchestratorName(sessionId);
    const now = Date.now();
    const id = `disc_${now}_${Math.random().toString(36).slice(2, 6)}`;

    const transcript = []; // { persona, personaId, round, kind, toName, text }
    const contextBlock = context ? `\n\n【相关材料】\n${context}` : '';

    // 1) 常规发言轮
    for (let round = 1; round <= roundCount; round++) {
      for (const persona of members) {
        const prior = transcript.length ? `\n\n【已发言记录】\n${this.transcriptBlock(transcript)}` : '';
        const ask = round === 1
          ? `议题：${title}${contextBlock}${prior}\n\n请从你的抓点出发给出你的判断与建议。`
          : `议题：${title}${contextBlock}${prior}\n\n这是第 ${round} 轮。针对上面的发言，补充、反驳或修正你的观点，别重复已经说过的。`;
        const text = await this.speak(persona, ask);
        transcript.push({ persona: persona.name, personaId: persona.id, round, kind: 'speech', text });
      }
    }

    // 2) 定向反驳：把「谁反驳谁」显式跑出来，交锋更聚焦
    const rebuttalList = Array.isArray(rebuttals) ? rebuttals : [];
    for (const r of rebuttalList) {
      const from = personaById(r.from || r.fromId);
      const to = personaById(r.to || r.toId);
      if (!from || !to || from.id === to.id) continue;
      const targetSpeech = [...transcript].reverse().find(t => t.personaId === to.id && t.kind === 'speech');
      const point = String(r.point || '').trim();
      const ask = `议题：${title}${contextBlock}\n\n【已发言记录】\n${this.transcriptBlock(transcript)}\n\n请针对「${to.name}」的发言做定向反驳或补充${point ? `，重点回应这一点：${point}` : ''}。要指名道姓、给出理由，别泛泛而谈。`;
      const text = await this.speak(from, ask);
      transcript.push({ persona: from.name, personaId: from.id, round: roundCount, kind: 'rebuttal', toName: to.name, text });
    }

    // 3) 立场表决：每人就议题给出支持/反对/存疑，形成可统计的分歧标记
    const votes = [];
    if (vote && members.length > 1) {
      for (const persona of members) {
        const ask = `议题：${title}${contextBlock}\n\n【已发言记录】\n${this.transcriptBlock(transcript)}\n\n请就本议题给出你的最终立场，严格按这个格式一行：\n立场：支持/反对/存疑\n理由：一句话`;
        let raw = '';
        try {
          raw = await this.call([
            { role: 'system', content: this.buildPersonaPrompt(persona) },
            { role: 'user', content: ask }
          ], 0.2);
        } catch (error) {
          raw = `（${persona.name} 表决调用失败：${error.message}）`;
        }
        const stanceMatch = /立场[:：]\s*(支持|反对|存疑|弃权)/.exec(raw);
        const reasonMatch = /理由[:：]\s*([\s\S]+)/.exec(raw);
        const voteEntry = {
          persona: persona.name,
          personaId: persona.id,
          stance: stanceMatch ? stanceMatch[1] : '未表态',
          reason: reasonMatch ? reasonMatch[1].trim().slice(0, 200) : ''
        };
        votes.push(voteEntry);
        transcript.push({ persona: persona.name, personaId: persona.id, round: roundCount, kind: 'vote', text: `${voteEntry.stance}${voteEntry.reason ? '：' + voteEntry.reason : ''}` });
      }
    }

    // 4) 主控归纳：自由文本 + 一段机器可读 JSON（共识/分歧/动作）
    const voteSummary = votes.length
      ? `\n\n【立场表决】\n${votes.map(v => `${v.persona}：${v.stance}${v.reason ? '（' + v.reason + '）' : ''}`).join('\n')}`
      : '';
    let synthesis = '';
    let structured = null;
    try {
      synthesis = await this.call([
        { role: 'system', content: this.buildOrchestratorPrompt(name, members.map(m => m.name)) },
        {
          role: 'user',
          content: `议题：${title}${contextBlock}\n\n【完整发言与表决记录】\n${this.transcriptBlock(transcript)}${voteSummary}\n\n请归纳：1) 已达成共识的结论；2) 尚未谈拢的分歧点（写清各方立场）；3) 下一步可执行的动作清单。\n然后在最后用一个 \`\`\`json 代码块给出机器可读版本（不要有别的内容混在里面）：\n\`\`\`json\n{"consensus":["..."],"divergences":[{"topic":"...","positions":[{"persona":"...","stance":"支持/反对/存疑"}]}],"actions":["..."]}\n\`\`\``
        }
      ]);
      structured = this.parseStructured(synthesis);
    } catch (error) {
      synthesis = `（主控归纳失败：${error.message}）`;
    }

    // 表决兜底：即便主控没给结构，也能从票数标出分歧
    const divergences = (structured && Array.isArray(structured.divergences)) ? structured.divergences : this.divergencesFromVotes(votes);

    const payload = {
      id,
      type: 'discuss',
      topic: title,
      context: String(context || ''),
      rounds: roundCount,
      orchestrator: name,
      personas: members.map(m => ({ id: m.id, name: m.name })),
      transcript,
      votes,
      divergences,
      structured,
      synthesis,
      createdAt: new Date(now).toISOString()
    };
    this.coding.saveDiscussion(id, payload);
    return payload;
  }

  // 单人发言的小封装：调用失败也留痕，不中断整场讨论
  async speak(persona, ask) {
    try {
      return await this.call([
        { role: 'system', content: this.buildPersonaPrompt(persona) },
        { role: 'user', content: ask }
      ]);
    } catch (error) {
      return `（${persona.name} 这轮调用失败：${error.message}）`;
    }
  }

  parseStructured(text) {
    const m = /```json\s*([\s\S]*?)```/i.exec(String(text || ''));
    if (!m) return null;
    try { return JSON.parse(m[1]); } catch (error) { return null; }
  }

  // 从票数推出分歧点：只要有人的立场不是「支持」，就算一处未谈拢
  divergencesFromVotes(votes) {
    if (!Array.isArray(votes) || !votes.length) return [];
    const dissent = votes.filter(v => v.stance !== '支持');
    if (!dissent.length) return [];
    return [{
      topic: '整体方案是否达成一致',
      positions: votes.map(v => ({ persona: v.persona, stance: v.stance }))
    }];
  }

  // 抓点监控：拿一段目标物（代码/日志/方案/任务板）让每个成员从自己抓点出一份发现
  // kind 只作提示语用：code / log / plan / tasks
  async review({ target, kind = 'code', personaIds = null, sessionId = '', autoTask = false } = {}) {
    const text = String(target || '').trim();
    if (!text) throw new Error('审查目标（target）不能为空');
    const members = Array.isArray(personaIds) && personaIds.length
      ? personaIds.map(personaById).filter(Boolean)
      : PERSONAS.slice();
    const kindLabel = { code: '代码', log: '运行日志', plan: '方案', tasks: '任务板' }[kind] || '材料';
    const findings = [];
    for (const persona of members) {
      const ask = `下面是一份${kindLabel}，请只从你的抓点清单出发，列出你发现的问题（没发现就明说没有，不许凑数）。每条含：位置/类型、问题、建议改法。\n\n【${kindLabel}】\n${text}`;
      let output = '';
      try {
        output = await this.call([
          { role: 'system', content: this.buildPersonaPrompt(persona) },
          { role: 'user', content: ask }
        ], 0.3);
      } catch (error) {
        output = `（${persona.name} 调用失败：${error.message}）`;
      }
      findings.push({ persona: persona.name, personaId: persona.id, focus: persona.focus, output });
    }
    const result = { kind, createdAt: new Date().toISOString(), findings };
    // 闭环：需要的话，把每条发现自动立成任务，形成「审查→立项」
    if (autoTask) {
      result.createdTasks = this.findingsToTasks(findings, { kind, topic: '' });
    }
    return result;
  }

  // 把 findings 转成任务板条目（闭环的关键一步）
  findingsToTasks(findings = [], meta = {}) {
    const created = [];
    for (const f of findings) {
      const firstLine = String(f.output || '').split('\n').map(s => s.trim()).find(s => s && !/^（.*失败.*）$/.test(s)) || '';
      if (!firstLine) continue;
      const title = `[${f.persona}] ${firstLine.replace(/^[-*\d.、\s]+/, '').slice(0, 60)}`;
      const res = this.coding.addTask({
        title,
        desc: String(f.output || '').trim(),
        params: {
          source: meta.kind || 'review',
          persona: f.personaId || '',
          topic: meta.topic || ''
        }
      });
      if (res && res.success) created.push(res.task);
    }
    return created;
  }

  // ---- 自动巡检：定时看运行日志，发现失败才拉几个相关人格做 log 抓点 ----

  startPatrol({ intervalMs = DEFAULT_PATROL_MS, sessionId = '' } = {}) {
    if (this.patrolTimer) return;
    // 起点设在「现在」，只对开跑之后产生的失败报警，不去翻历史旧账
    this.patrolCursor = Date.now();
    this.patrolSessionId = sessionId;
    this.patrolTimer = setInterval(() => {
      this.patrolOnce({ sessionId: this.patrolSessionId }).catch(() => {});
    }, Math.max(60 * 1000, intervalMs));
  }

  stopPatrol() {
    if (this.patrolTimer) {
      clearInterval(this.patrolTimer);
      this.patrolTimer = null;
    }
  }

  async patrolOnce({ sessionId = '', personaIds = ['qa', 'performance'] } = {}) {
    const runs = this.coding.recentRuns(50);
    const since = this.patrolCursor || 0;
    const fresh = runs.filter(r => Date.parse(r.time || 0) > since);
    const newest = runs.reduce((max, r) => Math.max(max, Date.parse(r.time || 0) || 0), since);
    if (newest > since) this.patrolCursor = newest;
    const failed = fresh.filter(r => r.success === false);
    if (!failed.length) {
      return { success: true, triggered: false, message: '巡检无异常' };
    }
    const target = failed.map(r => `${r.time || ''} ${r.script || ''} exit=${r.exitCode}`).join('\n');
    let findings = [];
    try {
      const review = await this.review({ target, kind: 'log', personaIds, sessionId });
      findings = review.findings;
    } catch (error) {
      findings = [{ persona: '巡检', personaId: 'patrol', focus: [], output: `巡检调用失败：${error.message}` }];
    }
    const alert = {
      id: `patrol_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      type: 'patrol',
      createdAt: new Date().toISOString(),
      failedCount: failed.length,
      target,
      findings
    };
    this.coding.logAlert(alert);
    return { success: true, triggered: true, alert };
  }
}

module.exports = CodingTeam;
module.exports.PERSONAS = PERSONAS;

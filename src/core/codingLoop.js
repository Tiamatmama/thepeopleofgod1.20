const fs = require('fs');
const path = require('path');

// 编码闭环（L2 编排层）
// 一句话目标 → 在 git 工作区里自主改代码 → 用诊断/测试判「这轮算不算过」→ 过了打检查点，没过把判据喂回去自愈。
// 复用共享的 output.callWithTools（工具循环）与 toolRegistry（L1 编码工具），
// 只是把「模型自己决定何时停」换成「由闭环按通过判据 + 轮数/超时兜底决定何时停」。
// 底模默认可切（apiChannel），常开思维链并跨轮保留（preserveThinking）。
// 熔断：轮数上限 + 墙钟超时 + 可手动 stop；任一路走到底都回滚到最近一个绿点。

const HISTORY_FILE = 'loop_runs.json';
const RECENT_KEEP = 30;
const MAX_ITERATIONS_DEFAULT = 12;
const MAX_ITERATIONS_CAP = 40;
const TIMEOUT_MS_DEFAULT = 20 * 60 * 1000;   // 单次闭环最长 20 分钟
const TIMEOUT_MS_CAP = 60 * 60 * 1000;
// 可切通道白名单：不含豆包（豆包不认 thinking 字段，接了会 400）
// custom = 用户在编程页直接填的 OpenAI 兼容端点，复用「伪开发者界面」里同一份个人自定义API配置
const MODEL_DEFAULT = 'qwen';
const MODELS = ['qwen', 'deepseek', 'custom'];

class CodingLoop {
  // coding: CodingCenter（git 工作区）；outputModule: 正式回复模块（工具循环）；
  // toolRegistry: L1 编码工具；sessionManager: 可选，取角色卡
  constructor({ coding, outputModule, toolRegistry, sessionManager = null }) {
    this.coding = coding;
    this.outputModule = outputModule;
    this.toolRegistry = toolRegistry;
    this.sessionManager = sessionManager;
    this.dir = coding.dir;
    this.historyFile = path.join(this.dir, HISTORY_FILE);
    this.activeRuns = new Map(); // taskId → run：多项目并行，同 taskId 不重复启动
    this.stopRequested = new Set(); // 手动停止信号集合（taskId），主循环每轮检查
    this.eventNotifier = null;  // 服务端注入：把每轮/工具调用实时推给前端对话流
    fs.mkdirSync(this.dir, { recursive: true });
  }

  // ---- 事件推送（对话流）----
  // 只做转发，不关心谁在听；服务端把它接到 WebSocket 上，按 owner/taskId 过滤后落成气泡。
  setEventNotifier(fn) {
    this.eventNotifier = typeof fn === 'function' ? fn : null;
  }

  emitEvent(payload) {
    if (!this.eventNotifier) return;
    try {
      this.eventNotifier(payload);
    } catch (error) {
      console.error('[CodingLoop] 事件推送失败:', error.message);
    }
  }

  // ---- 运行记录（供面板回看）----

  loadHistory() {
    try {
      const data = JSON.parse(fs.readFileSync(this.historyFile, 'utf8'));
      return Array.isArray(data.runs) ? data.runs : [];
    } catch (error) {
      return [];
    }
  }

  appendRun(run) {
    const runs = this.loadHistory();
    runs.push(run);
    const kept = runs.slice(-RECENT_KEEP);
    try {
      fs.writeFileSync(this.historyFile, JSON.stringify({ runs: kept }, null, 2), 'utf8');
    } catch (error) {
      console.error('[CodingLoop] 运行记录写入失败:', error.message);
    }
  }

  snapshot(run) {
    return {
      id: run.id,
      taskId: run.taskId,
      goal: run.goal,
      passCommand: run.passCommand,
      model: run.model,
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt || '',
      iteration: run.iterations.length,
      maxIterations: run.maxIterations,
      lastGreen: run.lastGreen,
      rolledBackTo: run.rolledBackTo || '',
      result: run.result || '',
      error: run.error || '',
      steps: run.iterations.map(step => ({
        iteration: step.iteration,
        summary: step.summary,
        check: step.check,
        error: step.error || ''
      }))
    };
  }

  getStatus() {
    const runs = Array.from(this.activeRuns.values());
    return {
      busy: runs.length > 0,
      activeCount: runs.length,
      stopRequested: this.stopRequested.size > 0,
      models: MODELS,
      modelDefault: MODEL_DEFAULT,
      current: runs.length ? this.snapshot(runs[0]) : null,
      currentAll: runs.map(r => this.snapshot(r)),
      recent: this.loadHistory().slice(-10).reverse()
    };
  }

  // ---- 启停 ----

  // 建工作区 + 归一化参数；校验不过直接抛，由 start 转成失败返回。
  // 信任档不再在这里开「全局放行」，改由 L1 按 (用户, 任务) 的三档设置逐次判定。
  prepare(params = {}) {
    const userId = String(params.userId || '').trim();
    if (!userId) throw new Error('缺少 userId：编码闭环必须绑定到具体登录用户');
    const taskId = this.coding.safeTaskId(params.taskId);
    if (!taskId) throw new Error('taskId 只能包含字母、数字、下划线和连字符');
    const goal = String(params.goal || '').trim();
    if (!goal) throw new Error('缺少 goal：要说清这次要达成什么目标');
    const ws = this.coding.createWorkspace(userId, taskId);
    if (!ws.success) throw new Error(ws.error);
    // 底模可切：白名单外的通道直接拒，避免静默换模（比如传豆包会因 thinking 字段 400）
    const requestedModel = String(params.model || MODEL_DEFAULT).trim().toLowerCase();
    if (!MODELS.includes(requestedModel)) {
      throw new Error(`编码闭环只支持 ${MODELS.join(' / ')}，收到：${params.model}`);
    }
    // custom 通道：复用个人自定义API配置（编程页可直接填）。要求填了地址且已启用，
    // 否则宁可直接报错，也别悄悄回落到默认通道跑出用户没预期的结果。
    let userApiConfig = null;
    if (requestedModel === 'custom') {
      const cfg = params.userApiConfig;
      if (!cfg || !cfg.apiUrl) {
        throw new Error('已选「custom」自定义通道，但还没配置自定义API：请在编程页点「自定义API」填好地址/密钥/模型并启用');
      }
      if (cfg.enabled === false) {
        throw new Error('自定义API已配置但未启用：请在编程页「自定义API」里勾选「启用自定义API」后再跑');
      }
      userApiConfig = cfg;
    }
    return {
      userId,
      taskId,
      goal,
      passCommand: String(params.passCommand || '').trim(),
      maxIterations: Math.max(1, Math.min(parseInt(params.maxIterations, 10) || MAX_ITERATIONS_DEFAULT, MAX_ITERATIONS_CAP)),
      timeoutMs: Math.max(60000, Math.min(parseInt(params.timeoutMs, 10) || TIMEOUT_MS_DEFAULT, TIMEOUT_MS_CAP)),
      sessionId: params.sessionId || null,
      model: requestedModel, // 编码闭环底模，默认 qwen，仅影响本轮闭环
      userApiConfig        // 仅 custom 通道有值；非空则整条工具循环走该用户的自定义端点
    };
  }

  async start(params = {}) {
    let ctx;
    try {
      ctx = this.prepare(params);
    } catch (error) {
      return { success: false, error: error.message };
    }
    // per-task 锁：同一工作区不重复启动，不同工作区可并行
    if (this.activeRuns.has(ctx.taskId)) {
      return { success: false, error: `工作区 ${ctx.taskId} 已有闭环在跑，先 stop 或等它结束` };
    }

    const startedAt = Date.now();
    const deadline = startedAt + ctx.timeoutMs;
    const run = {
      id: `run_${startedAt}_${Math.random().toString(36).slice(2, 8)}`,
      userId: ctx.userId,
      taskId: ctx.taskId,
      goal: ctx.goal,
      passCommand: ctx.passCommand,
      model: ctx.model,
      maxIterations: ctx.maxIterations,
      startedAt: new Date(startedAt).toISOString(),
      status: 'running',
      iterations: [],
      lastGreen: '',
      rolledBackTo: '',
      result: '',
      error: ''
    };
    this.activeRuns.set(ctx.taskId, run);
    this.stopRequested.delete(ctx.taskId);

    // 后台跑，接口立即返回；进度通过 /status 查询
    setImmediate(() => {
      this.drive(run, ctx, deadline).catch(error => {
        console.error('[CodingLoop] 闭环异常:', error.message);
      });
    });
    return { success: true, taskId: ctx.taskId, message: '编码闭环已启动', run: this.snapshot(run) };
  }

  stop(taskId) {
    // 带 taskId 只停指定的；不带就停全部
    if (taskId) {
      if (!this.activeRuns.has(taskId)) return { success: false, message: `工作区 ${taskId} 没有在跑的闭环` };
      this.stopRequested.add(taskId);
      return { success: true, message: `已请求停止 ${taskId}，当前轮结束后回滚到最近绿点` };
    }
    if (this.activeRuns.size === 0) return { success: false, message: '当前没有在跑的编码闭环' };
    for (const id of this.activeRuns.keys()) this.stopRequested.add(id);
    return { success: true, message: '已请求停止所有闭环，当前轮结束后回滚到最近绿点' };
  }

  // ---- 主循环 ----

  async drive(run, ctx, deadline) {
    const history = [
      { role: 'system', content: this.buildSystemPrompt(ctx) },
      { role: 'user', content: this.buildKickoff(ctx) }
    ];
    // 事件统一带上归属信息（owner/taskId/runId），前端按当前用户与任务过滤后才落气泡
    const relay = (ev) => this.emitEvent({ ...ev, runId: run.id, taskId: run.taskId, owner: run.userId });
    relay({ kind: 'run_start', goal: run.goal, maxIterations: run.maxIterations, model: run.model, trust: this.coding.getTrustLevel(run.userId, run.taskId) });
    let passed = false;
    try {
      for (let i = 1; i <= ctx.maxIterations; i++) {
        if (this.stopRequested.has(run.taskId)) { run.status = 'stopped'; break; }
        if (Date.now() > deadline) { run.status = 'timeout'; run.error = '超过墙钟超时，已熔断'; break; }

        relay({ kind: 'iteration', iteration: i, maxIterations: run.maxIterations });
        const step = { iteration: i, at: new Date().toISOString(), summary: '', check: null, error: '' };
        let content = '';
        try {
          const result = await this.outputModule.callWithTools(history, {
            // 编码闭环没有主聊天的 sessionId，这里派生一个稳定的非空值：
            // setActiveContext 要求 sessionId 与 userId 同时非空，否则会把 activeContext 清空，
            // 导致审批的 origin 丢失（窜到主界面）且信任档查不到用户（放手档仍弹审批）
            sessionId: ctx.sessionId || `coding_${ctx.userId}_${ctx.taskId}`,
            userId: ctx.userId,          // 真实登录用户：让编码工具的 activeContext 拿到身份，落到各自工作区
            taskId: ctx.taskId,          // 当前任务：让 code_write/code_run 等按该任务的三档信任判定
            origin: 'coding',            // 审批来源标记：只投到编码页，不窜到主界面
            scope: 'ai',                 // AI 态：工具最全，并启用「说了没做」的编造检测
            // 只放行 code_* 专属工具：避免模型误用 write_file/run_command 等通用工具，
            // 那些工具在审批里是无条件弹窗的，会让「放手」档也弹请求
            toolFilter: (def) => String((def && def.function && def.function.name) || '').startsWith('code_'),
            includeAffectionTool: false, // 编码闭环不计好感度，摘掉旁路工具
            userApiConfig: ctx.userApiConfig || null, // custom 通道：整条循环走用户自定义API（非空时优先于 apiChannel）
            apiChannel: ctx.model === 'custom' ? undefined : ctx.model, // 按任务指定通道（默认 qwen，主会话与其它会话不受影响）
            preserveThinking: true,      // 常开 CoT：跨轮保留推理链（deepseek 通道映射为 thinking.enabled）
            temperature: 0.2,            // 编码要稳，别飘
            onEvent: relay               // 把模型的正文与每次工具调用实时推给对话流
          });
          content = String(result?.choices?.[0]?.message?.content || '').trim();
        } catch (error) {
          step.error = error.message;
        }
        step.summary = content.slice(0, 800);
        if (content) history.push({ role: 'assistant', content });

        // 第一轮方案探讨写 PLAN.md：把模型的首次分析落盘，方便回看与迭代
        if (i === 1 && content) {
          this.writePlan(ctx, content);
        }

        // 通过判据：静态诊断 + （可选的）测试命令
        const check = await this.evaluate(ctx);
        step.check = { ok: check.ok, reason: check.reason };
        run.iterations.push(step);
        relay({ kind: 'check', iteration: i, ok: check.ok, reason: check.reason });

        if (check.ok) {
          passed = true;
          run.status = 'passed';
          run.lastGreen = this.commitCheckpoint(ctx.userId, run.taskId, `pass iter ${i}`);
          run.result = content || '（这一轮通过判据，已打检查点）';
          break;
        }
        // 没过：把判据结果喂回去，逼它据实自愈，而不是继续空谈
        history.push({ role: 'user', content: this.buildRetryPrompt(check, i, ctx) });
      }
      if (!passed && run.status === 'running') {
        run.status = 'failed';
        run.error = '达到轮数上限仍未通过判据';
      }
    } catch (error) {
      run.status = 'error';
      run.error = error.message;
    } finally {
      // 自愈回滚：失败 / 超时 / 中止一律退回到最近一个绿点，绝不留半成品
      if (run.status !== 'passed' && run.lastGreen) {
        this.coding.git(ctx.userId, run.taskId, ['reset', '--hard', run.lastGreen]);
        run.rolledBackTo = run.lastGreen;
      }
      run.finishedAt = new Date().toISOString();
      this.activeRuns.delete(run.taskId);
      this.stopRequested.delete(run.taskId);
      this.appendRun(this.snapshot(run));
      // 闭环结尾落盘产物：工作总结、索引、记忆更新
      this.generateArtifacts(ctx, run);
      relay({
        kind: 'run_end',
        status: run.status,
        result: run.result,
        error: run.error,
        rolledBackTo: run.rolledBackTo,
        lastGreen: run.lastGreen,
        steps: run.iterations.map(s => ({ iteration: s.iteration, summary: s.summary, check: s.check, error: s.error }))
      });
      console.log(`[CodingLoop] 闭环结束: ${run.status}（${run.iterations.length} 轮）`);
    }
  }

  // 通过判据：先看静态诊断有没有错，再跑（若配置了）测试命令。
  // 直接调 L1 的实现方法，拿结构化结果，不经 execute（避免审批与 JSON 截断）。
  async evaluate(ctx) {
    let diag;
    try {
      diag = await this.toolRegistry.codeDiagnose({ userId: ctx.userId, taskId: ctx.taskId });
    } catch (error) {
      return { ok: false, reason: `静态诊断执行失败: ${error.message}` };
    }
    if (diag && diag.errorCount > 0) {
      return { ok: false, reason: `静态诊断有 ${diag.errorCount} 处错误：${JSON.stringify(diag.errors).slice(0, 600)}` };
    }
    if (ctx.passCommand) {
      let test;
      try {
        test = await this.toolRegistry.codeRunTests({ userId: ctx.userId, taskId: ctx.taskId, command: ctx.passCommand });
      } catch (error) {
        return { ok: false, reason: `测试命令执行失败: ${error.message}` };
      }
      if (!test || !test.success) {
        const failures = (test && test.failures) || [];
        return { ok: false, reason: `测试未通过（exitCode=${test && test.exitCode}）：${JSON.stringify(failures).slice(0, 800)}` };
      }
    }
    return { ok: true, reason: ctx.passCommand ? '静态诊断与测试均通过' : '静态诊断通过' };
  }

  commitCheckpoint(userId, taskId, message) {
    this.coding.git(userId, taskId, ['add', '-A']);
    const commit = this.coding.gitCommit(userId, taskId, message);
    if (!commit.success) return '';
    const head = this.coding.git(userId, taskId, ['rev-parse', 'HEAD']);
    return head.success ? head.output.trim() : '';
  }

  // ---- 提示词 ----

  buildSystemPrompt(ctx) {
    const workspace = `data/coding/workspaces/<你的私有目录>/${ctx.taskId}/`;
    // 注入编程记忆：AGENTS.md（跨轮持久记忆）+ 最近会话记忆
    const memory = this.loadProjectMemory(ctx);
    const memoryBlock = memory ? `\n\n【你的项目记忆（AGENTS.md）】\n${memory}` : '';
    const sessionMemory = this.loadSessionMemory(ctx);
    const sessionBlock = sessionMemory ? `\n\n【上一轮闭环的记忆】\n${sessionMemory}` : '';
    return `【编码闭环工作模式】
你现在是一个在 git 工作区里干活的编码 Agent，不是聊天助手。目标只有一个：把下面这个目标真正做出来，并让它通过判据。

工作区：${workspace}（相对本项目根目录，按登录用户隔离，只有你能访问）
你的专属编码工具（写/跑/提交是否需确认，取决于本任务当前的信任档：只读=直接拒 / 逐次确认=每次问 / 放手=免问）：
- code_list_dir：看目录树；code_read_range：按行区间读文件（别整文件读）；code_search：全仓检索定位
- code_apply_patch：按 { oldText, newText } 做精确 diff 编辑（Claude Code 强的就是这个，优先用它，别整文件覆盖）
- code_run_tests：在工作区里跑测试/构建命令；code_diagnose：静态语法诊断；code_git：status/diff/log/commit/revert
- 工作区外的路径一律访问不到，别试。

铁律：
1. 只根据工具返回的真实内容说话。没读到就别断言，没跑通就别说过，更不许编造文件内容、命令输出与测试结果。
2. 先看再改：动手前用 code_list_dir / code_read_range / code_search 摸清现状；改动一律走 code_apply_patch，oldText 要带足上下文保证唯一。
3. 改完必自检：用 code_diagnose 看语法、用 code_run_tests 跑测试，看真实输出定位问题，再改再跑，循环到过为止。
4. 每轮只说「这轮做了什么、下一步做什么」，简短，别写小作文。
5. 闭环结束后系统会自动生成 SUMMARY.md（工作总结、可能bug点、关键功能代码）和 INDEX.md（文件索引），你只需在最后一轮给出「关键文件:行号:作用」清单即可。

通过判据（每轮结束由闭环自动执行，你不需要自己判定是否通过）：
- code_diagnose 全仓无语法错误；
${ctx.passCommand ? `- 测试命令 \`${ctx.passCommand}\` 退出码为 0。` : '- 本轮未配置测试命令，以静态诊断通过为准（如需更严格判据可在启动时传 passCommand）。'}${memoryBlock}${sessionBlock}`;
  }

  buildKickoff(ctx) {
    return `【本次目标】${ctx.goal}

按编码闭环铁律开工：先摸清工作区现状，再动手改，改完自检。开始吧。`;
  }

  buildRetryPrompt(check, iteration, ctx) {
    return `【闭环判据未通过（第 ${iteration}/${ctx.maxIterations} 轮）】${check.reason}
请根据上面的真实报错/位置，用 code_apply_patch 之类工具把问题改掉，然后继续自检。不要复述，直接动手。`;
  }

  // ---- 方案探讨落盘 ----
  // 第一轮的模型输出=方案分析，写 PLAN.md 到工作区根，后续轮次追加
  writePlan(ctx, content) {
    const dir = this.coding.taskDir(ctx.userId, ctx.taskId);
    if (!dir) return;
    const file = path.join(dir, 'PLAN.md');
    const ts = new Date().toISOString();
    const block = `\n\n## [${ts}] 第 1 轮方案探讨\n\n${content}\n`;
    try {
      let prev = '';
      if (fs.existsSync(file)) prev = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, prev + block, 'utf8');
    } catch (error) {
      console.error('[CodingLoop] PLAN.md 写入失败:', error.message);
    }
  }

  // ---- 编程记忆 ----
  // 读 AGENTS.md（跨轮持久记忆）
  loadProjectMemory(ctx) {
    const dir = this.coding.taskDir(ctx.userId, ctx.taskId);
    if (!dir) return '';
    const file = path.join(dir, 'AGENTS.md');
    try {
      if (!fs.existsSync(file)) return '';
      const text = fs.readFileSync(file, 'utf8');
      return text.slice(0, 3000); // 截断，别撑爆 system prompt
    } catch (error) { return ''; }
  }

  // 读最近的 .trae/session_*.md 摘要
  loadSessionMemory(ctx) {
    const dir = this.coding.taskDir(ctx.userId, ctx.taskId);
    if (!dir) return '';
    const traeDir = path.join(dir, '.trae');
    try {
      if (!fs.existsSync(traeDir)) return '';
      const files = fs.readdirSync(traeDir)
        .filter(f => f.startsWith('session_') && f.endsWith('.md'))
        .map(f => ({ f, mtime: fs.statSync(path.join(traeDir, f)).mtimeMs }))
        .sort((a, b) => b.mtime - a.mtime);
      if (!files.length) return '';
      const text = fs.readFileSync(path.join(traeDir, files[0].f), 'utf8');
      // 只取「下轮待办」段，别整篇灌进去
      const todoMatch = text.match(/## 下轮待办[\s\S]*/);
      return todoMatch ? todoMatch[0].slice(0, 1200) : text.slice(0, 800);
    } catch (error) { return ''; }
  }

  // 更新 AGENTS.md：追加本轮进度
  updateProjectMemory(ctx, run) {
    const dir = this.coding.taskDir(ctx.userId, ctx.taskId);
    if (!dir) return;
    const file = path.join(dir, 'AGENTS.md');
    const ts = new Date().toISOString();
    const progressBlock = `\n\n## [${ts}] 闭环 ${run.id}（${run.status}）\n- 目标：${run.goal}\n- 轮数：${run.iterations.length}/${run.maxIterations}\n- 结果：${run.result || run.error || '—'}\n- 教训：${run.status === 'passed' ? '本轮已通过判据' : '本轮未通过，需继续迭代'}\n`;
    try {
      let prev = '';
      if (fs.existsSync(file)) prev = fs.readFileSync(file, 'utf8');
      // 首次创建时加标题
      const header = prev ? '' : `# AGENTS.md — 项目记忆\n\n## 项目概述\n${run.goal}\n\n## 进度记录`;
      fs.writeFileSync(file, header + prev + progressBlock, 'utf8');
    } catch (error) {
      console.error('[CodingLoop] AGENTS.md 更新失败:', error.message);
    }
  }

  // ---- 闭环结尾落盘产物 ----
  generateArtifacts(ctx, run) {
    const dir = this.coding.taskDir(ctx.userId, ctx.taskId);
    if (!dir) return;
    try {
      // SUMMARY.md
      const iterations = run.iterations.map(s =>
        `### 第 ${s.iteration} 轮\n- 摘要：${s.summary || '（空）'}\n- 判据：${s.check ? (s.check.ok ? '✓ 通过' : '✗ 未过') : '—'} ${s.check ? s.check.reason : ''}\n- 错误：${s.error || '无'}\n`
      ).join('\n');
      // bug 点：跑一次诊断拿错误/警告
      let bugSection = '（本轮未检出问题）';
      try {
        const diag = this.toolRegistry.codeDiagnose({ userId: ctx.userId, taskId: ctx.taskId });
        if (diag && diag.errors && diag.errors.length) {
          bugSection = diag.errors.slice(0, 20).map(w => `- ${w.file || w.path || '未知文件'}:${w.line || '?'} — ${w.message || w.rule || ''}`).join('\n');
        }
      } catch (e) { /* 诊断失败不影响总结 */ }

      const summary = `# 工作总结 — ${run.id}

- **目标**：${run.goal}
- **状态**：${run.status}
- **轮数**：${run.iterations.length}/${run.maxIterations}
- **开始**：${run.startedAt}
- **结束**：${run.finishedAt}
- **模型**：${run.model}
- **回滚**：${run.rolledBackTo || '无'}
- **最终结果**：${run.result || run.error || '—'}

## 各轮记录

${iterations}

## 可能的 Bug 点

${bugSection}

## 关键功能代码

（模型在最后一轮输出的「关键文件:行号:作用」清单会出现在上方各轮记录中，如需手动补充请编辑此文件）

---
*本文件由编码闭环自动生成，${new Date().toISOString()}*
`;
      fs.writeFileSync(path.join(dir, 'SUMMARY.md'), summary, 'utf8');

      // INDEX.md：文件树 + 变更清单
      let tree = null;
      try { tree = this.toolRegistry.codeListDir({ userId: ctx.userId, taskId: ctx.taskId, path: '.', depth: 5 }); } catch (e) { /* 忽略 */ }
      let treeSection = '（listTree 不可用）';
      if (tree && tree.entries) {
        treeSection = tree.entries
          .filter(e => !/(^|\/)\.git(\/|$)/.test(e.path))
          .map(e => `- ${e.type === 'dir' ? '📁' : '📄'} \`${e.path}\`${e.size != null ? ` (${e.size} B)` : ''}`)
          .join('\n');
      }
      let diffSection = '（无 git 历史或无变更）';
      try {
        const diff = this.coding.git(ctx.userId, ctx.taskId, ['diff', '--stat', 'HEAD~3']);
        if (diff.success && diff.output) diffSection = diff.output;
      } catch (e) { /* 忽略 */ }

      const index = `# 文件索引 — ${run.taskId}

## 工作区文件树

${treeSection}

## 本轮变更清单（git diff --stat）

\`\`\`
${diffSection}
\`\`\`

---
*本文件由编码闭环自动生成，${new Date().toISOString()}*
`;
      fs.writeFileSync(path.join(dir, 'INDEX.md'), index, 'utf8');

      // 更新 AGENTS.md（跨轮记忆）
      this.updateProjectMemory(ctx, run);

      // .trae/session_<runId>.md（本轮会话记忆）
      const traeDir = path.join(dir, '.trae');
      fs.mkdirSync(traeDir, { recursive: true });
      const sessionText = `# 会话记忆 — ${run.id}

- **目标**：${run.goal}
- **状态**：${run.status}
- **开始**：${run.startedAt}
- **结束**：${run.finishedAt}
- **轮数**：${run.iterations.length}

## 各轮做了什么

${run.iterations.map(s => `- 第${s.iteration}轮：${s.summary || '（空）'} [${s.check ? (s.check.ok ? '通过' : '未过') : '—'}]`).join('\n')}

## 下轮待办

${run.status === 'passed' ? '本轮已通过判据，可开启新目标。' : (run.iterations[run.iterations.length - 1]?.summary || '继续根据判据修复问题。')}

---
*${new Date().toISOString()}*
`;
      fs.writeFileSync(path.join(traeDir, `session_${run.id}.md`), sessionText, 'utf8');

      console.log(`[CodingLoop] 产物已生成: SUMMARY.md / INDEX.md / AGENTS.md / .trae/session_${run.id}.md`);
    } catch (error) {
      console.error('[CodingLoop] 产物生成失败:', error.message);
    }
  }
}

module.exports = CodingLoop;

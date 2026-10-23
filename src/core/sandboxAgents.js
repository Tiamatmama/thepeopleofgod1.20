'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

// 沙箱内的 Claude Code 执行器（多 Agent 联动）
// 与 codingLoop 的区别：codingLoop 用内置工具循环 + api.js 底模；
// 这里把「真正改代码」交给本机的 Claude Code CLI，工作目录锁在
// data/coding/workspaces/<用户>/<taskId>/，模型请求统一走本地中转站。
// 同一 taskId 互斥、不同 taskId 可并行，并发数有上限。

const AGENT_DIR = path.join('data', 'coding', 'agents');
const DEFAULT_CONCURRENCY = 2;
const MAX_PROMPT_CHARS = 20000;
const RESULT_MAX_CHARS = 4000;
const KEEP_RUNS = 50;

function defaultClaudeBin() {
  const appData = process.env.APPDATA || '';
  return path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
}

class SandboxAgents {
  constructor({
    coding,
    codingLoop = null,
    projectRoot,
    onEvent = null,
    relayBaseUrl = 'http://127.0.0.1:41888/relay',
    defaultModel = 'deepseek',
    smallModel = 'qwen',
    concurrency = DEFAULT_CONCURRENCY,
    claudeBin = ''
  } = {}) {
    this.coding = coding;
    this.codingLoop = codingLoop;
    this.projectRoot = projectRoot;
    this.onEvent = onEvent;
    this.relayBaseUrl = relayBaseUrl;
    this.defaultModel = defaultModel;
    this.smallModel = smallModel;
    this.concurrency = Math.max(1, Number(concurrency) || DEFAULT_CONCURRENCY);
    this.claudeBin = claudeBin || defaultClaudeBin();
    this.dir = path.join(projectRoot, AGENT_DIR);
    this.runs = new Map();
    fs.mkdirSync(this.dir, { recursive: true });
  }

  setEventNotifier(fn) {
    this.onEvent = fn;
  }

  emit(event) {
    if (typeof this.onEvent !== 'function') return;
    try { this.onEvent(event); } catch { /* 广播失败不影响执行 */ }
  }

  runningRuns() {
    return Array.from(this.runs.values()).filter((run) => run.status === 'running');
  }

  summarize(run) {
    return {
      runId: run.runId,
      owner: run.owner,
      taskId: run.taskId,
      title: run.title,
      model: run.model,
      status: run.status,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      exitCode: run.exitCode,
      dir: run.dir,
      logFile: run.logFile,
      result: run.result,
      error: run.error
    };
  }

  list(owner) {
    return Array.from(this.runs.values())
      .filter((run) => !owner || run.owner === owner)
      .sort((a, b) => b.startedAtMs - a.startedAtMs)
      .slice(0, KEEP_RUNS)
      .map((run) => this.summarize(run));
  }

  get(runId, owner) {
    const run = this.runs.get(String(runId || ''));
    if (!run) return { success: false, error: '找不到这次运行' };
    if (owner && run.owner !== owner) return { success: false, error: '无权查看别人的运行' };
    return { success: true, run: this.summarize(run) };
  }

  start({ userId, taskId, prompt, model = '', title = '', updateTask = true } = {}) {
    const owner = String(userId || '').trim();
    if (!owner) return { success: false, error: '缺少用户身份' };
    const text = String(prompt || '').trim();
    if (!text) return { success: false, error: 'prompt 不能为空' };
    if (text.length > MAX_PROMPT_CHARS) {
      return { success: false, error: `prompt 过长（上限 ${MAX_PROMPT_CHARS} 字符）` };
    }
    if (!fs.existsSync(this.claudeBin)) {
      return { success: false, error: `找不到 Claude Code：${this.claudeBin}` };
    }

    // 工作区由 CodingCenter 统一创建/复用，路径与编码闭环完全一致
    const workspace = this.coding.createWorkspace(owner, taskId);
    if (!workspace.success) return workspace;

    // 反向互斥：同一工作区已有编码闭环在跑时，不让 Claude Code 再进去改同一批文件
    if (this.codingLoop && typeof this.codingLoop.latestRun === 'function') {
      const loopRun = this.codingLoop.latestRun(workspace.taskId);
      if (loopRun && String(loopRun.status || '') === 'running') {
        return { success: false, code: 'conflict', error: `工作区 ${workspace.taskId} 已有编码闭环在跑（${loopRun.id}）` };
      }
    }

    const key = `${owner}:${workspace.taskId}`;
    const busy = this.runningRuns().find((run) => run.key === key);
    if (busy) {
      return { success: false, code: 'conflict', error: `工作区 ${workspace.taskId} 已有 Claude Code 在跑（${busy.runId}）` };
    }
    if (this.runningRuns().length >= this.concurrency) {
      return { success: false, code: 'busy', error: `并发已满（${this.concurrency} 个），等一个跑完再启动` };
    }

    const runId = `cc_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const logDir = path.join(this.dir, this.coding.userKey(owner), workspace.taskId);
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, `${runId}.log`);

    const modelId = String(model || this.defaultModel).trim() || this.defaultModel;
    const args = [
      '-p', text,
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', 'acceptEdits',
      '--model', modelId
    ];
    const env = {
      ...process.env,
      ANTHROPIC_BASE_URL: this.relayBaseUrl,
      ANTHROPIC_AUTH_TOKEN: 'local-relay',
      ANTHROPIC_MODEL: modelId,
      ANTHROPIC_SMALL_FAST_MODEL: this.smallModel,
      CLAUDE_CODE_DISABLE_UNKNOWN_MODEL_WINDOW_ENFORCEMENT: '1'
    };

    const run = {
      runId,
      key,
      owner,
      taskId: workspace.taskId,
      title: String(title || '').slice(0, 120),
      model: modelId,
      status: 'running',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      endedAt: '',
      exitCode: null,
      dir: workspace.dir,
      logFile,
      result: '',
      error: '',
      stopRequested: false,
      updateTask: updateTask !== false,
      child: null,
      lastText: ''
    };
    this.runs.set(runId, run);
    this.prune();

    let child;
    try {
      child = spawn(this.claudeBin, args, {
        cwd: workspace.dir,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      run.status = 'failed';
      run.error = `启动 Claude Code 失败: ${error.message}`;
      run.endedAt = new Date().toISOString();
      this.emit({ kind: 'agent_end', ...this.summarize(run) });
      return { success: false, error: run.error };
    }
    run.child = child;
    // 抢先占住任务板：置 doing 后工人池不会再把它当 todo 领走
    this.claimTask(run);

    const log = fs.createWriteStream(logFile, { flags: 'a' });
    log.write(`# ${run.startedAt} task=${run.taskId} model=${modelId} cwd=${workspace.dir}\n`);

    let buffer = '';
    child.stdout.on('data', (chunk) => {
      const raw = chunk.toString('utf8');
      log.write(raw);
      buffer += raw;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) this.handleLine(run, line);
        index = buffer.indexOf('\n');
      }
    });
    child.stderr.on('data', (chunk) => {
      log.write(chunk.toString('utf8'));
    });
    child.on('error', (error) => {
      run.error = String(error && error.message || error);
    });
    child.on('close', (code) => {
      if (buffer.trim()) this.handleLine(run, buffer.trim());
      run.exitCode = code;
      run.endedAt = new Date().toISOString();
      if (run.stopRequested) run.status = 'stopped';
      else run.status = (code === 0 && !run.error) ? 'done' : 'failed';
      if (!run.result) run.result = run.lastText;
      run.result = String(run.result || '').slice(0, RESULT_MAX_CHARS);
      log.write(`\n# exit=${code} status=${run.status}\n`);
      log.end();
      run.child = null;
      if (run.updateTask) this.writeBackTask(run);
      this.emit({ kind: 'agent_end', ...this.summarize(run) });
    });

    this.emit({ kind: 'agent_start', ...this.summarize(run) });
    return { success: true, run: this.summarize(run) };
  }

  // 解析 Claude Code 的 stream-json 行：只取正文与最终结果，其余原样留在日志里
  handleLine(run, line) {
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (!event || typeof event !== 'object') return;
    if (event.type === 'assistant' && event.message && Array.isArray(event.message.content)) {
      const text = event.message.content
        .filter((block) => block && block.type === 'text')
        .map((block) => block.text)
        .join('');
      if (text) {
        run.lastText = text;
        this.emit({ kind: 'agent_output', ...this.summarize(run), text: text.slice(0, 2000) });
      }
    } else if (event.type === 'result') {
      if (typeof event.result === 'string' && event.result) run.result = event.result;
      if (typeof event.error === 'string' && event.error) run.error = event.error;
    }
  }

  claimTask(run) {
    if (!run.updateTask) return;
    try {
      this.coding.updateTask(run.taskId, {
        status: 'doing',
        result: `[Claude Code 已接管] ${run.runId} · model=${run.model}`
      });
    } catch { /* 任务板里没有这张卡就跳过 */ }
  }

  writeBackTask(run) {
    const summary = run.result
      ? `[Claude Code ${run.status}] ${run.result}`
      : `[Claude Code ${run.status}] 日志：${run.logFile}`;
    try {
      this.coding.updateTask(run.taskId, {
        status: run.status === 'done' ? 'done' : 'todo',
        result: summary.slice(0, RESULT_MAX_CHARS)
      });
    } catch { /* 任务板里没有这张卡就跳过 */ }
  }

  stop(runId) {
    const run = this.runs.get(String(runId || ''));
    if (!run) return { success: false, error: '找不到这次运行' };
    if (run.status !== 'running' || !run.child) return { success: false, error: '这次运行已经结束' };
    run.stopRequested = true;
    const pid = run.child.pid;
    try {
      if (process.platform === 'win32' && pid) {
        spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
      } else {
        run.child.kill('SIGTERM');
      }
    } catch (error) {
      return { success: false, error: `停止失败: ${error.message}` };
    }
    return { success: true, run: this.summarize(run) };
  }

  prune() {
    const finished = Array.from(this.runs.values())
      .filter((run) => run.status !== 'running')
      .sort((a, b) => b.startedAtMs - a.startedAtMs);
    finished.slice(KEEP_RUNS).forEach((run) => this.runs.delete(run.runId));
  }
}

module.exports = { SandboxAgents };

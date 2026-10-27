const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { exec, spawn } = require('child_process');

// 会造成不可逆系统损伤的命令：在进沙箱前直接拦下（沙箱账户也挡不住关机/格式化）
const DANGEROUS_PATTERNS = [
  { re: /\b(shutdown|logoff)\b/i, label: '关机 / 注销' },
  { re: /\b(Restart-Computer|Stop-Computer)\b/i, label: '重启 / 关机' },
  { re: /\bformat(\.com)?\s+[a-z]:/i, label: '格式化磁盘' },
  { re: /\bdiskpart\b/i, label: 'diskpart 分区操作' },
  { re: /\bbcdedit\b/i, label: '修改启动配置' },
  { re: /\bvssadmin\s+delete\b/i, label: '删除卷影副本' },
  { re: /\bwbadmin\s+delete\b/i, label: '删除系统备份' },
  { re: /\bnet\s+user\s+\S+[\s\S]*\/add\b/i, label: '新增系统账户' },
  { re: /\bnet\s+localgroup\b[\s\S]*\/add\b/i, label: '修改用户组' },
  { re: /\bsc(\.exe)?\s+delete\b/i, label: '删除系统服务' },
  { re: /\breg(\.exe)?\s+delete\s+["']?hklm/i, label: '删除系统注册表' },
  { re: /\bcipher(\.exe)?\s+\/w/i, label: '擦除磁盘空闲空间' },
  { re: /\bwmic\b[\s\S]*\bdelete\b/i, label: 'wmic 删除操作' },
  { re: /\bschtasks\b[\s\S]*\/delete\b/i, label: '删除计划任务' },
  { re: /\bRemove-Item\b[^\r\n]*-Recurse[^\r\n]*[A-Za-z]:\\(Windows|Program Files)/i, label: '递归删除系统目录' },
  { re: /\bdel\b[^\r\n]*\/[fsq][^\r\n]*[A-Za-z]:\\Windows/i, label: '删除系统目录' },
  { re: /\b(rd|rmdir)\s+\/s[^\r\n]*\s[a-z]:\\?\s*$/i, label: '删除盘符根目录' }
];

// 写类命令：同工作区串行，避免两个进程同时改同一批文件把项目写坏
const WRITE_PATTERNS = [
  /\b(del|erase|rmdir|rd|move|copy|xcopy|robocopy|mkdir|md|ren|rename|attrib|icacls|takeown)\b/i,
  /\bgit\s+(checkout|restore|reset|clean|apply|merge|rebase|commit|pull|clone|stash|am|cherry-pick)\b/i,
  /\b(npm|pnpm|yarn)\s+(i|install|ci|add|remove|uninstall|update|upgrade|publish|link)\b/i,
  /\bpip3?\s+(install|uninstall)\b/i,
  /\b(uv|poetry|conda)\s+(add|install|remove|sync)\b/i,
  /\b(node|python|python3|py)\s+\S+\.(js|mjs|cjs|py)\b/i,
  /\b(rm|mv|cp|touch|chmod|sed\s+-i)\b/i,
  /[>|]{1,2}\s*[^&|]/
];

class SandboxExec {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || path.join(__dirname, '..', '..');
    this.scriptPath = path.join(this.projectRoot, 'scripts', 'sandbox-run.ps1');
    this.tmpDir = path.join(this.projectRoot, 'data', 'sandbox-tmp');
    this.lockTails = new Map();
    this.available = process.platform === 'win32' && fs.existsSync(this.scriptPath);
  }

  getConfig() {
    const env = process.env;
    const num = (name, fallback) => {
      const value = parseInt(env[name], 10);
      return Number.isFinite(value) ? value : fallback;
    };
    const credentialFile = env.SANDBOX_CREDENTIAL_FILE
      ? path.resolve(this.projectRoot, env.SANDBOX_CREDENTIAL_FILE)
      : path.join(this.projectRoot, 'data', 'sandbox-credential.json');
    // 账户模式需要先跑 scripts/sandbox-setup.ps1；凭据缺失时自动退回本机账户（仍有 Job Object 限制）
    let mode = String(env.SANDBOX_MODE || 'account').toLowerCase();
    if (mode === 'account' && !fs.existsSync(credentialFile)) mode = 'local';
    return {
      enabled: env.SANDBOX_ENABLED !== 'false',
      mode,
      user: env.SANDBOX_USER || 'pog_sandbox',
      credentialFile,
      idleMs: Math.max(30000, num('SANDBOX_IDLE_MS', 600000)),
      maxRuntimeMs: Math.max(0, num('SANDBOX_MAX_RUNTIME_MS', 0)),
      maxMemoryMB: Math.max(256, num('SANDBOX_MAX_MEMORY_MB', 4096)),
      maxProcesses: Math.max(1, num('SANDBOX_MAX_PROCESSES', 64)),
      cpuLimitMs: Math.max(0, num('SANDBOX_CPU_LIMIT_MS', 0)),
      serializeWrites: env.SANDBOX_SERIALIZE_WRITES !== 'false',
      maxOutputChars: Math.max(200, num('SANDBOX_MAX_OUTPUT_CHARS', 4000)),
      maxCaptureBytes: Math.max(64 * 1024, num('SANDBOX_MAX_CAPTURE_BYTES', 8 * 1024 * 1024))
    };
  }

  describe() {
    const config = this.getConfig();
    return {
      enabled: config.enabled && this.available,
      available: this.available,
      mode: config.mode,
      credentialFile: config.credentialFile,
      idleMs: config.idleMs,
      maxRuntimeMs: config.maxRuntimeMs,
      maxMemoryMB: config.maxMemoryMB,
      maxProcesses: config.maxProcesses,
      cpuLimitMs: config.cpuLimitMs,
      serializeWrites: config.serializeWrites
    };
  }

  // 只允许项目根目录内执行：低权限账户对项目目录有写权限，对系统目录没有
  resolveCwd(raw) {
    const base = raw ? path.resolve(this.projectRoot, String(raw)) : this.projectRoot;
    let real = null;
    try {
      real = fs.realpathSync(base);
    } catch (error) {
      return null;
    }
    let root = this.projectRoot;
    try {
      root = fs.realpathSync(root);
    } catch (error) {
      root = path.resolve(root);
    }
    const normalized = real.toLowerCase();
    const rootLower = root.toLowerCase();
    const inside = normalized === rootLower || normalized.startsWith(rootLower + path.sep);
    return inside ? real : null;
  }

  withLock(key, fn) {
    const previous = this.lockTails.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);
    const tail = run.then(() => {}, () => {});
    this.lockTails.set(key, tail);
    tail.then(() => {
      if (this.lockTails.get(key) === tail) this.lockTails.delete(key);
    });
    return run;
  }

  /**
   * 统一执行入口，返回结构与 ToolRegistry.runCommand 一致。
   * options: { cwd, full, write, lockKey, timeoutMs }
   * 两道闸：IdleMs 判「没活动」（默认 10 分钟），timeoutMs 判「跑太久」（与 SANDBOX_MAX_RUNTIME_MS 取小）
   */
  async run(command, options = {}) {
    if (!command) return { success: false, error: '缺少 command 参数' };
    const text = String(command);
    const config = this.getConfig();
    const workDir = this.resolveCwd(options.cwd);
    if (!workDir) {
      return {
        success: false,
        command: text,
        cwd: String(options.cwd || ''),
        exitCode: null,
        stdout: '',
        stderr: '',
        error: `工作目录不可用（只允许项目内路径）: ${options.cwd || this.projectRoot}`
      };
    }
    if (!config.enabled || !this.available) {
      return this.execOnHost(text, workDir, options, config);
    }
    const danger = this.dangerousReason(text);
    if (danger) {
      return {
        success: false,
        command: text,
        cwd: workDir,
        exitCode: null,
        stdout: '',
        stderr: '',
        error: `已拦截：该命令涉及${danger}，不允许在沙箱中执行`
      };
    }
    const write = !!(options.write || this.looksLikeWrite(text));
    const key = write && config.serializeWrites
      ? (options.lockKey || path.resolve(workDir).toLowerCase())
      : null;
    const execute = () => this.execOnce(text, workDir, config, options);
    try {
      return key ? await this.withLock(key, execute) : await execute();
    } catch (error) {
      return this.failure(text, workDir, `沙箱执行异常: ${error.message}`);
    }
  }

  dangerousReason(command) {
    for (const item of DANGEROUS_PATTERNS) {
      if (item.re.test(command)) return item.label;
    }
    return null;
  }

  looksLikeWrite(command) {
    return WRITE_PATTERNS.some(re => re.test(command));
  }

  // 沙箱不可用（非 Windows / 脚本缺失 / 显式关闭）时退回原有 exec，行为与改造前一致
  execOnHost(command, workDir, options, config) {
    const timeout = Math.max(1000, Math.min(1800000, parseInt(options.timeoutMs, 10) || 30000));
    return new Promise((resolve) => {
      exec(command, { cwd: workDir, timeout, maxBuffer: 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        resolve({
          success: !error,
          command,
          cwd: workDir,
          exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
          stdout: (stdout || '').slice(0, config.maxOutputChars),
          stderr: (stderr || '').slice(0, config.maxOutputChars),
          ...(options.full ? { rawStdout: stdout || '', rawStderr: stderr || '' } : {}),
          error: error ? error.message : undefined,
          sandbox: { mode: 'host', durationMs: 0, reason: this.available ? 'disabled' : 'unavailable' }
        });
      });
    });
  }

  // 命令落成 .cmd，避免 cmd.exe 的多层引号转义问题。
  // PATH 不在这里注入：sandbox-run.ps1 会合并注册表里的机器级/用户级 PATH，
  // 这里再 set 一次会把父进程继承来的旧 PATH 覆盖回去（服务在装 node 之前启动时就会漏掉）
  buildBatch(command) {
    const lines = [
      '@echo off',
      'chcp 65001 >nul',
      'set "PYTHONIOENCODING=utf-8"',
      'set "PYTHONUTF8=1"',
      String(command),
      'exit /b %ERRORLEVEL%'
    ];
    return lines.join('\r\n') + '\r\n';
  }

  // 调用方的 timeoutMs 是「这次最多跑多久」，SANDBOX_MAX_RUNTIME_MS 是「最长能跑多久」，
  // 两者都为正时取小值；只要有一个为正就封顶，都为 0 才表示不限
  effectiveMaxRuntimeMs(config, timeoutMs) {
    const requested = Math.max(0, parseInt(timeoutMs, 10) || 0);
    const global = Math.max(0, config.maxRuntimeMs || 0);
    if (requested > 0 && global > 0) return Math.min(requested, global);
    return requested || global;
  }

  execOnce(command, workDir, config, options) {
    const token = `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    try {
      fs.mkdirSync(this.tmpDir, { recursive: true });
    } catch (error) {
      return Promise.resolve(this.failure(command, workDir, `无法创建沙箱临时目录: ${error.message}`));
    }
    const batPath = path.join(this.tmpDir, `${token}.cmd`);
    const outPath = path.join(this.tmpDir, `${token}.out`);
    const errPath = path.join(this.tmpDir, `${token}.err`);
    const resultPath = path.join(this.tmpDir, `${token}.json`);
    try {
      fs.writeFileSync(batPath, this.buildBatch(command), { encoding: 'utf8' });
    } catch (error) {
      return Promise.resolve(this.failure(command, workDir, `无法写入沙箱批处理: ${error.message}`));
    }

    const args = [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', this.scriptPath,
      '-BatPath', batPath,
      '-Cwd', workDir,
      '-OutPath', outPath,
      '-ErrPath', errPath,
      '-ResultPath', resultPath,
      '-WorkBase', this.tmpDir,
      '-IdleMs', String(config.idleMs),
      '-MaxRuntimeMs', String(this.effectiveMaxRuntimeMs(config, options.timeoutMs)),
      '-MaxMemoryMB', String(config.maxMemoryMB),
      '-MaxProcesses', String(config.maxProcesses),
      '-CpuLimitMs', String(config.cpuLimitMs),
      '-ParentPid', String(process.pid)
    ];
    if (config.mode === 'account') {
      args.push('-RunAsUser', config.user, '-CredentialFile', config.credentialFile);
    }

    const startedAt = Date.now();
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn('powershell.exe', args, { windowsHide: true, stdio: 'ignore' });
      } catch (error) {
        this.cleanup([batPath, outPath, errPath, resultPath]);
        resolve(this.failure(command, workDir, `无法启动沙箱监督进程: ${error.message}`));
        return;
      }

      let settled = false;
      const finish = (meta) => {
        if (settled) return;
        settled = true;
        const durationMs = Date.now() - startedAt;
        const stdout = this.readCapped(outPath, config.maxCaptureBytes);
        const stderr = this.readCapped(errPath, config.maxCaptureBytes);
        const exitCode = Number.isInteger(meta.exitCode) ? meta.exitCode : null;
        const ok = exitCode === 0 && !meta.error;
        resolve({
          success: ok,
          command,
          cwd: workDir,
          exitCode,
          stdout: stdout.slice(0, config.maxOutputChars),
          stderr: stderr.slice(0, config.maxOutputChars),
          ...(options.full ? { rawStdout: stdout, rawStderr: stderr } : {}),
          error: ok ? undefined : (meta.error || this.reasonText(meta.reason, config)),
          sandbox: { mode: meta.accountMode || config.mode, durationMs, reason: meta.reason || 'unknown' }
        });
        this.cleanup([batPath, outPath, errPath, resultPath]);
      };

      child.on('error', (error) => finish({ exitCode: null, error: `沙箱监督进程启动失败: ${error.message}`, reason: 'spawn_failed' }));
      child.on('close', (code) => {
        const meta = this.readResult(resultPath);
        if (!meta) {
          finish({
            exitCode: code === 0 ? null : code,
            error: `沙箱监督进程异常退出（code=${code}），未产生结果文件`,
            reason: 'supervisor_crashed'
          });
          return;
        }
        if (meta.startError) {
          finish({
            exitCode: null,
            error: `沙箱内进程启动失败: ${meta.startError}`,
            reason: 'start_failed',
            accountMode: meta.accountMode
          });
          return;
        }
        finish(meta);
      });
    });
  }

  readResult(resultPath) {
    try {
      const raw = fs.readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '');
      return JSON.parse(raw);
    } catch (error) {
      return null;
    }
  }

  readCapped(filePath, maxBytes) {
    try {
      const stat = fs.statSync(filePath);
      if (stat.size <= maxBytes) return fs.readFileSync(filePath, 'utf8');
      const fd = fs.openSync(filePath, 'r');
      const start = stat.size - maxBytes;
      const buffer = Buffer.alloc(maxBytes);
      fs.readSync(fd, buffer, 0, maxBytes, start);
      fs.closeSync(fd);
      return `[输出过长，仅保留末尾 ${maxBytes} 字节]\n${buffer.toString('utf8')}`.replace(/\uFFFD/g, '');
    } catch (error) {
      return '';
    }
  }

  cleanup(files) {
    for (const file of files) {
      try {
        fs.unlinkSync(file);
      } catch (error) {
        // 清理失败不影响结果
      }
    }
  }

  failure(command, workDir, message) {
    return {
      success: false,
      command,
      cwd: workDir,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: message,
      sandbox: { mode: 'error', durationMs: 0, reason: 'internal_error' }
    };
  }

  reasonText(reason, config) {
    if (reason === 'idle_timeout') {
      return `任务已连续 ${Math.round(config.idleMs / 60000)} 分钟没有任何输出/CPU 活动，判定为卡死并终止`;
    }
    if (reason === 'max_runtime') return '任务超过配置的最大运行时长，已终止';
    if (reason === 'cpu_limit') return '任务 CPU 时间超过配置上限，已终止';
    if (reason === 'parent_exit') return '上层进程已退出，任务被一并终止';
    if (reason === 'memory_limit') return '任务占用内存超过配置上限，已终止';
    if (reason === 'process_limit') return '任务创建的子进程数超过配置上限，已终止';
    return '命令执行失败';
  }
}

module.exports = SandboxExec;
module.exports.DANGEROUS_PATTERNS = DANGEROUS_PATTERNS;

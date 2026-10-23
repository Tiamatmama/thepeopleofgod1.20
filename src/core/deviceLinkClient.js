const fs = require('fs');
const path = require('path');
const { fork } = require('child_process');
const { defaultTablePath, loadActionNames, statKey } = require('../../device-link/src/actionTable');

// 主服务只跟这个子进程说话，serialport 永远不进主进程。
// 子进程的代价是「多一层进程边界」，所以这里把边界上的坑都收口：超时、重启、日志回传、退出回收。
const DAEMON_PATH = path.join(__dirname, '..', '..', 'device-link', 'daemon.js');
const REQUEST_TIMEOUT_MS = 10000;
const RESTART_MIN_MS = 500;
const RESTART_MAX_MS = 10000;
const STOP_GRACE_MS = 1000;

class DeviceLinkClient {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || path.join(__dirname, '..', '..');
    this.tablePath = options.tablePath || defaultTablePath(this.projectRoot);
    this.requestTimeoutMs = parseInt(options.requestTimeoutMs, 10) || REQUEST_TIMEOUT_MS;

    this.enabled = false;
    this.stopping = false;
    this.ready = false;
    this.child = null;
    this.onInput = null;

    this.pending = new Map();
    this.nextId = 1;
    this.restartTimer = null;
    this.restartDelay = RESTART_MIN_MS;
    this.lastExitNote = '';

    // 动作名按文件 mtime+size 缓存：主进程自己读文件，不等子进程推，避免「空缓存把工具弄没」
    this.namesCache = null;
  }

  // 一键开关：DEVICE_ENABLED=false 时服务器压根不调这里，
  // 不 fork、不加载串口，robot_action 也因为 listActionNames() 返回空而从工具列表里消失。
  start(handlers = {}) {
    if (handlers.onInput) this.onInput = handlers.onInput;
    if (this.child) return this;
    if (!fs.existsSync(DAEMON_PATH)) {
      console.error(`[设备链路] 找不到子进程入口，设备功能不可用: ${DAEMON_PATH}`);
      return this;
    }
    this.enabled = true;
    this.stopping = false;
    this.spawn();
    return this;
  }

  spawn() {
    this.restartTimer = null;
    let child;
    try {
      child = fork(DAEMON_PATH, [], {
        cwd: this.projectRoot,
        env: Object.assign({}, process.env, {
          POG_PROJECT_ROOT: this.projectRoot,
          // 动作表路径以主进程为准，两边读的必须是同一个文件
          POG_ACTION_TABLE: this.tablePath
        }),
        silent: true
      });
    } catch (error) {
      console.error('[设备链路] 子进程启动失败:', error.message);
      this.scheduleRestart();
      return;
    }
    this.child = child;
    this.ready = false;
    this.forwardOutput(child.stdout);
    this.forwardOutput(child.stderr);

    child.on('message', msg => this.handleMessage(msg));
    child.on('error', error => console.error('[设备链路] 子进程通信错误:', error.message));
    child.on('exit', (code, signal) => this.handleExit(child, code, signal));
  }

  // 子进程的日志本来带 [设备串口] 前缀，逐行原样转出来，配了 silent 也不会丢
  forwardOutput(stream) {
    if (!stream) return;
    let buffer = '';
    stream.setEncoding('utf8');
    stream.on('data', chunk => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        if (line) console.log(line);
        index = buffer.indexOf('\n');
      }
      // 没换行的超长输出（比如堆栈）别无限攒着
      if (buffer.length > 8192) {
        console.log(buffer);
        buffer = '';
      }
    });
    stream.on('end', () => {
      if (buffer) console.log(buffer);
      buffer = '';
    });
  }

  handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    if (msg.event === 'ready') {
      this.ready = true;
      this.restartDelay = RESTART_MIN_MS;
      this.lastExitNote = '';
      if (msg.serial) {
        console.log(`[设备链路] 子进程就绪 (pid=${msg.pid || '?'})，串口链路已接管`);
      } else {
        console.warn('[设备链路] 子进程就绪，但串口链路没起来（检查 device-link 的依赖安装）');
      }
      return;
    }

    if (msg.event === 'input') {
      this.handleInput(msg);
      return;
    }

    const item = this.pending.get(msg.id);
    if (!item) return;
    this.pending.delete(msg.id);
    clearTimeout(item.timer);
    if (msg.ok) {
      item.resolve(msg.data);
    } else {
      item.reject(new Error(msg.error || '设备链路返回失败'));
    }
  }

  handleExit(child, code, signal) {
    if (this.child !== child) return;
    this.child = null;
    this.ready = false;
    this.failAll('设备链路进程已退出');
    if (this.stopping) return;
    const note = signal ? `信号 ${signal}` : `退出码 ${code}`;
    if (note !== this.lastExitNote) {
      console.warn(`[设备链路] 子进程退出（${note}），自动重启中`);
      this.lastExitNote = note;
    }
    this.scheduleRestart();
  }

  // 500ms 起翻倍，封顶 10s；收到 ready 后归零，避免坏掉时把机器刷满
  scheduleRestart() {
    if (this.stopping || !this.enabled || this.restartTimer) return;
    const delay = this.restartDelay;
    this.restartDelay = Math.min(this.restartDelay * 2, RESTART_MAX_MS);
    this.restartTimer = setTimeout(() => this.spawn(), delay);
    this.restartTimer.unref();
  }

  request(payload) {
    return new Promise((resolve, reject) => {
      const child = this.child;
      if (!child || !child.connected) {
        reject(new Error(this.enabled ? '设备链路子进程没在运行' : '设备功能已关闭（DEVICE_ENABLED=false）'));
        return;
      }
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${this.requestTimeoutMs}ms 没有响应`));
      }, this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        child.send(Object.assign({ id }, payload), error => {
          if (!error) return;
          const item = this.pending.get(id);
          if (!item) return;
          this.pending.delete(id);
          clearTimeout(item.timer);
          item.reject(error);
        });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  failAll(reason) {
    for (const [id, item] of this.pending) {
      this.pending.delete(id);
      clearTimeout(item.timer);
      item.reject(new Error(reason));
    }
  }

  // 同步：applyDeviceActionDefs 是同步构建工具表的，这里不能是异步
  listActionNames() {
    if (!this.enabled) return [];
    const key = statKey(this.tablePath);
    if (!key) {
      this.namesCache = null;
      return [];
    }
    if (this.namesCache && this.namesCache.key === key) return this.namesCache.names.slice();
    const names = loadActionNames(this.tablePath);
    this.namesCache = { key, names };
    return names.slice();
  }

  async enqueue(action, meta = {}) {
    try {
      const data = await this.request({
        cmd: 'enqueue',
        action,
        meta: { source: (meta && meta.source) || 'tool' }
      });
      if (!data || typeof data !== 'object') {
        return { success: false, error: '设备链路没有返回执行结果' };
      }
      return data;
    } catch (error) {
      return { success: false, error: `设备链路不可用：${error.message}` };
    }
  }

  async status() {
    try {
      return await this.request({ cmd: 'status' });
    } catch (error) {
      return { success: false, error: `设备链路不可用：${error.message}` };
    }
  }

  // 设备上行文本走网页端同一条对话链路，处理完再把回复交给子进程
  async handleInput(msg) {
    if (typeof this.onInput !== 'function') {
      this.replyInput(msg.reqId, { error: '服务端未接上对话链路' });
      return;
    }
    try {
      const output = await this.onInput(msg.text, {
        sessionId: msg.sessionId,
        userId: msg.userId,
        source: 'device'
      });
      this.replyInput(msg.reqId, {
        text: (output && output.data) || '',
        emotion: (output && output.emotion) || null
      });
    } catch (error) {
      console.error('[设备链路] 上行文本处理失败:', error.message);
      this.replyInput(msg.reqId, { error: '对话处理失败' });
    }
  }

  replyInput(reqId, payload) {
    this.request(Object.assign({ cmd: 'reply', reqId }, payload)).catch(error => {
      console.warn('[设备链路] 回复设备失败:', error.message);
    });
  }

  // 先礼后兵：让子进程自己关串口，1s 没退再 kill。子进程侧还有 disconnect 自杀兜底
  stop() {
    this.stopping = true;
    this.enabled = false;
    this.namesCache = null;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.ready = false;
    this.failAll('设备链路已停止');
    if (!child) return;
    try {
      child.send({ id: 0, cmd: 'stop' });
    } catch {
      // 通道可能已经断了，直接走 kill
    }
    const force = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // 已经退出就算了
      }
    }, STOP_GRACE_MS);
    force.unref();
    child.once('exit', () => clearTimeout(force));
  }
}

module.exports = { DeviceLinkClient, DAEMON_PATH };

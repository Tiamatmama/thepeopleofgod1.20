const path = require('path');
const { StringDecoder } = require('string_decoder');
const { defaultTablePath, loadActions, statKey } = require('./actionTable');

// 原生模块，加载失败也不能把主服务带崩：设备功能单独降级
let SerialPort = null;
try {
  ({ SerialPort } = require('serialport'));
} catch (error) {
  console.error('[设备串口] serialport 加载失败，设备功能不可用:', error.message);
}

// ESP32-S3 原生 USB 的 VID；另外兼容 CH340 / CP210x / FTDI 这类 USB 转串口板
const ESPRESSIF_VID = '303A';
const USB_SERIAL_VIDS = new Set(['303A', '1A86', '10C4', '0403', '2341']);
const BLUETOOTH_RE = /BTHENUM|蓝牙|Bluetooth/i;

/**
 * ESP32-S3 串口链路（USB-VCOM）。
 *
 * 一根 USB 线插在电脑上，设备就是一个 COM 口。相比局域网 HTTP：
 * 不用配 IP、不用开端口、不用 token，也不受防火墙影响。
 *
 * 协议是行分隔 JSON（每条一行，UTF-8），两端都不需要懂对方的二进制格式：
 *   上位机 → 设备：{t:'ready'} {t:'ping'} {t:'action', id, action, bus, payload, durationMs}
 *   设备 → 上位机：{t:'hello'} {t:'pong'} {t:'ack', id, ok} {t:'input', text} {t:'error', error}
 *
 * 动作的 payload 原样透传，网关不解释协议——串口帧、PWM 序列、红外码都行，
 * 由固件决定从哪个通道（bus）发出去。
 */
class DeviceSerial {
  constructor(options = {}) {
    this.projectRoot = options.projectRoot || path.join(__dirname, '..', '..');
    this.portPath = String(options.portPath != null
      ? options.portPath
      : (process.env.DEVICE_SERIAL_PORT || '')).trim();
    this.baudRate = parseInt(options.baudRate || process.env.DEVICE_SERIAL_BAUD, 10) || 115200;
    // 设备多久没 hello/pong 算失联
    this.onlineWindowMs = parseInt(options.onlineWindowMs, 10) || 15000;
    // 刚打开串口、还没来得及收到心跳时的宽限期
    this.graceMs = parseInt(options.graceMs, 10) || 8000;
    this.ackTimeoutMs = parseInt(options.ackTimeoutMs || process.env.DEVICE_SERIAL_ACK_TIMEOUT_MS, 10) || 30000;
    this.retryMs = parseInt(options.retryMs || process.env.DEVICE_SERIAL_RETRY_MS, 10) || 3000;
    this.heartbeatMs = parseInt(options.heartbeatMs, 10) || 2000;
    // 设备上行 text 没带会话信息时用这两个默认值，免得固件里存一串 id
    this.defaultSessionId = String(options.sessionId != null
      ? options.sessionId
      : (process.env.DEVICE_SESSION_ID || '')).trim();
    this.defaultUserId = String(options.userId != null
      ? options.userId
      : (process.env.DEVICE_USER_ID || '')).trim();
    this.tablePath = options.tablePath || defaultTablePath(this.projectRoot);

    // 解析规则在 actionTable 里，主进程按文件 mtime 读同一份，两边不会不一致
    this.actions = loadActions(this.tablePath);
    this.tableKey = statKey(this.tablePath);
    this.port = null;
    this.portPathInUse = '';
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.lastSeen = 0;
    this.openedAt = 0;
    this.deviceInfo = null;
    this.nextId = 1;
    this.pendingAck = new Map();
    this.onInput = null;
    this.retryTimer = null;
    this.heartbeatTimer = null;
    this.stopping = false;
    this.connecting = false;
    this.warnedSilent = false;
    // 重连是每几秒一次的轮询，同一句错只打一次，免得日志被刷满
    this.notFoundLogged = false;
    this.lastOpenError = '';
  }

  // 动作表：{ actions: { sit: { bus, payload, durationMs, note } } }
  // payload 原样下发，网关不解释协议——串口帧、PWM 序列、BLE 指令都走同一个字段。
  // 文件不存在时 actionTable 会自动补一份模板。
  reloadActions() {
    this.actions = loadActions(this.tablePath);
    this.tableKey = statKey(this.tablePath);
    return this.actions.size;
  }

  // 动作表是用户手改的文件：下发前看一眼版本号，改了立刻生效，不用重启子进程
  refreshActions() {
    const key = statKey(this.tablePath);
    if (key && key !== this.tableKey) {
      console.log(`[设备串口] 动作表已更新: ${this.reloadActions()} 个动作`);
    }
  }

  listActionNames() {
    return Array.from(this.actions.keys());
  }

  isOpen() {
    return !!(this.port && this.port.isOpen);
  }

  // 串口打开只说明线插上了；设备还得回 hello/pong 才算真的在跑固件
  isOnline() {
    if (!this.isOpen()) return false;
    if (this.lastSeen && (Date.now() - this.lastSeen) < this.onlineWindowMs) return true;
    return this.openedAt > 0 && (Date.now() - this.openedAt) < this.graceMs;
  }

  touch(info) {
    this.lastSeen = Date.now();
    if (this.warnedSilent) {
      this.warnedSilent = false;
      console.log('[设备串口] 设备心跳恢复');
    }
    if (info) this.deviceInfo = info;
  }

  send(payload) {
    if (!this.isOpen()) return false;
    try {
      this.port.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch (error) {
      console.error('[设备串口] 写入失败:', error.message);
      return false;
    }
  }

  enqueue(action, meta = {}) {
    const name = String(action || '').trim();
    if (!name) {
      return { success: false, error: '缺少 action' };
    }
    this.refreshActions();
    if (!this.actions.has(name)) {
      const names = this.listActionNames();
      return {
        success: false,
        error: names.length
          ? `没有这个动作：${name}。可选：${names.join(' / ')}`
          : `动作表为空，先在 ${this.tablePath} 里填入抓到的指令`
      };
    }
    if (!this.isOpen()) {
      return { success: false, error: '串口没有打开（设备没插上，或端口被串口监视器等程序占用）' };
    }
    if (!this.isOnline()) {
      return { success: false, error: '串口已打开但设备没有回心跳，指令没有下发' };
    }
    const spec = this.actions.get(name);
    const id = this.nextId++;
    const written = this.send({
      t: 'action',
      id,
      action: name,
      bus: spec.bus,
      payload: spec.payload,
      durationMs: spec.durationMs
    });
    if (!written) {
      return { success: false, error: '写入串口失败' };
    }
    this.pruneAcks();
    this.pendingAck.set(id, { action: name, createdAt: Date.now() });
    console.log(`[设备串口] 已下发动作 ${name} (id=${id}, source=${meta.source || 'tool'})`);
    return {
      success: true,
      id,
      action: name,
      bus: spec.bus,
      durationMs: spec.durationMs,
      written: true
    };
  }

  // 设备不回 ack 时别让待确认表无限长；超时只记日志，机器人已经动过了
  pruneAcks() {
    const deadline = Date.now() - this.ackTimeoutMs;
    for (const [id, item] of this.pendingAck) {
      if (item.createdAt < deadline) {
        this.pendingAck.delete(id);
        console.warn(`[设备串口] 动作 ${item.action} (id=${id}) 超过 ${this.ackTimeoutMs}ms 没有回执`);
      }
    }
  }

  status() {
    return {
      success: true,
      open: this.isOpen(),
      online: this.isOnline(),
      port: this.portPathInUse || this.portPath || null,
      baudRate: this.baudRate,
      lastSeenAgoMs: this.lastSeen ? Date.now() - this.lastSeen : null,
      device: this.deviceInfo,
      pendingAck: this.pendingAck.size,
      actions: this.listActionNames()
    };
  }

  async findPort() {
    const list = await SerialPort.list();
    const candidates = list.filter(item => !BLUETOOTH_RE.test(`${item.pnpId || ''} ${item.friendlyName || ''}`));
    const vendorOf = item => {
      if (item.vendorId) return String(item.vendorId).toUpperCase();
      const matched = /VID_([0-9A-F]{4})/i.exec(String(item.pnpId || ''));
      return matched ? matched[1].toUpperCase() : '';
    };
    const esp = candidates.find(item => vendorOf(item) === ESPRESSIF_VID);
    if (esp) return esp.path;
    const usb = candidates.find(item => USB_SERIAL_VIDS.has(vendorOf(item)));
    return usb ? usb.path : '';
  }

  start(handlers = {}) {
    if (handlers.onInput) this.onInput = handlers.onInput;
    if (!SerialPort) {
      console.warn('[设备串口] serialport 不可用，设备链路未启动');
      return null;
    }
    this.stopping = false;
    this.connect();
    return this;
  }

  async connect() {
    if (this.stopping || this.connecting) return;
    this.connecting = true;
    try {
      const target = this.portPath || await this.findPort();
      if (!target) {
        if (!this.notFoundLogged) {
          this.notFoundLogged = true;
          console.log('[设备串口] 没找到 USB 串口设备，插上后会自动连接');
        }
        this.scheduleRetry();
        return;
      }
      this.notFoundLogged = false;
      this.openPort(target);
    } catch (error) {
      console.error('[设备串口] 查找串口失败:', error.message);
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  openPort(target) {
    const port = new SerialPort({ path: target, baudRate: this.baudRate, autoOpen: false });
    this.port = port;
    this.portPathInUse = target;

    port.on('data', chunk => this.onData(chunk));
    port.on('error', error => {
      console.error(`[设备串口] ${target} 错误:`, error.message);
    });
    port.on('close', () => {
      this.stopHeartbeat();
      if (this.port === port) {
        this.port = null;
        this.lastSeen = 0;
        this.openedAt = 0;
      }
      if (!this.stopping) {
        console.warn(`[设备串口] ${target} 已断开，准备重连`);
        this.scheduleRetry();
      }
    });

    port.open(error => {
      if (error) {
        if (this.lastOpenError !== error.message) {
          this.lastOpenError = error.message;
          console.error(`[设备串口] 打开 ${target} 失败（会一直重试，端口被占用时请关掉串口监视器）:`, error.message);
        }
        if (this.port === port) this.port = null;
        this.scheduleRetry();
        return;
      }
      this.lastOpenError = '';
      this.openedAt = Date.now();
      this.buffer = '';
      console.log(`[设备串口] 已连接 ${target} @ ${this.baudRate}，动作表 ${this.actions.size} 条`);
      this.send({ t: 'ready', server: 'pog', actions: this.listActionNames() });
      this.startHeartbeat();
    });
  }

  scheduleRetry() {
    if (this.stopping || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.connect();
    }, this.retryMs);
    if (this.retryTimer.unref) this.retryTimer.unref();
  }

  startHeartbeat() {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen()) return;
      this.send({ t: 'ping', ts: Date.now() });
      if (this.lastSeen && (Date.now() - this.lastSeen) > this.onlineWindowMs && !this.warnedSilent) {
        this.warnedSilent = true;
        console.warn(`[设备串口] 设备超过 ${this.onlineWindowMs}ms 没有心跳，动作会被拒绝`);
      }
    }, this.heartbeatMs);
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  onData(chunk) {
    this.buffer += this.decoder.write(chunk);
    // 设备如果一直不发换行，别把内存吃光
    if (this.buffer.length > 65536) {
      console.warn('[设备串口] 单行超过 64KB 仍没有换行，已丢弃缓冲');
      this.buffer = '';
      return;
    }
    let index;
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, '').trim();
      this.buffer = this.buffer.slice(index + 1);
      if (line) this.handleLine(line);
    }
  }

  handleLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      // 固件启动日志、调试打印都会落到这里，原样转出方便排查
      console.log('[设备串口] 设备输出:', line.slice(0, 200));
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    const type = String(msg.t || msg.type || '');
    switch (type) {
      case 'hello':
        this.touch({
          name: String(msg.name || 'esp32-s3').slice(0, 64),
          fw: String(msg.fw || '').slice(0, 64)
        });
        console.log(`[设备串口] 设备上线: ${this.deviceInfo.name} ${this.deviceInfo.fw}`.trim());
        this.send({ t: 'ready', server: 'pog', actions: this.listActionNames() });
        break;
      case 'pong':
        this.touch();
        break;
      case 'ack':
        this.handleAck(msg);
        break;
      case 'input':
        this.handleInput(msg);
        break;
      case 'error':
        console.warn('[设备串口] 设备报错:', String(msg.error || '').slice(0, 200));
        break;
      default:
        console.log('[设备串口] 未识别的消息:', type || line.slice(0, 120));
    }
  }

  handleAck(msg) {
    const id = parseInt(msg.id, 10);
    const pending = this.pendingAck.get(id);
    if (!pending) return;
    this.pendingAck.delete(id);
    if (msg.ok === false) {
      console.warn(`[设备串口] 动作 ${pending.action} (id=${id}) 执行失败: ${String(msg.error || '未给原因').slice(0, 200)}`);
      return;
    }
    console.log(`[设备串口] 动作 ${pending.action} 执行完成 (id=${id}, ${Date.now() - pending.createdAt}ms)`);
  }

  async handleInput(msg) {
    this.touch();
    const text = String(msg.text || '').trim();
    if (!text) return;
    if (typeof this.onInput !== 'function') {
      this.send({ t: 'error', error: '服务端未接上对话链路' });
      return;
    }
    const sessionId = String(msg.sessionId || this.defaultSessionId || '').trim();
    const userId = String(msg.userId || this.defaultUserId || '').trim();
    if (!sessionId || !userId) {
      this.send({ t: 'error', error: '未配置 DEVICE_SESSION_ID / DEVICE_USER_ID' });
      return;
    }
    try {
      const output = await this.onInput(text, { sessionId, userId, source: 'device' });
      // daemon 自己回过错误（比如对话链路超时）时返回 null，这里不再重复发
      if (output === null) return;
      this.send({
        t: 'reply',
        text: (output && output.data) || '',
        emotion: (output && output.emotion) || null,
        ts: Date.now()
      });
    } catch (error) {
      console.error('[设备串口] 上行文本处理失败:', error.message);
      this.send({ t: 'error', error: '对话处理失败' });
    }
  }

  stop() {
    this.stopping = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.stopHeartbeat();
    const port = this.port;
    this.port = null;
    if (port && port.isOpen) {
      try {
        port.close(() => {});
      } catch (error) {
        console.error('[设备串口] 关闭失败:', error.message);
      }
    }
  }
}

module.exports = { DeviceSerial };

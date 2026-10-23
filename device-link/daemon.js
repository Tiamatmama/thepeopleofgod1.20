const path = require('path');
const { DeviceSerial } = require('./src/deviceSerial');

// 这个进程只做一件事：抱着串口。主服务通过 IPC 让它下发动作、把设备上行文本递回去。
// 串口打开是进程内独占资源，所以进程没了串口一定被释放——孤儿回收的根基在这里。

const projectRoot = process.env.POG_PROJECT_ROOT || path.join(__dirname, '..');
const INPUT_TIMEOUT_MS = 120000;

// 动作表路径由主进程通过环境变量传进来，保证父子看到的是同一份文件
const link = new DeviceSerial({
  projectRoot,
  tablePath: process.env.POG_ACTION_TABLE || undefined
});

let stopping = false;
let parentTimer = null;
let nextReqId = 1;
const pendingInputs = new Map();

function reply(msg) {
  if (typeof process.send !== 'function' || !process.connected) return false;
  try {
    process.send(msg);
    return true;
  } catch (error) {
    console.error('[设备串口] 回传主进程失败:', error.message);
    return false;
  }
}

function shutdown(code = 0) {
  if (stopping) return;
  stopping = true;
  if (parentTimer) clearInterval(parentTimer);
  for (const [reqId, item] of pendingInputs) {
    clearTimeout(item.timer);
    pendingInputs.delete(reqId);
    item.resolve(null);
  }
  try {
    link.stop();
  } catch (error) {
    console.error('[设备串口] 退出时关闭串口失败:', error.message);
  }
  // 留一点时间让日志和关闭串口的调用落地；即使超时，进程退出时内核也会释放串口
  setTimeout(() => process.exit(code), 200);
}

// 设备上行文本：转给主进程处理，等它把回复送回来
function onInput(text, meta) {
  return new Promise(resolve => {
    const reqId = nextReqId++;
    const timer = setTimeout(() => {
      pendingInputs.delete(reqId);
      link.send({ t: 'error', error: '对话处理超时' });
      resolve(null);
    }, INPUT_TIMEOUT_MS);
    pendingInputs.set(reqId, { resolve, timer });
    if (!reply({ event: 'input', reqId, text, sessionId: meta.sessionId, userId: meta.userId })) {
      clearTimeout(timer);
      pendingInputs.delete(reqId);
      link.send({ t: 'error', error: '主服务不可用' });
      resolve(null);
    }
  });
}

function handleCommand(msg) {
  const id = msg && msg.id;
  const cmd = String((msg && msg.cmd) || '');
  const ack = (payload) => reply({ id, ...payload });

  switch (cmd) {
    case 'enqueue':
      ack({ ok: true, data: link.enqueue(msg.action, msg.meta) });
      return;
    case 'status':
      ack({ ok: true, data: link.status() });
      return;
    case 'reload':
      ack({ ok: true, data: { actions: link.reloadActions() } });
      return;
    case 'reply': {
      const pending = pendingInputs.get(msg.reqId);
      ack({ ok: true, data: { delivered: !!pending } });
      if (!pending) return;
      pendingInputs.delete(msg.reqId);
      clearTimeout(pending.timer);
      // 主服务处理失败时返回 null，让 handleInput 别再多发一条空的 reply
      if (msg.error) {
        link.send({ t: 'error', error: String(msg.error).slice(0, 200) });
        pending.resolve(null);
        return;
      }
      pending.resolve({ data: msg.text || '', emotion: msg.emotion || null });
      return;
    }
    case 'stop':
      ack({ ok: true, data: { stopping: true } });
      shutdown(0);
      return;
    default:
      ack({ ok: false, error: `未知命令：${cmd || '(空)'}` });
  }
}

process.on('message', handleCommand);
// 父进程消失时 IPC 通道断开：这时必须自己走，否则串口会一直被占着
process.on('disconnect', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));

process.on('uncaughtException', error => {
  console.error('[设备串口] 子进程未捕获异常:', error && error.stack ? error.stack : error);
  shutdown(1);
});
process.on('unhandledRejection', error => {
  console.error('[设备串口] 子进程未处理的 Promise 拒绝:', error && error.stack ? error.stack : error);
});

// 兜底：万一 disconnect 事件没送到（父进程被强杀），每 5 秒自查一次
if (typeof process.send === 'function') {
  parentTimer = setInterval(() => {
    if (!process.connected) shutdown(0);
  }, 5000);
  parentTimer.unref();
}

const started = link.start({ onInput });
if (!started) {
  console.warn('[设备串口] 串口链路没起来（serialport 不可用），进程保留以便主服务保持同一套接口');
}
reply({ event: 'ready', serial: !!started, pid: process.pid });

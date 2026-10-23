const fs = require('fs');
const path = require('path');

// 只依赖 Node 内置模块：主进程 require 它不会碰到 serialport，
// 子进程（daemon）也用它，保证两边解析规则一致。
const TEMPLATE = {
  _说明: '动作名 → 原始指令。抓包后把每个动作填进来；payload 原样下发给设备，由固件决定怎么发（串口帧 / PWM 序列 / 红外码）。payload 为空的动作不会下发给模型。',
  _示例: { sit: { bus: 'uart', payload: 'AA 01 03 55', durationMs: 800, note: '坐下' } },
  actions: {}
};

function defaultTablePath(projectRoot) {
  return path.join(projectRoot, 'data', 'device', 'robot-actions.json');
}

// 文件不存在时补一份模板，方便直接照着填
function writeTemplate(tablePath) {
  try {
    fs.mkdirSync(path.dirname(tablePath), { recursive: true });
    fs.writeFileSync(tablePath, `${JSON.stringify(TEMPLATE, null, 2)}\n`, 'utf8');
    console.log(`[设备串口] 已生成动作表模板: ${tablePath}`);
  } catch (error) {
    console.error('[设备串口] 动作表模板写入失败:', error.message);
  }
}

// 动作表：{ actions: { sit: { bus, payload, durationMs, note } } }
// payload 原样下发，网关不解释协议——串口帧、PWM 序列、BLE 指令都走同一个字段。
function loadActions(tablePath) {
  const map = new Map();
  try {
    if (!fs.existsSync(tablePath)) {
      writeTemplate(tablePath);
      return map;
    }
    const raw = JSON.parse(fs.readFileSync(tablePath, 'utf8'));
    const table = raw && typeof raw.actions === 'object' && raw.actions ? raw.actions : {};
    for (const [name, item] of Object.entries(table)) {
      if (!item || typeof item !== 'object') continue;
      const payload = typeof item.payload === 'string' ? item.payload : '';
      const bus = typeof item.bus === 'string' ? item.bus : 'uart';
      const durationMs = Math.max(0, parseInt(item.durationMs, 10) || 0);
      // 没有 payload 的动作视为还没抓包，不暴露给模型
      if (!payload) continue;
      map.set(name, { bus, payload, durationMs, note: item.note || '' });
    }
  } catch (error) {
    console.error('[设备串口] 动作表读取失败，按空表处理:', error.message);
  }
  return map;
}

function loadActionNames(tablePath) {
  return Array.from(loadActions(tablePath).keys());
}

// 用 mtime+size 当版本号：文件没动就不重复解析，动了立刻看到
function statKey(tablePath) {
  try {
    const stat = fs.statSync(tablePath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return '';
  }
}

module.exports = { defaultTablePath, writeTemplate, loadActions, loadActionNames, statKey };

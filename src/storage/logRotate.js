const fs = require('fs');
const path = require('path');

// 🧹 运行日志轮转 + 旧备份目录占盘统计（O1）。
// 只在启动时跑一次：日志超阈值就换档（基名 → .1 → .2…，超出 keep 的删掉），
// 顺手算一下 data/ 下旧 `_rename_backup_*` 占多少字节，供启动日志提示手动清理。
// 任何一步失败都只写进返回值，绝不抛给调用方打断启动。

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024;
const DEFAULT_KEEP = 3;
const MAX_KEEP = 99;

// 整数钳制：没传（undefined/null/空串）或不是整数回落默认值，其余夹到 [min, max]。
// 0 是合法值，不当「没传」——maxBytes: 0 表示「超 0 字节就换档」
function clampInt(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n)) return fallback;
  if (n < min) return min;
  if (n > max) return max;
  return n;
}

// 档大小：不存在 / 不是普通文件（比如同名目录）一律算 0
function fileSize(filePath) {
  try {
    const stat = fs.statSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

// 换档：base → .1，原 .1 → .2 …，最老的 .keep 直接删。
// 返回 { rotated, bytes, moved, removed, error }；error 非空时主档保持原样
function rotateLogFile(filePath, options = {}) {
  const maxBytes = clampInt(options.maxBytes, DEFAULT_MAX_BYTES, 0, Number.MAX_SAFE_INTEGER);
  const keep = clampInt(options.keep, DEFAULT_KEEP, 1, MAX_KEEP);
  const result = { rotated: false, bytes: 0, moved: [], removed: [], error: null };

  if (typeof filePath !== 'string' || !filePath) {
    result.error = '日志路径为空';
    return result;
  }

  result.bytes = fileSize(filePath);
  // 不存在 / 空档 / 没超阈值都别动，免得每次启动白挪一遍
  if (!(result.bytes > maxBytes)) return result;

  try {
    // 先把最老的一份删掉腾位置；删不掉立刻报错，主档原封不动
    const oldest = `${filePath}.${keep}`;
    if (fs.existsSync(oldest)) {
      fs.unlinkSync(oldest);
      result.removed.push(oldest);
    }
    for (let i = keep - 1; i >= 1; i--) {
      const from = `${filePath}.${i}`;
      if (!fs.existsSync(from)) continue;
      const to = `${filePath}.${i + 1}`;
      fs.renameSync(from, to);
      result.moved.push(from);
    }
    fs.renameSync(filePath, `${filePath}.1`);
    result.moved.push(filePath);
    result.rotated = true;
  } catch (error) {
    // 典型场景：启动脚本把 stdout 重定向到这个档，Windows 下句柄没释放就挪不动。
    // 挪不动的保持原样，只把原因交给上层打一条告警
    result.error = (error && error.message) ? error.message : String(error);
  }
  return result;
}

// 统计一棵目录树占多少字节。深度、条目数都有上限，防止扫到超大目录卡住启动；
// 符号链接不跟（防绕圈、防串到别的盘）
function sumTreeBytes(dir, options = {}) {
  const maxDepth = clampInt(options.maxDepth, 2, 0, 8);
  const maxEntries = clampInt(options.maxEntries, 500, 1, 20000);
  let bytes = 0;
  let entries = 0;
  let truncated = false;

  function walk(current, depth) {
    let items;
    try {
      items = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return; // 单个子目录读不动就跳过，不中断整棵树
    }
    for (const item of items) {
      if (entries >= maxEntries) {
        truncated = true;
        return;
      }
      entries++;
      const full = path.join(current, item.name);
      if (item.isSymbolicLink()) continue;
      if (item.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!item.isFile()) continue;
      try {
        bytes += fs.statSync(full).size;
      } catch {
        // 单个文件读不到（正被写/已删）跳过就好
      }
    }
  }

  walk(dir, 0);
  return { bytes, entries, truncated };
}

// 列出 parent 下名字以 prefix 开头的目录（只认真目录，符号链接与同名文件都不算）
function findDirsByPrefix(parent, prefix) {
  const found = [];
  if (typeof prefix !== 'string' || !prefix) return found;
  let items;
  try {
    items = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const item of items) {
    if (item.isSymbolicLink() || !item.isDirectory()) continue;
    if (item.name.startsWith(prefix)) found.push(item.name);
  }
  return found.sort();
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_KEEP,
  clampInt,
  fileSize,
  rotateLogFile,
  sumTreeBytes,
  findDirsByPrefix
};

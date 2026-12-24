'use strict';

// 🗂️ 创作项目的物理存储：项目目录 + 版本快照 + 清单（manifest）。
//
// 只做文件读写与坏档隔离，不含业务判断（校验/冲突/配额/幂等在 core/creativeProjects.js）。
// 布局：data/creative_projects/<ownerKey>/<projectId>/{project.json, rev_000001.json}
// ownerKey 由 ownerId 归一化 + 短哈希得出，用户输入不进路径；projectId 只认 [a-z0-9_]。
//
// 四关：坏档先备份 .corrupt-<ts> 再当缺失；单项目坏掉只跳过并记 warning；
// 写盘走原子写，失败由上层回滚内存；读-改-写一律在 withFileLock 内串行。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeJsonAtomicSync } = require('./atomicWrite');
const { withFileLock } = require('./writeLock');

const MANIFEST_FILE = 'project.json';
const REV_PREFIX = 'rev_';
const REV_SUFFIX = '.json';
const BAD_SUFFIX = '.corrupt-';
const MAX_OWNER_KEY = 40;

// ownerId → 目录名：可读前缀 + 短哈希。既避免非法字符进路径，也避免不同用户归一后撞名。
function ownerKey(ownerId) {
  const raw = String(ownerId === null || ownerId === undefined ? '' : ownerId).trim().toLowerCase() || 'anon';
  const readable = raw.replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, MAX_OWNER_KEY) || 'anon';
  const digest = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 8);
  return `${readable}-${digest}`;
}

// 项目 id 白名单：只允许小写字母/数字/下划线，绝不允许 . / \ 之类
function safeProjectId(projectId) {
  const raw = String(projectId === null || projectId === undefined ? '' : projectId).trim().toLowerCase();
  return /^[a-z0-9_]{1,64}$/.test(raw) ? raw : '';
}

function revisionFileName(n) {
  return `${REV_PREFIX}${String(n).padStart(6, '0')}${REV_SUFFIX}`;
}

function revisionNumber(fileName) {
  const match = String(fileName || '').match(/^rev_(\d{1,9})\.json$/);
  if (!match) return 0;
  const n = Number(match[1]);
  return Number.isInteger(n) && n > 0 ? n : 0;
}

// 坏档备份：失败也不抛，交给上层按「已损坏」处理
function quarantine(filePath) {
  const target = `${filePath}${BAD_SUFFIX}${Date.now()}`;
  try {
    fs.renameSync(filePath, target);
    return target;
  } catch {
    return '';
  }
}

class CreativeProjectStore {
  constructor(options = {}) {
    this.rootDir = options.rootDir || path.join(__dirname, '../../data/creative_projects');
    this.warnings = [];
  }

  ownerDir(ownerId) {
    return path.join(this.rootDir, ownerKey(ownerId));
  }

  projectDir(ownerId, projectId) {
    const id = safeProjectId(projectId);
    if (!id) return null;
    return path.join(this.ownerDir(ownerId), id);
  }

  manifestPath(dir) {
    return path.join(dir, MANIFEST_FILE);
  }

  revisionPath(dir, n) {
    return path.join(dir, revisionFileName(n));
  }

  // 读清单：不存在 → missing；坏档 → 备份后 corrupt（上层据此重建或报错）
  readManifest(dir) {
    const file = this.manifestPath(dir);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'corrupt', error: error.message };
    }
    try {
      const manifest = JSON.parse(raw);
      if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('清单不是对象');
      }
      return { status: 'ok', manifest };
    } catch (error) {
      quarantine(file);
      return { status: 'corrupt', error: error.message };
    }
  }

  writeManifest(dir, manifest) {
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomicSync(this.manifestPath(dir), manifest);
    return true;
  }

  readRevision(dir, n) {
    const num = Number(n);
    if (!Number.isInteger(num) || num <= 0) return { status: 'missing' };
    const file = this.revisionPath(dir, num);
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'corrupt', error: error.message };
    }
    try {
      const data = JSON.parse(raw);
      if (!data || typeof data !== 'object' || !Array.isArray(data.strokes)) {
        throw new Error('快照结构不对');
      }
      return { status: 'ok', revision: data };
    } catch (error) {
      quarantine(file);
      return { status: 'corrupt', error: error.message };
    }
  }

  // 写快照：先落盘再返回字节数，提交点由上层写 manifest 决定
  writeRevision(dir, n, payload) {
    fs.mkdirSync(dir, { recursive: true });
    const file = this.revisionPath(dir, n);
    const text = JSON.stringify(payload);
    writeJsonAtomicSync(file, payload);
    return Buffer.byteLength(text, 'utf8');
  }

  removeRevision(dir, n) {
    try {
      fs.unlinkSync(this.revisionPath(dir, n));
      return true;
    } catch {
      return false;
    }
  }

  // 目录里实际存在的快照版本号（升序），用于孤儿回收
  listRevisionNumbers(dir) {
    try {
      return fs.readdirSync(dir)
        .map(revisionNumber)
        .filter(n => n > 0)
        .sort((a, b) => a - b);
    } catch {
      return [];
    }
  }

  // 该 owner 下所有项目的清单：坏档跳过并记 warning，不阻断列表
  listManifests(ownerId) {
    const dir = this.ownerDir(ownerId);
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [];
    }
    const rows = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const id = safeProjectId(entry.name);
      if (!id) continue;
      const result = this.readManifest(path.join(dir, entry.name));
      if (result.status !== 'ok') {
        if (result.status === 'corrupt') {
          this.warnings.push(`项目 ${entry.name} 的清单损坏，已隔离`);
        }
        continue;
      }
      rows.push({ id, dir: path.join(dir, entry.name), manifest: result.manifest });
    }
    return rows;
  }

  // 项目目录占用字节数（配额用）。单个文件读不到就按 0 计，不阻断配额判断
  projectBytes(dir) {
    let total = 0;
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return 0;
    }
    for (const name of names) {
      try {
        total += fs.statSync(path.join(dir, name)).size;
      } catch {
        // 文件在两次调用之间被删：按 0 计
      }
    }
    return total;
  }

  ownerBytes(ownerId) {
    const dir = this.ownerDir(ownerId);
    let total = 0;
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) total += this.projectBytes(path.join(dir, entry.name));
      }
    } catch {
      return 0;
    }
    return total;
  }

  // 跨进程锁：读-改-写整段在同一个锁里，抢不到锁由 withFileLock 按预算 fail-open
  withLock(dir, fn) {
    fs.mkdirSync(dir, { recursive: true });
    return withFileLock(this.manifestPath(dir), fn);
  }
}

module.exports = {
  CreativeProjectStore,
  ownerKey,
  safeProjectId,
  revisionFileName,
  revisionNumber,
  MANIFEST_FILE
};

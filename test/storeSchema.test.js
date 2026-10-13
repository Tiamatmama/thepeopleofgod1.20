'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  CURRENT_VERSIONS,
  LEGACY_VERSION,
  readVersion,
  isFutureVersion,
  stampVersion
} = require('../src/storage/storeSchema');
const MemoryModule = require('../src/core/memory');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'storeschema-'));
}

function cleanup(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* 忽略 */ }
}

// 造一个只带落盘/加载所需字段的记忆模块，避开真实构造（其构造会迁移真实 data）
function makePersistMemory(root) {
  const mem = Object.create(MemoryModule.prototype);
  mem.storagePath = root;
  mem.userMemories = {};
  const store = {
    memories: [],
    relationshipScore: 0,
    summaryMemory: [],
    tombstones: [],
    lastSummaryTime: 0,
    eventsSinceLastSummary: 0,
    emotionHistory: [],
    address: mem.normalizeAddress(null)
  };
  mem.getUserMemoryStore = () => store;
  return { mem, store };
}

test('readVersion：缺失/非法按 v1 回落，合法取整', () => {
  assert.equal(readVersion({}), LEGACY_VERSION);
  assert.equal(readVersion(null), LEGACY_VERSION);
  assert.equal(readVersion({ schemaVersion: 0 }), LEGACY_VERSION);      // <1 视为缺省
  assert.equal(readVersion({ schemaVersion: 'x' }), LEGACY_VERSION);    // 非数字回落
  assert.equal(readVersion({ schemaVersion: 3 }), 3);
  assert.equal(readVersion({ schemaVersion: 3.9 }), 3);
  assert.equal(readVersion({}, 5), 5);                                  // 自定义 fallback
});

test('isFutureVersion：只在档版本高于当前时为真', () => {
  assert.equal(isFutureVersion({ schemaVersion: 2 }, CURRENT_VERSIONS.userMemory), true);
  assert.equal(isFutureVersion({ schemaVersion: 1 }, CURRENT_VERSIONS.userMemory), false);
  assert.equal(isFutureVersion({}, CURRENT_VERSIONS.userMemory), false); // 老档按 v1
});

test('stampVersion：不修改入参，返回带版本号的新对象', () => {
  const data = { memories: [] };
  const stamped = stampVersion(data, 7);
  assert.equal(stamped.schemaVersion, 7);
  assert.deepEqual(data, { memories: [] }); // 原对象未被污染
  assert.notEqual(stamped, data);
});

test('saveUserMemories：落盘档案带上当前结构版本号', () => {
  const root = makeTempDir();
  try {
    fs.mkdirSync(path.join(root, 'user_memories'));
    const { mem } = makePersistMemory(root);
    mem.saveUserMemories('u1');

    const filePath = path.join(root, 'user_memories', 'u1__role.json');
    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(data.schemaVersion, CURRENT_VERSIONS.userMemory);
  } finally {
    cleanup(root);
  }
});

test('loadUserMemories：老档（无版本号）静默按 v1 加载', () => {
  const root = makeTempDir();
  try {
    fs.mkdirSync(path.join(root, 'user_memories'));
    fs.writeFileSync(
      path.join(root, 'user_memories', 'u1__role.json'),
      JSON.stringify({ memories: [{ id: 1, data: 'x' }] })
    );
    const { mem } = makePersistMemory(root);

    const warns = [];
    const orig = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      mem.loadUserMemories('u1');
    } finally {
      console.warn = orig;
    }

    assert.equal(mem.userMemories.u1__role.memories.length, 1);
    assert.equal(warns.some((w) => w.includes('高于当前')), false);
  } finally {
    cleanup(root);
  }
});

test('loadUserMemories：遇到更高版本档告警但仍兜底加载', () => {
  const root = makeTempDir();
  try {
    fs.mkdirSync(path.join(root, 'user_memories'));
    fs.writeFileSync(
      path.join(root, 'user_memories', 'u1__role.json'),
      JSON.stringify({ schemaVersion: 99, memories: [{ id: 1, data: 'x' }] })
    );
    const { mem } = makePersistMemory(root);

    const warns = [];
    const orig = console.warn;
    console.warn = (...args) => warns.push(args.join(' '));
    try {
      mem.loadUserMemories('u1');
    } finally {
      console.warn = orig;
    }

    assert.equal(mem.userMemories.u1__role.memories.length, 1); // 兜底照读
    assert.equal(warns.some((w) => w.includes('高于当前')), true);
  } finally {
    cleanup(root);
  }
});

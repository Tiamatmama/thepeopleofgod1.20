'use strict';

// L1 工作记忆（短时记忆）契约测试。
// 依据：Cowan (2001) 容量约 4 个 chunk；Peterson & Peterson (1959) 无复述 ~18s 遗忘；
// Brown-Peterson 的遗忘主因是干扰而非单纯衰退；Craik & Lockhart (1972) 加工越深越耐久。
// 本模块只做「活动块的选择与淘汰」纯逻辑，不碰 fs / 网络 / prompt 文案。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    WorkingMemory,
    DEFAULT_CAPACITY,
    DEFAULT_TTL_TURNS
} = require('../src/core/workingMemory');

test('默认容量是 4 个块，默认存活 3 轮', () => {
    assert.equal(DEFAULT_CAPACITY, 4);
    assert.equal(DEFAULT_TTL_TURNS, 3);
});

test('提及即入槽，按权重降序排列', () => {
    const wm = new WorkingMemory();
    wm.mention('person:林', { kind: 'person', weight: 0.4 });
    wm.mention('topic:搬家', { kind: 'topic', weight: 0.8 });
    wm.mention('task:改代码', { kind: 'task', weight: 0.6 });

    assert.deepEqual(wm.slots().map(s => s.key), ['topic:搬家', 'task:改代码', 'person:林']);
    assert.equal(wm.slots()[0].mentions, 1);
});

test('同一 key 重复提及只续命，不新增块', () => {
    const wm = new WorkingMemory();
    wm.mention('person:林', { weight: 0.5 });
    wm.tick();
    wm.mention('person:林', { weight: 0.5 });

    const slots = wm.slots();
    assert.equal(slots.length, 1);
    assert.equal(slots[0].mentions, 2);
    assert.equal(slots[0].lastTurn, 1);
});

test('超过容量时淘汰最弱、最久未提及的块', () => {
    const wm = new WorkingMemory({ capacity: 2 });
    wm.mention('a', { weight: 0.9 });
    wm.tick();
    wm.mention('b', { weight: 0.1 });
    wm.tick();
    wm.mention('c', { weight: 0.5 });

    const keys = wm.slots().map(s => s.key);
    assert.deepEqual(keys.sort(), ['a', 'c']);
});

test('同权时淘汰更久未提及的块（LRU 兜底）', () => {
    const wm = new WorkingMemory({ capacity: 2 });
    wm.mention('old', { weight: 0.5 });
    wm.tick();
    wm.tick();
    wm.mention('new', { weight: 0.5 });
    wm.tick();
    wm.mention('newest', { weight: 0.5 });

    assert.deepEqual(wm.slots().map(s => s.key).sort(), ['new', 'newest']);
});

test('超过 TTL 轮未提及才淘汰，恰好 TTL 轮仍保留', () => {
    const wm = new WorkingMemory({ capacity: 8, ttlTurns: 3 });
    wm.mention('x', { weight: 0.5 });
    wm.tick();
    wm.tick();
    wm.tick();
    assert.equal(wm.slots().length, 1, '恰好 3 轮未提及应保留');

    wm.tick();
    assert.equal(wm.slots().length, 0, '第 4 轮应淘汰');
});

test('提及新话题会压低同类旧话题的权重（干扰而非纯衰减）', () => {
    const wm = new WorkingMemory({ capacity: 8, interferenceFactor: 0.5 });
    wm.mention('topic:工作', { kind: 'topic', tags: ['职场'], weight: 1 });
    wm.mention('topic:失业', { kind: 'topic', tags: ['职场'], weight: 1 });

    const byKey = new Map(wm.slots().map(s => [s.key, s]));
    assert.equal(byKey.get('topic:失业').weight, 1, '刚提及的不降权');
    assert.equal(byKey.get('topic:工作').weight, 0.5, '共享 tag 的旧话题降权');
});

test('不共享 tag 或不同类型不互相干扰', () => {
    const wm = new WorkingMemory({ capacity: 8, interferenceFactor: 0.5 });
    wm.mention('person:林', { kind: 'person', tags: ['职场'], weight: 1 });
    wm.mention('topic:工作', { kind: 'topic', tags: ['职场'], weight: 1 });

    const byKey = new Map(wm.slots().map(s => [s.key, s]));
    assert.equal(byKey.get('person:林').weight, 1, '人不是话题，不参与话题间干扰');
});

test('ordered() 按首因/近因排：最强在首、次强在尾', () => {
    const wm = new WorkingMemory({ capacity: 4 });
    wm.mention('a', { weight: 0.9 });
    wm.mention('b', { weight: 0.2 });
    wm.mention('c', { weight: 0.1 });
    wm.mention('d', { weight: 0.7 });

    assert.deepEqual(wm.ordered().map(s => s.key), ['a', 'c', 'b', 'd']);
});

test('容量与 TTL 可配置，边界值不抛错', () => {
    assert.doesNotThrow(() => new WorkingMemory({ capacity: 0 }).mention('x'));
    assert.doesNotThrow(() => new WorkingMemory({ capacity: -1 }).mention('x'));
    assert.doesNotThrow(() => new WorkingMemory({ ttlTurns: 0 }).tick());
    assert.doesNotThrow(() => new WorkingMemory().mention(''));
    assert.doesNotThrow(() => new WorkingMemory().mention(null));

    const wm = new WorkingMemory({ capacity: 1 });
    wm.mention('');
    assert.equal(wm.slots().length, 0, '空 key 不入槽');
});

test('clear() 清空所有块', () => {
    const wm = new WorkingMemory();
    wm.mention('a');
    wm.clear();
    assert.equal(wm.slots().length, 0);
});

'use strict';

// L1 工作记忆（短时记忆）契约测试。
// 依据：Cowan (2001) 容量约 4 个 chunk；Peterson & Peterson (1959) 无复述 ~18s 遗忘；
// Brown-Peterson 的遗忘主因是干扰而非单纯衰退；Craik & Lockhart (1972) 加工越深越耐久。
// 本模块只做「活动块的选择与淘汰」纯逻辑，不碰 fs / 网络 / prompt 文案。

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    WorkingMemory,
    orderForInjection,
    arrangePrimacyRecency,
    DEFAULT_CAPACITY,
    DEFAULT_TTL_TURNS
} = require('../src/core/workingMemory');
const { orderMemoriesForPrompt } = require('../src/core/output');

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

// ---- 注入顺序（首因/近因）：把「取哪几条、按什么顺序」钉死，防止提示词顺序被顺手改掉 ----

const mem = (id, score) => ({ id, score, data: `记忆${id}` });

test('orderForInjection：只取权重最高的 4 条，最强在首、次强在尾', () => {
    const items = [
        mem('a', 0.9), mem('b', 0.2), mem('c', 0.1), mem('d', 0.7), mem('e', 0.5)
    ];
    const order = orderForInjection(items, { capacity: 4, weightOf: m => m.score });
    // 降序 [a,d,e,b]（c 被截掉）→ 首因 a，尾部其次强 d
    assert.deepEqual(order.map(m => m.id), ['a', 'b', 'e', 'd']);
});

test('orderForInjection：同权重保持输入顺序，结果可复现', () => {
    const items = [mem('a', 0.5), mem('b', 0.5), mem('c', 0.5), mem('d', 0.5)];
    const first = orderForInjection(items, { weightOf: m => m.score }).map(m => m.id);
    const second = orderForInjection(items, { weightOf: m => m.score }).map(m => m.id);
    assert.deepEqual(first, ['a', 'd', 'c', 'b']);
    assert.deepEqual(second, first);
});

test('orderForInjection：不改动入参，异常输入返回空数组', () => {
    const items = [mem('a', 0.9), mem('b', 0.1)];
    const snapshot = JSON.parse(JSON.stringify(items));
    orderForInjection(items, { weightOf: m => m.score });
    assert.deepEqual(items, snapshot);

    assert.deepEqual(orderForInjection(null), []);
    assert.deepEqual(orderForInjection('x'), []);
    assert.deepEqual(orderForInjection(items, { capacity: 0 }), []);
});

test('arrangePrimacyRecency：≤2 条原样返回，>2 条首强尾次强', () => {
    assert.deepEqual(arrangePrimacyRecency([1]), [1]);
    assert.deepEqual(arrangePrimacyRecency([1, 2]), [1, 2]);
    assert.deepEqual(arrangePrimacyRecency([1, 2, 3, 4]), [1, 4, 3, 2]);
});

test('orderMemoriesForPrompt：数组形态按 score 取 4 条并首因/近因排序', () => {
    const list = [
        mem('a', 0.9), mem('b', 0.2), mem('c', 0.1), mem('d', 0.7), mem('e', 0.5)
    ];
    assert.deepEqual(orderMemoriesForPrompt(list).map(m => m.id), ['a', 'b', 'e', 'd']);
});

test('orderMemoriesForPrompt：AI 态 role/ai 两档各自取材，其他字段原样保留', () => {
    const preloaded = {
        role: [mem('r1', 0.9), mem('r2', 0.1), mem('r3', 0.7), mem('r4', 0.5), mem('r5', 0.3)],
        ai: [mem('a1', 0.2), mem('a2', 0.8)],
        extra: '保留'
    };
    const out = orderMemoriesForPrompt(preloaded);
    // 降序 [r1,r3,r4,r5]（r2 被截）→ 首 r1、尾 r3
    assert.deepEqual(out.role.map(m => m.id), ['r1', 'r5', 'r4', 'r3']);
    assert.deepEqual(out.ai.map(m => m.id), ['a2', 'a1']);
    assert.equal(out.extra, '保留');
    assert.equal(preloaded.role.length, 5, '不改动入参');
});

test('orderMemoriesForPrompt：null / 空对象原样返回', () => {
    assert.equal(orderMemoriesForPrompt(null), null);
    assert.equal(orderMemoriesForPrompt(undefined), undefined);
    const empty = {};
    assert.equal(orderMemoriesForPrompt(empty), empty);
});

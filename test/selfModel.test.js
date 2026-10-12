'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULTS,
    clamp01,
    effectiveLen,
    bigrams,
    diceSimilarity,
    normalizeTrait,
    mergeTrait,
    selectForInjection,
    parseSelfTraitOutput,
    normalizeModel
} = require('../src/core/selfModel');

// 造一条自我认知条目
function trait(text, extra = {}) {
    return { text, confidence: 0.6, source: null, updatedAt: Date.now(), ...extra };
}

test('clamp01：非法值归 0，越界夹到 [0,1]', () => {
    assert.equal(clamp01(0.4), 0.4);
    assert.equal(clamp01(-1), 0);
    assert.equal(clamp01(2), 1);
    assert.equal(clamp01(NaN), 0);
    assert.equal(clamp01('x'), 0);
});

test('effectiveLen：忽略标点与空白后计有效字符', () => {
    assert.equal(effectiveLen('你好'), 2);
    assert.equal(effectiveLen('我在意他，有没有回我消息！'), 11);
    assert.equal(effectiveLen('a b!c'), 3);
    assert.equal(effectiveLen(''), 0);
    assert.equal(effectiveLen(null), 0);
});

test('bigrams / diceSimilarity：与 memoryConsolidation 同款字面重合度', () => {
    assert.deepEqual([...bigrams('abcd')].sort(), ['ab', 'bc', 'cd']);
    assert.deepEqual([...bigrams('a')], ['a']);
    assert.equal(bigrams('   ').size, 0);
    const a = bigrams('我最近越来越在意他有没有回我消息');
    assert.equal(diceSimilarity(a, bigrams('我最近越来越在意他有没有回我消息')), 1);
    assert.equal(diceSimilarity(a, bigrams('我不喜欢被叫全名')), 0);
    assert.equal(diceSimilarity(new Set(), a), 0);
    assert.equal(diceSimilarity(a, null), 0);
});

test('normalizeTrait：去装饰、补默认置信度与时间，过短/空返回 null', () => {
    const item = normalizeTrait({ text: '“我不喜欢被叫全名”' });
    assert.equal(item.text, '我不喜欢被叫全名');
    assert.equal(item.confidence, DEFAULTS.defaultConfidence);
    assert.ok(item.updatedAt > 0);
    assert.equal(item.source, null);

    assert.equal(normalizeTrait({ text: '嗯嗯' }), null);      // 有效字符不足 4
    assert.equal(normalizeTrait({ text: '   ' }), null);
    assert.equal(normalizeTrait(null), null);
    assert.equal(normalizeTrait('字符串'), null);
});

test('normalizeTrait：置信度夹到 [0,1]，超长正文截断', () => {
    assert.equal(normalizeTrait(trait('我不喜欢被叫全名', { confidence: 3 })).confidence, 1);
    assert.equal(normalizeTrait(trait('我不喜欢被叫全名', { confidence: -1 })).confidence, 0);
    const long = normalizeTrait(trait('我'.repeat(200)));
    assert.equal(long.text.length, DEFAULTS.maxTraitLen);
});

test('mergeTrait：字面相近视为同一条并覆盖旧值，否则追加', () => {
    const base = normalizeTrait(trait('我最近越来越在意他有没有回我消息'));
    const first = mergeTrait([], base);
    assert.equal(first.traits.length, 1);
    assert.equal(first.merged, false);

    // 高度相近 → 合并覆盖
    const similar = normalizeTrait(trait('我最近越来越在意他有没有回我消息', { confidence: 0.9 }));
    const second = mergeTrait(first.traits, similar);
    assert.equal(second.merged, true);
    assert.equal(second.traits.length, 1);
    assert.equal(second.traits[0].confidence, 0.9);

    // 不相干 → 追加
    const other = normalizeTrait(trait('我不喜欢被叫全名'));
    const third = mergeTrait(second.traits, other);
    assert.equal(third.merged, false);
    assert.equal(third.traits.length, 2);
});

test('mergeTrait：按置信度降序 + 时间降序，超限淘汰低分旧条', () => {
    const now = Date.now();
    let list = [];
    list = mergeTrait(list, normalizeTrait(trait('我不喜欢被叫全名', { confidence: 0.3, updatedAt: now }))).traits;
    list = mergeTrait(list, normalizeTrait(trait('我最近越来越在意他有没有回我消息', { confidence: 0.9, updatedAt: now }))).traits;
    list = mergeTrait(list, normalizeTrait(trait('我更愿意安静地陪着他', { confidence: 0.6, updatedAt: now }))).traits;
    assert.equal(list[0].confidence, 0.9);
    assert.equal(list[1].confidence, 0.6);
    assert.equal(list[2].confidence, 0.3);

    // 超限：maxTraits=2 时丢掉最低分那条
    const capped = mergeTrait(list, normalizeTrait(trait('我讨厌被敷衍', { confidence: 0.5 })), { maxTraits: 2 });
    assert.equal(capped.traits.length, 2);
    assert.equal(capped.traits[0].confidence, 0.9);
    assert.equal(capped.traits[1].confidence, 0.6);
});

test('mergeTrait：空 trait 不产生变化', () => {
    const list = [normalizeTrait(trait('我不喜欢被叫全名'))];
    const out = mergeTrait(list, null);
    assert.equal(out.merged, false);
    assert.equal(out.traits.length, 1);
});

test('selectForInjection：过滤低置信，按置信度降序取前 limit 条纯文本', () => {
    const now = Date.now();
    const list = [
        trait('我不喜欢被叫全名', { confidence: 0.9, updatedAt: now }),
        trait('我更愿意安静地陪着他', { confidence: 0.7, updatedAt: now }),
        trait('我最近越来越在意他有没有回我消息', { confidence: 0.5, updatedAt: now }),
        trait('我讨厌被敷衍', { confidence: 0.1, updatedAt: now })          // 低于 minConfidence → 排除
    ];
    const picked = selectForInjection(list, 2);
    assert.equal(picked.length, 2);
    assert.equal(picked[0], '我不喜欢被叫全名');
    assert.equal(picked[1], '我更愿意安静地陪着他');
});

test('selectForInjection：同置信度按时间新→旧，非法输入返回空', () => {
    const older = trait('我不喜欢被叫全名', { confidence: 0.8, updatedAt: 1000 });
    const newer = trait('我更愿意安静地陪着他', { confidence: 0.8, updatedAt: 2000 });
    const picked = selectForInjection([older, newer], 2);
    assert.equal(picked[0], '我更愿意安静地陪着他');
    assert.deepEqual(selectForInjection(null), []);
    assert.deepEqual(selectForInjection([], 3), []);
});

test('parseSelfTraitOutput：去围栏/引号/列表前缀，一行一条，拒绝 JSON 与过短', () => {
    assert.deepEqual(
        parseSelfTraitOutput('```\n我不喜欢被叫全名\n我最近越来越在意他有没有回我消息\n```'),
        ['我不喜欢被叫全名', '我最近越来越在意他有没有回我消息']
    );
    assert.deepEqual(parseSelfTraitOutput('"我不喜欢被叫全名"'), ['我不喜欢被叫全名']);
    assert.deepEqual(parseSelfTraitOutput('- 我更愿意安静地陪着他'), ['我更愿意安静地陪着他']);
    assert.deepEqual(parseSelfTraitOutput('1. 我讨厌被敷衍'), ['我讨厌被敷衍']);
    assert.deepEqual(parseSelfTraitOutput('{"a":1}'), []);
    assert.deepEqual(parseSelfTraitOutput('[1,2,3]'), []);
    assert.deepEqual(parseSelfTraitOutput('嗯嗯'), []);
    assert.deepEqual(parseSelfTraitOutput(''), []);
    assert.deepEqual(parseSelfTraitOutput(null), []);
});

test('parseSelfTraitOutput：最多取 5 条，超长截断到上限', () => {
    const many = ['我不喜欢被叫全名', '我最近越来越在意他有没有回我消息', '我更愿意安静地陪着他',
        '我讨厌被敷衍', '我希望他能多看我一眼', '我在意他今天开不开心'].join('\n');
    assert.equal(parseSelfTraitOutput(many).length, 5);

    const out = parseSelfTraitOutput('我'.repeat(200));
    assert.equal(out[0].length, DEFAULTS.maxTraitLen);
});

test('normalizeModel：兼容老档/坏档，坏条目被剔除', () => {
    const model = normalizeModel({
        updatedAt: 123,
        traits: [{ text: '我不喜欢被叫全名' }, { text: '嗯' }, null, 'x']
    });
    assert.equal(model.version, 1);
    assert.equal(model.updatedAt, 123);
    assert.equal(model.traits.length, 1);
    assert.equal(model.traits[0].text, '我不喜欢被叫全名');

    const empty = normalizeModel(null);
    assert.equal(empty.updatedAt, 0);
    assert.deepEqual(empty.traits, []);
});

test('DEFAULTS：暴露可标定参数且取值合理', () => {
    assert.equal(typeof DEFAULTS.maxTraits, 'number');
    assert.ok(DEFAULTS.maxTraits >= 3);
    assert.ok(DEFAULTS.injectLimit >= 1 && DEFAULTS.injectLimit <= DEFAULTS.maxTraits);
    assert.ok(DEFAULTS.dedupeSimilarity > 0 && DEFAULTS.dedupeSimilarity < 1);
    assert.ok(DEFAULTS.minConfidence > 0 && DEFAULTS.minConfidence < DEFAULTS.defaultConfidence);
});

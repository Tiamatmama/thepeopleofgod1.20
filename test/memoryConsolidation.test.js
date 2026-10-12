'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
    DEFAULTS,
    MAX_SEMANTIC_LEN,
    effectiveLen,
    isConsolidationCandidate,
    salienceOf,
    selectCandidates,
    bigrams,
    diceSimilarity,
    cosineSimilarity,
    greedyCluster,
    clusterByVectors,
    clusterByText,
    clusterCandidates,
    pickClusters,
    findConsolidatedSources,
    restoreConsolidatedSource,
    parseConsolidationOutput
} = require('../src/core/memoryConsolidation');

// 造一条情景记忆
function m(data, extra = {}) {
    return {
        id: Math.random(),
        data,
        value: 0,
        salience: 0.6,
        recallCount: 0,
        tier: 'episodic',
        timestamp: Date.now(),
        ...extra
    };
}

test('effectiveLen：忽略标点与空白后计有效字符', () => {
    assert.equal(effectiveLen('你好'), 2);
    assert.equal(effectiveLen('你好，世界！'), 4);
    assert.equal(effectiveLen('a b!c'), 3);
    assert.equal(effectiveLen(''), 0);
    assert.equal(effectiveLen(null), 0);
});

test('isConsolidationCandidate：仅接受够长的情景记忆（文本 + 视觉/屏幕）', () => {
    assert.equal(isConsolidationCandidate(m('今天去公园散步很开心')), true);
    assert.equal(isConsolidationCandidate(m('嗯嗯')), false);
    assert.equal(isConsolidationCandidate(m('今天去公园', { tier: 'archived' })), false);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { tier: 'semantic' })), false);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { consolidatedInto: 'x' })), false);
    assert.equal(isConsolidationCandidate(m('【摘要】今天去公园散步')), false);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { modality: 'image' })), false);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { modality: 'text' })), true);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { modality: 'vision' })), true);
    assert.equal(isConsolidationCandidate(m('今天去公园散步', { modality: 'screen' })), true);
    assert.equal(isConsolidationCandidate({ data: 123 }), false);
    assert.equal(isConsolidationCandidate(null), false);
});

test('salienceOf：有 salience 用它并夹到 [0,1]，缺失时按 value 推初值', () => {
    assert.equal(salienceOf({ salience: 0.42, value: 0 }), 0.42);
    assert.equal(salienceOf({ salience: 2, value: 0 }), 1);
    assert.ok(Math.abs(salienceOf({ value: 1 }) - 0.8) < 1e-9);
    assert.ok(Math.abs(salienceOf({ value: 0 }) - 0.3) < 1e-9);
});

test('selectCandidates：过滤非候选，按显著性降序同分按时间新→旧，并截断', () => {
    const now = Date.now();
    const list = [
        m('今天去公园散步很开心', { salience: 0.5, timestamp: now - 1000 }),
        m('明天要交一份重要的工作报告', { salience: 0.9, timestamp: now - 5000 }),
        m('后天我们去看那场电影吧', { salience: 0.9, timestamp: now - 100 }),
        m('嗯嗯', { salience: 0.9 }),                                   // 太短 → 排除
        m('【摘要】旧对话', { salience: 0.9 }),                          // 系统条目 → 排除
        m('这是语义记忆的内容', { tier: 'semantic', salience: 0.9 }),    // 非情景 → 排除
        m('他不喜欢香菜这件事', { salience: 0.2 })                       // 显著性不足 → 排除
    ];
    const picked = selectCandidates(list, { maxCandidates: 2 });
    assert.equal(picked.length, 2);
    assert.equal(picked[0].salience, 0.9);
    assert.equal(picked[1].salience, 0.9);
    // 同分 0.9 时，时间更新的在前
    assert.ok(picked[0].timestamp > picked[1].timestamp);
});

test('bigrams：去标点空白后切相邻二字，单字退化自身', () => {
    assert.deepEqual([...bigrams('abcd')].sort(), ['ab', 'bc', 'cd']);
    assert.deepEqual([...bigrams('a')], ['a']);
    assert.equal(bigrams('   ').size, 0);
    // 逗号被忽略，a,b → ab
    assert.deepEqual([...bigrams('a,b')], ['ab']);
});

test('diceSimilarity：完全重合为 1，无重合为 0，空集为 0', () => {
    const a = bigrams('今天去公园散步');
    assert.equal(diceSimilarity(a, bigrams('今天去公园散步')), 1);
    assert.equal(diceSimilarity(a, bigrams('完全不相干的话')), 0);
    assert.equal(diceSimilarity(new Set(), a), 0);
    assert.equal(diceSimilarity(a, null), 0);
});

test('cosineSimilarity：同向为 1，正交为 0，长度不一或零向量为 0', () => {
    assert.ok(Math.abs(cosineSimilarity([1, 0], [2, 0]) - 1) < 1e-9);
    assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1]) - 0) < 1e-9);
    assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
    assert.equal(cosineSimilarity([0, 0], [1, 1]), 0);
    assert.equal(cosineSimilarity(null, [1]), 0);
});

test('greedyCluster：够相似并入簇代表，否则另起新簇', () => {
    const items = [1, 2, 3, 4];
    const clusters = greedyCluster(items, (a, b) => (Math.abs(a - b) === 1 ? 1 : 0), 0.5);
    assert.deepEqual(clusters, [[1, 2], [3, 4]]);
});

test('clusterByText：字面相近的并入同簇，无关的各成一簇', () => {
    const a = m('今天去公园散步很开心');
    const b = m('今天去公园散步心情很好');
    const c = m('明天要交一份重要的工作报告');
    const clusters = clusterByText([a, b, c]);
    assert.equal(clusters.length, 2);
    assert.deepEqual(clusters[0], [a, b]);
    assert.deepEqual(clusters[1], [c]);
});

test('clusterByVectors：有向量按余弦聚类，无向量条目按字面并入', () => {
    const a = m('今天去公园散步很开心');
    const b = m('今天去公园散步心情很好');   // 无向量，文本近似 a
    const c = m('明天要交一份重要的工作报告'); // 向量与 a 正交
    const vectors = [[1, 0], null, [0, 1]];
    const clusters = clusterByVectors([a, b, c], vectors);
    assert.equal(clusters.length, 2);
    assert.deepEqual(clusters[0], [a, b]);
    assert.deepEqual(clusters[1], [c]);
});

test('clusterCandidates：有可用向量走向量聚类，否则退化字面聚类', () => {
    const a = m('今天去公园散步很开心');
    const b = m('今天去公园散步心情很好');
    const c = m('明天要交一份重要的工作报告');
    const byText = clusterCandidates([a, b, c], null);
    assert.deepEqual(byText, clusterByText([a, b, c]));

    const byVec = clusterCandidates([a, b, c], [[1, 0], [0.95, 0.05], [0, 1]]);
    assert.equal(byVec.length, 2);
    assert.deepEqual(byVec[0], [a, b]);
});

test('pickClusters：只保留达到最小规模的簇，按权重排序并截断', () => {
    const mk = () => m('某条情景记忆内容', { salience: 0.5 });
    const small = [mk(), mk()];
    const mid = [mk(), mk(), mk()];
    const big = [mk(), mk(), mk(), mk()];
    const picked = pickClusters([small, mid, big]);
    assert.equal(picked.length, 2);       // 默认 maxClustersPerRun=2
    assert.equal(picked[0].length, 4);    // 体积最大在前
    assert.equal(picked[1].length, 3);
});

test('pickClusters：默认最小簇规模为 3，可被 opts 覆盖', () => {
    const mk = () => m('某条情景记忆内容', { salience: 0.5 });
    const one = [mk()];
    assert.equal(pickClusters([one]).length, 0);
    assert.equal(pickClusters([one], { minClusterSize: 1 }).length, 1);
});

test('parseConsolidationOutput：去围栏/引号/列表前缀，取首行，拒绝 JSON 与过短', () => {
    assert.equal(parseConsolidationOutput('```\n他知道我喜欢画画\n```'), '他知道我喜欢画画');
    assert.equal(parseConsolidationOutput('"他知道我不爱吃香菜"'), '他知道我不爱吃香菜');
    assert.equal(parseConsolidationOutput('- 他知道我喜欢安静'), '他知道我喜欢安静');
    assert.equal(parseConsolidationOutput('1. 他知道我最近很忙'), '他知道我最近很忙');
    assert.equal(parseConsolidationOutput('他知道我喜欢安静\n这是第二行应被丢掉'), '他知道我喜欢安静');
    assert.equal(parseConsolidationOutput('{"a":1}'), '');
    assert.equal(parseConsolidationOutput('[1,2,3]'), '');
    assert.equal(parseConsolidationOutput('嗯嗯'), '');
    assert.equal(parseConsolidationOutput(''), '');
    assert.equal(parseConsolidationOutput(null), '');
});

test('parseConsolidationOutput：超长结论截断到上限', () => {
    const long = '他'.repeat(200);
    const out = parseConsolidationOutput(long);
    assert.equal(out.length, MAX_SEMANTIC_LEN);
});

test('DEFAULTS：暴露可标定参数且取值合理', () => {
    assert.equal(typeof DEFAULTS.minClusterSize, 'number');
    assert.ok(DEFAULTS.minClusterSize >= 2);
    assert.ok(DEFAULTS.vectorSimThreshold > DEFAULTS.lexicalSimThreshold);
});

test('findConsolidatedSources：按 consolidatedInto 反查源情景记忆，id 按字符串比对', () => {
    const s1 = m('今天去公园散步很开心', { consolidatedInto: 'S1' });
    const s2 = m('今天去公园散步心情很好', { consolidatedInto: 123 });   // 数字 id
    const s3 = m('明天要交一份重要的工作报告', { consolidatedInto: null }); // 未巩固
    const s4 = m('另一条语义结论正文', { tier: 'semantic' });             // 语义记忆本身
    const list = [s1, s2, s3, s4];

    assert.deepEqual(findConsolidatedSources(list, 'S1'), [s1]);
    assert.deepEqual(findConsolidatedSources(list, 123), [s2]);          // 数字入参也能命中字符串字段
    assert.deepEqual(findConsolidatedSources(list, 'NOPE'), []);
    assert.deepEqual(findConsolidatedSources(null, 'S1'), []);
});

test('restoreConsolidatedSource：清溯源/回 episodic/还原减半的 salience', () => {
    const source = m('今天去公园散步很开心', { consolidatedInto: 'S1', tier: 'archived', salience: 0.25 });
    assert.equal(restoreConsolidatedSource(source), true);
    assert.equal(source.consolidatedInto, null);
    assert.equal(source.tier, 'episodic');
    assert.ok(Math.abs(source.salience - 0.5) < 1e-9);

    // 还原结果夹到上限 1（减半前为 1 的极端情况）
    const high = m('某条高显著度记忆', { consolidatedInto: 'S1', tier: 'archived', salience: 0.8 });
    assert.equal(restoreConsolidatedSource(high), true);
    assert.equal(high.salience, 1);
});

test('restoreConsolidatedSource：非源条目原样返回 false', () => {
    const plain = m('普通情景记忆');
    assert.equal(restoreConsolidatedSource(plain), false);
    assert.equal(plain.tier, 'episodic');
    assert.equal(restoreConsolidatedSource(null), false);
    assert.equal(restoreConsolidatedSource('not-a-memory'), false);
});

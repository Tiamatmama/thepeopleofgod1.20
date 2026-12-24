'use strict';

/**
 * 源模型对照（反事实版）：同一个 Qwen3-0.6B，同一条提示词，注入不同情绪看输出变不变
 *
 * 为什么这么做：第一版按会话跑 A/B 时，输出平均 11 字、情绪词为 0，
 * 关键词判据全部饱和（都判成平静），测不出差别。所以改用反事实：
 * 如果注入「害羞」和「难过」得到的回复几乎一样，就说明源模型根本没响应情绪条件，
 * 我们的机制对它等于零；如果明显不同，机制才成立。
 *
 * 每句跑四组：裸跑 / 平静 / 害羞 / 难过
 *   差异率 = 1 - 字符二元组 Jaccard，两两比较
 *   响应率 = 四种输出不全都相同的比例
 *
 * 用法：node scripts/qwen_fallback/source_ab.js --prompts 10
 */

const fs = require('fs');
const path = require('path');
const localLLM = require('../../src/core/localLLM');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-labeled.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'source-ab.json');

const CN = { happy: '开心', sad: '难过', shy: '害羞', anxious: '不安', jealous: '吃醋', dependent: '依赖', calm: '平静' };
const CONDITIONS = [
    { key: 'bare', label: '裸跑', emotion: null },
    { key: 'calm', label: '平静', emotion: 'calm' },
    { key: 'shy', label: '害羞', emotion: 'shy' },
    { key: 'sad', label: '难过', emotion: 'sad' }
];

function parseArgs(argv) {
    const args = { prompts: 10, seed: 20261218 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--prompts' && argv[i + 1]) args.prompts = Math.max(1, parseInt(argv[++i], 10) || 10);
        else if (argv[i] === '--seed' && argv[i + 1]) args.seed = parseInt(argv[++i], 10) || 20261218;
    }
    return args;
}

function mulberry32(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function bigrams(text) {
    const set = new Set();
    const clean = String(text || '').replace(/\s+/g, '');
    for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
    return set;
}

function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    a.forEach(item => { if (b.has(item)) inter += 1; });
    return inter / (a.size + b.size - inter);
}

function withEmotion(prompt, emotion, intensity) {
    return `当前情绪：${CN[emotion]}(${intensity.toFixed(2)})。请保持这个情绪说话。\n${prompt}`;
}

// 逐句跑四种条件，比较输出差异
async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!localLLM.isEnabled()) {
        console.error('[错误] 本机兜底模型未启用');
        process.exit(1);
    }

    const records = fs.readFileSync(IN, 'utf8').split(/\r?\n/)
        .filter(line => line.trim())
        .map(line => JSON.parse(line))
        .filter(rec => rec.prompt && rec.response);

    const rand = mulberry32(args.seed);
    const picked = records.sort(() => rand() - 0.5).slice(0, args.prompts);
    console.log(`[样本] ${picked.length} 条提示词 × 4 条件 = ${picked.length * 4} 次生成`);

    const rows = [];
    for (let i = 0; i < picked.length; i++) {
        const rec = picked[i];
        const texts = {};
        for (const cond of CONDITIONS) {
            const prompt = cond.emotion
                ? withEmotion(rec.prompt, cond.emotion, 0.6)
                : rec.prompt;
            texts[cond.key] = ((await localLLM.complete(prompt)) || '').trim();
        }
        rows.push({ prompt: rec.prompt, ref: rec.response, texts });
        console.log(`[进度] ${i + 1}/${picked.length}`);
    }

    const pairs = [
        ['bare', 'calm'], ['bare', 'shy'], ['bare', 'sad'],
        ['calm', 'shy'], ['calm', 'sad'], ['shy', 'sad']
    ];
    const diff = {};
    pairs.forEach(([a, b]) => {
        const vals = rows
            .filter(r => r.texts[a] && r.texts[b])
            .map(r => 1 - jaccard(bigrams(r.texts[a]), bigrams(r.texts[b])));
        diff[`${a}_vs_${b}`] = vals.length
            ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(3))
            : null;
    });

    const identical = rows.filter(r => {
        const vals = Object.values(r.texts).filter(Boolean);
        return new Set(vals).size === 1;
    }).length;

    const lengths = {};
    CONDITIONS.forEach(cond => {
        const vals = rows.map(r => (r.texts[cond.key] || '').length).filter(Boolean);
        lengths[cond.key] = vals.length
            ? Number((vals.reduce((s, v) => s + v, 0) / vals.length).toFixed(1))
            : 0;
    });

    const result = {
        prompts: rows.length,
        identical_all_four: identical,
        identical_rate: Number((identical / rows.length).toFixed(3)),
        avg_length: lengths,
        pairwise_diff: diff,
        rows
    };

    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    console.log('\n=== 结果 ===');
    console.log(`四组输出完全一致的句子：${identical}/${rows.length}（${(result.identical_rate * 100).toFixed(0)}%）`);
    console.log(`平均字数：${JSON.stringify(lengths)}`);
    Object.entries(diff).forEach(([k, v]) => console.log(`差异率 ${k}：${v}`));
    console.log(`\n[落盘] ${OUT}`);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

'use strict';

/**
 * keep 版清洗：把「判了新情绪但标签没变」的空转样本改回 keep=true
 *
 * 背景：抽检发现 63 条 keep=false 但与前一轮链式标签完全相同——模型只是抬了强度，
 * 并没有换情绪类型。这类样本若原样进训练集，会教模型「判新情绪=不变」，属于噪声。
 * 处理方式不丢样本（标签值本就正确），只把 keep 标记纠正为 true。
 *
 * 用法：node scripts/qwen_fallback/clean_keep.js
 * 产物：data/datasets/qwen06b-fallback-keep-clean.jsonl
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep-clean.jsonl');

const bySession = new Map();
for (const line of fs.readFileSync(IN, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    const rec = JSON.parse(line);
    const key = rec.session || '?';
    if (!bySession.has(key)) bySession.set(key, []);
    bySession.get(key).push(rec);
}

let fixed = 0;
let total = 0;
const rows = [];
bySession.forEach((items) => {
    items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    let prev = 'calm';
    items.forEach((rec) => {
        total += 1;
        const cur = (rec.labels || ['calm'])[0];
        const out = { ...rec };
        if (rec.keep === false && cur === prev) {
            // 空转：判了新情绪但类型没变，纠正为延续
            out.keep = true;
            out.fixed_spin = true;
            fixed += 1;
        }
        rows.push(out);
        prev = cur;
    });
});

fs.writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
console.log(`[汇总] 总数 ${total}，纠正空转 ${fixed}（${((fixed / total) * 100).toFixed(1)}%）`);
console.log(`[落盘] ${OUT}`);

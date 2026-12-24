'use strict';

/**
 * 情绪保真度诊断：引擎输出的主导情绪 vs 输入标签，看哪类被吞掉。
 * 指标已经贴住输入（repeat 0.843 vs 0.845），所以下一个问题不是「更连续」，
 * 而是「类型是否正确保留」——稀有情绪被 calm 覆盖掉，指标看不出来。
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DATA = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep-clean.jsonl');
const emotionModule = require('../../src/core/emotion');

const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];

function loadSessions() {
    const bySession = new Map();
    for (const line of fs.readFileSync(DATA, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        const labels = rec.labels || [];
        if (!labels.length || !rec.ts) continue;
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push({
            ts: Number(rec.ts),
            label: labels[0],
            intensity: Number.isFinite(Number(rec.intensity)) ? Number(rec.intensity) : 0.5
        });
    }
    return [...bySession.values()].map(items => items.sort((a, b) => a.ts - b.ts)).filter(items => items.length >= 2);
}

function main() {
    const sessions = loadSessions();
    const mod = Object.create(emotionModule.prototype);
    mod.states = {};
    mod.internalLastAt = {};
    mod.lastDominant = {};
    mod.switchCooldown = {};
    mod.save = () => {};

    const confusion = {};
    EMOTIONS.forEach(row => { confusion[row] = {}; EMOTIONS.forEach(col => { confusion[row][col] = 0; }); });

    sessions.forEach((items, index) => {
        const sid = `d${index}`;
        let prev = items[0].ts;
        for (const item of items) {
            const gap = Math.max(0, item.ts - prev);
            prev = item.ts;
            const state = mod.getEmotionState(sid, 'u');
            state.fastAt = Date.now() - gap;
            state.slowAt = Date.now() - gap;
            state.baselineAt = Date.now() - gap;
            mod.updateEmotion(0, sid, 'u', [{ type: item.label, intensity: item.intensity }]);
            const out = mod.getDominantEmotion(sid, 'u');
            if (confusion[item.label][out] !== undefined) confusion[item.label][out] += 1;
        }
    });

    let total = 0;
    let correct = 0;
    EMOTIONS.forEach(row => {
        const sum = Object.values(confusion[row]).reduce((a, b) => a + b, 0);
        total += sum;
        correct += confusion[row][row] || 0;
    });

    console.log(`[逐点保真] ${(correct / total).toFixed(3)}（${correct}/${total}）`);
    console.log('');
    const head = ['输入\\输出', ...EMOTIONS.map(e => e.slice(0, 4))].join('\t');
    console.log(head);
    EMOTIONS.forEach(row => {
        const sum = Object.values(confusion[row]).reduce((a, b) => a + b, 0);
        if (!sum) return;
        const cells = EMOTIONS.map(col => {
            const n = confusion[row][col];
            return n ? String(n) : '·';
        });
        const recall = (confusion[row][row] / sum).toFixed(2);
        console.log([row, ...cells].join('\t') + `\t召回 ${recall} (n=${sum})`);
    });

    // 每类被吞去哪：找该行除自己以外的最大值
    console.log('\n[被吞去向]');
    EMOTIONS.forEach(row => {
        const sum = Object.values(confusion[row]).reduce((a, b) => a + b, 0);
        if (!sum || row === 'calm') return;
        const others = EMOTIONS.filter(c => c !== row).map(c => [c, confusion[row][c]]).sort((a, b) => b[1] - a[1]);
        const [top, n] = others[0];
        if (n / sum > 0.15) console.log(`  ${row} → ${top} ${n} 次（占 ${(n / sum * 100).toFixed(0)}%）`);
    });
}

main();

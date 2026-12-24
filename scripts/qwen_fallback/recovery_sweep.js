'use strict';

/**
 * 恢复力诊断：一次争吵要哄多久？
 * 另外算真实间隔分位，校准「重逢」阈值（12 小时在真实数据里可能永不触发）。
 */

const fs = require('fs');
const path = require('path');
const emotionModule = require('../../src/core/emotion');
const evolutionParams = require('../../src/core/evolutionParams').instance;

const ROOT = path.join(__dirname, '..', '..');
const DATA = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep-clean.jsonl');
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

function makeModule() {
    const mod = Object.create(emotionModule.prototype);
    mod.states = {};
    mod.internalLastAt = {};
    mod.lastDominant = {};
    mod.switchCooldown = {};
    mod.save = () => {};
    return mod;
}

function step(mod, label, gapMs = MIN, intensity = 0.8) {
    const state = mod.getEmotionState('r', 'u');
    const now = Date.now();
    state.fastAt = now - gapMs;
    state.slowAt = now - gapMs;
    state.baselineAt = now - gapMs;
    mod.updateEmotion(0, 'r', 'u', [{ type: label, intensity }]);
    return mod.getEmotionState('r', 'u').slow;
}

// 先 30 轮正向建立好底色，再 10 轮负面，然后数需要多少轮正向才回到 80% 原水平
function recoveryTurns() {
    const mod = makeModule();
    for (let i = 0; i < 30; i++) step(mod, 'happy');
    const good = step(mod, 'happy').happy;
    for (let i = 0; i < 10; i++) step(mod, 'sad');
    const bad = step(mod, 'sad').happy;
    const target = bad + (good - bad) * 0.8;
    for (let i = 1; i <= 200; i++) {
        const slow = step(mod, 'happy');
        if (slow.happy >= target) return { good, bad, target, turns: i };
    }
    return { good, bad, target, turns: 200 };
}

function gapPercentiles() {
    const by = new Map();
    for (const line of fs.readFileSync(DATA, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (!rec.ts) continue;
        const key = rec.session || '?';
        if (!by.has(key)) by.set(key, []);
        by.get(key).push(Number(rec.ts));
    }
    const gaps = [];
    for (const list of by.values()) {
        const sorted = list.sort((a, b) => a - b);
        for (let i = 1; i < sorted.length; i++) {
            const gap = (sorted[i] - sorted[i - 1]) / HOUR;
            if (gap > 0 && gap < 24 * 3) gaps.push(gap);
        }
    }
    gaps.sort((a, b) => a - b);
    const at = p => gaps[Math.floor(gaps.length * p)].toFixed(2);
    return { n: gaps.length, p90: at(0.9), p95: at(0.95), p99: at(0.99), p999: at(0.999) };
}

function main() {
    const p = gapPercentiles();
    console.log(`[真实间隔] n=${p.n}  P90=${p.p90}h  P95=${p.p95}h  P99=${p.p99}h  P99.9=${p.p999}h`);
    console.log('  → 重逢阈值 12h 只能覆盖极少数轮次，建议按 P99 校准\n');

    console.log('负面加权 | 好底色 | 吵后 | 80% 目标 | 恢复轮数');
    for (const bias of [1, 1.5, 2, 2.5, 3]) {
        evolutionParams.overrides.negativeBias = bias;
        const r = recoveryTurns();
        console.log(`${String(bias).padEnd(8)} | ${r.good.toFixed(3)} | ${r.bad.toFixed(3)} | ${r.target.toFixed(3)} | ${r.turns}`);
    }
    delete evolutionParams.overrides.negativeBias;
}

main();

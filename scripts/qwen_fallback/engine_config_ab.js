'use strict';

/**
 * 快慢层配置对照：用真实间隔序列驱动真实 EmotionModule，比较四套参数下的连续性指标。
 *
 * 关键：不重写任何算法，全部走 updateEmotion / getDominantEmotion 产品入口，
 * 只改 evolutionParams 的内存覆盖值（不落盘），并固定 Math.random 种子保证可比。
 *
 * 用法：node scripts/qwen_fallback/engine_config_ab.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..');
const DATA = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep-clean.jsonl');

const emotionModule = require('../../src/core/emotion');
const evolutionParams = require('../../src/core/evolutionParams').instance;

const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];

// 四套配置：A 是改动前的原始值，B 是当前默认，C/D 是中间对照组
const CONFIGS = {
    'A 原始（8分/7天/30天, gain.4）': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 7, baselineHalfLifeDays: 30,
        emotionFilterGain: 0.4, slowWriteThreshold: 0.2, slowWriteGain: 0.12,
        emotionHysteresis: 0, ouDriftSigma: 0, reunionBoost: 0
    },
    'C 仅滞回 0.05': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 7, baselineHalfLifeDays: 30,
        emotionFilterGain: 0.4, slowWriteThreshold: 0.2, slowWriteGain: 0.12,
        emotionHysteresis: 0.05, ouDriftSigma: 0, reunionBoost: 0
    },
    'D 滞回+OU+重逢（时间常数不动）': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 7, baselineHalfLifeDays: 30,
        emotionFilterGain: 0.4, slowWriteThreshold: 0.2, slowWriteGain: 0.12,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'B 当前默认（40分/5天/21天 + 全部）': {
        fastHalfLifeMin: 40, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.12, slowWriteGain: 0.18,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    // 收敛档：时间常数回调，目标是 repeat 0.84~0.87、run 5.5~6.5（贴住输入 0.845/5.52）
    'E1 22分/回写0.16': {
        fastHalfLifeMin: 22, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.16, slowWriteGain: 0.18,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'E2 20分/回写0.16': {
        fastHalfLifeMin: 20, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.16, slowWriteGain: 0.18,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'E3 25分/回写0.16': {
        fastHalfLifeMin: 25, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.16, slowWriteGain: 0.18,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'E4 22分/回写0.20': {
        fastHalfLifeMin: 22, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.05, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    // 滞回是主变量：E 档证明时间常数只挪得动 0.01，这里直接扫滞回
    'F1 滞回0.03/15分': {
        fastHalfLifeMin: 15, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.16, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'F2 滞回0.02/12分': {
        fastHalfLifeMin: 12, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.18, slowWriteGain: 0.18,
        emotionHysteresis: 0.02, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'F3 滞回0/10分': {
        fastHalfLifeMin: 10, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'F4 滞回0.03/8分/回写0.20': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    // 自适应滞回：冷却窗口控制「刚变过锁几轮」，阈值只在窗口内生效
    'G1 冷却1/阈0.03/12分': {
        fastHalfLifeMin: 12, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.18, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G2 冷却2/阈0.03/12分': {
        fastHalfLifeMin: 12, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.18, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 2, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G3 冷却3/阈0.03/12分': {
        fastHalfLifeMin: 12, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.18, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 3, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G4 冷却2/阈0.02/20分': {
        fastHalfLifeMin: 20, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.16, slowWriteGain: 0.18,
        emotionHysteresis: 0.02, hysteresisCooldown: 2, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G5 冷却4/阈0.03/12分': {
        fastHalfLifeMin: 12, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.18, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 4, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G6 冷却1/阈0.03/8分': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G7 冷却1/阈0.03/10分': {
        fastHalfLifeMin: 10, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'G8 冷却0/阈0/8分（≈原始+OU重逢）': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.35, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0, hysteresisCooldown: 0, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    // H 组：验证「快层不该滤波」——慢层才是惯性来源，快层直接取当轮信号
    'H1 快层gain1/冷却1': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 1, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'H2 快层gain1/冷却0': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 1, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0, hysteresisCooldown: 0, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'H3 快层gain0.8/冷却1': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 0.8, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    'H4 快层gain1/冷却2': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 1, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 2, ouDriftSigma: 0.012, reunionBoost: 0.08
    },
    // I 组：当前默认参数下，内部信号回流 关 vs 开
    'I1 内部信号关（默认）': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 1, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08,
        internalSignal: false
    },
    'I2 内部信号开': {
        fastHalfLifeMin: 8, slowHalfLifeDays: 5, baselineHalfLifeDays: 21,
        emotionFilterGain: 1, slowWriteThreshold: 0.20, slowWriteGain: 0.18,
        emotionHysteresis: 0.03, hysteresisCooldown: 1, ouDriftSigma: 0.012, reunionBoost: 0.08,
        internalSignal: true
    }
};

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
    const sessions = [...bySession.values()]
        .map(items => items.sort((a, b) => a.ts - b.ts))
        .filter(items => items.length >= 2);
    return sessions;
}

function makeModule() {
    const mod = Object.create(emotionModule.prototype);
    mod.states = {};
    mod.internalLastAt = {};
    mod.lastDominant = {};
    mod.switchCooldown = {};
    mod.save = () => {}; // 不落盘
    return mod;
}

// 固定随机序列：四个配置跑同一串随机数，差异只来自参数
function installSeededRandom(seed = 20261220) {
    const original = Math.random;
    let state = seed >>> 0;
    Math.random = () => {
        state = (state * 1664525 + 1013904223) >>> 0;
        return state / 4294967296;
    };
    return () => { Math.random = original; };
}

function applyConfig(config) {
    const originals = {};
    Object.entries(config).forEach(([name, value]) => {
        if (typeof value !== 'number') return; // internalSignal 这类开关不是进化参数
        originals[name] = evolutionParams.overrides[name];
        evolutionParams.overrides[name] = value;
    });
    return () => {
        Object.keys(originals).forEach((name) => {
            if (originals[name] === undefined) delete evolutionParams.overrides[name];
            else evolutionParams.overrides[name] = originals[name];
        });
    };
}

function runOne(sessions, config, seed) {
    const restoreParams = applyConfig(config);
    const restoreRandom = installSeededRandom(seed);
    const internalOn = config.internalSignal === true;
    if (internalOn) process.env.INTERNAL_SIGNAL_ENABLED = 'true';
    const mod = makeModule();
    const seqs = [];
    try {
        for (const items of sessions) {
            const sid = `s${seqs.length}`;
            const seq = [];
            let prev = items[0].ts;
            for (const item of items) {
                const gap = Math.max(0, item.ts - prev);
                prev = item.ts;
                // 把三层时间基准往回拨 gap，让 advanceState 按真实间隔投影
                const state = mod.getEmotionState(sid, 'u');
                state.fastAt = Date.now() - gap;
                state.slowAt = Date.now() - gap;
                state.baselineAt = Date.now() - gap;
                if (internalOn) {
                    // 真实链路里：隔了 8 分钟以上才被回应，算「被冷落过又被想起」，
                    // 由 narrator 回流一条 happy 涟漪。循环里 Date.now 几乎不变，
                    // 手动清冷却账本，否则第二条起全被节流掉。
                    if (gap > 8 * 60 * 1000) {
                        mod.internalLastAt = {};
                        mod.applyInternalSignal(
                            { type: 'happy', intensity: 0.3 },
                            { sessionId: sid, userId: 'u', source: 'narrator.answered' }
                        );
                    }
                }
                mod.updateEmotion(0, sid, 'u', [{ type: item.label, intensity: item.intensity }]);
                seq.push(mod.getDominantEmotion(sid, 'u'));
            }
            if (seq.length >= 2) seqs.push(seq);
        }
    } finally {
        restoreRandom();
        restoreParams();
        if (internalOn) delete process.env.INTERNAL_SIGNAL_ENABLED;
    }
    return seqs;
}

function entropy(counts, total) {
    let h = 0;
    for (const count of counts.values()) {
        if (!count) continue;
        const p = count / total;
        h -= p * Math.log2(p);
    }
    return h;
}

function metrics(seqs) {
    let moves = 0;
    let same = 0;
    let runs = 0;
    let calm = 0;
    let total = 0;
    const single = new Map();
    const pairTotals = new Map();
    const pairJoint = new Map();
    for (const seq of seqs) {
        let run = 1;
        for (let i = 0; i < seq.length; i++) {
            const cur = seq[i];
            total += 1;
            single.set(cur, (single.get(cur) || 0) + 1);
            if (cur === 'calm') calm += 1;
            if (i > 0) {
                const prev = seq[i - 1];
                moves += 1;
                if (prev === cur) { same += 1; run += 1; } else { runs += 1; run = 1; }
                pairTotals.set(prev, (pairTotals.get(prev) || 0) + 1);
                const key = `${prev}>${cur}`;
                pairJoint.set(key, (pairJoint.get(key) || 0) + 1);
            }
        }
        runs += 1;
    }
    const h = entropy(single, total);
    let hcond = 0;
    for (const [prev, n] of pairTotals) {
        const inner = new Map();
        for (const [key, count] of pairJoint) {
            const [a, b] = key.split('>');
            if (a === prev) inner.set(b, count);
        }
        hcond += (n / moves) * entropy(inner, n);
    }
    return {
        seqs: seqs.length,
        moves,
        repeat: Number((same / moves).toFixed(3)),
        H: Number(h.toFixed(3)),
        Hcond: Number(hcond.toFixed(3)),
        MI: Number((h - hcond).toFixed(3)),
        run: Number((total / runs).toFixed(2)),
        calm: Number((calm / total).toFixed(3))
    };
}

function main() {
    const sessions = loadSessions();
    const totalTurns = sessions.reduce((sum, s) => sum + s.length, 0);
    console.log(`[数据] ${sessions.length} 段会话 / ${totalTurns} 轮，真实时间戳驱动`);
    console.log('');
    const rows = {};
    for (const [name, config] of Object.entries(CONFIGS)) {
        const seqs = runOne(sessions, config, 20261220);
        rows[name] = metrics(seqs);
        console.log(`[完成] ${name}`);
    }
    console.log('');
    const header = ['配置', 'repeat', 'H', 'Hcond', 'MI', 'run', 'calm'];
    console.log(header.join(' | '));
    for (const [name, m] of Object.entries(rows)) {
        console.log([name, m.repeat, m.H, m.Hcond, m.MI, m.run, m.calm].join(' | '));
    }
    const out = path.join(ROOT, 'data', 'datasets', 'engine-config-ab.json');
    fs.writeFileSync(out, JSON.stringify({ sessions: sessions.length, turns: totalTurns, rows }, null, 2));
    console.log('\n[落盘] ' + out);
}

main();

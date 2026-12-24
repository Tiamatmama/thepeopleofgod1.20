'use strict';

/**
 * 慢层动力学诊断：快层已经达标（保真 0.926、连续性贴输入），
 * 但慢层从未验证过——它承担「关系被事件改变」这个核心体验。
 * 这里看三件事：长期正向能否抬高底色、单次负面会不会砸穿、闲置后回落到哪。
 */

const path = require('path');
const emotionModule = require('../../src/core/emotion');

const SID = 'slow-dyn';
const UID = 'u';

function makeModule() {
    const mod = Object.create(emotionModule.prototype);
    mod.states = {};
    mod.internalLastAt = {};
    mod.lastDominant = {};
    mod.switchCooldown = {};
    mod.save = () => {};
    return mod;
}

// 按给定间隔推进一轮
function step(mod, label, gapMs, intensity = 0.8) {
    const state = mod.getEmotionState(SID, UID);
    const now = Date.now();
    state.fastAt = now - gapMs;
    state.slowAt = now - gapMs;
    state.baselineAt = now - gapMs;
    mod.updateEmotion(0, SID, UID, [{ type: label, intensity }]);
    return { ...mod.getEmotionState(SID, UID).slow };
}

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function show(tag, slow) {
    const pick = ['happy', 'sad', 'dependent', 'calm'].map(k => `${k}=${slow[k].toFixed(3)}`).join(' ');
    console.log(`${tag.padEnd(26)} ${pick}`);
}

function main() {
    const mod = makeModule();
    show('初始', mod.getEmotionState(SID, UID).slow);

    // 阶段一：连续 50 轮正向互动（间隔 1 分钟）
    for (let i = 0; i < 50; i++) step(mod, 'happy', MIN);
    const afterWarm = step(mod, 'happy', MIN);
    show('50 轮正向之后', afterWarm);

    // 阶段二：10 轮负面（失约/冷淡）
    for (let i = 0; i < 10; i++) step(mod, 'sad', MIN);
    const afterBad = step(mod, 'sad', MIN);
    show('10 轮负面之后', afterBad);

    // 阶段三：闲置 3 天再回来（无信号，只有时间投影）
    const state = mod.getEmotionState(SID, UID);
    const projected = mod.projectState(state, Date.now() + 3 * DAY);
    show('闲置 3 天（投影）', projected.slow);

    // 阶段四：再 20 轮正向，看恢复多少
    mod.advanceState(state);
    for (let i = 0; i < 20; i++) {
        step(mod, 'happy', MIN);
        if (i % 4 === 0) {
            const now = mod.getEmotionState(SID, UID);
            console.log(`  [阶段四 +${i}] fast.sad=${now.fast.sad.toFixed(3)} slow.sad=${now.slow.sad.toFixed(3)} slow.happy=${now.slow.happy.toFixed(3)}`);
        }
    }
    const afterRecover = step(mod, 'happy', MIN);
    show('再 20 轮正向之后', afterRecover);

    console.log('');
    const base = 0.1;
    console.log(`[判读] 50 轮正向让慢层 happy 从 ${base.toFixed(3)} 抬到 ${afterWarm.happy.toFixed(3)}（+${(afterWarm.happy - base).toFixed(3)}）`);
    console.log(`[判读] 10 轮负面把它压到 ${afterBad.happy.toFixed(3)}，同时 sad=${afterBad.sad.toFixed(3)}`);
    console.log(`[判读] 闲置 3 天后 happy 回落到 ${projected.slow.happy.toFixed(3)}（回不到 ${base.toFixed(3)} 才算真的被改写）`);
    console.log(`[判读] 再 20 轮正向回到 ${afterRecover.happy.toFixed(3)}`);
}

main();

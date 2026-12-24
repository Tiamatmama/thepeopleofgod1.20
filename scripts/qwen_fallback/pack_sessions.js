'use strict';

/**
 * 按会话打包训练样本（条件化 SFT）
 *
 * 数据来源：data/datasets/qwen06b-fallback-keep-clean.jsonl（keep 判定 + 空转纠正后的标签）
 * 产物：    data/datasets/qwen06b-fallback-packed.jsonl
 *
 * 三条规则（来自前面的验证结论）：
 *   1. 条件化：情绪标签必须放进 prompt 首行。验证显示文本侧学不到标签，
 *      若让模型自己判断情绪，只会退化成「一直 calm」；放进输入才是它学得会的部分。
 *   2. 中文占比过滤：calm 类的判别词全是 re/or/st 这类英文碎片，
 *      说明 QQ 语料混进英文与代码，这类样本对中文对话训练是噪声。
 *   3. 2~3 轮打包：一条样本带前 1~2 轮历史，拼法复刻 localLLM.buildPrompt
 *      （420 字总预算、最近用户消息 260 字、更早 90 字、最多 6 轮），保证训练与上线同格式。
 *
 * 用法：
 *   node scripts/qwen_fallback/pack_sessions.js --dry    # 只看过滤统计
 *   node scripts/qwen_fallback/pack_sessions.js          # 正式打包
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-keep-clean.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-packed.jsonl');
const STATS = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-packed.stats.json');

const HEADER = '请用简短自然的中文接着对话，只输出回复正文。';
const MAX_PROMPT_CHARS = 420;   // 与 buildPrompt 的总预算一致
const RECENT_CHARS = 260;       // 最近一条用户消息的上限
const EARLIER_CHARS = 90;       // 更早用户消息的上限
const MAX_TURNS = 6;            // 历史最多 6 轮
const WINDOW_MIN = 2;           // 一条样本至少含 2 轮（1 轮历史 + 1 轮目标）

const CN = { happy: '开心', sad: '难过', shy: '害羞', anxious: '焦虑',
    jealous: '吃醋', dependent: '依赖', calm: '平静' };

// 汉字占比：汉字数 / 非空白字符数。英文、代码、URL 都会把它拉低。
function cnRatio(text) {
    const s = String(text || '').replace(/\s+/g, '');
    if (!s) return 0;
    const cn = (s.match(/[\u4e00-\u9fff]/g) || []).length;
    return cn / s.length;
}

function cnCount(text) {
    return (String(text || '').match(/[\u4e00-\u9fff]/g) || []).length;
}

// 过滤判据：判的是「这条样本能不能教中文情绪表达」
// 1) 回复汉字 < 4 且长度 ≥ 8 → 英文/代码/表情堆，教不出中文语气
// 2) 回复汉字占比 < 0.4 → 中英混杂但英文为主，同上
// 3) 用户侧汉字占比 < 0.15 → 几乎纯英文/代码；阈值不放宽到 0.3，
//    因为「用户说英文、她回中文」的样本仍然有效，只是剔掉极端情况
function keepRecord(rec) {
    const resp = rec.response || '';
    const userLine = lastUserLine(rec.prompt);
    const reason = [];
    if (resp.length >= 8 && cnCount(resp) < 4) reason.push('回复几乎无中文');
    if (resp.length >= 8 && cnRatio(resp) < 0.4) reason.push('回复中文占比过低');
    if (userLine.length >= 10 && cnRatio(userLine) < 0.15) reason.push('用户纯英文或代码');
    return { ok: reason.length === 0, reason: reason.join('/'), userLine };
}

function lastUserLine(prompt) {
    const lines = String(prompt || '').split('\n').reverse();
    for (const line of lines) {
        if (line.startsWith('用户：')) return line.slice(3);
    }
    return '';
}

function emotionPrefix(rec) {
    const label = (rec.labels || ['calm'])[0] || 'calm';
    const name = CN[label] || '平静';
    const intensity = Number.isFinite(Number(rec.intensity)) ? Number(rec.intensity) : 0.5;
    return `当前情绪：${name}(${intensity.toFixed(1)})`;
}

// 语气强度代理：从回复文本里读「这句话说得多用力」，作为强度重采样的依据。
// 云端标注的强度是常量（calm 全 0.2、其余全 0.5），直接照抄等于这一维没有信息；
// 让强度落在文本上，模型才有机会学到「强度高低 → 语气轻重」。
const BOOSTERS = '呀呢吧嘛啦哦噢唔诶唉哼喵噗嘁欸呐咯嘞哇';
const SOFTENERS = ['算了', '懒得', '随便', '都行'];
// 注意基准往 0.65 取、区间夹在 0.45~0.95：线上 emotion.js 的强度来自快层投影，
// calm 基线本身就有 0.8，其余标签命中信号后也在 0.5~0.95。若训练里给 calm 0.2~0.3，
// 模型会把「平静」和「低强度」绑死，线上给它 0.8 反而成了没见过的组合。
function intensityProxy(text, label) {
    const s = String(text || '');
    let score = 0.65;
    score += Math.min(0.20, (s.match(/[！!]/g) || []).length * 0.08);
    score -= Math.min(0.15, (s.match(/…|\.{3}/g) || []).length * 0.06);
    const particles = [...s].filter((ch) => BOOSTERS.includes(ch)).length;
    score += Math.min(0.15, particles * 0.04);
    if (SOFTENERS.some((w) => s.includes(w))) score -= 0.08;
    if (s.length <= 8) score -= 0.06;
    else if (s.length >= 28) score += 0.05;
    // 标签先验只做轻微方向修正，不制造「某类必然低强度」
    if (label === 'calm') score -= 0.10;
    else if (label === 'sad' || label === 'jealous' || label === 'anxious') score += 0.05;
    return Math.min(0.95, Math.max(0.45, Math.round(score * 20) / 20));
}

// 会话内平滑：同一个人不会这句话 0.45、下句话 0.95。
// 以本轮代理为主（0.65）、上一轮为辅，既贴合这句话的语气，又不让强度在序列里乱跳。
function smoothIntensity(prev, raw) {
    if (prev === null) return raw;
    return Math.min(0.95, Math.max(0.45, Math.round((prev * 0.35 + raw * 0.65) * 20) / 20));
}

// 强度分布摘要：重采样前后各出一份，用来确认「不再是一条常量」
function summarizeIntensity(values) {
    const nums = values.filter((v) => Number.isFinite(Number(v))).map(Number);
    if (!nums.length) return null;
    const mean = nums.reduce((s, v) => s + v, 0) / nums.length;
    const sd = Math.sqrt(nums.reduce((s, v) => s + (v - mean) ** 2, 0) / nums.length);
    const buckets = {};
    nums.forEach((v) => { const k = v.toFixed(1); buckets[k] = (buckets[k] || 0) + 1; });
    return {
        n: nums.length,
        mean: Number(mean.toFixed(3)),
        sd: Number(sd.toFixed(3)),
        min: Math.min(...nums),
        max: Math.max(...nums),
        distinct: new Set(nums).size,
        buckets
    };
}

// 复刻 buildPrompt 的预算：从最近往前累加，最近一条 260、更早 90、总 420、最多 6 轮
// 注意把 HEADER、情绪前缀、每轮「用户：」「你：」与换行的开销一起算进去，
// 否则拼出来的 prompt 会超过 420 字，与线上实际预算不一致。
function buildPrompt(turns) {
    // turns: [{ user, reply, rec }]，最后一项是目标轮
    const prefix = emotionPrefix(turns[turns.length - 1].rec);
    const overhead = HEADER.length + prefix.length + 2;
    let budget = MAX_PROMPT_CHARS - overhead;
    const picked = [];
    for (let i = turns.length - 1; i >= 0 && picked.length < MAX_TURNS; i--) {
        const isRecent = i === turns.length - 1;
        const cap = isRecent ? RECENT_CHARS : EARLIER_CHARS;
        const user = String(turns[i].user || '').slice(0, cap);
        const reply = isRecent ? '' : String(turns[i].reply || '');
        const cost = user.length + reply.length + 8; // 「用户：」「你：」与换行
        if (cost > budget && picked.length > 0) break;
        budget -= cost;
        picked.unshift({ user, reply, isRecent });
    }
    if (picked.length < 2) return null;
    const body = [];
    picked.forEach((t) => {
        if (t.isRecent) body.push(prefix);
        body.push(`用户：${t.user}`);
        body.push(t.isRecent ? '你：' : `你：${t.reply}`);
    });
    return `${HEADER}\n${body.join('\n')}`;
}

function parseArgs(argv) {
    const args = { dry: false, resampleIntensity: true };
    argv.forEach((a) => {
        if (a === '--dry') args.dry = true;
        if (a === '--no-intensity-resample') args.resampleIntensity = false;
    });
    return args;
}

function main() {
    const args = parseArgs(process.argv.slice(2));

    const bySession = new Map();
    for (const line of fs.readFileSync(IN, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(rec);
    }

    const filtered = [];
    const reasons = {};
    const kept = [];
    bySession.forEach((items, session) => {
        items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
        const clean = [];
        items.forEach((rec) => {
            const check = keepRecord(rec);
            if (!check.ok) {
                filtered.push({ session, response: rec.response, reason: check.reason, r: cnRatio(rec.response) });
                reasons[check.reason] = (reasons[check.reason] || 0) + 1;
                return;
            }
            clean.push({ ...rec, userLine: check.userLine });
        });
        if (clean.length) kept.push([session, clean]);
    });

    const totalIn = [...bySession.values()].reduce((s, v) => s + v.length, 0);
    console.log(`[过滤] 输入 ${totalIn}，剔除 ${filtered.length}（${((filtered.length / totalIn) * 100).toFixed(1)}%）`);
    console.log('[过滤] 原因分布 ' + JSON.stringify(reasons, null, 0));
    if (filtered.length) {
        console.log('[过滤] 样例（前 5 条）');
        filtered.slice(0, 5).forEach((f) => {
            console.log(`   - ${f.reason} | 中文占比 ${f.r.toFixed(2)} | ${String(f.response).slice(0, 40)}`);
        });
    }
    if (args.dry) return;

    // 打包：每条目标轮生成一条样本，历史取前 1~2 轮 → 窗口 2~3 轮
    const rows = [];
    let single = 0;
    let pair = 0;
    let triple = 0;
    let skippedBudget = 0;
    kept.forEach(([session, items]) => {
        // 强度重采样按会话平滑，prev 每会话重置
        let prevIntensity = null;
        for (let i = 0; i < items.length; i++) {
            if (i + 1 < WINDOW_MIN) { single += 1; continue; } // 首轮没有历史，跳过
            // 窗口 2~3 轮：历史够长就取 3 轮（2 轮历史 + 目标轮），否则 2 轮
            const windowLen = Math.min(3, i + 1);
            const start = i - windowLen + 1;
            // 窗口内去重：同一句用户消息被记成两条时，丢掉较早的那条（目标轮永远保留），
            // 否则历史里会出现「用户：X / 你：… / 用户：X」，等于教模型复读
            const windowItems = [];
            const slice = items.slice(start, i + 1);
            slice.forEach((rec, idx) => {
                const isTarget = idx === slice.length - 1;
                const prev = windowItems[windowItems.length - 1];
                if (!isTarget && prev && prev.userLine === rec.userLine) return;
                windowItems.push(rec);
            });
            const turns = windowItems.map((rec) => ({
                user: rec.userLine,
                reply: rec.response,
                rec
            }));
            const target = items[i];
            const label = (target.labels || ['calm'])[0];
            // 重采样必须先于 buildPrompt：情绪行拼的是 target.intensity，晚一步就等于没改
            if (args.resampleIntensity) {
                if (Number.isFinite(Number(target.intensity))) target.intensityLabel = Number(target.intensity);
                const raw = intensityProxy(target.response, label);
                target.intensity = smoothIntensity(prevIntensity, raw);
                prevIntensity = target.intensity;
            }
            const prompt = buildPrompt(turns);
            if (!prompt) { skippedBudget += 1; continue; }
            const id = crypto.createHash('sha1').update(`${prompt}\x00${target.response}`).digest('hex').slice(0, 12);
            rows.push({
                id,
                session,
                ts: target.ts,
                prompt,
                response: target.response,
                labels: target.labels || ['calm'],
                intensity: target.intensity,
                intensity_label: target.intensityLabel,
                window: turns.length,
                keep: target.keep
            });
            if (turns.length >= 3) triple += 1; else pair += 1;
        }
    });

    fs.writeFileSync(OUT, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
    const stats = {
        input: totalIn,
        filtered: filtered.length,
        filtered_reasons: reasons,
        packed: rows.length,
        window_2: pair,
        window_3: triple,
        skipped_no_history: single,
        skipped_budget: skippedBudget,
        sessions: kept.length,
        by_label: rows.reduce((acc, r) => {
            const k = r.labels[0];
            acc[k] = (acc[k] || 0) + 1;
            return acc;
        }, {}),
        avg_prompt_chars: Number((rows.reduce((s, r) => s + r.prompt.length, 0) / Math.max(1, rows.length)).toFixed(1)),
        avg_response_chars: Number((rows.reduce((s, r) => s + r.response.length, 0) / Math.max(1, rows.length)).toFixed(1)),
        intensity_resampled: args.resampleIntensity,
        intensity_before: summarizeIntensity(rows.map(r => r.intensity_label)),
        intensity_after: summarizeIntensity(rows.map(r => r.intensity))
    };
    fs.writeFileSync(STATS, JSON.stringify(stats, null, 2));
    console.log('[打包] ' + JSON.stringify(stats, null, 0));
    console.log('[落盘] ' + OUT);
}

main();

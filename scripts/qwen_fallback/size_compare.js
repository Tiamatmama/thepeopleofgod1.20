'use strict';

/**
 * 参数量对照实验：Qwen3-0.6B 本机 vs 云端大模型，同一批提示词各生成一遍
 *
 * 比三件事：
 *   1. 表达量：字数、句子数
 *   2. 语气丰富度：语气词密度、用到的不同情绪词种类
 *   3. 「像不像同一个人」：同一会话相邻两轮的输出相似度（字符二元组 Jaccard），
 *      并与跨会话随机配对做对照——差值越大说明人格一致性越强
 *
 * 用法：
 *   node scripts/qwen_fallback/size_compare.js --sessions 3     # 小批试跑
 *   node scripts/qwen_fallback/size_compare.js --sessions 25    # 正式（本机模型较慢）
 */

const fs = require('fs');
const path = require('path');
const localLLM = require('../../src/core/localLLM');
const { UnifiedAPI } = require('../../src/core/api');

const ROOT = path.join(__dirname, '..', '..');
const IN = path.join(ROOT, 'data', 'datasets', 'qwen06b-fallback-labeled.jsonl');
const OUT = path.join(ROOT, 'data', 'datasets', 'size-compare.json');

const PARTICLES = '呀呢吧嘛啦哦噢唔诶唉哼喵噗嘁欸呐咯嘞哇';
const EMOTION_WORDS = {
    happy: ['开心', '高兴', '喜欢', '哈哈', '好耶', '棒'],
    sad: ['难过', '伤心', '失望', '委屈', '算了'],
    shy: ['害羞', '脸红', '不好意思', '别看', '讨厌'],
    anxious: ['担心', '害怕', '不安', '怎么办', '会不会'],
    jealous: ['吃醋', '别人', '凭什么', '和谁'],
    dependent: ['陪我', '别走', '想你', '别丢下'],
    calm: ['嗯', '好', '知道了', '行']
};

function parseArgs(argv) {
    const args = { sessions: 25, seed: 20261218 };
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--sessions' && argv[i + 1]) {
            args.sessions = Math.max(1, parseInt(argv[++i], 10) || 25);
        } else if (argv[i] === '--seed' && argv[i + 1]) {
            args.seed = parseInt(argv[++i], 10) || 20261218;
        }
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

// 取每个会话里最后两条 assistant 样本（同一段对话的相邻两轮）
function pickPrompts(limit, seed) {
    const bySession = new Map();
    for (const line of fs.readFileSync(IN, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (!rec.prompt || !rec.response) continue;
        const key = rec.session || '?';
        if (!bySession.has(key)) bySession.set(key, []);
        bySession.get(key).push(rec);
    }
    const usable = [...bySession.values()]
        .map(items => items.sort((a, b) => (a.ts || 0) - (b.ts || 0)).slice(-2))
        .filter(items => items.length === 2);
    const rand = mulberry32(seed);
    return usable.sort(() => rand() - 0.5).slice(0, limit);
}

function bigrams(text) {
    const set = new Set();
    const clean = text.replace(/\s+/g, '');
    for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
    return set;
}

function jaccard(a, b) {
    if (!a.size || !b.size) return 0;
    let inter = 0;
    a.forEach(item => { if (b.has(item)) inter += 1; });
    return inter / (a.size + b.size - inter);
}

function describe(text) {
    if (!text) return { length: 0, sentences: 0, particle_density: 0, emotion_kinds: 0 };
    const length = text.length;
    const sentences = text.split(/[。！？…]/).filter(s => s.trim()).length || 1;
    const particles = [...PARTICLES].reduce((sum, ch) => sum + (text.split(ch).length - 1), 0);
    const kinds = Object.values(EMOTION_WORDS)
        .filter(words => words.some(word => text.includes(word))).length;
    return {
        length,
        sentences,
        particle_density: Number((particles / length).toFixed(4)),
        emotion_kinds: kinds
    };
}

async function generateCloud(api, prompt) {
    const result = await api.callAPI(
        [
            { role: 'system', content: '请用简短自然的中文接着对话，只输出回复正文。' },
            { role: 'user', content: prompt }
        ],
        null,
        { temperature: 0.7, maxTokens: 120 }
    );
    const choice = result && result.choices && result.choices[0];
    return (choice && choice.message && choice.message.content || '').trim();
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    if (!localLLM.isEnabled()) {
        console.error('[错误] 本机兜底模型未启用（LOCAL_LLM_FALLBACK=0）');
        process.exit(1);
    }

    const groups = pickPrompts(args.sessions, args.seed);
    console.log(`[样本] ${groups.length} 个会话，每个取相邻两轮 → ${groups.length * 2} 次生成/模型`);

    const api = new UnifiedAPI();
    const rows = [];

    for (let i = 0; i < groups.length; i++) {
        const pair = groups[i];
        const sessionId = pair[0].session;
        const outputs = { local: [], cloud: [] };

        for (const rec of pair) {
            // 本机模型同一时刻只能跑一个，天然串行
            const localText = await localLLM.complete(rec.prompt) || '';
            let cloudText = '';
            try {
                cloudText = await generateCloud(api, rec.prompt);
            } catch (error) {
                console.warn(`[云端失败] ${error.message}`);
            }
            outputs.local.push(localText);
            outputs.cloud.push(cloudText);
        }

        rows.push({ session: sessionId, outputs });
        console.log(`[进度] ${i + 1}/${groups.length} ${sessionId.slice(0, 28)}`);
    }

    const summarize = model => {
        const texts = rows.flatMap(r => r.outputs[model]).filter(Boolean);
        const stats = texts.map(describe);
        const pairs = rows
            .filter(r => r.outputs[model][0] && r.outputs[model][1])
            .map(r => jaccard(bigrams(r.outputs[model][0]), bigrams(r.outputs[model][1])));
        // 对照：不同会话之间的相似度
        const cross = [];
        for (let i = 0; i < rows.length; i++) {
            for (let j = i + 1; j < rows.length; j++) {
                const a = rows[i].outputs[model][0];
                const b = rows[j].outputs[model][0];
                if (a && b) cross.push(jaccard(bigrams(a), bigrams(b)));
            }
        }
        const mean = arr => (arr.length ? arr.reduce((s, v) => s + v, 0) / arr.length : 0);
        return {
            generated: texts.length,
            avg_length: Number(mean(stats.map(s => s.length)).toFixed(1)),
            avg_sentences: Number(mean(stats.map(s => s.sentences)).toFixed(2)),
            particle_density: Number(mean(stats.map(s => s.particle_density)).toFixed(4)),
            emotion_kinds: Number(mean(stats.map(s => s.emotion_kinds)).toFixed(2)),
            same_session_similarity: Number(mean(pairs).toFixed(4)),
            cross_session_similarity: Number(mean(cross).toFixed(4)),
            persona_gap: Number((mean(pairs) - mean(cross)).toFixed(4))
        };
    };

    const report = {
        sessions: rows.length,
        local_model: 'qwen3-0.6b (llm.asm, Q8_0)',
        cloud_model: '当前全局通道',
        local: summarize('local'),
        cloud: summarize('cloud')
    };

    fs.writeFileSync(OUT, JSON.stringify({ report, rows }, null, 2));
    console.log('[结果] ' + JSON.stringify(report));
    console.log('[写出] ' + OUT);
}

main().catch(error => {
    console.error('[失败]', error.message);
    process.exit(1);
});

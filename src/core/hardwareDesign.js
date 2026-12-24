'use strict';

// 硬件建模的文字入口：一句话 → 参数 spec → 调硬件通道构建 → 可读回执。
// 只做一轮转换（不迭代），失败原因原样带回页面；不落记忆、不接角色。

const TYPES = ['phone-stand', 'gear', 'assembly', 'hydrant', 'impeller'];
const DEFAULT_TYPE = 'phone-stand';
const MAX_PROMPT = 300;
const NUM_MIN = 0.5;
const NUM_MAX = 400;

function normalizeEndpoint(url) {
    const value = String(url || '').trim();
    if (!value) return '';
    return /\/chat\/completions\/?$/.test(value) ? value : `${value.replace(/\/+$/, '')}/chat/completions`;
}

function resolveModel() {
    const channel = String(process.env.DESIGN_API_CHANNEL || process.env.CURRENT_API || 'doubao').trim();
    const map = {
        doubao: {
            url: normalizeEndpoint(process.env.DOUBAO_API_URL),
            key: process.env.DOUBAO_BEARER_TOKEN || '',
            model: process.env.DOUBAO_MODEL_ID || '',
        },
        deepseek: {
            url: normalizeEndpoint(process.env.DEEPSEEK_API_URL),
            key: process.env.DEEPSEEK_BEARER_TOKEN || '',
            model: process.env.DEEPSEEK_MODEL_ID || '',
        },
        qwen: {
            url: normalizeEndpoint(process.env.QWEN_API_URL),
            key: process.env.QWEN_API_KEY || '',
            model: process.env.QWEN_MODEL_ID || '',
        },
    };
    const config = map[channel];
    if (!config) throw new Error(`未知建模通道 ${channel}（可用 doubao / deepseek / qwen）`);
    if (!config.url || !config.key || !config.model) {
        throw new Error(`建模通道 ${channel} 未配置完整（需要 URL / KEY / MODEL）`);
    }
    return Object.assign({ channel }, config);
}

function channelBase() {
    return String(process.env.HARDWARE_MODEL_URL || 'http://localhost:41900').replace(/\/+$/, '');
}

function extractJson(text) {
    const source = String(text || '');
    const fenced = source.match(/```(?:json)?\s*([\s\S]*?)```/i);
    const raw = fenced ? fenced[1] : source;
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('模型没有返回 JSON 对象');
    return JSON.parse(raw.slice(start, end + 1));
}

function sanitizeName(name) {
    const base = String(name || '')
        .replace(/[^A-Za-z0-9_-]/g, '-')
        .slice(0, 36)
        .replace(/^-+|-+$/g, '');
    if (!base) return 'chat-part';
    return base.startsWith('chat-') ? base : `chat-${base}`;
}

function clampNumber(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return null;
    return Math.min(NUM_MAX, Math.max(NUM_MIN, Math.round(n * 100) / 100));
}

// 只收自己认识的字段：类型白名单 + 数字钳制 + 名字转 ASCII，其余一律丢掉。
function composeSpec(parsed) {
    if (!parsed || typeof parsed !== 'object') throw new Error('模型返回的不是对象');
    const type = TYPES.includes(String(parsed.type || '').trim()) ? String(parsed.type).trim() : DEFAULT_TYPE;
    const spec = { name: sanitizeName(parsed.name), type, unit: 'mm' };
    for (const [key, value] of Object.entries(parsed)) {
        if (key === 'name' || key === 'unit' || key === 'type' || key === 'rationale') continue;
        if (key === 'components') continue;
        const numeric = clampNumber(value);
        if (numeric !== null) spec[key] = numeric;
    }
    return spec;
}

function buildPrompt(goal) {
    const system = [
        '你是硬件建模助手：把用户的一句话变成几何编译器的参数 JSON，只输出 JSON，不写解释、不写代码。',
        '字段：type、name、unit="mm"，其余是尺寸（单位 mm，0.5~400）。',
        'type 只能是：phone-stand（手机支架，width/depth/height/baseThickness/backThickness/lipThickness/lipHeight）、',
        'gear（直齿轮，teeth/outerRadius/rootRadius/depth）、hydrant（镂空消防栓，outerRadius/innerRadius/height/baseRadius/baseHeight/windowCount）、',
        'impeller（离心叶轮，outerRadius/hubRadius/height/bladeCount/bladeThickness/boreRadius）、',
        'assembly（装配体，不要自己输出，交给用户用页面上的构建按钮）。',
        '尺寸要给真实可打印的量级；不要输出负数、文本字段或文件路径。可以附带 "rationale": 一句话理由。',
    ].join('\n');
    return [
        { role: 'system', content: system },
        { role: 'user', content: `用户想要：${goal}\n只返回 JSON。` },
    ];
}

async function askModel(config, messages) {
    const response = await fetch(config.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${config.key}` },
        body: JSON.stringify({ model: config.model, messages, temperature: 0.4, max_tokens: 500, stream: false }),
        signal: AbortSignal.timeout(60000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        const detail = data && (data.error && (data.error.message || data.error) || data.message);
        throw new Error(`模型调用失败 HTTP ${response.status}${detail ? `：${detail}` : ''}`);
    }
    const content = data && data.choices && data.choices[0] && data.choices[0].message
        ? data.choices[0].message.content
        : '';
    if (!content) throw new Error('模型返回为空');
    return content;
}

async function buildViaChannel(spec) {
    const headers = { 'content-type': 'application/json' };
    const token = String(process.env.HARDWARE_MODEL_TOKEN || '').trim();
    if (token) headers.authorization = `Bearer ${token}`;
    const response = await fetch(`${channelBase()}/v1/build`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ spec }),
        signal: AbortSignal.timeout(120000),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
        throw new Error((data && data.error) || `硬件通道 HTTP ${response.status}`);
    }
    return data;
}

function describeReceipt(receipt) {
    const bbox = Array.isArray(receipt.bbox) ? receipt.bbox.join(' × ') : '?';
    return `${receipt.part}（${receipt.type}）· ${bbox} ${receipt.unit || 'mm'} · ${receipt.volumeCm3} cm³ · ${receipt.triangles} 面`;
}

async function designFromText(goal, options = {}) {
    const text = String(goal || '').trim();
    if (!text) throw new Error('先说一句你想做什么');
    if (text.length > MAX_PROMPT) throw new Error(`描述太长了（上限 ${MAX_PROMPT} 字）`);
    const config = resolveModel();
    const content = await askModel(config, buildPrompt(text));
    const parsed = extractJson(content);
    if (options.type && TYPES.includes(String(options.type))) parsed.type = String(options.type);
    const spec = composeSpec(parsed);
    const receipt = await buildViaChannel(spec);
    const rationale = parsed.rationale ? String(parsed.rationale).slice(0, 300) : '';
    return {
        reply: describeReceipt(receipt),
        rationale,
        spec,
        receipt,
        model: `${config.channel}:${config.model}`,
    };
}

module.exports = { designFromText, composeSpec, extractJson, sanitizeName, describeReceipt, TYPES };

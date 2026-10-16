'use strict';
// 🏗 非破坏性咨询：把一份「方案」交给编程沙箱（编程团队），用多人格讨论（discuss）
// 从工程视角评审。除传入的方案文件外，人格还能用一组「只读工具」真实读项目代码，
// 把断言落在证据（文件路径 + 行号）上。全过程只读，讨论结果只打印到控制台，不写业务盘。
//
// 用法（项目根目录）：
//   node scripts/ask-coding-team.js <方案文件路径>
// 可选（环境变量）：
//   PLAN_FILE=路径        等价于第一个参数
//   TOPIC=议题文本         覆盖默认议题（默认「评审……三个方向的优先级与工程可行性」）
//   PERSONAS=architect,security,product   只叫这几个人格（默认全员）
//   ROUNDS=1|2|3          讨论轮数（默认 1）
//   READ=0                关闭只读工具（退化为纯文本讨论，与改造前一致）
//   SANDBOX_ROOT=路径      只读工具的根目录（默认=当前项目根）；评审外部项目时指向该项目根

const fs = require('fs');
const path = require('path');
require('../src/core/config');

const CodingTeam = require('../src/core/codingTeam');
const { UnifiedAPI } = require('../src/core/api');
const SkillLibrary = require('../src/core/skills');

const planFile = process.argv[2] || process.env.PLAN_FILE || '';
if (!planFile) {
    console.error('缺少方案文件路径：node scripts/ask-coding-team.js <file>');
    process.exit(1);
}
const plan = fs.readFileSync(path.resolve(planFile), 'utf8').trim();
if (!plan) {
    console.error('方案文件为空：' + planFile);
    process.exit(1);
}

const personaIds = String(process.env.PERSONAS || '')
    .split(',').map(s => s.trim()).filter(Boolean);
const rounds = Math.max(1, Math.min(parseInt(process.env.ROUNDS || '1', 10) || 1, 3));

// ---- 只读工具：限定在只读根目录内，供人格发言时读取真实代码（只读，绝不写）----
// 默认根 = 当前项目；评审外部项目时用 SANDBOX_ROOT 指向该项目根（仍钉在根内，防越界）
const ROOT = path.resolve(process.env.SANDBOX_ROOT || path.join(__dirname, '..'));
// 遍历/搜索时跳过的重目录与大文件类型，避免把 node_modules 之类读爆
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage']);
const TEXT_EXTS = new Set(['.js', '.json', '.md', '.ts', '.mjs', '.cjs', '.txt', '.yml', '.yaml', '.py']);
const MAX_FILE_BYTES = 400 * 1024;

// 把用户/模型给的路径钉在项目根目录内，越界（.. 逃逸或绝对路径跑到外面）直接拒绝
function safeResolve(p) {
    const abs = path.resolve(ROOT, String(p == null ? '.' : p));
    const rel = path.relative(ROOT, abs);
    if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) {
        throw new Error(`路径越界（只允许项目根目录内）：${p}`);
    }
    return abs;
}

function relOf(abs) {
    return path.relative(ROOT, abs).split(path.sep).join('/');
}

// 读文件（可选行范围），输出带行号，便于人格引用「文件:行」
function readFileTool({ path: p, startLine, endLine } = {}) {
    const abs = safeResolve(p);
    const stat = fs.statSync(abs);
    if (!stat.isFile()) throw new Error(`不是文件：${p}`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`文件过大（${stat.size} 字节），请改用 search_code 或缩小范围：${p}`);
    const lines = fs.readFileSync(abs, 'utf8').split('\n');
    const from = Math.max(1, parseInt(startLine, 10) || 1);
    const to = Math.min(lines.length, parseInt(endLine, 10) || lines.length);
    const body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n');
    return `# ${relOf(abs)}（第 ${from}-${to} 行，共 ${lines.length} 行）\n${body}`;
}

// 列目录树（限制深度与条数）
function listFilesTool({ path: p = '.', depth } = {}) {
    const abs = safeResolve(p);
    const maxDepth = Math.max(1, Math.min(parseInt(depth, 10) || 2, 4));
    const out = [];
    const walk = (dir, d) => {
        if (d > maxDepth || out.length > 400) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { return; }
        for (const e of entries) {
            if (SKIP_DIRS.has(e.name) || out.length > 400) continue;
            const rel = relOf(path.join(dir, e.name));
            out.push(e.isDirectory() ? `${rel}/` : rel);
            if (e.isDirectory()) walk(path.join(dir, e.name), d + 1);
        }
    };
    walk(abs, 1);
    return out.length ? out.join('\n') : `（空目录：${relOf(abs)}）`;
}

// 按正则搜代码（跨文本文件，跳过重目录/大文件），返回「文件:行: 内容」
function searchCodeTool({ pattern, path: p = '.', maxResults } = {}) {
    const src = String(pattern || '');
    if (!src) throw new Error('缺少 pattern');
    let re;
    try { re = new RegExp(src, 'i'); } catch (error) { throw new Error(`正则非法：${error.message}`); }
    const abs = safeResolve(p);
    const limit = Math.max(1, Math.min(parseInt(maxResults, 10) || 40, 200));
    const hits = [];
    const scanFile = (full) => {
        if (hits.length >= limit) return;
        if (!TEXT_EXTS.has(path.extname(full))) return;
        let stat; try { stat = fs.statSync(full); } catch (error) { return; }
        if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return;
        let text; try { text = fs.readFileSync(full, 'utf8'); } catch (error) { return; }
        const rel = relOf(full);
        const lines = text.split('\n');
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
            if (re.test(lines[i])) hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
        }
    };
    const walk = (dir) => {
        if (hits.length >= limit) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { return; }
        for (const e of entries) {
            if (hits.length >= limit) return;
            if (SKIP_DIRS.has(e.name)) continue;
            const full = path.join(dir, e.name);
            if (e.isDirectory()) walk(full); else scanFile(full);
        }
    };
    if (fs.statSync(abs).isFile()) scanFile(abs); else walk(abs);
    return hits.length ? hits.join('\n') : `（未找到匹配：${src}）`;
}

async function readToolExecute(name, args) {
    const a = (args && typeof args === 'object') ? args : {};
    console.log(`[只读工具] ${name}(${JSON.stringify(a)})`);
    switch (name) {
        case 'read_file': return readFileTool(a);
        case 'list_files': return listFilesTool(a);
        case 'search_code': return searchCodeTool(a);
        default: return `（未知只读工具：${name}）`;
    }
}

const READ_TOOLS = {
    definitions: [
        {
            type: 'function',
            function: {
                name: 'read_file',
                description: '读取项目内某个文件的正文（可指定起止行），返回带行号的内容。用于核对代码事实。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '相对于项目根目录的文件路径，如 src/core/codingTeam.js' },
                        startLine: { type: 'integer', description: '起始行（从 1 开始，可选）' },
                        endLine: { type: 'integer', description: '结束行（含，可选；省略则读到文件末尾）' }
                    },
                    required: ['path']
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'list_files',
                description: '列出项目内某个目录的文件/子目录（限制深度），用于确认文件是否存在、结构如何。',
                parameters: {
                    type: 'object',
                    properties: {
                        path: { type: 'string', description: '相对于项目根目录的目录路径，默认项目根 "."' },
                        depth: { type: 'integer', description: '递归深度，1-4，默认 2' }
                    },
                    required: []
                }
            }
        },
        {
            type: 'function',
            function: {
                name: 'search_code',
                description: '在项目文本文件里按正则搜索，返回「文件:行: 内容」。用于定位某函数/关键字出现在哪里。',
                parameters: {
                    type: 'object',
                    properties: {
                        pattern: { type: 'string', description: '正则表达式（忽略大小写）' },
                        path: { type: 'string', description: '搜索起点（相对项目根目录），默认整个项目' },
                        maxResults: { type: 'integer', description: '最多返回条数，默认 40，上限 200' }
                    },
                    required: ['pattern']
                }
            }
        }
    ],
    execute: readToolExecute
};

// 最小依赖：技能库照常读 skills/ 目录；讨论落盘用一个内存壳（不写业务盘）；
// 主控名字取不到就用默认「她」。模型通道走 UnifiedAPI（当前通道 = .env CURRENT_API）。
const skills = new SkillLibrary(path.join(__dirname, '..'));
const coding = { saveDiscussion: () => {} };
const sessionManager = { getSessionName: () => '' };
const team = new CodingTeam({
    coding,
    skills,
    api: new UnifiedAPI(),
    sessionManager,
    readTools: process.env.READ === '0' ? null : READ_TOOLS
});

(async () => {
    const topic = process.env.TOPIC || '评审《下一阶段深化方案（草案）》：判断三个方向的优先级与工程可行性，指出风险、过度设计与最小落地路径';
    const result = await team.discuss({
        topic,
        context: plan,
        personaIds: personaIds.length ? personaIds : null,
        rounds,
        vote: true
    });

    console.log('=== 多人格讨论 ===');
    for (const t of result.transcript) {
        const to = t.toName ? `→${t.toName}` : '';
        console.log(`\n[${t.persona}${to}] ${t.text}`);
    }
    console.log('\n=== 立场表决 ===');
    for (const v of result.votes) {
        console.log(`${v.persona}：${v.stance}${v.reason ? `（${v.reason}）` : ''}`);
    }
    console.log('\n=== 主控归纳 ===\n' + (result.synthesis || '（无）'));
})().catch((e) => {
    console.error('[coding-team] 失败：', e && e.message ? e.message : e);
    process.exit(1);
});

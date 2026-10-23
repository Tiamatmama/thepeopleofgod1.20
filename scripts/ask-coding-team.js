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
const { createReadTools } = require('../src/core/readTools');
const READ_TOOLS = createReadTools({
    root: process.env.SANDBOX_ROOT || path.join(__dirname, '..'),
    onCall: (name, args) => console.log(`[只读工具] ${name}(${JSON.stringify(args)})`)
});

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

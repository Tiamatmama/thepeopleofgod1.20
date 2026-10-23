'use strict';

// 编程人格进化 CLI（无交互，退出码：0 成功 / 2 输入或状态错误）。
//
// 典型闭环：
//   node scripts/persona-evolve.js record --persona qa --focus 3 --claim "..." --truth "..." \
//        --lesson "..." --source "user-feedback:2026-10-17" --verified
//   node scripts/persona-evolve.js propose --persona qa
//   node scripts/persona-evolve.js approve --id pev-xxxx --by operator
//   node scripts/persona-evolve.js prompt --persona qa     # 看最终被注入的人格提示
//   node scripts/persona-evolve.js rollback --persona qa --by operator

const { PERSONAS } = require('../src/core/codingTeam');
const CodingTeam = require('../src/core/codingTeam');
const { PersonaEvolutionStore } = require('../src/core/personaEvolutionStore');

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq >= 0) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[arg.slice(2)] = next;
      i += 1;
    } else {
      flags[arg.slice(2)] = true;
    }
  }
  return { positional, flags };
}

function personaOf(id) {
  const key = String(id || '').trim().toLowerCase();
  return PERSONAS.find((item) => item.id === key) || null;
}

function requireFlag(flags, key) {
  const value = flags[key];
  if (value === undefined || value === true || String(value).trim() === '') {
    throw new Error(`缺少 --${key}`);
  }
  return String(value).trim();
}

function printChecks(proposal) {
  for (const check of proposal.checks) {
    console.log(`  ${check.ok ? 'PASS' : 'FAIL'} ${check.key}${check.detail ? ` — ${check.detail}` : ''}`);
  }
}

function commandStatus(store) {
  const status = store.status();
  console.log(`dir: ${status.dir}`);
  for (const item of status.personas) {
    const active = item.active ? `${item.active.proposalId} @ ${item.active.appliedAt}` : '无';
    console.log(`${item.personaId}\t教训=${item.lessons}\t撤销=${item.revoked}\t生效补丁=${active}`);
  }
  console.log(`历史补丁=${status.history}`);
}

function commandRecord(store, flags) {
  const persona = personaOf(requireFlag(flags, 'persona'));
  if (!persona) throw new Error(`不认识的编程人格：${flags.persona}`);
  const input = {
    personaId: persona.id,
    focusIndex: flags.focus,
    claim: requireFlag(flags, 'claim'),
    truth: requireFlag(flags, 'truth'),
    lesson: requireFlag(flags, 'lesson'),
    source: requireFlag(flags, 'source'),
    verified: flags.verified === true || flags.verified === 'true'
  };
  const lesson = store.appendLesson(input, { persona });
  console.log(`recorded ${lesson.id} persona=${lesson.personaId} focus=${lesson.focusIndex} attribution=${lesson.attribution}`);
  console.log(`抓点：${lesson.focusText}`);
}

function commandPropose(store, flags) {
  const targets = String(flags.persona || '').trim() === 'all'
    ? PERSONAS
    : [personaOf(requireFlag(flags, 'persona'))].filter(Boolean);
  if (!targets.length) throw new Error(`不认识的编程人格：${flags.persona}`);
  for (const persona of targets) {
    const proposal = store.createProposal(persona.id, { persona });
    console.log(`${proposal.id} persona=${proposal.personaId} verdict=${proposal.verdict} status=${proposal.status}`);
    printChecks(proposal);
    if (proposal.patch.block) {
      console.log('--- 补丁预览 ---');
      console.log(proposal.patch.block);
    }
  }
}

function commandApprove(store, flags) {
  const proposal = store.approve(requireFlag(flags, 'id'), { approvedBy: requireFlag(flags, 'by') });
  console.log(`approved ${proposal.id} persona=${proposal.personaId} appliedAt=${proposal.appliedAt} by=${proposal.approvedBy}`);
}

function commandRollback(store, flags) {
  const result = store.rollback(requireFlag(flags, 'persona'), { by: String(flags.by || '') });
  if (!result.success) throw new Error(result.error);
  console.log(`rolled back persona=${result.personaId} proposal=${result.proposalId}`);
}

function commandRevoke(store, flags) {
  const lessonId = requireFlag(flags, 'id');
  const result = store.revokeLesson(lessonId, { by: String(flags.by || '') });
  console.log(`revoked ${result.id}`);
}

function commandPrompt(store, flags) {
  const persona = personaOf(requireFlag(flags, 'persona'));
  if (!persona) throw new Error(`不认识的编程人格：${flags.persona}`);
  const team = new CodingTeam({
    coding: null,
    skills: null,
    api: null,
    sessionManager: null,
    personaEvolution: store
  });
  console.log(team.buildPersonaPrompt(persona));
}

function main() {
  const { positional, flags } = parseArgv(process.argv.slice(2));
  const command = positional[0] || 'status';
  const store = new PersonaEvolutionStore({
    dir: process.env.CODING_PERSONA_EVOLUTION_DIR || undefined
  });
  switch (command) {
    case 'status': commandStatus(store); break;
    case 'record': commandRecord(store, flags); break;
    case 'propose': commandPropose(store, flags); break;
    case 'approve': commandApprove(store, flags); break;
    case 'rollback': commandRollback(store, flags); break;
    case 'revoke': commandRevoke(store, flags); break;
    case 'prompt': commandPrompt(store, flags); break;
    default:
      console.error(`未知命令：${command}`);
      console.error('可用：status | record | propose | approve | rollback | revoke | prompt');
      process.exitCode = 2;
  }
}

try {
  main();
} catch (error) {
  console.error(`ERROR ${error.message}`);
  process.exitCode = 2;
}

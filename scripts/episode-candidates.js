'use strict';

// 🎬→🧠 剧情集 → 语义记忆候选清单（O5，人工看）。
// 用法：
//   node scripts/episode-candidates.js                 # 全部角色×用户各导一次
//   node scripts/episode-candidates.js --dry-run       # 只打印，不写候选档
//   node scripts/episode-candidates.js --limit 5 --min-chars 80
// 只读 data/episodes，只写 data/episode-candidates；绝不调用记忆模块的写入。

const fs = require('fs');
const path = require('path');

const { normalizeState } = require('../src/core/episodeLog');
const { EpisodeCandidateExporter } = require('../src/core/episodeCandidates');

const ROOT = path.resolve(__dirname, '..');
const EPISODE_DIR = path.join(ROOT, 'data', 'episodes');

function parseArgs(argv) {
  const opts = { dryRun: false, limit: undefined, minChars: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--limit') { opts.limit = argv[i + 1]; i += 1; }
    else if (arg === '--min-chars') { opts.minChars = argv[i + 1]; i += 1; }
  }
  return opts;
}

// 剧情集的目录名/文件名就是归一后的角色键与人键：直接按目录读，不经过 store 再归一一次
// （再归一一次会算出另一份路径，读到的永远是空档）
function listPairs(dir) {
  const pairs = [];
  let roles;
  try {
    roles = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return pairs;
  }
  for (const role of roles) {
    if (!role.isDirectory()) continue;
    let files;
    try {
      files = fs.readdirSync(path.join(dir, role.name));
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      pairs.push({
        roleId: role.name,
        userId: file.slice(0, -'.json'.length),
        file: path.join(dir, role.name, file)
      });
    }
  }
  return pairs;
}

// 读一集的档；坏档只跳过并记日志（真正的备份重建留给 store 下次自己读时做）
function readEpisodes(file) {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(file, 'utf8'))).episodes;
  } catch (error) {
    console.warn(`[剧情候选] 跳过读不动的档 ${path.basename(file)}（${error.code || '解析失败'}）`);
    return null;
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const pairs = listPairs(EPISODE_DIR);
  if (pairs.length === 0) {
    console.log(`[剧情候选] ${path.relative(ROOT, EPISODE_DIR)} 里还没有任何剧情集，没东西可导。`);
    return;
  }

  const exporter = new EpisodeCandidateExporter({});
  let added = 0;
  let touched = 0;

  for (const { roleId, userId, file } of pairs) {
    const episodes = readEpisodes(file);
    if (!episodes) continue;
    const result = exporter.exportFromEpisodes(roleId, userId, episodes, opts);
    if (!result.ok) {
      // 单个失败只跳过，不中断整批
      console.warn(`[剧情候选] 跳过 ${roleId}/${userId}：${result.code}`);
      continue;
    }
    if (result.added > 0) {
      touched += 1;
      added += result.added;
      console.log(`[剧情候选] ${roleId}/${userId} 新增 ${result.added} 条（累计 ${result.total} 条）`);
      for (const item of result.candidates) {
        console.log(`  - [${item.fromSeq}-${item.toSeq}] ${item.title || item.text.slice(0, 20)}`);
      }
    }
  }

  const where = path.relative(ROOT, path.join(ROOT, 'data', 'episode-candidates')).replace(/\\/g, '/');
  console.log(opts.dryRun
    ? `[剧情候选] 试运行：${touched} 份档有新候选（共 ${added} 条），未写盘。`
    : `[剧情候选] 完成：${touched} 份档有更新，共新增 ${added} 条，落在 ${where}/（只出候选，要不要进记忆由人定）。`);
}

if (require.main === module) {
  main();
}

module.exports = { parseArgs, listPairs, readEpisodes };

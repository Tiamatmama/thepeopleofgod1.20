// 🧹 巩固期去重合并 执行器（方向一②）：把「归一化正文完全相同」的情景记忆合并成一条。
// 默认只读——不打 --yes 时只打印「将合并哪些」，零写入；确认无误后加 --yes 才动盘，且写前逐档备份。
// 起步形态 exact（contentHash）：只合完全重复的条目，极性相反/跨归属/pinned/系统条目一律不碰。
//
// 用法：
//   node scripts/dedup-apply.js                 # dry-run，只看计划，不写盘
//   node scripts/dedup-apply.js --yes           # 正式执行（写前备份 <key>.bak-<YYYY-MM-DD>.json）
//   node scripts/dedup-apply.js --rollback <keepId>   # 回滚某次合并（复原被并入条 + 扣回保留条权重）
const fs = require('fs');
const path = require('path');
const MemoryModule = require('../src/core/memory');
const { planDedupMerge } = require('../src/core/memoryConsolidation');

const args = process.argv.slice(2);
const APPLY = args.includes('--yes');
const rollbackIdx = args.indexOf('--rollback');
const ROLLBACK_ID = rollbackIdx >= 0 ? args[rollbackIdx + 1] : null;

function today() {
  return new Date().toISOString().slice(0, 10);
}

const memory = new MemoryModule();
const userMemDir = path.join(memory.storagePath, 'user_memories');
const storeKeys = Object.keys(memory.userMemories);

if (ROLLBACK_ID) {
  // 回滚：先扫出承载该 keep 的分区（保留条本身，或被并入条的 mergedInto 指向它），再定点复原
  let found = false;
  for (const key of storeKeys) {
    const store = memory.getUserMemoryStore(key);
    const hasKeep = store.memories.some(m => m && (
      String(m.id) === String(ROLLBACK_ID)
      || (Array.isArray(m.mergedIds) && m.mergedIds.map(String).includes(String(ROLLBACK_ID)))
    ));
    if (!hasKeep) continue;
    found = true;
    const result = memory.rollbackDedupMerge(key, ROLLBACK_ID);
    console.log(`[rollback] ${key}: 复原 ${result.restored} 条，保留条存在=${result.kept}`);
  }
  if (!found) console.warn(`[rollback] 未找到 keepId=${ROLLBACK_ID} 对应的分区，无事发生`);
} else {
  console.log(`=== 去重合并 ${APPLY ? '执行（写盘）' : 'dry-run（只读）'}：exact——归一化正文完全相同 ===`);

  let touchedStores = 0;
  let totalGroups = 0;
  let totalMerged = 0;

  for (const key of storeKeys) {
    const store = memory.getUserMemoryStore(key);
    const memories = store.memories;
    if (!Array.isArray(memories) || memories.length === 0) continue;

    // 逐档调用：storeKey 进分桶键，保证跨档（跨用户/跨分区）绝不合并
    const groups = planDedupMerge(memories, null, { storeKey: key });
    if (groups.length === 0) continue;

    const mergedCount = groups.reduce((sum, g) => sum + g.mergeIds.length, 0);
    touchedStores++;
    totalGroups += groups.length;
    totalMerged += mergedCount;

    console.log(`\n--- ${key}（${memories.length} 条记忆，命中 ${groups.length} 组 / 并入 ${mergedCount} 条）---`);
    for (const group of groups) {
      const polarity = String(group.groupKey).split('\u0000')[1] || '';
      console.log(`  [exact·极性 ${polarity}] ${group.size} 条完全相同 → 保留 ${group.keepId}`
        + `（合并后 recallCount=${group.mergedWeight.recallCount}, salience=${group.mergedWeight.salience}）`);
      for (const sample of group.samples) {
        const mark = sample.id === group.keepId ? '留存' : '并入';
        console.log(`      ${mark}  ${sample.id}  ${sample.text}`);
      }
    }

    if (!APPLY) continue;

    // 写前备份该档：<key>.bak-<YYYY-MM-DD>.json（含 .bak，所有加载器都会跳过）
    const src = path.join(userMemDir, `${key}.json`);
    const bak = path.join(userMemDir, `${key}.bak-${today()}.json`);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, bak);
      console.log(`  [backup] ${path.basename(src)} → ${path.basename(bak)}`);
    } else {
      console.warn(`  [backup] 源文件不存在，跳过备份：${src}`);
    }

    const result = memory.applyDedupMerge(key, groups);
    console.log(`  [applied] 合并 ${result.groups} 组 / 归档 ${result.merged} 条`);
  }

  console.log(`\n汇总：${APPLY ? '已执行' : 'dry-run'}，涉及 ${touchedStores} 个分区，命中 ${totalGroups} 组，`
    + `${APPLY ? '已归档' : '预期减少'} ${totalMerged} 条`);
  if (!APPLY) {
    console.log('（未写入任何数据；确认无误后加 --yes 正式执行，写前会自动备份 .bak-<date>.json）');
  }
}

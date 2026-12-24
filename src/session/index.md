# src/session 索引

会话历史管理：按角色/用户/场景分文件保存对话，负责裁剪、归档与「在场对话硬下限」。

> 本文件说明同目录各文件的职责与测试入口，改动模块后请同步更新。

## 文件清单

| 文件 | 行 | 职责 | 主要导出 | 相关测试 |
|---|---:|---|---|---|
| `sessionManager.js` | 1107 | 会话管理：分文件保存 / 裁剪 / 归档 / 硬下限；**懒落盘**：`updateSession(id, cfg, { persist: false })` 只改内存并登记到 `pendingPersist`，这些会话下次被正常写时顺带落盘，`flushPendingSessions()` 兜一次（单条失败只记错误码且保留标记，不拖累整批），用于「改一次角色卡要刷上百份 QQ 会话」的场景；人格剖面接口（`getPsychProfile` / `needsPsychProfile` / `setPsychProfile`，剖面随会话落盘、按设定指纹判断是否重推），`buildCharacterPrompt(sessionId, userId)` 有剖面时用推演结果替代长背景原文（原文只留档），并把「完全沉浸在角色中」改成「预测她此刻会怎么反应」，写明态度随互动变化但底色不变；无剖面或推演失败时退回原逻辑；**关系档注入**：传了 userId 且 `core/relationProfile.js` 有档时追加「【你们之间】」并声明设定里冲突的描写不再适用，空档（含不传 userId）一个字都不注入——原来写死的「关系阶段」五档已删掉，关系改由她自己认定；关系档存储经 `setRelationProfileStore` 注入；**未知记录注入**：传了 userId 且有 `setGapNoteStore` 注入的档时，追加「【你自己留在那儿的】」（她先放过去、还没弄明白的最近 3 条 + 后来自己说清楚的 1 条，措辞只陈述不催不评价，总字数封顶），她一条没记就一个字都不加；**剧情集调度**：每条计入 `episodeSeq` 的对话（双方真说出口的非空消息）累加，凑够 `EPISODE_SIZE`(28) 条就派一集给 `setEpisodeWriter` 注入的写手（`core/episodeLog.js` 落档），区间按 `covered` 游标切、一次最多连补 2 集，积压超过一集时首次接上只对齐到最近一个完整边界（不补刷历史）；写不出来可重试 1 次，连续两次失败就 `advanceCovered` 跳过这一段，素材已滑出窗口也直接跳过；存在权：`dormantSession` / `restoreSession` 做休眠与恢复（档案、记忆、关系分全留），`validateSession` 对休眠角色返回 null，`getAllSessions` 默认过滤休眠（`includeDormant` 可全量），`deleteSession` 只留给显式彻底删除 | SessionManager / buildCharacterPrompt | personaProfile / relationProfile / episodeLog / sessionDormancy / sessionLazyPersist |

## 约定

- 会话文件落 `data/sessions/`，写入走 `storage/atomicWrite`。
- 归档不得把最近若干条削掉（见文件内 `MIN_RECENT` 常量），改裁剪逻辑前先跑 `node --test test/*.test.js` 里的记忆/历史相关用例。

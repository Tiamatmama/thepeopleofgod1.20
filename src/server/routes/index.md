# src/server/routes 索引

按业务域拆分的 Express 路由。每个文件导出一个 `registerXxxRoutes(app, ctx)`，依赖全部来自 `ctx`。

> 本文件说明同目录各文件的职责与测试入口，改动模块后请同步更新。

## 文件清单

| 文件 | 行 | 职责 | 主要导出 | 相关测试 |
|---|---:|---|---|---|
| `admin.js` | 119 | 管理端：用户 / 机器人 / 服务器关闭 | registerAdminRoutes | — |
| `aiConfig.js` | 86 | AI 配置读取 / 切换 / 进程管理 | registerAiConfigRoutes | — |
| `auth.js` | 180 | 登录 / 注册 / 登出 / 改密 | registerAuthRoutes | — |
| `canvas.js` | 100 | 画板笔迹存档（data/canvas/*.json） | registerCanvasRoutes | — |
| `capture.js` | 49 | 摄像头 / 屏幕状态与配置 | registerCaptureRoutes | — |
| `coding.js` | 1052 | 编程沙箱 / 团队 / 点子板 / 编码闭环；工作区文件读写（编辑器保存）与相对 HEAD 的逐块审阅基线 | registerCodingRoutes | — |
| `creative.js` | 168 | 自由创意世界：世界快照 / 放置 / 拆除 / 清空 / 场景上下文（技能白名单）/ 边聊边放（callWithTools，仅放行 world_* 与 skill_* 八个工具，6 轮封顶），仅本机 | registerCreativeRoutes | — |
| `creativeProjects.js` | 96 | 创作项目页面接口：列表 / 摘要 / 历史 / 几何分页 / 恢复；owner 取 userId（与工具侧同源），persona 取 scope，校验仍由 core 兜一遍 | registerCreativeProjectRoutes | — |
| `curiosity.js` | 85 | 好奇心台接口：状态 / 开关与额度（仅本机）/ 立即停止（仅本机）/ 方法库召回 | registerCuriosityRoutes | — |
| `design.js` | 255 | 取景器：sidecar 采集参考界面 / 比例化 spec / 同尺子渲染（仅本机，截图落 data/design） | registerDesignRoutes | designCapture |
| `evolution.js` | 127 | 沙箱进化闸管理端 API | registerEvolutionRoutes | — |
| `expressive.js` | 88 | 表达学习平台：状态 / 语料投放 / 手动学一批 / 学习约定 | registerExpressiveRoutes | — |
| `experts.js` | 115 | 大神蒸馏 + 圆桌讨论 | (函数) | — |
| `feed.js` | 255 | 她的动态（朋友圈）：读流带当前摆法、`POST /api/feed/:sessionId/display` 改摆法（时间线/置顶，即时返回新排序）、点赞、评论；`scope`（role / ai，未知归 role）按档分流，档案归属只认登录账号（`authModule.isOwner`，admin 全通），非本人 403；`POST /api/feed/:sessionId/draft` 把她私下写的草稿（selfDirection）走 `feedOutlet.proposePost` 入审批，批了才进 AI 档朋友圈（归属先按会话创建者找、再退回自由探索配置，不写死） | (函数) | workbenchFeed |
| `games.js` | 225 | 陪她玩：开局 / 出手 / 认输 | (函数) | — |
| `globalConfig.js` | 124 | 全局服务配置读写（默认通道 / 自定义 API 全局通道 / Qdrant 可选） | registerGlobalConfigRoutes | — |
| `gossip.js` | 86 | 她们的闲话（群聊印象，只读） | (函数) | — |
| `initiative.js` | 141 | 发起权：状态 / 意图列表（limit 钳制，0 合法）/ 手动发起 / 改状态 / 开关（仅本机）/ 审批队列查询（先扫过期并通知 onExpired）、批准（成功后通知 onApproved；已过期返回 400 + `expired:true` 并通知 onExpired）、驳回（通知 onRejected）；只改状态不代跑不可逆工具 | registerInitiativeRoutes | initiative / workbenchFeed |
| `input.js` | 134 | 对话输入与本地语义分析 | registerInputRoutes | — |
| `intake.js` | 146 | 开源方案准入评审页接口 | registerIntakeRoutes | — |
| `learning.js` | 54 | 学习任务：状态 / 计划 / 执行 / 产物删除 | — | — |
| `ops.js` | 175 | 运维：日志 / 好感度规则 / 旁白 / 时间表 / 备份 | registerOpsRoutes | — |
| `qqRelation.js` | 226 | 🛠️ QQ 关系认定手动通道（**读写都做本机双校验**：`requireHost` + 显式 `isHostRequest(req)`，局域网手机 / 别的电脑连读都 403，挡下来的提交一个字不落；另加登录 + 白名单号（白名单**不写进代码**：`data/qq_manual_uins.json` 或环境变量 `QQ_MANUAL_UINS`，两处都空则整条通道关闭）：`GET /api/qq/relation-profile?uin=` 看这个号当前被她认成了什么样，`POST /api/qq/relation-profile` 替她写（`relation` / `address` / `terms`，留空的项不改；`clear:true` 整份退回原设定）；**角色段可配**：`role`（query / body）可选，不传或传空白沿用 `data/qq_bridge_state.json` 的当前角色，传了就走那一段（切过角色后旧角色那份也能单独看/改），角色段一律过 `roleKeyOf` 清洗并截断 40、非文本类型 400，白名单与本机两道闸不因 `role` 放松；响应回显 `roleName` / `roleKey` / `roleFrom`；会话键与 `qq/bridge.js` 的 `qqSessionIdentity` 同拼法（`session_qq_<号>_<角色段>`，非法文件名字符换成 `_`），否则写进去的她读不到；条目既收数组也收「一行一条、竖线后写被覆盖片段」的文本 | registerQqRelationRoutes / normalizeTerms / roleKeyOf | qqRelation |
| `relay.js` | 452 | 中转站入口（OpenAI / Anthropic 兼容） | registerRelayRoutes | — |
| `research.js` | 184 | 研究平台页面与 LLM 代理 | registerResearchRoutes | — |
| `security.js` | 50 | 安全护栏只读查询：最近事件 / 路径溯源 / 命令规则清单（无放行与删记录入口） | registerSecurityRoutes | securityGuard |
| `selfRequests.js` | 118 | 📮 她的求助信箱：`GET /api/self-requests`（列表，status 可筛，limit 钳制且 0 合法）/ `GET /api/self-requests/count`（红点只问未读与待处理）/ `POST /api/self-requests/seen`（不传 ids 清全部未读）/ `POST /api/self-requests/:id/approve`（批准才真生效；budget 类可带 `patch:{tokens}` 当场改额度（额度不过期，用完为止））/ `POST /api/self-requests/:id/reject` / `GET|POST /api/self-requests/config`（总开关 + 每类开关与每日上限）；owner 取 userId（与工具侧 activeContext 同源），收件与生效器都在 core/selfRequest | registerSelfRequestRoutes | selfRequest |
| `session.js` | 539 | 会话与角色（创建 / 列表 / 加入 / 历史）；删除默认改为「休眠」（`dormantSession`，档案与记忆保留、可 `POST /api/session/:id/restore` 恢复），彻底删除必须 `purge:true` 并把角色名原样打一遍（`confirmName`）；列表默认不返回休眠角色，`includeDormant=1` 才带上；建角/改设定/打开角色页时异步补推人格剖面；💞 关系档只读展示 `GET /api/session/:id/relation-profile` 与清空重来 `POST /api/session/:id/relation-profile/clear`（仅本机），用户键与主聊同一把（`getScopedUserId`，人设世代后缀一致）；🕳️ 未知记录只读 `GET /api/session/:id/gaps`（`requireHost` + 本人，`onlyOpen` 只认 1/true/yes，其余按全量；写入仍只由她在对话里 `note_gap`） | registerSessionRoutes | personaProfile / sessionDormancy / relationProfile / sessionGaps |
| `skills.js` | 181 | 本地技能市场：列表 / 目录 / 详情 / 新建 / 删除 / 导出 / 导入（zip） | registerSkillsRoutes | — |
| `social.js` | 54 | 群聊大厅（仅网页端） | (函数) | — |
| `subtext.js` | 27 | 潜台词残留层只读：看此刻她心里压着哪些没说出口的半句（带余温 score），不提供手动写入 | registerSubtextRoutes | subtext |
| `status.js` | 118 | 状态 / 记忆概览 / 记忆维护 / 背景音乐清单 | registerStatusRoutes | — |
| `timeline.js` | 34 | 「她的一天」接口 | — | — |
| `toolforge.js` | 85 | 🛠️ 工具锻造：`GET /api/toolforge`（列已生效的锻造工具 + 加载警告）/ `POST /api/toolforge/save`（`{code}` 校验并落盘生效，同名覆盖）/ `POST /api/toolforge/:name/run`（`{args}` 试跑，带 console 回收）/ `POST /api/toolforge/:name/delete`；校验与隔离都在 core/toolForge | registerToolForgeRoutes | — |
| `memory.js` | 141 | 记忆管理：列表 / 钉住 / 归档（需 confirm）/ 还原；scope 只取登录会话；`GET /api/memory/graph/scopes` 列出来源（管理员含本机 QQ 档），`GET /api/memory/graph?source=` 只读星图数据（节点 / 边 / 每日概览，由 core/memoryGraph 折叠） | — | memoryManage / memoryGraph |
| `userApi.js` | 126 | 用户自定义 API 配置与测试 | registerUserApiRoutes | — |
| `vision.js` | 60 | 实时视觉上报：批量 track / 场景快照 / 关闭清空 / 开关；状态只在 core/liveVision 内存里，不落盘 | registerVisionRoutes | liveVision |
| `workbench.js` | 198 | 工作台（P0 + P1 出口）：桌面总览 / 放物件 / 开面 / 推进面（含挂物、搁置、恢复、收口）/ 摆放出口（feed 出口走 core/feedOutlet 幂等键 + 审批，`body.scope` 原样透传以隔离 role / ai 档案，其余出口直接记摆放）；摆放失败统一出口：物件不存在 404 `code:not_found`，出口不认识/缺 sessionId 400 `code:bad_request` | registerWorkbenchRoutes | workbench / workbenchFeed |

## 约定

- 鉴权中间件从 ctx 取（`requireLogin` / `requireAdmin` / `requireHost`），不要在路由里自己判断用户。
- 不要在路由文件里 `require("../index")`，会造成循环依赖。
- 返回统一 `{ success, ... }`，异常交给 `serverError(res, error)`。

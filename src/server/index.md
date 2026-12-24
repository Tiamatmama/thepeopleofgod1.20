# src/server 索引

HTTP/WebSocket 装配层（Composition Root）：`index.js` 组装依赖并 listen，其余文件按「运行时通道」或「路由分组」拆分，统一通过 ctx 注入依赖，避免反向 require `index.js`。

WebSocket 安全约束：连接升级时校验 Origin（仅 localhost / 127.0.0.1 / ::1，防第三方网页直连）；`ws-auth` 带登录 sessionId 并通过 `authModule.validateSession` 才算已认证；`tool-confirm-response` 只接受已认证连接，自报用户名不算。

> 本文件说明同目录各文件的职责与测试入口，改动模块后请同步更新。

## 文件清单

| 文件 | 行 | 职责 | 主要导出 | 相关测试 |
|---|---:|---|---|---|
| `bilibili.js` | 168 | B 站直播 + TTS 路由 | registerBilibiliRoutes | — |
| `bridge.js` | 110 | 豆包入站信道：`POST /api/bridge/artifacts` 收音乐/图片/文本/数据，落 `data/bridge/inbox/<日期>/<kind>/`，同名 `.json` 存 meta；`GET /api/bridge/manifest` 返回约定。本机自用，未做鉴权 | registerBridgeRoutes / storeArtifact | — |
| `index.js` | 1716 | 服务入口：装配依赖、注册路由、启动 HTTP/WSS；启动时轮转 `data/logs/server-run.log`（超 5MB 换档留 3 份，可用 `RUN_LOG_FILE` 改路径）并提示 `data/_rename_backup_*` 旧目录占盘（只提示不删）；启动时一次性按建角目标关系纠偏存量关系档案（只抬不降，留标记不重跑）；主聊天入口对休眠角色直接拒答（档案与记忆保留，恢复后可接回）；日记本在此建实例，并起一分钟定时器分别调度网页与 QQ 两套会话库；另起一分钟 tick 跑在场感主动开口（`core/presence.js`，`PRESENCE_PROACTIVE=false` 关闭）；把网页与 QQ 两个会话库交给 lifecycle，退出前补写懒同步留下的待落盘会话 | — | diary / presence / logRotate / sessionLazyPersist |
| `lifecycle.js` | 81 | 启动与退出生命周期（服务锁 / 刷记忆 / 退出前补写 `flushPendingSessions` 的懒落盘会话 / 信号），单条失败只告警不挡退出 | setupLifecycle | sessionLazyPersist |
| `runtimes.js` | 177 | 通道装配：角色 / 互动 / 沙箱 / QQ / B 站运行时 | RUNTIME_KIND / SCENE_PROMPT / createRoleRuntime / createInteractionRuntime | — |

## 约定

- 新增路由：在 `routes/` 建文件导出 `registerXxxRoutes(app, ctx)`，再到 `index.js` 装配一行。
- 路由层不写业务逻辑：校验会话/参数后转交 `core/*`，错误统一走 `serverError`。
- 端口/鉴权/HTTPS 证书都在 `index.js`，改这些先看 `core/security.js`。

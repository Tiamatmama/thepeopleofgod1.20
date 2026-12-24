# src/server/qq 索引

QQ（OneBot v11 / NapCat）接入：事件上报入口、群聊 @ 回复、自主发言与读取类接口。

> 本文件说明同目录各文件的职责与测试入口，改动模块后请同步更新。

## 文件清单

| 文件 | 行 | 职责 | 主要导出 | 相关测试 |
|---|---:|---|---|---|
| `bridge.js` | 1735 | QQ 群聊桥：@ 回复 + 自主发言 + 事件入口；被 @ 的回复不再回 @ 人，只有关键词/意愿/持续窗口主动接话时才 @ 发送者；记忆按 speaker 归属（引用她自己的话/主动发言不再写成用户发言）；切角色/改人设时 `applyRoleToQQSessions` 只改内存不逐个落盘（懒同步，各会话下次触达或退出时写回，不再一次重写上百份）；QQ 会话不经网页建角路由，`ensureQQSession` 时按需懒补人格剖面（并发同会话只推一次，失败冷却 10 分钟）；自主发言与网页端共用同一个 `tokenBudget` 实例（额度记在机器名下），没额度时连征询都不做 | registerQqBridge | personaProfile |
| `onebotRoutes.js` | 152 | OneBot 只读接口（发送只在 bridge 内部） | registerOnebotRoutes | — |

## 约定

- 发送能力只由 `bridge.js` 内部调用；`onebotRoutes.js` 只暴露读取接口。
- 群聊白名单与发言模式在 `core/qqChatRules.js`，落 `data/qq_chat_rules.json`。
- 每个 QQ 会话独立落在 `data/qq_sessions/`，不复用网页端会话。

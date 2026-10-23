---
name: token-guard
description: Tracks prompt and completion tokens for persona discussions and long agent runs. Use when starting long tasks, multi-persona discussions, or when the user asks about token usage, budgets, or output length. Do not use for single-turn questions.
---

# Token Guard

当前模型：`deepseek-v4.1-flash-1017`。讨论与编码闭环走 `apiChannel=deepseek`（别名 `deepseek-flash`），落到同一模型。

Trae 不暴露本次会话的实时 token，因此分两类处理：

- **真实值**：人格讨论、编码闭环等经过 `UnifiedAPI` 的调用，`usage` 来自响应体。讨论落盘在 `data/coding/discussions/<id>.json` 的 `metrics` 字段。
- **估算值**：我自己的回复没有 usage，只能按字符粗估，必须标明「估算」。

## 何时启用

- 开始多轮任务、人格讨论、批量生成代码之前
- 用户问「花了多少 token」「还能撑多久」
- 单条回复预计超过 1200 字或需要连续 10 次以上工具调用

## 开工前：先报预算

用一行说明，不展开：

```
预算：预计输入 ~Xk / 输出 ~Yk，上限 Zk；超限我会停下汇报。
```

估算口径（粗略，只能用于量级判断）：

- 中文：1 字 ≈ 1 token
- 英文/代码：4 字符 ≈ 1 token
- 工具返回：按实际文本长度折算，长文件先截断再读

## 过程中：三个检查点

1. **讨论前**：声明人数 × 轮数 × 人均上下文，估算输入。超过 100k 就先缩减轮数或裁剪材料。
2. **讨论后**：读落盘 `metrics`，报告真实 `prompt / completion / total`，缺 usage 的次数一并说明。
3. **长输出前**：单条回复超过 1200 字先自问「能不能压到一半」，不能才展开。

## 阈值

| 情况 | 动作 |
|---|---|
| 单场讨论 total > 50k | 提醒用户，下一轮讨论默认减半 |
| 单场讨论 total > 150k | 停手，先汇报再问是否继续 |
| 单条回复输出 > 1200 字 | 改为摘要 + 文件路径，细节留给文件 |
| 连续 3 次工具调用无新增信息 | 停止探索，直接汇报 |

## 报告格式

```
Token（真实）：prompt 12,340 / completion 3,210 / total 15,550（缺 usage 0 次）
估算：本轮输出约 800 token
```

## 统计脚本

真实用量汇总：

```bash
node .trae/skills/token-guard/scripts/token-report.js --last 10
node .trae/skills/token-guard/scripts/token-report.js --since 2026-10-01
```

脚本只读 `data/coding/discussions/*.json`，不估算、不改文件。没有 `metrics` 的历史记录单独计入 `legacy`。

## 人格讨论的附加纪律

- 讨论必须注入只读工具，并在议题里要求每个人格给出「文件路径 + 行号」的证据索引。
- 人格给出的索引由我逐条核实；核实不了的当轮标为「未证实」，不写进结论。
- 讨论以用户视角提出：说需求、约束和取舍，不评判人格的判断。

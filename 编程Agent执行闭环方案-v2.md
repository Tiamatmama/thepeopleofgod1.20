# 编程 Agent 执行闭环升级方案（终版 v2）

> 目标定位：**真超 Claude Code**（用户已拍板）
> 底模策略：**接 Qwen3.6-Plus**（阿里 DashScope，OpenAI 兼容 / 1M 上下文 / 64K 输出）
> 生成时间：2026-10-09
> 评审请求：请评估可行性、结构性问题、遗漏、优先级，重点看 **§5（P0 接口级设计）** 和 **§8（风险）**。

---

## 0. 给评审方的说明

- 这是**技术方案，不是代码 diff**。目标是给现有系统的"编程沙箱"补一条**自主编码闭环**，把真实仓库级编程能力从"接近"抬到"超过 Claude Code"。
- **系统背景**：Node.js + Express 的角色陪伴系统（本机 `localhost:41888`），代码全部在 `C:\Users\23703\Desktop\program\thepeopleofgod1.20`。内嵌"编程沙箱"子系统（`data/coding/` 下任务板 + 代码工作台 + 运行日志 + 多人格讨论，与主会话情绪/记忆隔离）。
- **本版已读源码、逐项核实接口名与行号**，所有接口映射可直接落到编码。上版的两处事实错误（底模误判、家底低估）已在本版纠正。
- 全文数字与行号来自真实源码，无手填。

---

## 1. 目标与硬前提

### 1.1 目标拆解
"超过 Claude Code"拆成四件可量化的事：
1. **同量级底模**：接 Qwen3.6-Plus（国产头部、OpenAI 兼容，这是本版与上版的最大区别）。
2. **确定性反馈回路更快**：每次编辑后 LSP + typecheck + 测试三路即时反馈，错误精确定位到行，回合内自愈。
3. **更强的自主性**：一次授权跑完整任务（可撤销），多 subagent 并行，失败自动回滚重试，不做逐命令审批。
4. **可证伪的评测**：SWE-rebench Verified / Terminal-Bench 子集，pass@1 + 迭代到绿步数两条硬指标，与 Claude Code 同题对照。

### 1.2 底模为什么是硬前提（已核实）
- `api.js:16` 默认后端是**豆包 `doubao-1.5-lite-32k-250115`**，`api.js:78` 的 `resolveMaxTokens` 把输出上限夹到 **12288**。32k 上下文 / 12k 输出，装不下真实仓库级任务全景，也写不完跨文件 patch。
- `api.js:20-22` 备选是 `deepseek-flash`，不是 DeepSeek 的高阶模型。
- 换豆包 → 必须（没讨论余地）。
- **选 Qwen3.6-Plus 的理由**（已按"接入自己系统"三个维度比对过）：
  1. **OpenAI 兼容**：走 DashScope 的 OpenAI 兼容端点，`callAPI` 只需加一个 provider config，**不用做 Anthropic Messages 适配层**（v2 初版为 Claude 写的适配层是本方案原最大风险，选 Qwen 直接消失）。
  2. **上下文 / 输出命中硬伤**：1M 上下文 / 64K 输出，直接解决 32k 装不下任务全景的问题。
  3. **长任务工具循环最稳**：MCPMark 48.2% 当前最高、MCP-native，且 `Terminal-Bench 2.0 61.6%` 反超 Claude Opus 4.5 的 59.3%——正是"自主编码循环"最看重的长任务能力。
- 代价要认清：`SWE-bench Verified 78.8%` 仍略低于 Claude 头部（Opus 4.5 约 80.8%），所以"超"不靠底模单点，而靠 harness 增益叠加。

### 1.3 一个必须诚实标注的前提
用 Qwen3.6-Plus 超 Claude Code，是**异构竞争**：底模单点（SWE-bench Verified 78.8%）略低于 Claude 头部（80.8%），我们要超的是它的 **harness**（工具执行、上下文管理、自主性上限、错误恢复），并靠"国产模型 + 更强 harness"的组合拳补上底模单点那约 2 分的差距。所以 §7 的评测必须做**分维度对照**，不能笼统喊"超"。

---

## 2. 现状核实（准确接口清单）

| 符号 | 位置 | 说明 |
|---|---|---|
| `APIManager` | `src/core/api.js:10` | 通道管理，config 只有 doubao/deepseek |
| `resolveMaxTokens` | `src/core/api.js:77` | caps 硬编码 `{doubao:12288, deepseek:393216}`，需加 `qwen:65536` |
| `UnifiedAPI.callAPI` | `src/core/api.js:84` | OpenAI 兼容格式 payload；`thinking` 仅 deepseek 认(:113) |
| `CodingCenter` | `src/core/coding.js:16` | 编程沙箱存取层 |
| `CodingCenter.addTask` | `src/core/coding.js:55` | 任务板，id 形如 `c_N` |
| `CodingCenter.resolveWorkspaceScript` | `src/core/coding.js:102` | 用 `path.basename`(:109) 剪路径，只认扁平 `.py/.js` |
| `CodingCenter.listScripts` / `logRun` / `recentRuns` | `coding.js:124/138/147` | 工作台列表 / 运行日志 |
| `ResearchAgent` | `src/core/researchAgent.js:26` | 自主循环模板 |
| `TICK_CHECK_MS = 20s` | `src/core/researchAgent.js:11` | 定时器心跳 |
| `OutputModule.callWithTools` | `src/core/output.js:611` | 工具循环（多轮，不限死轮次） |
| `CodingTeam` | `src/core/codingTeam.js:98` | 多人格讨论/审查 |
| `CodingTeam.findingsToTasks` | `src/core/codingTeam.js:368` | finding→任务闭环 |
| `APPROVAL_REQUIRED_TOOLS` | `src/core/toolRegistry.js:742` | 需审批工具集合 |
| `requiresApproval` | `src/core/toolRegistry.js:928` | 审批判断 |
| `codeWrite/codeRead/codeRun` | `toolRegistry.js:1714/1721/1735` | 现有 code_* 工具 |
| 路由 `/api/coding/*`、`/api/research/*` | `src/server/index.js` | 编码段 + 研究段路由 |

### 关键发现（上版没提）
**`resolveWorkspaceScript` 有两份**：`coding.js:102` 和 `research.js:251`，`toolRegistry.js:1646/1718/1736` 分别调 `this.research.` 和 `this.coding.`。说明"扁平目录 + basename 剪路径"这套沙箱逻辑已在两处重复。**改造时建议只新建一套 git 工作区解析器，旧的扁平目录接口保留兼容，不做就地修改**（避免两处逻辑继续分叉）。

---

## 3. 结构性判断：缺口到底在哪

**已有的家底（不用重造）**：
- 工具循环：`output.callWithTools`（多轮、工具自由调用）；
- 自主循环：`ResearchAgent.tick` + busy 锁 + 20s 心跳；
- 多人格审查：`CodingTeam.discuss/review/patrol`；
- 技能库：`skills/*/SKILL.md` 多技能包；
- 巡检告警 + finding→任务闭环。

**真正缺的只有四样**：
1. **Qwen3.6-Plus 底模**（§5.1）——上版完全没提的硬前提；
2. **git 工作区**（§5.2）——把"扁平脚本沙箱"升级为"可嵌套、可回滚、可 diff 的仓库沙箱"；
3. **编码专用工具集**（§5.3）——diff 精确编辑 / 测试回流 / LSP 诊断，替换"一次生成一个文件"的粗粒度 `code_write`；
4. **自主编码循环**（§5.4）——把前三者拼成 `plan→edit→diagnose→test→reflect→循环` 的闭环。

其余（上下文工程、多 agent 并行、评测闭环）是 P2-P4 的放大器，不是 P0 的拦路石。

---

## 4. 总架构：三层

```
L0 模型层   Qwen OpenAI 兼容通道(config) + 可替换强后端 + 输出上限打开 + 多后端路由/回退
L1 执行层   git 工作区 + 编码专用工具集(diff编辑/测试/LSP诊断) + 确定性反馈
L2 编排层   CodingLoop 自主循环 + 多subagent并行 + 自愈回滚 + 评测闭环
            └─ 复用: callWithTools / ResearchAgent.tick / CodingTeam / SkillLibrary
```

---

## 5. P0 接口级设计（可直接编码）

### 5.1 L0 — 接 Qwen3.6-Plus（`src/core/api.js`）

**现状**：`APIManager.constructor`(:12-25) 只有 doubao/deepseek 两个 OpenAI 兼容通道；`resolveMaxTokens`(:77) caps 硬编码；`getAllConfigs`(:51) 硬编码两通道；`callAPI`(:84) 的 payload 是 OpenAI 格式，`thinking`(:113) 仅 deepseek 认。

**核心判断**：Qwen3.6-Plus 走 DashScope 的 **OpenAI 兼容端点**，与现有 doubao/deepseek 同构。所以这是"**加一个 config + 一处 thinking 映射**"，**不是** v2 初版为 Claude 写的 Anthropic Messages 适配层——P0 最大的工作量点直接消失。

改动点（4 处）：

1. **config 加 qwen 通道**（`APIManager.constructor` 的默认对象）：
   ```
   qwen: {
     apiUrl: process.env.QWEN_API_URL || 'https://dashscope.aliyuncs.com/compatible-mode/v1',
     bearerToken: process.env.QWEN_API_KEY || '',        // 走 Authorization: Bearer，同现有通道
     modelId: process.env.QWEN_MODEL_ID || 'qwen3.6-plus',
     name: 'Qwen'
   }
   ```

2. **caps 加 qwen**（`resolveMaxTokens:78`）：`caps = { doubao:12288, deepseek:393216, qwen:65536 }`（Qwen3.6-Plus 输出上限 64K）。

3. **`getAllConfigs`(:51) 加 qwen 项**，`switchAPI`(:43) 自动生效。

4. **thinking 字段映射**（`callAPI` 内按 `currentAPI === 'qwen'` 分支）：
   - 现有 `thinking`(:113) 只 deepseek 认，Qwen 不认；Qwen3.6-Plus 是 **always-on CoT**，用 `preserve_thinking` 保持多轮推理链——**这对 `callWithTools` 的自主循环至关重要**（否则跨轮丢思考上下文，长任务质量崩）。
   - 工具调用：Qwen 原生 function calling，响应就是 OpenAI 的 `tool_calls` 数组，**`callWithTools` 无需改解析逻辑**（这是它相对 Claude 适配层的最大省事点）。

**评审方最该盯的点**：Qwen3.6-Plus 超过 200K 输入后吞吐下降明显（短提示 ~158 tokens/s）。建议 **qwen 通道先只在编码循环内部实例启用**（照 `CodingTeam` 的"独立 API 实例"做法），主会话暂不回切，避免长上下文慢速影响现有角色陪伴链路；同时把 thinking 映射做成独立小函数，方便 doubao/deepseek/qwen 三通道复用。

### 5.2 L1 — git 工作区（`src/core/coding.js`）

**现状**：`WORKSPACE_DIR = data/coding/workspace`(:10)，`resolveWorkspaceScript`(:102) 用 `path.basename`(:109) 剪掉所有路径、只认扁平 `.py/.js` 单文件。

改动点：

1. 新增 `WORKSPACES_DIR = path.join(CODING_DIR, 'workspaces')`，与现有扁平 `workspace` 并存。
2. 新增 `createWorkspace(taskId)`：
   - `mkdir data/coding/workspaces/<taskId>/`；
   - `git init` + 写 `.gitignore`（`node_modules/`、`.git/`、`data/`）；
   - 返回工作区绝对路径。
3. 新增 `resolveInWorkspace(taskId, relPath)`：
   - `const base = path.resolve(this.workspaces, String(taskId));`
   - `const target = path.resolve(base, relPath);`
   - 校验 `target.startsWith(base + path.sep)`，否则拒绝——**这是替换 `basename` 的路径穿越防护**。
4. **保留 `resolveWorkspaceScript` 不动**，旧面板继续用扁平目录；新工具全部走 `resolveInWorkspace`。

git 顺带解决：diff（面板展示）、checkpoint（每轮 commit）、自动回滚（`git checkout`）、pass 判据（工作区干净 + 测试绿）。

### 5.3 L1 — 编码专用工具集（`src/core/toolRegistry.js`）

**现状**：工具定义集中在 `toolRegistry.js`，`execute`(:1195 附近) 里先过 `requiresApproval`(:1199)，`APPROVAL_REQUIRED_TOOLS`(:742) 控制哪些要审批。现有 `codeWrite/codeRead/codeRun`(:1714/1721/1735) 是"整文件写/读/跑"的粗粒度。

新增 7 个工具（全部限定在 `resolveInWorkspace` 工作区内），按风险分级挂进审批：

| 工具 | 作用 | 审批 |
|---|---|---|
| `code_list_dir` | 列目录树，忽略 `node_modules/.git` | 免（只读） |
| `code_read_range` | 按行区间读文件，防撑爆上下文 | 免（只读） |
| `code_search` | 仓库内正则/文本检索（ripgrep 语义） | 免（只读） |
| `code_apply_patch` | unified diff / search-replace 多块精确编辑 | 任务级授权 |
| `code_run_tests` | 跑测试命令，结构化返回（退出码/失败用例/首条报错） | 命令白名单内免审批 |
| `code_diagnose` | LSP + `node --check`/`tsc`/`pyright` 即时诊断 | 免（只读） |
| `code_git` | `status/diff` 免审批；`commit/revert/checkout` 任务级授权 | 分级 |

**要点**：`code_apply_patch` 用"多块 search/replace 精确编辑"替代"整文件覆盖"，是短反馈自愈的关键——Claude Code 强的正是这种精确 diff 语义，不是重写整个文件。

### 5.4 L2 — 自主编码循环（新文件 `src/core/codingLoop.js`）

照 `ResearchAgent`(:26) 的成熟结构抄：`busy` 锁 + `TICK_CHECK_MS` 定时器 + `setInterval` 心跳 + 复用 `output.callWithTools`。

状态机：
```
plan → edit(code_apply_patch 多块) → diagnose(code_diagnose) → test(code_run_tests)
      → reflect(读报错/读 diff) → 循环
```

关键规则：
- 每步落 `runs.log`（复用 `coding.logRun:138`）。
- **自愈**：`test` 失败 → 读结构化报错 → 修 → 重跑；连续 N 次无进展 → `code_git checkout` 回滚到上一个绿点重试；仍失败 → 触发 `CodingTeam.review(kind='log')` + 巡检告警（复用现有告警链路）。
- **授权模型（替代逐命令审批）**：用户批准任务开跑后，工作区内读写/测试免逐次确认；工作区外一律拒绝；删文件/网络外联仍逐次审批（沿用 `requiresApproval`）。**可随时撤销**。
- **预算**：不做逐命令审批，但设"单任务硬超时 + 可撤销 + 连续无进展熔断"，防止死循环空转。

### 5.5 路由 + 面板

- `src/server/index.js` 编码段新增：`/api/coding/loop/start|stop|status`、`/api/coding/workspace/create|status`。
- `public/coding.html` 新增：闭环进度条（当前状态机节点）、diff 视图（`code_git diff` 结果渲染）、停止按钮。

---

## 6. 里程碑

- **P0（底模 + 工作区 + 基础工具）**：Qwen 通道接入（config + thinking 映射）；`createWorkspace`/`resolveInWorkspace`；`code_list_dir/read_range/apply_patch/search`。**做完"真仓库级多文件精确编辑"就通了。**
- **P1（反馈回路）**：`code_diagnose` + `code_run_tests` + 自愈回滚。做完就有"编辑→诊断→测试→改"短反馈。
- **P2（自主闭环）**：`codingLoop.js` 状态机 + 任务级授权分层 + 面板 diff。
- **P3（多 agent + 上下文工程）**：并行 subagent + 树搜索/投票 + 仓库索引/语义检索。
- **P4（评测闭环）**：接 SWE-rebench Verified 等，CI 回归，与 Claude Code 分维度同题对照。

---

## 7. 评测（证伪"超 Claude"）

1. **任务集**：SWE-rebench Verified 子集 + Terminal-Bench 子集 + 自建 20-30 个真实 repo 任务（bug 修复 / 跨文件重构 / 加功能，每个带可执行测试）。
2. **核心指标**：`pass@1`、**迭代到绿的平均步数**、单任务耗时。
3. **对照方式**：同一套任务，我们跑一次、Claude Code 跑一次，**分维度对比**（工具执行正确率、错误定位精确度、无效迭代次数、回滚触发率），而不是笼统比分。
4. **回归**：`node --check` 全绿；主会话角色链路不受 qwen 通道接入影响。

---

## 8. 风险与取舍

1. **底模风险已大幅下降**：Qwen 是 OpenAI 兼容，没有 Claude 那种 Messages API 适配层的协议风险。剩余风险两点：`thinking` 字段映射（Qwen 不认现有 `thinking` 字段，需映射为 `preserve_thinking`）和 64K 输出上限（超大 patch 可能写不完）。**缓解**：qwen 通道先只在编码循环独立实例内启用（照 `CodingTeam` 独立实例做法），主会话暂不回切。
2. **用 Qwen 超 Claude 是异构竞争**：底模单点还差约 2 分，靠 harness 增益补。必须在评测里分维度证明增益来自 harness 而非模型，否则"超"不成立。
3. **自主性 vs 安全**：任务级授权 + 自动回滚，比逐命令审批更安全且更强；但工作区硬隔离（`resolveInWorkspace` 的 `startsWith` 校验）是兜底，**这一行不能省**。
4. **成本**：循环多次调用会烧钱（Qwen 输出约 $1.95-3/1M tokens，比 Claude 便宜一个量级）。用户已接受"不计成本"，但仍要"超时 + 可撤销 + 熔断"防死循环。
5. **复杂度**：`codingLoop` 是第二个自主循环，与 `researchAgent` 重叠。建议抽通用 `AgentLoop` 基类（P1 之后做，不阻塞 P0）。
6. **双 `resolveWorkspaceScript` 分叉风险**：旧逻辑在 coding.js 和 research.js 各一份，改造时**只新建、不改旧**，避免进一步分叉。

---

## 9. 开放问题（留给评审方）

1. **Qwen 端点选哪个**：走 DashScope 国内 OpenAI 兼容端点（`dashscope.aliyuncs.com/compatible-mode/v1`），还是 Anthropic 兼容端点（`dashscope-intl.aliyuncs.com/apps/anthropic`）？前者接现有 `callAPI` 最顺，后者能直连 Claude Code 生态。这决定 P0 是"加 config"还是"又要写适配层"。
2. **`preserve_thinking` 映射放哪**：单独 `src/core/thinkingMap.js`，还是塞进 `api.js` 的 `callAPI` 分支？建议前者，方便 doubao/deepseek/qwen 三通道复用。
3. **LSP 起步**：先 `node --check`/`python -m compileall` 起步，还是一步到位 `typescript-language-server` + `pyright`？
4. **多 agent 隔离**：进程内并发还是独立进程/容器？
5. **评测集**：先用官方 SWE-rebench Verified，还是先自建 30 个可控 repo 任务？
6. **通用 AgentLoop 基类**：`ResearchAgent` 与 `CodingLoop` 是否合并，合并的时机是 P1 还是 P4 之后？

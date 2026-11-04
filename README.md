# thepeopleofgod1.20

一个本地运行的 AI 角色陪伴系统（Node.js + Express）。接入任意 OpenAI 兼容大模型，提供角色人格、长期记忆、情感/好感度、语音合成，并附带编程沙箱、研究平台、QQ / B 站接入等模块。

> 项目名沿用目录名 `thepeopleofgod1.20`，下文不再使用旧名。

---

## 一、一键部署（Windows）

**前提**：不需要预装 Node。电脑已有 Node 18+ 时脚本直接用它；没有就用包内 `runtime\node.exe`。脚本不会联网安装 Node。

1. 把整个文件夹放到**不含中文和空格**的路径，例如 `D:\thepeopleofgod1.20`。
2. 双击 **`start.bat`**。
3. 浏览器会自动打开 `http://127.0.0.1:41888`（没弹出就手动打开）。
4. 登录：账号 **`管理员`**，初始密码 **`123456`**。
5. 停止：关掉窗口，或在窗口里按 `Ctrl+C`。

脚本会依次做三件事：检测 Node → 检查依赖（已有 `node_modules` 跳过，缺了才 `npm install`）→ 启动服务并打开浏览器。

### 管理员密码

| 项目 | 值 |
|---|---|
| 账号 | `管理员` |
| 初始密码 | `123456` |
| 首次创建 | 首次启动自动建号（`data/users.json`） |
| 改密码 | 登录后在设置页修改；或在 `.env` 写 `DEFAULT_ADMIN_PASSWORD=你的密码`（只影响首次建号） |
| 忘记密码 | 可删掉 `data/users.json` 后重启，会重建默认管理员（其他账号会一并丢失，谨慎） |

### 其他启动方式

```bash
npm install     # 首次；已带 node_modules 可跳过
npm start       # 启动（默认 41888）
npm test        # 自检：860 个用例
```

Linux / macOS 同上面命令行方式；服务器部署可用 `scripts/deploy.sh`（已装 Node 时会跳过安装）。

---

## 二、功能简介

**角色与对话**
- 多角色会话，每个角色独立人格设定与对话历史
- 两套人格态：角色态（role）/ AI 态（ai），系统工具与看图能力只对 AI 态开放
- 支持流式/非流式对话，多通道模型路由与失败重试

**记忆**
- 短期上下文 + 长期记忆，可选接入 Qdrant 向量库做语义检索
- 三层对话归档、记忆去重/回收，项目级记忆与教训沉淀

**情感**
- 好感度、关系阶段、内心信号等状态建模
- 时间感知与主动发言（阈值、冷却、成本可在配置里调）

**语音与多模态**
- TTS 语音合成、音色克隆（需智谱 GLM-TTS 等 Key）
- 摄像头看图、屏幕文字只读采集、图片记忆（可选）

**编程沙箱**
- 独立工作区隔离、任务板、运行记录与文件改动账本
- 多人格方案讨论 / 代码评审，16 席 Agent 集群（4 写手 + 12 侦察）
- 只读工具、代码解析（tree-sitter）、执行超时与资源限额

**研究平台**
- 自主研究任务与笔记（默认关闭，可在页面开关）
- 检索、抓取、归档与报告生成

**平台接入**
- QQ（OneBot）群聊/私聊桥接
- B 站直播与弹幕、语音播报
- API 中转（`/relay/v1/*`，Bearer / `x-api-key` 鉴权）
- 设备串口联动（`device-link/`）

**控制台**
- 登录 / 注册 / 权限（管理员、普通用户）
- 管理面板、调用记录、健康状态、日志查看

---

## 三、目录结构

```
src/            服务端与核心逻辑（server、core、tools）
public/         前端页面（首页、登录、编程沙箱、研究平台等）
scripts/        启动 / 运维 / 迁移脚本
skills/         可插拔技能包（skills/<名>/SKILL.md）
tools/          独立工具与契约文档
data/           运行时数据（首次启动自动生成，含账号、会话、记忆）
runtime/        便携 Node（可选，没有则用系统 Node）
test/           单元 / 集成测试
security/       本机守护脚本
device-link/    设备联动守护进程
```

---

## 四、配置（可选）

不配置也能启动，只是对应能力不可用。配置写在项目根目录 `.env`：

| 变量 | 说明 |
|---|---|
| `SERVER_PORT` | 服务端口，默认 `41888` |
| `SERVER_HTTPS_PORT` | HTTPS 端口，默认 `41443` |
| `DEFAULT_ADMIN_PASSWORD` | 首次建号时的管理员密码 |
| `DEEPSEEK_API_URL` / `DEEPSEEK_BEARER_TOKEN` / `DEEPSEEK_MODEL_ID` | DeepSeek 通道 |
| `QWEN_API_URL` / `QWEN_API_KEY` / `QWEN_MODEL_ID` | 通义千问通道 |
| `DOUBAO_API_URL` / `DOUBAO_BEARER_TOKEN` / `DOUBAO_MODEL_ID` | 豆包通道 |
| `TTS_API_KEY` | 语音合成 / 音色克隆 |
| `QDRANT_URL` / `QDRANT_API_KEY` | 向量库（可选） |
| `CODING_ACCESS` | `local`（默认，仅本机）/ `cloud`（放开来源限制） |

模型通道也可以直接在页面「设置 → API 渠道」里填，保存后写入 `data/`，不需要改代码。

---

## 五、安全提示

- 服务默认只监听 `127.0.0.1`，外网访问不到；如需公网使用，请自行加反向代理并配 HTTPS。
- 默认管理员密码 `123456` 仅用于首次登录，**登录后请立刻修改**。
- API Key 只保存在本机 `.env` / `data/` 中，不要提交到公开仓库。

---

## 六、常见问题

| 现象 | 处理 |
|---|---|
| 双击 `start.bat` 一闪而过 | 右键「以管理员身份运行」或在命令行执行，看完整报错 |
| 提示找不到 Node | 安装 Node 18+（<https://nodejs.org/zh-cn/download>），或确认 `runtime\node.exe` 存在 |
| 提示缺少依赖 | 在项目目录执行 `npm install` 后重试 |
| 端口被占用 | 改 `.env` 的 `SERVER_PORT`，或关掉占用 41888 的程序 |
| 页面打不开 | 确认控制台没有报错；浏览器访问 `http://127.0.0.1:41888` |

---

## 许可

MIT（见 `package.json`）。

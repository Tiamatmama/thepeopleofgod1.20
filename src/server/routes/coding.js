'use strict';

// 编程沙箱 + 编程团队 + 点子板 + 编码闭环（跟研究平台并列的自留地）。
// 由 server/index.js 通过 registerCodingRoutes(app, ctx) 装配；
// 门禁/归属/进度追踪器与各实例（toolRegistry/codingTeam/codingLoop/authModule）经 ctx 注入，
// 避免反向 require index.js 造成循环依赖。

function registerCodingRoutes(app, ctx) {
    const {
        requireCodingUser,
        codingOwner,
        CODING_CLOUD_MODE,
        discussProgress,
        reviewProgress,
        PROGRESS_ID_RE,
        normalizeProgressToken,
        toolRegistry,
        codingTeam,
        codingLoop,
        authModule
    } = ctx;

// ===== 编程沙箱 + 编程团队（跟研究平台并列的自留地）=====
// 门禁：requireCodingUser —— 默认「本机 + 需登录」，云端部署可设 CODING_ACCESS=cloud 放开来源限制。
// 身份键：登录用户名，工作区按用户隔离在 data/coding/workspaces/<userKey>/ 下。
// 页面：http://localhost:41888/coding.html

// 当前登录者与部署形态（前端据此决定是否显示「请先登录」引导）
app.get('/api/coding/me', requireCodingUser, (req, res) => {
    res.json({
        success: true,
        username: req.user.username,
        role: req.user.role,
        cloudMode: CODING_CLOUD_MODE
    });
});

app.get('/api/coding/tasks', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, tasks: toolRegistry.coding.listTasks(req.query.status) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/coding/tasks', requireCodingUser, (req, res) => {
    try {
        // createdBy 一律服务端派生（后置覆盖，禁止客户端伪造归属）
        res.json(toolRegistry.coding.addTask({ ...(req.body || {}), createdBy: codingOwner(req) }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.put('/api/coding/tasks/:id', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.updateTask(req.params.id, req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/coding/tasks/:id', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.deleteTask(req.params.id));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/coding/scripts', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, scripts: toolRegistry.coding.listScripts() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/coding/file', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.codeRead({ name: req.query.name }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/coding/run', requireCodingUser, async (req, res) => {
    try {
        res.json(await toolRegistry.codeRun(req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 只写文件不运行（面板「只保存不运行」用）
app.post('/api/coding/save', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.codeWrite(req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/coding/runs', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, runs: toolRegistry.coding.recentRuns(req.query.limit) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/coding/open-vscode', requireCodingUser, async (req, res) => {
    try {
        res.json(await toolRegistry.openInVscode(toolRegistry.coding.workspace));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 编程团队：可参与的人格清单（含各自抓点）
app.get('/api/coding/personas', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, personas: codingTeam.listPersonas() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 多人格方案讨论：开会 → 各人格发言 → 主控归纳，落 data/coding/discussions/
// body.clientToken 可选：带了对本次讨论做步进可见（前端轮询 status 回读），不带则行为与旧版一致。
app.post('/api/coding/discuss', requireCodingUser, async (req, res) => {
    const body = req.body || {};
    const token = normalizeProgressToken(body.clientToken);
    try {
        const result = await codingTeam.discuss({
            topic: body.topic,
            context: body.context,
            personaIds: body.personaIds,
            rounds: body.rounds,
            rebuttals: body.rebuttals,
            vote: body.vote,
            sessionId: body.sessionId,
            onProgress: token ? (evt) => discussProgress.set(token, evt.phase) : null
        });
        res.json({ success: true, discussion: result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    } finally {
        // 无论成功/异常都清键，避免进度条目残留。
        if (token) discussProgress.end(token);
    }
});

// 讨论进度（深化十）：前端在 POST /discuss 在飞时轮询，读「跑到哪一步」。
// 未知/已结束/过期一律 busy:false；非法 id 明确 400。
app.get('/api/coding/discuss/status', requireCodingUser, (req, res) => {
    const id = String(req.query.id || '');
    if (!PROGRESS_ID_RE.test(id)) {
        return res.status(400).json({ success: false, message: '进度 id 不合法' });
    }
    const state = discussProgress.get(id);
    res.json(state.busy
        ? { success: true, busy: true, phase: state.phase, at: state.at }
        : { success: true, busy: false });
});

// 抓点监控：拿一段代码/日志/方案/任务板，各人格分别列问题。clientToken 语义同 discuss。
app.post('/api/coding/review', requireCodingUser, async (req, res) => {
    const body = req.body || {};
    const token = normalizeProgressToken(body.clientToken);
    try {
        res.json({ success: true, review: await codingTeam.review({
            target: body.target,
            kind: body.kind,
            personaIds: body.personaIds,
            autoTask: !!body.autoTask,
            sessionId: body.sessionId,
            onProgress: token ? (evt) => reviewProgress.set(token, evt.phase) : null
        }) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    } finally {
        if (token) reviewProgress.end(token);
    }
});

// 评审进度（深化十）：与 discuss/status 同构。
app.get('/api/coding/review/status', requireCodingUser, (req, res) => {
    const id = String(req.query.id || '');
    if (!PROGRESS_ID_RE.test(id)) {
        return res.status(400).json({ success: false, message: '进度 id 不合法' });
    }
    const state = reviewProgress.get(id);
    res.json(state.busy
        ? { success: true, busy: true, phase: state.phase, at: state.at }
        : { success: true, busy: false });
});

// 抓点闭环：把一次 review 的 findings 挑出来一键立成任务板条目
app.post('/api/coding/review/commit', requireCodingUser, (req, res) => {
    try {
        const body = req.body || {};
        const findings = Array.isArray(body.findings) ? body.findings : [];
        const created = codingTeam.findingsToTasks(findings, { kind: body.kind || 'review', topic: body.topic || '', discussionId: body.discussionId || '', createdBy: codingOwner(req) });
        res.json({ success: true, created });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 巡检告警：自动巡检发现运行失败时留下的记录
app.get('/api/coding/alerts', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, alerts: toolRegistry.coding.recentAlerts(req.query.limit) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 手动触发一次巡检（面板按钮），不等定时器
app.post('/api/coding/patrol', requireCodingUser, async (req, res) => {
    try {
        const body = req.body || {};
        res.json(await codingTeam.patrolOnce({ sessionId: body.sessionId, personaIds: body.personaIds }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/coding/discussions', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, discussions: toolRegistry.coding.listDiscussions(req.query.limit) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 讨论记录 id 白名单：生产端为 `disc_<ts>_<rand>` / `div_<ts>_<rand>`，只允许字母数字下划线连字符。
// 入口先校验，挡住 `..`（basename 不消除单段 `..`）、Windows 尾随空格/点、NTFS ADS（`:`）等路径穿越面。
const DISCUSSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
app.get('/api/coding/discussions/:id', requireCodingUser, (req, res) => {
    const id = String(req.params.id || '');
    if (!DISCUSSION_ID_RE.test(id)) {
        res.status(400).json({ success: false, message: '讨论 id 不合法' });
        return;
    }
    try {
        res.json(toolRegistry.coding.getDiscussion(id));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ===== 方向三：点子板（灵感小组）+ spike =====

// 灵感小组成员清单（与工程评估者 personas 分开命名空间）
app.get('/api/coding/ideation/personas', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, personas: codingTeam.listIdeationPersonas() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 点子清单（可按 status 过滤 + limit 有界）
app.get('/api/coding/ideas', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, ideas: toolRegistry.coding.listIdeas({ status: req.query.status, limit: req.query.limit, sortBy: req.query.sort }) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 发散：灵感小组各出点子（狂想）→ 主控收敛 Top-N，落库并标 shortlisted
app.post('/api/coding/diverge', requireCodingUser, async (req, res) => {
    try {
        const body = req.body || {};
        res.json({ success: true, result: await codingTeam.diverge({
            topic: body.topic,
            context: body.context,
            personaIds: body.personaIds,
            perPersona: body.perPersona,
            topN: body.topN,
            sessionId: body.sessionId
        }) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 半自动（B）：把 shortlisted 点子立成任务板上的 spike 候选（只立项、不自动开跑）
app.post('/api/coding/ideas/shortlist', requireCodingUser, (req, res) => {
    try {
        res.json(codingTeam.shortlistIdeas({ ideaIds: (req.body || {}).ideaIds, createdBy: codingOwner(req) }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 人工一键开跑 spike：独立工作区隔离、小轮数、并发上限、幂等
app.post('/api/coding/spike/start', requireCodingUser, async (req, res) => {
    try {
        const body = { ...(req.body || {}), userId: codingOwner(req) };
        if (String(body.model || '').trim().toLowerCase() === 'custom') {
            const raw = authModule.getCustomApiConfigRaw(req.user.username);
            if (!raw || !raw.apiUrl) {
                return res.json({ success: false, error: '已选自定义通道，但还没配置自定义API：请在编程页「自定义API」里填好地址/密钥/模型并保存' });
            }
            body.userApiConfig = raw; // 含真实密钥，仅服务端内使用，不回传前端
        }
        res.json(await codingLoop.startSpike(body));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// spike 结论：读运行证据，判「支持/证伪/存疑」并写回 idea（不复用主闭环 pass）
app.post('/api/coding/spike/verdict', requireCodingUser, async (req, res) => {
    try {
        const body = req.body || {};
        const found = toolRegistry.coding.getIdea(body.ideaId);
        if (!found.success) return res.json({ success: false, error: found.error });
        // 未显式给 run 就取该 idea 对应 spike 工作区的最近一次运行作证据
        const run = body.run || (found.idea.spikeTaskId ? codingLoop.latestRun(found.idea.spikeTaskId) : null);
        res.json(await codingTeam.judgeSpike({ ideaId: body.ideaId, run, sessionId: body.sessionId, userId: codingOwner(req) }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// ===== 编码闭环（L2）+ git 工作区（L1）+ 每用户面板状态 =====

// 闭环状态：当前在跑的任务 + 最近几次运行记录
app.get('/api/coding/loop/status', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, ...codingLoop.getStatus() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 启动一次编码闭环：{ taskId, goal, passCommand?, model?, maxIterations?, timeoutMs?, sessionId? }
// model 可选，白名单 qwen / deepseek / custom（默认 qwen），只影响本轮闭环。
// custom 通道复用该登录用户在「自定义API配置」里保存的个人端点（编程页可直接填，两边同一份配置）。
app.post('/api/coding/loop/start', requireCodingUser, async (req, res) => {
    try {
        const body = { ...(req.body || {}), userId: codingOwner(req) };
        if (String(body.model || '').trim().toLowerCase() === 'custom') {
            const raw = authModule.getCustomApiConfigRaw(req.user.username);
            if (!raw || !raw.apiUrl) {
                return res.json({ success: false, error: '已选自定义通道，但还没配置自定义API：请在编程页「自定义API」里填好地址/密钥/模型并保存' });
            }
            body.userApiConfig = raw; // 含真实密钥，仅服务端内使用，不回传前端
        }
        res.json(await codingLoop.start(body));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 请求停止当前闭环（跑到这一轮末回滚到最近绿点后退出）
app.post('/api/coding/loop/stop', requireCodingUser, (req, res) => {
    try {
        res.json(codingLoop.stop((req.body || {}).taskId));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 从任务板一键开跑：按任务 params.kind 分派（spike 候选 → spike；idea-promoted 候选 → 实现闭环）。
// userId 一律服务端派生（codingOwner），不接受客户端传入，避免越权在别人工作区开跑。
app.post('/api/coding/tasks/:id/start', requireCodingUser, async (req, res) => {
    try {
        const body = { ...(req.body || {}) };
        if (String(body.model || '').trim().toLowerCase() === 'custom') {
            const raw = authModule.getCustomApiConfigRaw(req.user.username);
            if (!raw || !raw.apiUrl) {
                return res.json({ success: false, error: '已选自定义通道，但还没配置自定义API：请在编程页「自定义API」里填好地址/密钥/模型并保存' });
            }
            body.userApiConfig = raw; // 含真实密钥，仅服务端内使用，不回传前端
        }
        const result = await codingLoop.startFromTask({
            taskId: req.params.id,
            userId: codingOwner(req),
            sessionId: body.sessionId,
            model: body.model,
            maxIterations: body.maxIterations,
            userApiConfig: body.userApiConfig
        });
        // 按失败码映射 HTTP 状态；响应体补 message，供前端 api() 兜底显示人话
        if (result && result.success === false) {
            const status = { not_found: 404, forbidden: 403, conflict: 409, done: 409, unsupported_kind: 400 }[result.code] || 200;
            return res.status(status).json({ ...result, message: result.error });
        }
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 列出当前用户的工作区（admin 可用 ?owner=<用户名> 查看他人）
app.get('/api/coding/workspaces', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, workspaces: toolRegistry.coding.listWorkspaces(codingOwner(req)) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 新建（或复用）一个 git 工作区，创建即按给定信任档初始化
app.post('/api/coding/workspace/create', requireCodingUser, (req, res) => {
    try {
        const body = req.body || {};
        const userId = codingOwner(req);
        const result = toolRegistry.coding.createWorkspace(userId, body.taskId);
        if (result.success && body.trust) {
            const trust = toolRegistry.coding.setTrustLevel(userId, body.taskId, body.trust);
            result.trust = trust.success ? trust.level : undefined;
        }
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 在文件管理器中打开工作区目录
app.post('/api/coding/reveal', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.revealInExplorer(codingOwner(req), (req.body || {}).taskId));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 浏览本地目录树（给"导入本地目录"弹窗用）
app.get('/api/coding/browse', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.browseDirs(req.query.dir || ''));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 导入本地目录为工作区（Windows junction，免管理员权限）
app.post('/api/coding/import-dir', requireCodingUser, (req, res) => {
    try {
        const body = req.body || {};
        const userId = codingOwner(req);
        const result = toolRegistry.coding.importDir(userId, body.taskId, body.sourcePath);
        if (result.success && body.trust) {
            // 工作区名可能留空由后端自动派生，这里用返回的真实 taskId 落信任档，别用请求里的空值
            const trust = toolRegistry.coding.setTrustLevel(userId, result.taskId || body.taskId, body.trust);
            result.trust = trust.success ? trust.level : undefined;
        }
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 单个工作区的 git 状态（分支 / 是否干净）
app.get('/api/coding/workspace/status', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.workspaceStatus(codingOwner(req), req.query.taskId));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 文件树：当前用户的工作区列表 + 指定工作区的目录树
app.get('/api/coding/tree', requireCodingUser, (req, res) => {
    try {
        const userId = codingOwner(req);
        const taskId = toolRegistry.coding.safeTaskId(req.query.taskId);
        const workspaces = toolRegistry.coding.listWorkspaces(userId);
        let entries = [];
        let note = '';
        if (taskId) {
            const listed = toolRegistry.codeListDir({ userId, taskId, path: req.query.path || '.', depth: req.query.depth });
            if (listed.success) entries = listed.entries || [];
            else note = listed.error || '读取目录失败';
        }
        res.json({ success: true, userId, workspaces, taskId: taskId || '', entries, note });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 跨会话项目记忆（只读）：把 project.json 的只读投影给编码页「项目」Tab。
// 404 = 工作区不存在（taskId 非法/穿越/数组/空，或 taskDir 不存在）；存在但无项目记忆是空态 200。
app.get('/api/coding/project', requireCodingUser, (req, res) => {
    try {
        const taskId = req.query.taskId;
        if (typeof taskId !== 'string' || !toolRegistry.coding.safeTaskId(taskId)) {
            return res.status(404).json({ success: false, message: '工作区不存在' });
        }
        const result = codingLoop.readProjectMemory(codingOwner(req), taskId);
        if (!result.exists) {
            return res.status(404).json({ success: false, message: '工作区不存在' });
        }
        res.json({ success: true, project: result.project });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 读工作区内的文件内容（带行号，供右侧代码面板）
app.get('/api/coding/ws/file', requireCodingUser, (req, res) => {
    try {
        const userId = codingOwner(req);
        res.json(toolRegistry.codeReadRange({
            userId,
            taskId: req.query.taskId,
            path: req.query.path,
            startLine: req.query.startLine,
            endLine: req.query.endLine
        }));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 每用户面板状态：打开了哪些文件 / 当前激活文件 / 各任务信任档
app.get('/api/coding/state', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, state: toolRegistry.coding.getUiState(codingOwner(req)) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/coding/state', requireCodingUser, (req, res) => {
    try {
        res.json(toolRegistry.coding.saveUiState(codingOwner(req), req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 信任三档：读 / 写（readonly / ask / auto）
app.get('/api/coding/trust', requireCodingUser, (req, res) => {
    try {
        res.json({
            success: true,
            levels: ['readonly', 'ask', 'auto'],
            level: toolRegistry.coding.getTrustLevel(codingOwner(req), req.query.taskId)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/coding/trust', requireCodingUser, (req, res) => {
    try {
        const body = req.body || {};
        res.json(toolRegistry.coding.setTrustLevel(codingOwner(req), body.taskId, body.level));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 挂起的审批：页面掉线重连后补拉，避免错过确认弹窗
app.get('/api/coding/approvals', requireCodingUser, (req, res) => {
    try {
        res.json({ success: true, approvals: toolRegistry.listPendingApprovals(codingOwner(req)) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// HTTP 版审批响应（WebSocket 之外的兜底通道）
app.post('/api/coding/approvals/:id', requireCodingUser, (req, res) => {
    try {
        const body = req.body || {};
        const matched = toolRegistry.resolveApproval(req.params.id, body.approved === true, body.reason);
        res.json({ success: matched });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

}

module.exports = registerCodingRoutes;

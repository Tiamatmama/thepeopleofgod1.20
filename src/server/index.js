const express = require('express');
const WebSocket = require('ws');
const http = require('http');
const axios = require('axios');
const path = require('path');
const fs = require('fs');
const os = require('os');

require('../core/config');

process.env.NODE_ENV = process.env.NODE_ENV || 'development';
if (process.platform === 'win32') {
    try {
        require('child_process').execSync('chcp 65001', { stdio: 'ignore' });
    } catch (e) {
        console.log('设置编码失败');
    }
}
// 输出被重定向到文件/管道时 stdout/stderr 不是流对象，没有 setEncoding，直接调用会崩
if (typeof process.stdout.setEncoding === 'function') {
    process.stdout.setEncoding('utf8');
}
if (typeof process.stderr.setEncoding === 'function') {
    process.stderr.setEncoding('utf8');
}

const config = {
  doubao: {
    apiUrl: process.env.DOUBAO_API_URL || 'https://ark.cn-beijing.volces.com/api/v3/chat/completions',
    bearerToken: process.env.DOUBAO_BEARER_TOKEN || '',
    modelId: process.env.DOUBAO_MODEL_ID || 'doubao-1.5-lite-32k-250115',
    name: '豆包'
  },
  deepseek: {
    apiUrl: process.env.DEEPSEEK_API_URL || 'https://api.deepseek.com/v1/chat/completions',
    bearerToken: process.env.DEEPSEEK_BEARER_TOKEN || '',
    modelId: process.env.DEEPSEEK_MODEL_ID || 'deepseek-flash',
    name: 'DeepSeek'
  },
  serverPort: Number(process.env.SERVER_PORT) || 41888
};

if (!config[process.env.CURRENT_API]) {
  console.warn(`[配置] CURRENT_API="${process.env.CURRENT_API || ''}" 无效，回退到 doubao`);
}
config.currentAPI = config[process.env.CURRENT_API] ? process.env.CURRENT_API : 'doubao';

global.API_CONFIG = config;

// 开发控制台允许给 API 卡片自定义名称，覆盖项持久化到 data/api_names.json
const API_NAMES_PATH = path.join(__dirname, '../../data/api_names.json');

function loadApiNames() {
  try {
    if (!fs.existsSync(API_NAMES_PATH)) {
      return;
    }
    const saved = JSON.parse(fs.readFileSync(API_NAMES_PATH, 'utf8'));
    Object.keys(saved).forEach((key) => {
      const value = saved[key];
      if (config[key] && typeof config[key] === 'object' && typeof value === 'string' && value.trim()) {
        config[key].name = value.trim();
      }
    });
  } catch (error) {
    console.error('[配置] 加载API自定义名称失败:', error.message);
  }
}

function saveApiNames() {
  try {
    const data = {};
    Object.keys(config).forEach((key) => {
      if (config[key] && typeof config[key] === 'object') {
        data[key] = config[key].name;
      }
    });
    fs.writeFileSync(API_NAMES_PATH, JSON.stringify(data, null, 2));
  } catch (error) {
    console.error('[配置] 保存API自定义名称失败:', error.message);
  }
}

loadApiNames();

// 全局服务配置（网页可改）：用 data/globalConfig.json 里的值覆盖 .env 默认值，
// 这里必须在创建各 APIManager 之前调用，之后它在同一个 global.API_CONFIG 对象上原地更新
const globalConfig = require('../core/globalConfig');
globalConfig.applyToRuntime();

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

// 端口选择：默认 HTTP 和 HTTPS 一起开。要单独开某一个时，由启动脚本传 SERVER_MODE，
// 另一头就完全不监听——两个端口不必绑在一个进程里，出问题时分得开
const SERVER_MODE = String(process.env.SERVER_MODE || 'both').toLowerCase();
const ENABLE_HTTP = SERVER_MODE !== 'https';
const ENABLE_HTTPS = SERVER_MODE !== 'http';

// HTTPS（可选）：certs/ 下放了自签证书就多开一个 HTTPS 端口。
// 手机访问 http://局域网IP 不算「安全上下文」，浏览器不给摄像头/屏幕权限；
// 走 https://局域网IP:41443 才给。没放证书就只跑 HTTP，本机 localhost 完全不受影响
const CERT_KEY_PATH = path.join(__dirname, '../../certs/server.key');
const CERT_CRT_PATH = path.join(__dirname, '../../certs/server.crt');
const HTTPS_PORT = Number(process.env.SERVER_HTTPS_PORT) || 41443;
let httpsServer = null;
if (ENABLE_HTTPS && fs.existsSync(CERT_KEY_PATH) && fs.existsSync(CERT_CRT_PATH)) {
    httpsServer = require('https').createServer({
        key: fs.readFileSync(CERT_KEY_PATH),
        cert: fs.readFileSync(CERT_CRT_PATH)
    }, app);
    // wss 挂在 http server 上，HTTPS 这边手动把 upgrade 转给同一个 wss，两端口共用一套会话
    httpsServer.on('upgrade', (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
    });
} else if (ENABLE_HTTPS && SERVER_MODE === 'https') {
    console.error(`未找到 ${CERT_KEY_PATH} 与 ${CERT_CRT_PATH}，HTTPS 端口（${HTTPS_PORT}）无法开启。`);
    console.error('先生成自签证书（见 README 第三节第 8 条），或改用只开 HTTP 的启动脚本。');
    process.exit(1);
}

// 安全响应头：必须注册在静态资源之前，否则静态文件响应会绕过这些头。
// 注意：不要把 Content-Type 塞进这一段——serve-static 一旦发现 Content-Type 已设置，
// 就不再按文件后缀写自身 MIME，会把 HTML/CSS/JS 当成 application/json 返回、前端整体失效。
// JSON 的 Content-Type 单独放在静态资源之后（见下）。
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(self)');
  
  next();
});

// 请求体大小上限：挡住超大 JSON 体拖垮内存（本机自用足够，前端单条消息远小于此）
app.use(express.json({ limit: '1mb' }));
app.use(express.static(path.join(__dirname, '../../public')));
app.use('/tts-audio', express.static(path.join(__dirname, '../data/tts_output')));

// API 响应统一按 JSON 返回（放在静态资源之后：静态文件要保留自身 MIME）
app.use((req, res, next) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  next();
});

const InputModule = require('../core/input');
const MemoryModule = require('../core/memory');
const { writeServerLock, clearServerLock } = require('../storage/writeLock');
const EmotionModule = require('../core/emotion');
const EmotionLedger = require('../core/emotionLedger');
const GalgameModule = require('../core/galgame');
const OutputModule = require('../core/output');
const SecurityModule = require('../core/security');
const SystemNarrator = require('../core/narrator');
const ScheduleStore = require('../core/schedule');
const BackupManager = require('../core/backup');
const { CIDEEngine } = require('../core/cide');
const DeveloperTool = require('../tools/developerTool');
const ProcessManager = require('../tools/processManager');
const { ToolRegistry } = require('../core/toolRegistry');
const ResearchAgent = require('../core/researchAgent');
const CodingTeam = require('../core/codingTeam');
const CodingLoop = require('../core/codingLoop');
const { createProgressTracker } = require('../core/progressTracker');
const CameraModule = require('../core/camera');
const ScreenModule = require('../core/screen');
const SessionManager = require('../session/sessionManager');
const AuthModule = require('../core/auth');
const VectorLearner = require('../learning/vectorLearner');
const DialogueRetriever = require('../learning/dialogueRetriever');
const KnowledgeRetriever = require('../learning/knowledgeRetriever');
const AppointmentBook = require('../core/appointmentBook');

const processManager = new ProcessManager();
// 系统框架工具注册表：把进程管理、代码完整性校验等能力暴露给大模型（function calling）
const toolRegistry = new ToolRegistry({ projectRoot: path.join(__dirname, '..', '..'), processManager });
const inputModule = new InputModule();
const memoryModule = new MemoryModule();
const emotionModule = new EmotionModule();
// 情感履历：记「系统在什么情绪下缺过什么能力」，落 data/emotion_ledger.json；
// P1 已进影子模式——聚类 + 四判据打分只写 data/tool_creation_logs.json，永不发起申请
const emotionLedger = new EmotionLedger({ emotionModule, memoryModule, toolRegistry, inputModule });
const galgameModule = new GalgameModule();
const sessionManager = new SessionManager();
// CIDE（意识启发式自主思考引擎）：正式回复与自主发言共用一个实例，从而共享全局工作空间（工作记忆）
const cideEngine = new CIDEEngine();
// 📅 事件簿：从聊天里提取约定/日程，到点前叮嘱、过点后追问；挂在正式回复与自主发言两条链路上
const appointmentBook = new AppointmentBook();
const outputModule = new OutputModule(memoryModule, sessionManager, cideEngine, toolRegistry, appointmentBook, emotionModule);
// 让「查历史」工具能读到当前会话的在场记录与归档原文
toolRegistry.setSessionManager(sessionManager);
// 研究平台里的她：复用正式回复的工具循环，能在页面上对话，也能被定时器叫醒自己干活
const researchAgent = new ResearchAgent({
    research: toolRegistry.research,
    outputModule,
    sessionManager
});
researchAgent.start();
// 编码闭环（L2）：复用正式回复的工具循环 + L1 编码工具，在 git 工作区里自主改代码、跑测试、打检查点；
// 底模走 Qwen 通道（在主聊链路之外启用，不切主会话）
const codingLoop = new CodingLoop({
    coding: toolRegistry.coding,
    outputModule,
    toolRegistry,
    sessionManager
});
// 对话超出 200 条后，溢出的旧对话会被剪进独立归档空间；这里再把它们蒸馏成摘要写进长期记忆，
// 随后触发一次语义巩固（情景 → 语义）、巩固期去重（方向一②，默认关）与自我模型提炼（反思落地），
// 复用同一条串行链，不会与蒸馏并发写同一份 store
sessionManager.setArchiveHandler((payload) => outputModule.summarizeArchivedConversation(payload)
    .then(() => outputModule.consolidateUserMemories({ userId: payload && payload.userId }))
    .then(() => outputModule.dedupUserMemories({ userId: payload && payload.userId }))
    .then(() => outputModule.refreshSelfModel({ userId: payload && payload.userId, sessionId: payload && payload.sessionId })));
// 角色时间表：默认关闭，到点由角色自己开口；落 data/schedule.json
const scheduleStore = new ScheduleStore();
// 📚 书摘检索器（Qdrant 豆瓣书库）：自主发言时给证据层补一条书素材，云端不可用会自动静默降级
const knowledgeRetriever = new KnowledgeRetriever();
// 备份存档：把 data/（含画板草稿）原样打包到 backups/
const backupManager = new BackupManager();
const systemNarrator = new SystemNarrator(memoryModule, {
    sessionManager,
    hasClients: () => clients.size > 0,
    onSpeech: handleProactiveSpeech,
    cide: cideEngine,
    toolRegistry,
    // 自主发言复用正式回复的工具循环，这样她说的「我写好了」是真的写了
    outputModule,
    schedule: scheduleStore,
    knowledgeRetriever,
    appointmentBook,
    // 供 CIDE 内部思考读取当前情绪与关系阶段（自主发言没有外部输入，需要环境上下文）
    getContext: (sessionId, userId) => {
        // calculateEmotion() 返回的是主导情绪 type（如 happy/calm），需与 primaryEmotion 兼容
        const emotionState = emotionModule.calculateEmotion(sessionId, userId);
        const relationshipStatus = galgameModule.getCurrentRelationship(sessionId, userId);
        return {
            emotion: emotionState?.type || emotionState?.primaryEmotion || 'calm',
            relationStage: relationshipStatus?.stage || 'STRANGER',
            // 关系说法直接取自关系账本，供自主发言按真实亲疏演，不另立一份映射
            relationStageName: relationshipStatus?.stageName || ''
        };
    }
});
const devTool = new DeveloperTool();
const authModule = new AuthModule();
// 语义分析系统专用的独立学习器：数据文件与角色扮演分开，互不影响
const semanticLearner = new VectorLearner(path.join(__dirname, '../../data/semantic_training_data.json'));
// 爬取到的台词对话语料检索器（Qdrant），检索不可用时自动降级
const dialogueRetriever = new DialogueRetriever();
const UserApiClient = require('../core/userApi');
const userApiClient = new UserApiClient();
const TTSModule = require('../core/tts');
// QQ 对接：OneBot v11 协议端（NapCat），配置见 oneBotConfig
const oneBotConfig = require('../core/oneBotConfig');
const { OneBotClient } = require('../core/oneBotClient');
const { UnifiedAPI } = require('../core/api');
// 编程团队：多人格方案讨论 + 抓点监控。给它一个独立的模型通道，跟主聊链路隔开；
// 数据落 data/coding/，主控沿用角色的名字与语气
const codingTeam = new CodingTeam({
    coding: toolRegistry.coding,
    skills: toolRegistry.skills,
    api: new UnifiedAPI(),
    sessionManager
});
toolRegistry.setCodingTeam(codingTeam);
// 自动巡检：默认 10 分钟看一次运行日志，有失败才拉相关人格做 log 抓点并留告警
codingTeam.startPatrol({ sessionId: '' });
// 讨论/评审的步进进度（深化十）：客户端带 clientToken 上行，前端轮询 status 回读。
// 内存有界（TTL + 容量上限），请求结束即清键；只服务进度可见性，不落盘、不回显正文。
const discussProgress = createProgressTracker();
const reviewProgress = createProgressTracker();
// 进度关联 id 白名单：客户端随机 id。与讨论记录 id 同风格，挡住超长/异常字符等输入面。
const PROGRESS_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// 把请求里的 clientToken 归一成「可用 token 或空串」：缺失/非法一律当没带（旧调用方零改动）。
function normalizeProgressToken(raw) {
    const token = String(raw == null ? '' : raw).trim();
    return PROGRESS_ID_RE.test(token) ? token : '';
}
// B站直播：配置（房间号 / 弹幕源 / 凭证）+ 桥接（弹幕 → 角色回复 → 语音 → 网页皮套）
const biliLiveConfig = require('../core/biliLiveConfig');
const { BiliLiveBridge } = require('../core/biliLiveBridge');

const oneBotClient = new OneBotClient();
const ttsModule = new TTSModule();
// speak 工具要合成自己的声音，把 TTS 模块交给工具注册表
toolRegistry.setTTSModule(ttsModule);
const securityModule = new SecurityModule();

// B站直播桥接：每个观众一份独立会话，落在 data/bili_sessions/，
// 和网页端存档、QQ 桥接存档都分开，互相不覆盖
const biliSessionManager = new SessionManager({
    storagePath: path.join(__dirname, '../../data/bili_sessions'),
    archivePath: path.join(__dirname, '../../data/bili_archives'),
    dedupeByName: false
});
const biliOutputModule = new OutputModule(memoryModule, biliSessionManager, cideEngine, toolRegistry, appointmentBook, emotionModule);
const biliBridge = new BiliLiveBridge({
    biliSessionManager,
    roleSourceManager: sessionManager, // 角色设定跟网页端那份走
    inputModule,
    memoryModule,
    emotionModule,
    emotionLedger,
    galgameModule,
    outputModule: biliOutputModule,
    ttsModule
});
// 桥接的每一条消息（弹幕 / 回复 / 状态）都推给网页端，皮套页与调试面板共用同一条通道
biliBridge.on('message', (payload) => broadcastOutput(payload));

// 取客户端 IP。Express 在 IPv4 连接上可能给成 ::ffff:127.0.0.1 这种形式，先剥掉前缀
function getClientIp(req) {
    return String(req.ip || req.connection.remoteAddress || '').replace(/^::ffff:/i, '');
}

// 跑服务这台机器自己的地址集合：回环 + 本机各网卡的地址。
// 用 127.0.0.1 还是本机的局域网 IP 打开都算「在本机上」，手机/别的电脑则不在里面
const HOST_ADDRESSES = new Set(['127.0.0.1', '::1']);
Object.values(os.networkInterfaces()).forEach((list) => {
    (list || []).forEach((info) => HOST_ADDRESSES.add(String(info.address).split('%')[0]));
});

// 管理员面板只允许在跑服务的那台机器上打开。局域网里的手机、别的电脑，
// 以及从公网/VPN 绕进来的请求一律不认——否则面板等于挂在网络上等爆破
function isHostRequest(req) {
    return HOST_ADDRESSES.has(getClientIp(req).split('%')[0]);
}

// 只认本机来源的中间件：关服务、停进程这类开关只允许在跑服务这台机器上按。
// 不然内网里谁都能把服务打停，重启还会把登录失败计数清掉，等于帮着爆破
function requireHost(req, res, next) {
    if (!isHostRequest(req)) {
        return res.status(403).json({ success: false, message: '该操作仅限服务所在机器执行' });
    }
    next();
}

function requireAdmin(req, res, next) {
    const sessionId = req.headers['x-session-id'] || req.query.sessionId;
    const session = authModule.validateSession(sessionId);
    
    if (!session || session.role !== 'admin') {
        return res.status(403).json({ success: false, message: '无权访问，需要管理员权限' });
    }

    // 就算是 admin，不是从本机来的也一律挡回去：管理接口只认跑服务这台机器
    if (!isHostRequest(req)) {
        return res.status(403).json({ success: false, message: '管理员接口仅限服务所在机器访问' });
    }
    
    req.user = session;
    next();
}

// 【0c · 归属越权 — 云端版本待启用，本机版不校验】
// 现状（本机单人自用）：记忆侧的 userId 由客户端提交（req.query.userId / body.userId / WS data.userId），
//   服务端只验「会话有效」，不比对该 userId 是否属于当前登录用户。本地自用无威胁，暂不拦截。
// 为何现在可以不管：qq_/bili_ 前缀的 id 均为系统生成的（非用户自选），不存在伪造他人身份的空间。
// 云端启用时（CODING_ACCESS=cloud，届时另开版本）：归属必须由 session 推导，
//   客户端传的 userId 只当 persona（角色分档），不得当账号身份。落地形态照抄既有 codingOwner：
//     const owner = session.username;            // 账号身份只认登录名
//     const persona = req.query.userId;          // 客户端值只用于分档，不用于鉴权
//   即：请求里的「账号维度」与 session.username 不一致时拒绝（403），或直接忽略之、一律用 session.username 读档。
// 注意：存量档名为 qq_xxx__role 形态、无 owner 字段，换键会让旧档失联，需配套迁移方案。
function requireLogin(req, res, next) {
    const sessionId = req.headers['x-session-id'] || req.query.sessionId;
    const session = authModule.validateSession(sessionId);

    if (!session) {
        return res.status(401).json({ success: false, message: '请先登录' });
    }

    req.user = session;
    // 【云端版本启用点】本机版到此为止；上云端后在此加归属校验，例如：
    // const requestedOwner = req.query.userId || req.body?.userId;
    // if (requestedOwner && requestedOwner !== session.username && !CODING_CLOUD_MODE) { ... }
    next();
}

// 编程沙箱门禁：默认「本机 + 需登录」。部署到云端时把 CODING_ACCESS 设成 cloud，
// 就只校验登录、不再限制来源 IP —— 身份与部署形态解耦，不会硬绑 localhost。
const CODING_CLOUD_MODE = String(process.env.CODING_ACCESS || 'local').toLowerCase() === 'cloud';

function requireCodingUser(req, res, next) {
    if (!CODING_CLOUD_MODE && !isHostRequest(req)) {
        return res.status(403).json({ success: false, message: '编程沙箱仅限服务所在机器使用（云端部署请设 CODING_ACCESS=cloud）' });
    }
    const sessionId = req.headers['x-session-id'] || req.query.sessionId;
    const session = authModule.validateSession(sessionId);
    if (!session) {
        return res.status(401).json({ success: false, message: '请先登录后再使用编程沙箱' });
    }
    req.user = session;
    next();
}

// 编码沙箱的身份键：登录用户名（跨会话稳定）。admin 可以用 ?owner=<用户名> 窥看别人的工作区。
function codingOwner(req) {
    const override = String(req.query.owner || (req.body && req.body.owner) || '').trim();
    if (override && req.user && req.user.role === 'admin') {
        return override;
    }
    return req.user ? req.user.username : '';
}

// 角色归属校验：管理员放行；创建者或已加入该角色（botIds 里有它）的登录用户放行
function canAccessCharacter(loginSession, sessionId) {
    if (!loginSession) {
        return false;
    }
    if (loginSession.role === 'admin') {
        return true;
    }
    return authModule.isOwner(loginSession.username, sessionId);
}

function rateLimit(req, res, next) {
    const ip = req.ip || req.connection.remoteAddress;

    if (!securityModule.checkRateLimit(ip)) {
        return res.status(429).json({ success: false, message: '请求过于频繁，请稍后再试' });
    }

    next();
}

// 【B4 · CSRF 防护 — 云端版本待启用，本机版未挂载】
// 现状（本机单人自用）：本函数未在任何路由上 app.use 挂载，属「预留但未启用」。
// 为何现在可以不管：本机版仅监听回环地址、无跨站攻击面。
// 云端启用时（CODING_ACCESS=cloud，届时另开版本）：在写操作路由前挂载 app.use(csrfProtect)，
//   并让前端在请求头带上 x-csrf-token（与 securityModule.validateCSRFToken 配套）。
function csrfProtect(req, res, next) {
    if (req.method === 'GET' || req.method === 'OPTIONS') {
        return next();
    }
    
    const sessionId = req.headers['x-session-id'] || req.body.sessionId;
    const csrfToken = req.headers['x-csrf-token'] || req.body.csrfToken;
    
    if (!securityModule.validateCSRFToken(sessionId, csrfToken)) {
        return res.status(403).json({ success: false, message: 'CSRF验证失败' });
    }
    
    next();
}

const clients = new Set();
// ws → 登录用户名：前端连上后发 ws-auth 关联，审批广播时按 owner 精准投递
const clientUsers = new Map();

// 摄像头 / 图片记忆：抓帧走浏览器（Node 端拿不到 getUserMedia），
// 由打开了服务页面、且授权过摄像头的机器抓帧后经 WebSocket 回传
const cameraModule = new CameraModule();

// 屏幕 / 屏幕记忆：同样走浏览器抓帧（Node 端拿不到 getDisplayMedia），
// 由服务页面抓屏后经 WebSocket 回传；只留文字描述，原图不落盘
const screenModule = new ScreenModule();

// 高危工具（写文件/删文件/执行终端命令）每次调用都需前端人工确认：
// 这里把审批请求广播给所有已连接前端，由用户在弹窗中允许或拒绝
toolRegistry.setApprovalNotifier((request) => {
    const owner = toolRegistry.codingUserId(request.args || {}); // 编码审批归属用户，供前端按身份过滤
    const payload = JSON.stringify({
        type: 'tool-confirm-request',
        requestId: request.requestId,
        tool: request.tool,
        args: request.args,
        owner,
        origin: request.origin || '', // 审批来源：chat=主对话、coding=编码闭环、research=研究平台
        timeoutMs: request.timeoutMs
    });
    let sent = 0;
    clients.forEach((client) => {
        if (client.readyState !== WebSocket.OPEN) return;
        // 审批广播发给所有连接，由前端按来源与归属过滤：
        // - 主界面：只弹 chat 来源的审批（编码闭环与研究平台的审批不窜到主对话）
        // - 编码页：只弹 owner === 自己的审批（主对话 owner 是会话 userId，与登录用户名不同，天然不窜）
        client.send(payload);
        sent++;
    });
    console.log(`[工具审批] 已向 ${sent} 个前端发送确认请求: ${request.tool} (${request.requestId})`);
});

// 🛠 自建工具闭环接线（§8.13 / §8.14 / §8.15）：
// - 情感履历 → 自建工具存储：四判据 + 限流全过后把工具注册进 data/auto_tools.json
// - 工具注册表 → 情感履历：自建工具每次被调用时回传调用事件，驱动「后续 2 轮」反馈回收与自动停用
// - 创建通知：复用广播通道，只展示、不阻塞、不等回执（区别于上面的审批弹窗）
toolRegistry.setEmotionLedger(emotionLedger);
emotionLedger.setAutoToolStore(toolRegistry.autoToolStore);
emotionLedger.setCreationNotifier((notification) => {
    broadcastOutput(notification);
});

// 画板通道：模型调用画板工具（canvas_draw / canvas_clear）时，把转好的笔迹实时推给前端落笔上屏
toolRegistry.setCanvasEmitter((payload) => {
    const message = JSON.stringify({
        type: 'canvas-strokes',
        action: payload.action,
        strokes: payload.strokes || []
    });
    let sent = 0;
    clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
            sent++;
        }
    });
    console.log(`[画板] 已向 ${sent} 个前端推送 ${payload.action}（${(payload.strokes || []).length} 笔）`);
});

// 摄像头抓帧通道：把抓帧请求推给所有已连接前端，返回实际收到请求的客户端数量
// （0 个接收方时 cameraModule 会立刻判失败，不必干等超时）
toolRegistry.setCameraController(cameraModule);
// 长期记忆模块注入：让 pin_memory 工具能钉住当前用户/分区里的某条记忆
toolRegistry.setMemoryModule(memoryModule);
// 🧠 阶段 4｜视觉记忆汇入主记忆生命周期：注入 MemoryModule，识图后同步写一份到主 memories
cameraModule.setMemoryModule(memoryModule);
cameraModule.setFrameRequester((request) => {
    const message = JSON.stringify({ type: 'camera-request', requestId: request.requestId });
    let sent = 0;
    clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
            sent++;
        }
    });
    console.log(`[摄像头] 已向 ${sent} 个前端请求抓帧 (${request.requestId})`);
    return sent;
});

// 屏幕抓帧通道：与摄像头同构，只是前端用 getDisplayMedia 抓屏幕
toolRegistry.setScreenController(screenModule);
// 🧠 阶段 4｜屏幕记忆汇入主记忆生命周期（与摄像头同构）
screenModule.setMemoryModule(memoryModule);
screenModule.setFrameRequester((request) => {
    const message = JSON.stringify({ type: 'screen-request', requestId: request.requestId });
    let sent = 0;
    clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
            sent++;
        }
    });
    console.log(`[屏幕] 已向 ${sent} 个前端请求抓屏 (${request.requestId})`);
    return sent;
});

// 编码闭环事件通道：把每轮进度、模型正文、工具调用与结果实时推给已连接前端。
// 广播给所有客户端，前端按 event.owner / event.taskId 过滤后落到对话流。
codingLoop.setEventNotifier((event) => {
    const message = JSON.stringify({ type: 'coding-event', ...event });
    let sent = 0;
    clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(message);
            sent++;
        }
    });
    if (event.kind === 'run_end') {
        console.log(`[编码闭环] 事件已广播给 ${sent} 个前端（${event.kind}/${event.status}）`);
    }
});

wss.on('connection', (ws) => {
    clients.add(ws);
    console.log('新客户端连接');
    
    ws.on('message', async (message) => {
        try {
            console.log('[WebSocket] 收到消息:', message.toString().substring(0, 100));
            const data = JSON.parse(message);

            // ws-auth：前端连上后立即报上自己的登录用户名，后端存起来供审批按 owner 过滤
            if (data.type === 'ws-auth' && data.username) {
                clientUsers.set(ws, String(data.username).trim());
                console.log(`[WebSocket] 客户端关联用户: ${data.username}`);
                return;
            }

            // —— 用户输入状态挡门 3：前端正在输入（还没 send），记一下时间戳 —— 🌀
            if (data.type === 'typing' && data.sessionId) {
                systemNarrator.noteTyping(data.sessionId);
                return;
            }

            // 工具审批响应：不进入对话流程，直接唤醒挂起的工具调用
            if (data.type === 'tool-confirm-response') {
                const matched = toolRegistry.resolveApproval(data.requestId, data.approved, data.reason);
                console.log(`[工具审批] 收到响应 requestId=${data.requestId} approved=${data.approved} matched=${matched}`);
                return;
            }

            // 摄像头回帧：前端抓到的一帧画面，直接唤醒挂起的抓帧请求
            if (data.type === 'camera-frame') {
                const matched = cameraModule.resolveFrame(data.requestId, { dataUrl: data.dataUrl, error: data.error });
                console.log(`[摄像头] 收到前端回帧 requestId=${data.requestId} matched=${matched}`);
                return;
            }

            // 屏幕回帧：前端抓到的一帧屏幕画面，直接唤醒挂起的抓屏请求（原图不落盘）
            if (data.type === 'screen-frame') {
                const matched = screenModule.resolveFrame(data.requestId, { dataUrl: data.dataUrl, error: data.error });
                console.log(`[屏幕] 收到前端回帧 requestId=${data.requestId} matched=${matched}`);
                return;
            }

            const sessionId = data?.sessionId;
            if (sessionId) systemNarrator.setProcessing(sessionId, true);
            try {
                const output = await processInput(data);
                console.log('[WebSocket] 处理完成');
            
                // 创建干净的状态对象，移除affectionChange，但保留好感度变化信息给前端
                const status = {
                    emotion: emotionModule.getCurrentEmotions(data.sessionId, data.userId)
                };
                
                const relationshipData = galgameModule.getCurrentRelationship(data.sessionId, data.userId);
                // 移除affectionChange，确保不在status对象中
                const { affectionChange, ...cleanRelationship } = relationshipData;
                status.relationship = cleanRelationship;
                
                // 发送状态更新
                const statusUpdate = JSON.stringify({
                    type: 'status-update',
                    relationship: status.relationship,
                    emotion: status.emotion
                });
                ws.send(statusUpdate);
                console.log('[WebSocket] 发送状态更新');
                
                // 如果有好感度变化，单独发送一个好感度变化事件
                if (output.relationship && output.relationship.affectionChange) {
                    const affectionUpdate = JSON.stringify({
                        type: 'affection-update',
                        affectionChange: output.relationship.affectionChange
                    });
                    ws.send(affectionUpdate);
                    console.log('[WebSocket] 发送好感度变化');
                }
                
            } finally {
                if (sessionId) systemNarrator.setProcessing(sessionId, false);
            }
        } catch (error) {
            console.error('[WebSocket] 消息处理错误:', error);
            console.error('[WebSocket] 错误堆栈:', error.stack);
            try {
                ws.send(JSON.stringify({
                    type: 'error',
                    message: error.message
                }));
            } catch (sendError) {
                console.error('[WebSocket] 发送错误消息失败:', sendError);
            }
        }
    });
    
    ws.on('close', (code, reason) => {
        clients.delete(ws);
        clientUsers.delete(ws);
        console.log(`[WebSocket] 客户端断开连接，代码: ${code}, 原因: ${reason}`);
    });
    
    ws.on('error', (error) => {
        console.error('[WebSocket] 连接错误:', error);
    });
});

async function processInput(data) {
  // 收到即盖章：日志与消息都带上真实发生时间，不再出现「时间戳: 未提供」
  if (data && !data.timestamp) {
    data.timestamp = Date.now();
  }
  devTool.logSendData(data);
  
  try {
    console.log('开始处理输入数据:', data);
    
    const { sessionId, userId } = data;

    // 缺 sessionId/userId 直接拒绝——以前会回退到 default 记忆池，导致没选角色的用户
    // 把消息混进 default 档，而 default 档又会被别人的会话读取，彻底打乱隔离
    if (!sessionId || !userId) {
      return {
        type: 'text',
        data: '请先选择一个角色再开始对话。',
        emotion: { type: 'calm', intensity: 0.3 },
        relationship: galgameModule.getCurrentRelationship('default', 'default'),
        sessionId: null,
        userId: null
      };
    }

    const history = userId 
      ? sessionManager.getConversationHistory(sessionId, userId, 5) 
      : [];
    console.log('获取到历史对话:', history.length, '条');
    
    // 主聊天走 WebSocket，登录态由前端在 data.authSessionId 中携带，以此取出该用户的自定义API配置
    let userApiConfig = null;
    if (data.authSessionId) {
      const loginSession = authModule.validateSession(data.authSessionId);
      if (loginSession && loginSession.username) {
        const rawConfig = authModule.getCustomApiConfigRaw(loginSession.username);
        if (rawConfig && rawConfig.enabled && rawConfig.apiUrl) {
          userApiConfig = rawConfig;
          console.log(`[processInput] 用户 ${loginSession.username} 启用自定义API: ${rawConfig.apiUrl}`);
        }
      }
    }
    
    // 登记本会话的活跃时间与用户自定义API，作为自主发言调度的计时基准
    systemNarrator.noteUserMessage(sessionId, userId, userApiConfig);
    
    const processedInput = await inputModule.process(data, history, userApiConfig);
    console.log('inputModule.process 返回');
    
    const userIdentifier = userId;
    // 人格分区自动判定：命中「元层面」问法（查代码 / 跑脚本 / 系统自检等）进入 AI 态，
    // 之后按 AI 档落账（AI 态读取时会连带角色档，角色态则读不到 AI 档）；连续两轮不相关退回角色态
    const personaScope = sessionManager.resolvePersonaScope(userIdentifier, data?.data);
    const memoryKey = memoryModule.normalizeScopeKey(userIdentifier, personaScope);
    const storedMemory = memoryModule.storeMemory(processedInput, memoryKey, data?.data);
    if (!storedMemory.stored) {
      console.log('memoryModule.storeMemory 内容被过滤');
    } else if (storedMemory.persisted) {
      console.log('memoryModule.storeMemory 完成');
    } else {
      // 内容记得住却没落盘：与「内容被过滤」分开报，便于运维区分两类失败（重启即丢）
      console.error('memoryModule.storeMemory 落盘失败，本条记忆未持久化');
    }
    
    emotionModule.updateEmotion(processedInput.value, sessionId, userIdentifier, processedInput.signals);
    // 情感履历记账：跑在 setImmediate 里，绝不阻塞本轮回复
    setImmediate(() => {
      emotionLedger.observe(processedInput, {
        sessionId, userId: userIdentifier, text: data?.data, source: 'chat'
      }).catch(error => console.error('[情感工具] 履历记账失败:', error.message));
    });
    const emotionState = emotionModule.calculateEmotion(sessionId, userIdentifier);
    console.log('emotionModule.calculateEmotion 返回');
    
    // 先生成输出（让API先返回好感度变化）
    const outputData = {
      ...data,
      semantic: processedInput.semantic
    };
    
    let output;
    try {
      // 必须把该会话当前的关系档位带进去：传 null 会让 output.js 一律回退成 STRANGER，
      // 结果关系早已到 LOVER、系统提示词里却还写着「陌生（刚认识）」，角色只能演陌生人
      output = await outputModule.generateOutputAsync(
        emotionState, 
        galgameModule.getCurrentRelationship(sessionId, userIdentifier), // 本轮好感度变化在下方 updateRelationship 才生效，这就是本次回复应依据的关系
        outputData, 
        history,
        sessionId,
        userId,
        userApiConfig,
        personaScope
      );
      console.log('outputModule.generateOutputAsync 返回');
    } catch (outputError) {
      console.error('输出生成失败，使用本地生成:', outputError.message);
      output = outputModule.localStyleGenerate(
        emotionState?.primaryEmotion || emotionState?.type || 'calm',
        galgameModule.getCurrentRelationship(sessionId, userIdentifier).stage
      );
    }
    
    // 获取API返回的好感度变化（做类型校验，避免非数值污染好感度）
    const apiAffectionChange = typeof output.apiAffectionChange === 'number' ? output.apiAffectionChange : null;
    const apiThinking = typeof output.apiThinking === 'string' ? output.apiThinking : '';
    
    // 更新关系状态，传入API返回的好感度变化与判定理由
    const relationshipStatus = galgameModule.updateRelationship(processedInput, apiAffectionChange, apiThinking, sessionId, userIdentifier);
    console.log('galgameModule.updateRelationship 返回');
    
    // 更新output中的关系状态
    output.relationship = relationshipStatus;
    // 标记本条输出所属会话，前端据此只渲染当前角色的消息，避免多角色串台
    output.sessionId = sessionId;
    
    if (sessionId && userId) {
      const currentUser = sessionManager.getUser(sessionId, userId);
      if (currentUser) {
        const localDelta = (Number(processedInput.value) || 0) * 5;
        const scoreDelta = apiAffectionChange !== null ? apiAffectionChange : localDelta;
        const newScore = currentUser.relationshipScore + scoreDelta;
        sessionManager.updateUserRelationship(sessionId, userId, newScore);
      }
    }
    
    if (!output.timestamp) {
      output.timestamp = Date.now();
    }
    devTool.logReceiveData(output);
    broadcastOutput(output);
    console.log('处理输入数据完成');
    
    return output;
  } catch (error) {
    console.error('处理输入数据时出错:', error);
    
    const errorOutput = {
      type: 'text',
      data: '抱歉，系统暂时无法响应，请稍后再试。',
      emotion: { type: 'calm', intensity: 0.5 },
      relationship: galgameModule.getCurrentRelationship(data?.sessionId, data?.userId)
    };
    broadcastOutput(errorOutput);
    
    throw error;
  }
}

function broadcastOutput(output) {
    // 创建输出的干净副本，移除好感度变化信息（不显示在对话中）
    const cleanOutput = { ...output };
    
    // 如果有relationship字段，移除affectionChange
    if (cleanOutput.relationship) {
        cleanOutput.relationship = { ...cleanOutput.relationship };
        delete cleanOutput.relationship.affectionChange;
    }
    
    // 移除顶层可能的affectionChange
    delete cleanOutput.affectionChange;
    
    clients.forEach((client) => {
        if (client.readyState === WebSocket.OPEN) {
            client.send(JSON.stringify(cleanOutput));
        }
    });
}

// 角色自主发言回调：由 SystemNarrator 按会话独立调度、判定后调用
function handleProactiveSpeech({ sessionId, userId, text, shouldContinue, idleMinutes }) {
    if (!text) return;

    // 落库进该会话历史，保证后续对话上下文连贯（含真实时间，角色下次便看得见自己上一句）
    if (sessionId && userId) {
        try {
            sessionManager.addConversationMessage(sessionId, userId, {
                role: 'assistant',
                content: text,
                timestamp: Date.now(),
                // 标记为角色自己主动开口（未经用户触发），供后续检索/AI 态辨认
                proactive: true
            });
        } catch (error) {
            console.error('[自主发言] 写入会话历史失败:', error.message);
        }
    }

    const proactiveOutput = {
        type: 'text',
        data: text,
        isSystemNarration: false,
        proactive: true,
        timestamp: Date.now(),
        sessionId,
        userId,
        emotion: emotionModule.getCurrentEmotions(sessionId, userId),
        relationship: galgameModule.getCurrentRelationship(sessionId, userId)
    };

    devTool.logReceiveData(proactiveOutput);
    broadcastOutput(proactiveOutput);
    console.log(`[自主发言] 会话 ${sessionId} 距上次消息 ${idleMinutes} 分钟，继续说=${shouldContinue}`);
}

app.post('/api/input', async (req, res) => {
    const sessionId = req.body?.sessionId;
    if (sessionId) systemNarrator.setProcessing(sessionId, true);
    try {
        const inputData = req.body;
        const output = await processInput(inputData);
        
        // 获取好感度变化信息
        const relationshipStatus = galgameModule.getCurrentRelationship(inputData?.sessionId, inputData?.userId);
        const affectionChange = relationshipStatus.affectionChange;
        
        // 构建API返回，包含好感度变化但不影响对话输出
        const apiResponse = {
            ...output,
            affectionChange: affectionChange
        };
        
        res.json(apiResponse);
    } catch (error) {
        console.error('API处理错误:', error);
        res.status(500).json({ status: 'error', message: error.message });
    } finally {
        if (sessionId) systemNarrator.setProcessing(sessionId, false);
    }
});

app.post('/api/local-semantic/analyze', async (req, res) => {
    try {
        const text = (req.body && typeof req.body.text === 'string') ? req.body.text.trim() : '';
        if (!text) {
            return res.status(400).json({ ok: false, error: '请输入要分析的文本' });
        }

        const sem = inputModule.localSemanticAnalysis(text);
        const value = inputModule.deriveSentimentValue(sem);

        // 回应优先级：Qdrant 台词对话检索 → 本地语义训练数据 → 模板
        let reply = null;

        const hit = await dialogueRetriever.retrieve(text);
        if (hit) {
            reply = {
                data: hit.reply,
                source: 'dialogue_retrieval',
                matchedInput: hit.matchedInput,
                score: hit.score,
                title: hit.title
            };
        }

        // 检索未命中或不可用时，用语义分析系统自己的训练数据（与角色扮演的学习数据完全分离）
        if (!reply) {
            const learned = semanticLearner.predictOutput(text, sem.emotion.type, sem.relation.stage);
            if (learned && learned.output) {
                reply = { data: learned.output, source: 'semantic_learned' };
            }
        }

        if (!reply) {
            const tpl = outputModule.localStyleGenerate(sem.emotion.type, sem.relation.stage);
            reply = { data: tpl.data, source: tpl.source };
        }

        res.json({
            ok: true,
            data: {
                input: text,
                emotion: sem.emotion,
                value: value,
                relation: sem.relation,
                scene: sem.scene,
                reply: {
                    text: reply.data,
                    source: reply.source,
                    matchedInput: reply.matchedInput || '',
                    score: reply.score,
                    title: reply.title || ''
                }
            }
        });
    } catch (error) {
        console.error('语义分析错误:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.post('/api/local-semantic/learn', (req, res) => {
    try {
        const text = (req.body && typeof req.body.text === 'string') ? req.body.text.trim() : '';
        const replyText = (req.body && typeof req.body.reply === 'string') ? req.body.reply.trim() : '';
        if (!text || !replyText) {
            return res.status(400).json({ ok: false, error: '文本与回应都不能为空' });
        }

        const sem = inputModule.localSemanticAnalysis(text);
        semanticLearner.addTrainingPair(text, replyText, sem.emotion.type, sem.relation.stage);

        res.json({ ok: true, data: { total: semanticLearner.trainingData.length } });
    } catch (error) {
        console.error('语义训练失败:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get('/api/local-semantic/train-stats', (req, res) => {
    try {
        res.json({ ok: true, data: semanticLearner.getTrainingStats() });
    } catch (error) {
        console.error('获取语义训练统计失败:', error);
        res.status(500).json({ ok: false, error: error.message });
    }
});

app.get('/api/status', requireLogin, (req, res) => {
    const sessionId = req.query.sessionId;
    const userId = req.query.userId;
    const status = {
        emotion: emotionModule.getCurrentEmotions(sessionId, userId),
        // 没有 userId 就不读 session|default 那个旧共享档，直接给一份 STRANGER，
        // 否则没选角色的用户会看到别人的好感度
        relationship: userId
            ? galgameModule.getCurrentRelationship(sessionId, userId)
            : galgameModule.getStrangerRelationship(),
        memoryCount: memoryModule.getMemoryCount(),
        summaryCount: memoryModule.getSummaryCount(),
        recentSummary: memoryModule.getRecentSummary(),
        narratorStatus: systemNarrator.getStatus()
    };
    res.json(status);
});

// 记忆面板的数据源：必须带 userId（由 memory 内部规范化成 __role 档）；
// 不带 userId 时不再回退读 default 档，直接返回空结构
app.get('/api/summary', requireLogin, (req, res) => {
    const userId = req.query.userId;
    if (!userId) {
        return res.json({
            recentMemories: [],
            summaryMemories: [],
            pinnedCount: 0,
            associations: [],
            mergedGroups: [],
            address: {},
            currentRelationshipScore: 0,
            totalMemoryCount: 0,
            summaryCount: 0,
            userId: null
        });
    }
    res.json(memoryModule.getAllMemoriesWithSummary(userId));
});

// 去重合并的可恢复入口（DB-6 同款透明，无 token）：撤销某次合并——把被并入条复原、扣回保留条权重。
// 与 CLI `dedup-apply.js --rollback` 等价；面板「去重合并（可恢复）」区块据此调用。
app.post('/api/memory/rollback-dedup', requireLogin, (req, res) => {
    try {
        const { userId, keepId } = req.body || {};
        if (!userId) return res.status(400).json({ success: false, message: '缺少 userId' });
        if (!keepId) return res.status(400).json({ success: false, message: '缺少 keepId' });
        const result = memoryModule.rollbackDedupMerge(userId, keepId);
        res.json({ success: true, ...result });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 称呼的手动覆盖入口：面板上改了就存，之后每轮提示词都按改后的来
app.post('/api/address', requireLogin, (req, res) => {
    try {
        const { userId, roleCallsUser = '', userCallsRole = '' } = req.body || {};
        if (!userId) {
            return res.status(400).json({ success: false, message: '缺少 userId，不能写入共享档' });
        }
        const address = memoryModule.setAddress(userId, { roleCallsUser, userCallsRole }, { replace: true });
        res.json({ success: true, address: address });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 摄像头面板：读状态（开关 / 最小间隔 / 上次抓拍 / 前端是否连着）
app.get('/api/camera', (req, res) => {
    res.json({ success: true, camera: cameraModule.getStatus() });
});

// 摄像头面板：伪开发者改开关与抓拍最小间隔（分钟，0 表示不节流）
app.post('/api/camera', (req, res) => {
    try {
        const { enabled, minIntervalMinutes } = req.body || {};
        const patch = {};
        if (typeof enabled === 'boolean') patch.enabled = enabled;
        if (minIntervalMinutes !== undefined) patch.minIntervalMinutes = minIntervalMinutes;
        cameraModule.updateConfig(patch);
        res.json({ success: true, camera: cameraModule.getStatus() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 屏幕面板：读状态（开关 / 最小间隔 / 上次抓屏 / 前端是否连着）
app.get('/api/screen', (req, res) => {
    res.json({ success: true, screen: screenModule.getStatus() });
});

// 屏幕面板：伪开发者改开关与抓屏最小间隔（分钟，0 表示不节流）
app.post('/api/screen', (req, res) => {
    try {
        const { enabled, minIntervalMinutes } = req.body || {};
        const patch = {};
        if (typeof enabled === 'boolean') patch.enabled = enabled;
        if (minIntervalMinutes !== undefined) patch.minIntervalMinutes = minIntervalMinutes;
        screenModule.updateConfig(patch);
        res.json({ success: true, screen: screenModule.getStatus() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/ai/config', (req, res) => {
    res.json({
        currentAPI: inputModule.getCurrentAPI(),
        currentAPIName: inputModule.getCurrentAPIName(),
        configs: inputModule.getAPIConfig()
    });
});

// 自定义 API 卡片名称（仅改显示名，地址/密钥/模型仍来自 .env）
app.post('/api/ai/rename', (req, res) => {
    const { key, name } = req.body || {};
    const target = global.API_CONFIG[key];

    if (!target || typeof target !== 'object') {
        return res.status(400).json({ success: false, message: '无效的API标识' });
    }

    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
        return res.status(400).json({ success: false, message: '名称不能为空' });
    }
    if (trimmed.length > 40) {
        return res.status(400).json({ success: false, message: '名称过长（最多40字）' });
    }

    target.name = trimmed;
    saveApiNames();
    console.log(`API名称已修改: ${key} -> ${trimmed}`);
    res.json({ success: true, key: key, name: trimmed });
});

app.post('/api/ai/switch', (req, res) => {
    const { apiName } = req.body;
    const success = inputModule.switchAPI(apiName);

    if (success) {
        outputModule.switchAPI(apiName);
        systemNarrator.switchAPI(apiName);
        console.log(`API已切换到: ${inputModule.getCurrentAPIName()}`);
        res.json({ success: true, currentAPI: apiName, currentAPIName: inputModule.getCurrentAPIName() });
    } else {
        res.status(400).json({ success: false, message: '无效的API名称' });
    }
});

app.post('/api/process/start/server', requireHost, async (req, res) => {
    try {
        const result = await processManager.startServer();
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/process/stop/server', requireHost, async (req, res) => {
    try {
        const result = await processManager.stopServer();
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/process/status', (req, res) => {
    res.json(processManager.getStatus());
});

// ===== 研究平台（她的免授权自留地）=====
// 不要求登录，但一律 requireHost：只许本机打开，局域网里别的机器别想伸进来 😤
// 页面：http://localhost:41888/research.html

app.get('/api/research/tasks', requireHost, (req, res) => {
    try {
        res.json({ success: true, tasks: toolRegistry.research.listTasks(req.query.status) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/research/tasks', requireHost, (req, res) => {
    try {
        res.json(toolRegistry.research.addTask(req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.put('/api/research/tasks/:id', requireHost, (req, res) => {
    try {
        res.json(toolRegistry.research.updateTask(req.params.id, req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/research/tasks/:id', requireHost, (req, res) => {
    try {
        res.json(toolRegistry.research.deleteTask(req.params.id));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/research/note', requireHost, (req, res) => {
    try {
        res.json(toolRegistry.research.getNote());
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/research/note', requireHost, (req, res) => {
    try {
        res.json(toolRegistry.research.saveNote((req.body || {}).content));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/research/search', requireHost, async (req, res) => {
    try {
        const source = String(req.query.source || 'papers');
        const result = source === 'news'
            ? await toolRegistry.research.searchNews(req.query.q, req.query.max)
            : await toolRegistry.research.searchPapers(req.query.q, req.query.max);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/research/run', requireHost, async (req, res) => {
    try {
        res.json(await toolRegistry.researchRun(req.body || {}));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/research/open-vscode', requireHost, async (req, res) => {
    try {
        const workspace = toolRegistry.research.workspace;
        res.json(await toolRegistry.openInVscode(workspace));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 研究工作台的模型接口：她的 Python/Node 脚本没法直接调大模型，这里开一个本机专用口子，
// 脚本用 stdlib 发 HTTP 就能批量打标/抽取（免授权自留地，但同样只许本机来源）。
const researchLLMAPI = new UnifiedAPI();
app.post('/api/research/llm', requireHost, async (req, res) => {
    try {
        const body = req.body || {};
        let messages = body.messages;
        if (!Array.isArray(messages) || messages.length === 0) {
            const prompt = String(body.prompt || '').trim();
            if (!prompt) {
                return res.status(400).json({ success: false, message: '需要 messages 数组，或 prompt（可配 system）' });
            }
            messages = [];
            if (body.system) messages.push({ role: 'system', content: String(body.system) });
            messages.push({ role: 'user', content: prompt });
        }
        if (body.model) researchLLMAPI.switchAPI(String(body.model));
        const options = {};
        if (Number.isFinite(body.temperature)) options.temperature = body.temperature;
        const result = await researchLLMAPI.callAPI(messages, null, options);
        const content = String(result?.choices?.[0]?.message?.content || '').trim();
        res.json({ success: true, model: researchLLMAPI.getCurrentAPIName(), content });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 研究平台对话 + 自主工作调度：同样 requireHost，免登录但仅限本机
app.get('/api/research/bots', requireHost, (req, res) => {
    try {
        res.json({ success: true, bots: researchAgent.listBots() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/research/chat', requireHost, (req, res) => {
    try {
        res.json({ success: true, ...researchAgent.loadChat() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/research/chat', requireHost, async (req, res) => {
    try {
        res.json(await researchAgent.chat((req.body || {}).message));
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/research/chat', requireHost, (req, res) => {
    try {
        res.json(researchAgent.clearChat());
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/research/agent', requireHost, (req, res) => {
    try {
        res.json({ success: true, ...researchAgent.getStatus() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 开关自主模式 / 改间隔 / 换角色 / 手动叫醒她立刻跑一轮
app.post('/api/research/agent', requireHost, async (req, res) => {
    try {
        const body = req.body || {};
        if (body.runNow) {
            res.json(await researchAgent.runNow());
            return;
        }
        res.json({ success: true, ...researchAgent.updateConfig(body) });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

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

// 开发者日志里有用户原话、情绪与思考过程，只允许管理员看
app.get('/api/logs', requireAdmin, (req, res) => {
    try {
        const fs = require('fs');
        const logPath = path.join(__dirname, '../tools/developer.log');
        
        if (fs.existsSync(logPath)) {
            const content = fs.readFileSync(logPath, 'utf8');
            const lines = content.split('\n');
            const lastLines = lines.slice(-1000).join('\n');
            res.json({ success: true, content: lastLines });
        } else {
            res.json({ success: true, content: '暂无日志' });
        }
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// 获取好感度日志
app.get('/api/affection-logs', requireAdmin, (req, res) => {
    try {
        const fs = require('fs');
        const logPath = path.join(__dirname, '../../data/affection_logs.json');
        
        if (fs.existsSync(logPath)) {
            const content = fs.readFileSync(logPath, 'utf8');
            const logs = JSON.parse(content);
            // 只返回最近100条
            res.json({ success: true, logs: logs.slice(-100) });
        } else {
            res.json({ success: true, logs: [] });
        }
    } catch (error) {
        res.json({ success: false, message: error.message });
    }
});

// 设置骂人权限
app.post('/api/developer/swear', requireAdmin, (req, res) => {
    try {
        const { enabled } = req.body;
        galgameModule.setSwearEnabled(enabled);
        res.json({ success: true, enabled: enabled });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 获取开发者设置
app.get('/api/developer/settings', requireAdmin, (req, res) => {
    try {
        const settings = {
            enableSwear: galgameModule.developerSettings?.enableSwear || false
        };
        res.json({ success: true, settings: settings });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 获取好感度判定规则
app.get('/api/affection/rules', (req, res) => {
    try {
        const rules = galgameModule.getAffectionRules();
        res.json({ success: true, rules: rules });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 设置好感度判定规则
app.post('/api/affection/rules', (req, res) => {
    try {
        const { rules } = req.body;
        const success = galgameModule.setAffectionRules(rules);
        res.json({ success: success });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 重置好感度判定规则为默认
app.post('/api/affection/rules/reset', (req, res) => {
    try {
        galgameModule.resetAffectionRules();
        const rules = galgameModule.getAffectionRules();
        res.json({ success: true, rules: rules });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/narrator/status', (req, res) => {
    res.json(systemNarrator.getStatus());
});

app.post('/api/narrator/trigger', async (req, res) => {
    try {
        const sessionId = req.body ? req.body.sessionId : null;
        const count = await systemNarrator.triggerNow(sessionId);
        res.json({ success: true, count });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/narrator/toggle', (req, res) => {
    try {
        const { enabled } = req.body;
        systemNarrator.setEnabled(enabled);
        res.json({ success: true, enabled: systemNarrator.isEnabled() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 角色时间表：默认关闭，条目备注可留空（留空就到点由角色自己决定说什么）
app.get('/api/schedule', (req, res) => {
    res.json({ success: true, ...scheduleStore.describe() });
});

app.post('/api/schedule/save', (req, res) => {
    try {
        const { enabled, tasks } = req.body || {};
        if (typeof enabled === 'boolean') {
            scheduleStore.setEnabled(enabled);
        }
        if (Array.isArray(tasks)) {
            scheduleStore.replaceTasks(tasks);
        }
        res.json({ success: true, ...scheduleStore.describe() });
    } catch (error) {
        console.error('保存时间表失败:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

// 备份存档：把 data/ 连画板草稿一起打包成带时间戳的 zip，只留最近几份；不加密，解压就能读
app.get('/api/backup/list', requireAdmin, (req, res) => {
    res.json({ success: true, ...backupManager.describe() });
});

app.post('/api/backup/create', requireAdmin, async (req, res) => {
    try {
        const result = await backupManager.create();
        res.json({ success: true, ...result, ...backupManager.describe() });
    } catch (error) {
        console.error('备份失败:', error);
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/session/create', (req, res) => {
    try {
        const { sessionId, ...characterConfig } = req.body;
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId_header);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const username = session.username;
        
        if (sessionId) {
            const existingSession = sessionManager.getSession(sessionId);
            if (!existingSession) {
                return res.status(404).json({ success: false, message: '会话不存在' });
            }
            
            if (!authModule.isOwner(username, sessionId) && session.role !== 'admin') {
                return res.status(403).json({ success: false, message: '无权修改此角色' });
            }
            
            const updatedSession = sessionManager.updateSession(sessionId, characterConfig);
            res.json({ success: true, session: updatedSession, isUpdate: true });
        } else {
            // 同名角色以最新修改版本为主：命中已有角色则更新，不重复新建
            let duplicate = null;
            if (session.role === 'admin') {
                duplicate = sessionManager.findByName(characterConfig.name);
            } else {
                const ownedBotIds = authModule.getUserBotIds(username);
                const targetName = (characterConfig.name || '').trim();
                duplicate = sessionManager.getAllSessions().find(s =>
                    ownedBotIds.includes(s.sessionId) &&
                    ((s.characterConfig && s.characterConfig.name) || '').trim() === targetName
                ) || null;
            }

            if (duplicate) {
                const updatedSession = sessionManager.updateSession(duplicate.sessionId, characterConfig);
                return res.json({ success: true, session: updatedSession, isUpdate: true });
            }

            const newSession = sessionManager.createSession(characterConfig);
            authModule.incrementBotCount(username, newSession.id);

            res.json({ success: true, session: newSession, isUpdate: false });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/session/list', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId_header);
        
        const sessions = sessionManager.getAllSessions();
        
        if (session && session.role !== 'admin') {
            const userBotIds = authModule.getUserBotIds(session.username);
            const filteredSessions = sessions.filter(s => userBotIds.includes(s.sessionId));
            return res.json({ success: true, sessions: filteredSessions });
        }

        // 未登录或管理员：未登录时给空数组（避免把所有会话泄露给路人）
        // 管理员看到全部，用于面板管理
        if (!session) {
            return res.json({ success: true, sessions: [] });
        }
        res.json({ success: true, sessions });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/session/get/:sessionId', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId_header);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const targetSession = sessionManager.getSession(req.params.sessionId);
        
        if (!targetSession) {
            return res.status(404).json({ success: false, message: '会话不存在' });
        }
        
        if (!authModule.isOwner(session.username, req.params.sessionId) && session.role !== 'admin') {
            return res.status(403).json({ success: false, message: '无权访问此角色' });
        }
        
        res.json({ success: true, session: targetSession });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/session/:sessionId/prompt-preview', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId_header);

        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        const targetSession = sessionManager.getSession(req.params.sessionId);
        if (!targetSession) {
            return res.status(404).json({ success: false, message: '会话不存在' });
        }

        if (!authModule.isOwner(session.username, req.params.sessionId) && session.role !== 'admin') {
            return res.status(403).json({ success: false, message: '无权访问此角色' });
        }

        res.json({
            success: true,
            characterConfig: targetSession.characterConfig,
            backgroundWeight: sessionManager.getBackgroundWeight(targetSession.characterConfig),
            characterPrompt: sessionManager.buildCharacterPrompt(req.params.sessionId),
            systemPrompt: outputModule.buildSystemPrompt(req.params.sessionId)
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/session/delete/:sessionId', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId_header);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const targetSessionId = req.params.sessionId;
        
        if (!authModule.isOwner(session.username, targetSessionId) && session.role !== 'admin') {
            return res.status(403).json({ success: false, message: '无权删除此角色' });
        }
        
        const success = sessionManager.deleteSession(targetSessionId);
        
        if (success) {
            authModule.removeBotFromUser(session.username, targetSessionId);
            outputModule.cide.clearWorkspace(targetSessionId);
            res.json({ success: true, message: '删除成功' });
        } else {
            res.status(404).json({ success: false, message: '会话不存在' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 整份 session 里含所有用户的对话记录，必须登录且属于该角色才能拿
app.get('/api/session/:sessionId', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const loginSession = authModule.validateSession(sessionId_header);

        if (!loginSession) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        const session = sessionManager.getSession(req.params.sessionId);
        if (!session) {
            return res.status(404).json({ success: false, message: '会话不存在' });
        }

        if (!authModule.isOwner(loginSession.username, req.params.sessionId) && loginSession.role !== 'admin') {
            return res.status(403).json({ success: false, message: '无权访问此角色' });
        }

        res.json({ success: true, session });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/session/:sessionId/join', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const loginSession = authModule.validateSession(sessionId_header);
        if (!loginSession) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        const targetSessionId = req.params.sessionId;
        const targetSession = sessionManager.getSession(targetSessionId);
        if (!targetSession) {
            return res.status(404).json({ success: false, message: '会话不存在' });
        }

        // 同一用户名多次调 join 直接返回已存在的 userId，不要每次生成新的
        const userData = sessionManager.ensureSessionUser(targetSessionId, loginSession.username);
        if (!userData) {
            return res.status(500).json({ success: false, message: '创建会话用户失败' });
        }

        // 确保 botIds 里挂上这个 session，让该用户在列表里看得见
        if (!authModule.isOwner(loginSession.username, targetSessionId)) {
            authModule.incrementBotCount(loginSession.username, targetSessionId);
        }

        // 返回完整的 user 对象供前端存进 currentUser（前端靠 currentUser.userId 把消息归自己）
        const fullUser = targetSession.users[userData.userId];
        res.json({ success: true, ...userData, user: fullUser });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/user/custom-api', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const config = authModule.getCustomApiConfig(session.username);
        res.json({ success: true, config: config || null });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/user/custom-api', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const result = authModule.setCustomApiConfig(session.username, req.body);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/user/custom-api', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const result = authModule.removeCustomApiConfig(session.username);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/user/custom-api/test', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }
        
        const config = { ...req.body };
        // 界面上密钥以打码形式展示，用户留空即表示沿用已保存的真实密钥
        if (!config.apiKey) {
            const saved = authModule.getCustomApiConfigRaw(session.username);
            if (saved && saved.apiKey) {
                config.apiKey = saved.apiKey;
            }
        }
        const result = authModule.validateApiConfig(config);
        
        if (!result.valid) {
            return res.json({ success: false, message: result.message });
        }
        
        userApiClient.testApi(config).then(testResult => {
            res.json(testResult);
        }).catch(error => {
            res.json({ success: false, message: error.message });
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 浏览器直连中转站的 /models 会被 CORS 拦掉，这里由服务端代取一次，供面板下拉选模型
app.post('/api/user/custom-api/models', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);

        if (!session) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        const config = { ...req.body };

        // 界面上密钥以打码形式展示，用户留空即表示沿用已保存的真实密钥
        if (!config.apiKey) {
            const saved = authModule.getCustomApiConfigRaw(session.username);
            if (saved && saved.apiKey) {
                config.apiKey = saved.apiKey;
            }
        }

        if (!config.apiUrl) {
            return res.json({ success: false, message: '请先填写API地址' });
        }

        userApiClient.fetchModels(config).then(result => {
            res.json(result);
        }).catch(error => {
            res.json({ success: false, message: error.message });
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 只接受 http/https，避免 file:// 之类的协议被塞进配置里
function validateServiceUrl(value) {
    if (!value) return true;
    try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
    } catch (error) {
        return false;
    }
}

// 只覆盖非空字符串，其余沿用已保存的值（网页上留空即「不修改」）
function mergeNonEmptyStrings(base, patch) {
    const merged = { ...base };
    Object.keys(patch || {}).forEach((key) => {
        const value = patch[key];
        if (typeof value === 'string' && value.trim()) {
            merged[key] = value.trim();
        }
    });
    return merged;
}

// 全局服务配置（默认API / Embedding / Qdrant / TTS）：全局一份，作用于整个服务端
app.get('/api/global-config', requireLogin, (req, res) => {
    try {
        res.json({ success: true, config: globalConfig.getMasked() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/global-config', requireLogin, (req, res) => {
    try {
        const body = req.body || {};
        const urls = [
            body.defaultApi && body.defaultApi.doubao && body.defaultApi.doubao.apiUrl,
            body.defaultApi && body.defaultApi.deepseek && body.defaultApi.deepseek.apiUrl,
            body.embedding && body.embedding.url,
            body.qdrant && body.qdrant.url
        ];
        if (urls.some((url) => typeof url === 'string' && url.trim() && !validateServiceUrl(url.trim()))) {
            return res.status(400).json({ success: false, message: '接口地址必须是 http/https 开头的合法 URL' });
        }

        const config = globalConfig.update(body);
        console.log('[全局配置] 已通过网页更新');
        res.json({ success: true, config });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/global-config', requireLogin, (req, res) => {
    try {
        const config = globalConfig.reset();
        console.log('[全局配置] 已恢复为 .env 默认值');
        res.json({ success: true, config });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 测试 Embedding 与 Qdrant 是否可用；请求体里的非空字段优先（便于保存前先试）
app.post('/api/global-config/test', requireLogin, async (req, res) => {
    const body = req.body || {};
    const embedding = mergeNonEmptyStrings(globalConfig.getEmbedding(), body.embedding);
    const qdrant = mergeNonEmptyStrings(globalConfig.getQdrant(), body.qdrant);
    const result = {
        embedding: { success: false, message: '未配置 Embedding 地址或密钥' },
        qdrant: { success: false, message: '未配置 Qdrant 地址或密钥' }
    };

    if (embedding.url && embedding.token) {
        try {
            const response = await axios.post(
                embedding.url,
                { model: embedding.modelId, input: [{ type: 'text', text: '连接测试' }] },
                {
                    timeout: 15000,
                    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${embedding.token}` }
                }
            );
            const data = response.data && response.data.data;
            const vector = Array.isArray(data) ? data[0] && data[0].embedding : data && data.embedding;
            result.embedding = Array.isArray(vector)
                ? { success: true, message: `连接成功，向量维度 ${vector.length}` }
                : { success: false, message: '返回结构异常，未取到向量' };
        } catch (error) {
            result.embedding = {
                success: false,
                message: error.response ? `HTTP ${error.response.status}` : error.message
            };
        }
    }

    if (qdrant.url && qdrant.apiKey) {
        try {
            const response = await axios.get(`${qdrant.url.replace(/\/+$/, '')}/collections`, {
                timeout: 15000,
                headers: { 'api-key': qdrant.apiKey }
            });
            const names = ((response.data && response.data.result && response.data.result.collections) || [])
                .map((item) => item.name);
            const missing = [qdrant.articleCollection, qdrant.dialogueCollection]
                .filter((name) => name && !names.includes(name));
            result.qdrant = {
                success: true,
                message: `连接成功，共 ${names.length} 个集合${missing.length ? `；缺少集合: ${missing.join('、')}` : ''}`
            };
        } catch (error) {
            result.qdrant = {
                success: false,
                message: error.response ? `HTTP ${error.response.status}` : error.message
            };
        }
    }

    res.json({ success: true, result });
});

app.get('/api/session/:sessionId/user/:userId', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const loginSession = authModule.validateSession(sessionId_header);

        if (!loginSession) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        if (!canAccessCharacter(loginSession, req.params.sessionId)) {
            return res.status(403).json({ success: false, message: '无权访问此角色' });
        }

        const user = sessionManager.getUser(req.params.sessionId, req.params.userId);
        if (!user) {
            return res.status(404).json({ success: false, message: '用户不存在' });
        }
        res.json({ success: true, user });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.get('/api/session/:sessionId/user/:userId/history', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const loginSession = authModule.validateSession(sessionId_header);

        if (!loginSession) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        if (!canAccessCharacter(loginSession, req.params.sessionId)) {
            return res.status(403).json({ success: false, message: '无权访问此角色' });
        }

        const history = sessionManager.getConversationHistory(
            req.params.sessionId, 
            req.params.userId, 
            parseInt(req.query.limit) || 20
        );
        res.json({ success: true, history });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.delete('/api/session/:sessionId', (req, res) => {
    try {
        const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
        const loginSession = authModule.validateSession(sessionId_header);

        if (!loginSession) {
            return res.status(401).json({ success: false, message: '请先登录' });
        }

        if (!canAccessCharacter(loginSession, req.params.sessionId)) {
            return res.status(403).json({ success: false, message: '无权删除此角色' });
        }

        const deleted = sessionManager.deleteSession(req.params.sessionId);
        res.json({ success: deleted });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// QQ 对接读取接口 + 群聊桥接（已抽到 ./qq/，依赖经 ctx 注入）
require('./qq/onebotRoutes')(app, { requireAdmin, oneBotConfig, oneBotClient, validateServiceUrl });
const { startQQHeartbeat } = require('./qq/bridge')(app, {
    oneBotClient, memoryModule, sessionManager, cideEngine, toolRegistry,
    appointmentBook, emotionModule, inputModule, emotionLedger, galgameModule
});

// B站直播 + TTS 路由（已抽到 ./bilibili，依赖经 ctx 注入）
require('./bilibili')(app, { requireAdmin, biliLiveConfig, biliBridge, ttsModule });

// 画板笔迹存档：母本一律是 JSON（strokes 里每点带 x/y/p 笔压/t 时间戳），落 data/canvas/<name>.json
const CANVAS_DIR = path.join(__dirname, '../../data/canvas');

function canvasNameToFile(name) {
    const base = String(name || '').trim().replace(/[\\/:*?"<>|]/g, '_').replace(/\.+$/, '');
    if (!base) {
        return null;
    }
    const file = path.join(CANVAS_DIR, base.slice(0, 60) + '.json');
    // 兜底：解析后必须仍在 CANVAS_DIR 内，防路径穿越
    if (path.dirname(path.resolve(file)) !== path.resolve(CANVAS_DIR)) {
        return null;
    }
    return { name: base.slice(0, 60), file };
}

app.post('/api/canvas/save', (req, res) => {
    const { name, data } = req.body || {};
    const target = canvasNameToFile(name);

    if (!target) {
        return res.json({ success: false, error: '作品名不合法' });
    }
    if (!data || !Array.isArray(data.strokes) || !data.strokes.length) {
        return res.json({ success: false, error: '没有可保存的笔迹' });
    }

    try {
        fs.mkdirSync(CANVAS_DIR, { recursive: true });
        fs.writeFileSync(target.file, JSON.stringify({
            version: 1,
            updatedAt: new Date().toISOString(),
            size: data.size || null,
            strokes: data.strokes
        }, null, 2), 'utf8');
        res.json({ success: true, name: target.name, strokeCount: data.strokes.length });
    } catch (error) {
        console.error('[画板] 保存失败:', error);
        res.json({ success: false, error: error.message });
    }
});

app.get('/api/canvas/load', (req, res) => {
    const target = canvasNameToFile(req.query.name);

    if (!target) {
        return res.json({ success: false, error: '作品名不合法' });
    }
    try {
        if (!fs.existsSync(target.file)) {
            return res.json({ success: false, error: '没找到「' + target.name + '」' });
        }
        res.json({ success: true, data: JSON.parse(fs.readFileSync(target.file, 'utf8')) });
    } catch (error) {
        console.error('[画板] 载入失败:', error);
        res.json({ success: false, error: error.message });
    }
});

app.get('/api/canvas/list', (req, res) => {
    const list = [];

    try {
        if (fs.existsSync(CANVAS_DIR)) {
            fs.readdirSync(CANVAS_DIR).filter((f) => f.endsWith('.json')).forEach((f) => {
                try {
                    const saved = JSON.parse(fs.readFileSync(path.join(CANVAS_DIR, f), 'utf8'));
                    list.push({
                        name: f.slice(0, -5),
                        strokeCount: Array.isArray(saved.strokes) ? saved.strokes.length : 0,
                        updatedAt: saved.updatedAt || null
                    });
                } catch (error) {
                    console.error('[画板] 跳过损坏的存档 ' + f + ':', error.message);
                }
            });
        }
        list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
        res.json({ success: true, list });
    } catch (error) {
        console.error('[画板] 列表失败:', error);
        res.json({ success: false, list: [], error: error.message });
    }
});

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, '../../public/index.html'));
});

// 用户登录
app.post('/api/auth/login', rateLimit, async (req, res) => {
    try {
        const { username, password } = req.body;
        const ip = getClientIp(req);
        
        if (!username || !password) {
            return res.status(400).json({ success: false, message: '用户名和密码不能为空' });
        }
        
        // 同一个来源连续输错 5 次就锁 15 分钟，先用记录挡一道
        const lock = securityModule.checkLoginLock(ip);
        if (lock.locked) {
            return res.status(429).json({
                success: false,
                message: `密码错误次数过多，请 ${Math.ceil(lock.retryAfterSec / 60)} 分钟后再试`
            });
        }

        // 账号维度（换 IP 也躲不掉的那道）：锁定期内密码错了直接 429；
        // 密码输对的本人照常放行——锁只挡猜密码的，不挡主人自己
        const acctLock = securityModule.checkAccountLock(username);

        const result = await authModule.login(username, password);

        if (!result.success) {
            if (acctLock.locked) {
                return res.status(429).json({
                    success: false,
                    message: `该账号失败次数过多，请 ${Math.ceil(acctLock.retryAfterSec / 60)} 分钟后再试`
                });
            }

            const failure = securityModule.recordLoginFailure(ip);
            // 只给真实存在的账号记账，瞎编的用户名不配占格子
            const acctFailure = authModule.userExists(username)
                ? securityModule.recordAccountFailure(username)
                : { locked: false };

            if (failure.locked || acctFailure.locked) {
                return res.status(429).json({
                    success: false,
                    message: `密码错误次数过多，请 ${Math.ceil((failure.retryAfterSec || acctFailure.retryAfterSec) / 60)} 分钟后再试`
                });
            }
            return res.json({ ...result, message: `${result.message}，还可尝试 ${failure.remaining} 次` });
        }

        // 管理员账号只认跑服务这台机器：手机、别的电脑、公网进来的 admin 登录直接拒掉
        if (result.role === 'admin' && !isHostRequest(req)) {
            authModule.logout(result.sessionId);
            return res.status(403).json({ success: false, message: '管理员账号仅限服务所在机器登录' });
        }

        securityModule.resetLoginFailures(ip);
        securityModule.resetAccountFailures(username);

        if (result.sessionId) {
            const csrfToken = securityModule.generateCSRFToken(result.sessionId);
            result.csrfToken = csrfToken;
        }
        
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/auth/register', rateLimit, async (req, res) => {
    try {
        const { username, password } = req.body;
        
        if (!username || !password) {
            return res.status(400).json({ success: false, message: '用户名和密码不能为空' });
        }
        
        const result = await authModule.register(username, password, 'normal');
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 用户登出
app.post('/api/auth/logout', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.body.sessionId;
        const result = authModule.logout(sessionId);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 验证会话
app.get('/api/auth/validate', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (session) {
            // 手机/别的电脑上残留的 admin 会话照样不认：管理面板只在本机有效，
            // 否则那些设备拿着旧 sessionId 还能把管理员界面开起来
            if (session.role === 'admin' && !isHostRequest(req)) {
                return res.json({ success: false, message: '管理员会话仅限服务所在机器使用' });
            }
            let csrfToken = securityModule.csrfTokens.get(sessionId);
            if (!csrfToken) {
                csrfToken = { token: securityModule.generateCSRFToken(sessionId) };
            }
            res.json({ success: true, user: session, csrfToken: csrfToken.token });
        } else {
            res.json({ success: false, message: '会话无效或已过期' });
        }
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 修改密码
app.post('/api/auth/change-password', async (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.body.sessionId;
        const { oldPassword, newPassword } = req.body;
        
        const session = authModule.validateSession(sessionId);
        if (!session) {
            return res.json({ success: false, message: '会话无效' });
        }
        
        const result = await authModule.changePassword(session.username, oldPassword, newPassword);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 管理员获取用户列表（需要管理员权限）
app.get('/api/admin/users', requireAdmin, (req, res) => {
    try {
        const users = Object.keys(authModule.users).map(username => {
            const user = authModule.getUser(username);
            return user;
        });
        res.json({ success: true, users });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 管理员删除用户（需要管理员权限）
app.delete('/api/admin/users/:username', requireAdmin, (req, res) => {
    try {
        const result = authModule.deleteUser(req.params.username);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 用户创建bot后增加计数
app.post('/api/bot/increment-count', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.body.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.json({ success: false, message: '会话无效' });
        }
        
        const result = authModule.incrementBotCount(session.username);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 检查用户是否有管理员邀请
app.get('/api/user/admin-invitation', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.json({ success: false, message: '会话无效' });
        }
        
        const hasInvitation = authModule.checkAdminInvitation(session.username);
        const botCount = authModule.getBotCount(session.username);
        
        res.json({ 
            success: true, 
            hasInvitation: hasInvitation,
            botCount: botCount,
            requiredBotCount: 10
        });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 接受管理员邀请
app.post('/api/user/accept-admin-invitation', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.body.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.json({ success: false, message: '会话无效' });
        }
        
        const result = authModule.acceptAdminInvitation(session.username, sessionId);
        res.json(result);
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// 获取用户的bot数量
app.get('/api/user/bot-count', (req, res) => {
    try {
        const sessionId = req.headers['x-session-id'] || req.query.sessionId;
        const session = authModule.validateSession(sessionId);
        
        if (!session) {
            return res.json({ success: false, message: '会话无效' });
        }
        
        const botCount = authModule.getBotCount(session.username);
        res.json({ success: true, botCount: botCount });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

app.post('/api/server/shutdown', requireHost, (req, res) => {
    console.log('[Server] 收到关闭请求，正在停止服务器...');
    res.json({ success: true, message: '服务器正在关闭...' });
    
    setTimeout(() => {
        flushMemoryOnExit();
        process.exit(0);
    }, 1000);
});

// 全局错误兜底：只兜「没被各路由内 try/catch 接住」的错误（请求体解析失败/过大、同步抛错等）。
// 路由内已自行 catch 的响应维持原样——全量改写那百余处状态码无 HTTP 契约测试兜底，属盲改，不做。
// 这里保证：漏网错误只写服务端日志，向客户端回一句通用话术，不回吐 error.message / 堆栈。
app.use((err, req, res, next) => {
    if (res.headersSent) {
        return next(err);
    }
    const label = `${req.method} ${req.path}`;
    if (err && err.type === 'entity.too.large') {
        console.error(`[Server] 请求体过大 ${label}`);
        return res.status(413).json({ success: false, message: '请求体过大' });
    }
    if (err && err.type === 'entity.parse.failed') {
        console.error(`[Server] 请求体解析失败 ${label}`);
        return res.status(400).json({ success: false, message: '请求体格式错误' });
    }
    console.error(`[Server] 未捕获错误 ${label}:`, (err && err.stack) ? err.stack : err);
    return res.status(500).json({ success: false, message: '服务器内部错误' });
});

const PORT = config.serverPort || 41888;
// 本机自用：绑回回环地址，局域网/公网无法直连（若需手机/平板访问，再改回 0.0.0.0）
const HOST = '127.0.0.1';

// 自主发言调度和 QQ 心跳与端口无关，只在第一个起来的端口上跑一遍。
// 只开 HTTPS 时若把它们挂在 HTTP 的回调里，就永远不会启动
let started = false;
function onServerReady() {
    if (started) return;
    started = true;
    // 🔒 落服务锁：供 CLI 维护脚本探测「服务是否在跑」→ 拒绝并发整档写（方向二·持久化并发）
    writeServerLock(memoryModule.storagePath);
    console.log(`当前使用API: ${inputModule.getCurrentAPIName()}`);
    systemNarrator.start();
    startQQHeartbeat();
}

// 退出收尾：先把内存里尚未落盘的脏记忆刷到盘（close 内部 clearTimeout + flushDirty），
// 再清掉服务锁。任一环节失败都只告警，不挡住退出
function flushMemoryOnExit() {
    try {
        memoryModule.close();
    } catch (error) {
        console.error('[Server] 退出前刷记忆失败:', (error && error.message) ? error.message : error);
    }
    clearServerLock(memoryModule.storagePath);
}

// 退出时清掉服务锁（正常退出/process.exit 都会触发；信号残留由 pid 存活检测兜底）
process.on('exit', flushMemoryOnExit);

// Ctrl+C / kill 默认不触发 'exit' 事件——不显式接上就会丢掉 30s 节流窗口里还没落盘的记忆
['SIGINT', 'SIGTERM'].forEach((signal) => {
    process.on(signal, () => {
        flushMemoryOnExit();
        process.exit(0);
    });
});

// 监听失败兜底：端口占用等错误给出人话提示并退出，而不是未捕获异常崩溃
function onListenError(fallbackPort) {
    return (err) => {
        const port = (err && err.port) || fallbackPort;
        if (err && err.code === 'EADDRINUSE') {
            console.error(`[Server] 端口 ${port} 已被占用，无法启动。`);
            console.error(`[Server] 可能情感中枢已在运行，或其它程序占用了该端口；请关闭占用该端口的程序，或修改 .env 中的端口配置后重试。`);
        } else {
            console.error('[Server] 服务器启动失败：', (err && err.message) ? err.message : err);
        }
        process.exit(1);
    };
}

// ws 会把 HTTP server 的 'error' 事件转发到 WebSocketServer 上，这里必须一并兜住，
// 否则端口占用时会以「Unhandled 'error' event on WebSocketServer」崩溃
wss.on('error', onListenError(PORT));

if (ENABLE_HTTP) {
    server.on('error', onListenError(PORT));
    server.listen(PORT, HOST, () => {
        console.log(`情感中枢服务器运行在 http://${HOST}:${PORT}`);
        onServerReady();
    });
}

if (httpsServer) {
    httpsServer.on('error', onListenError(HTTPS_PORT));
    httpsServer.listen(HTTPS_PORT, HOST, () => {
        console.log(`HTTPS 已开启：https://<局域网IP>:${HTTPS_PORT}（自签证书，浏览器提示不安全时点「继续访问」）`);
        onServerReady();
    });
}

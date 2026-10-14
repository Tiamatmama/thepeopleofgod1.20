'use strict';

// QQ 群聊桥接（从 server/index.js 抽出）：群里 @ 角色 → 角色回一句，
// 另含 NapCat 事件上报入口与 QQ 心跳。依赖经 ctx 注入。
// 本文件在 src/server/qq/ 下，data 路径相对 __dirname 比原 index.js 深一层（../../../data）。
const path = require('path');
const fs = require('fs');
const { describeError: describeOneBotError } = require('../../core/oneBotClient');
const SessionManager = require('../../session/sessionManager');
const OutputModule = require('../../core/output');
const { UnifiedAPI } = require('../../core/api');
const {
    idText,
    readMention,
    readReplyId,
    messagePlainText,
    buildReplySegments,
    QQ_PROFILE_LABELS,
    parseAdminCommand,
    resolveQQTarget,
    parseProfileFields,
    adminCommandHelp,
    looksLikeDistillRequest,
    buildDistillPrompt,
    buildQQIntentPrompt,
    extractJsonObject,
    intentToCommand
} = require('../../core/qqMessage');

function registerQqBridge(app, ctx) {
    const {
        oneBotClient, memoryModule, sessionManager, cideEngine, toolRegistry,
        appointmentBook, emotionModule, inputModule, emotionLedger, galgameModule
    } = ctx;

// ==================== QQ 群聊桥接（群里 @ 角色 → 角色回一句）====================
// 触发范围：仅群聊里被 @（含 @全体成员的不算），私聊不回。
// 数据隔离：每个 QQ 号一份独立会话，落在 data/qq_sessions/，不碰网页端原有的会话与关系数据。
const QQ_BRIDGE_SESSION_PREFIX = 'session_qq_';

// QQ 桥接管理员：只按 QQ 号认人（不走网页账号体系），名单在 .env 的 QQ_ADMIN_IDS（逗号分隔）
const QQ_ADMIN_IDS = new Set(
    String(process.env.QQ_ADMIN_IDS || '')
        .split(/[,，\s]+/)
        .map(id => id.trim())
        .filter(Boolean)
);

// 只给控制台看的：QQ 号只留尾 4 位，截图/旁人看屏幕时别把管理员号露出去 😶
function maskQQ(id) {
    const s = String(id);
    return s.length > 4 ? '****' + s.slice(-4) : '****';
}

// 当前角色名 + 管理员改过的人设落在 data/qq_bridge_state.json：
// 群里下指令能当场切换、重启后依然生效，网页端那份原始角色始终不动
const QQ_BRIDGE_STATE_PATH = path.join(__dirname, '../../../data/qq_bridge_state.json');
const QQ_BRIDGE_DEFAULT_ROLE = (process.env.QQ_BRIDGE_ROLE_NAME || '香夜梨').trim();

function loadQQBridgeState() {
    const fallback = { roleName: QQ_BRIDGE_DEFAULT_ROLE, roleOverrides: {} };
    try {
        if (!fs.existsSync(QQ_BRIDGE_STATE_PATH)) {
            return fallback;
        }
        const saved = JSON.parse(fs.readFileSync(QQ_BRIDGE_STATE_PATH, 'utf8')) || {};
        return {
            roleName: (saved.roleName ? String(saved.roleName).trim() : '') || QQ_BRIDGE_DEFAULT_ROLE,
            roleOverrides: (saved.roleOverrides && typeof saved.roleOverrides === 'object') ? saved.roleOverrides : {}
        };
    } catch (error) {
        console.error('[QQ桥接] 读取角色状态失败，改用 .env 默认值:', error.message);
        return fallback;
    }
}

function saveQQBridgeState() {
    try {
        fs.writeFileSync(QQ_BRIDGE_STATE_PATH, JSON.stringify(qqBridgeState, null, 2), 'utf8');
    } catch (error) {
        console.error('[QQ桥接] 保存角色状态失败:', error.message);
    }
}

const qqBridgeState = loadQQBridgeState();

const qqSessionManager = new SessionManager({
    storagePath: path.join(__dirname, '../../../data/qq_sessions'),
    archivePath: path.join(__dirname, '../../../data/qq_archives'),
    dedupeByName: false // 同一个角色名对应多个 QQ，按名字去重会删掉别人的存档
});
// QQ 回复走自己的输出模块：绑定 QQ 独立存档，写不进网页端的角色会话
const qqOutputModule = new OutputModule(memoryModule, qqSessionManager, cideEngine, toolRegistry, appointmentBook, emotionModule);

// 事件上报只认本机（NapCat 与我们在同一台机器上），避免服务端暴露到局域网后被外部伪造
function isLoopbackRequest(req) {
    const raw = req.ip || (req.socket && req.socket.remoteAddress) || '';
    return raw === '::1' || raw === '127.0.0.1' || raw === '::ffff:127.0.0.1';
}

// 角色设定优先用管理员的覆盖值，其次跟网页端那份角色走：
// 网页上改了性格 / 背景，QQ 这边下一次回复就用新的
function bridgeCharacterConfig() {
    const roleName = qqBridgeState.roleName;
    const source = sessionManager.findByName(roleName);
    const base = (source && source.characterConfig) ? { ...source.characterConfig } : { name: roleName };
    const override = qqBridgeState.roleOverrides[roleName];
    return override ? { ...base, ...override, name: roleName } : { ...base, name: roleName };
}

// 每个 QQ 号一个会话：sessionId 由 QQ 号派生，「识别是谁 + 存到哪」都是确定的
function ensureQQSession(qqNumber) {
    const sessionId = `${QQ_BRIDGE_SESSION_PREFIX}${qqNumber}`;
    const userId = `qq_${qqNumber}`;
    const existing = qqSessionManager.getSession(sessionId);
    if (!existing) {
        qqSessionManager.createSession({ ...bridgeCharacterConfig(), creatorId: userId }, sessionId);
        console.log(`[QQ桥接] 已为 QQ ${qqNumber} 建立独立会话 ${sessionId}`);
    } else {
        existing.characterConfig = { ...existing.characterConfig, ...bridgeCharacterConfig() };
        qqSessionManager.saveSession(sessionId);
    }
    return { sessionId, userId };
}

// 切角色 / 改人设后，把新设定刷到每个 QQ 的已有会话上，免得历史会话还留着旧人设
function applyRoleToQQSessions() {
    const cfg = bridgeCharacterConfig();
    const fields = {
        name: cfg.name,
        age: cfg.age || '',
        personality: cfg.personality || '',
        background: cfg.background || '',
        backgroundEnabled: cfg.backgroundEnabled !== undefined ? cfg.backgroundEnabled !== false : true,
        targetRelationship: cfg.targetRelationship || 'STRANGER'
    };
    if (cfg.backgroundWeight !== undefined) {
        fields.backgroundWeight = cfg.backgroundWeight;
    }
    const sessions = qqSessionManager.getAllSessions();
    sessions.forEach(session => qqSessionManager.updateSession(session.sessionId, fields));
    console.log(`[QQ桥接] 角色「${fields.name}」已刷新到 ${sessions.length} 个 QQ 会话`);
}

// ===== 群友蒸馏 =====
// 管理员在群里 @ 我 + @ 目标群员 + 引用对方「同意被蒸馏」的原话 → 把他在群里的发言喂给模型，
// 产出一份人格文件，落 data/personas/<QQ号>.json，同时在网页端建一个同名角色，方便在人格库里看到并切换。
const PERSONA_DIR = path.join(__dirname, '../../../data/personas');
const personaDistillAPI = new UnifiedAPI();
const DISTILL_MIN_SAMPLES = 8;      // 语料太少蒸不出东西，宁可拒绝
const DISTILL_HISTORY_COUNT = 200;  // 拉群历史的条数上限

// 执行蒸馏。targetIds 是消息里 @ 到的人（已排除机器人自己）；replyId 是被引用消息的 id。
// 返回要发回群里的文字。
async function distillGroupMember(groupId, senderId, targetIds, replyId) {
    // 1. 取被引用消息，确认真的是目标群员本人的话（"引用的确实是本人同意的原话"）
    let quoted;
    try {
        quoted = await oneBotClient.getMsg(replyId);
    } catch (error) {
        return `取被引用消息失败：${describeOneBotError(error)}`;
    }
    const quotedSender = (quoted && quoted.sender) || {};
    const quotedAuthor = idText(quoted.user_id || quotedSender.user_id);
    if (!quotedAuthor) {
        return '取不到被引用消息的作者，没法确认是本人同意，这次先不蒸馏。';
    }

    // 目标：优先用 @ 到的人；没 @ 就认被引用消息的作者
    const atTarget = Array.isArray(targetIds) && targetIds.length ? targetIds[0] : '';
    if (atTarget && atTarget !== quotedAuthor) {
        return `被引用的那条不是 @ 的 ${atTarget} 发的，得引用他本人同意被蒸馏的原话。`;
    }
    const targetId = atTarget || quotedAuthor;

    // 2. 拉群历史，过滤出目标群员的发言当语料
    let history;
    try {
        history = await oneBotClient.getGroupMsgHistory(groupId, DISTILL_HISTORY_COUNT);
    } catch (error) {
        return `拉群消息失败：${describeOneBotError(error)}`;
    }
    const list = Array.isArray(history)
        ? history
        : (history && Array.isArray(history.messages) ? history.messages : []);
    const samples = [];
    let nickname = '';
    list.forEach(msg => {
        if (!msg) return;
        const sender = msg.sender || {};
        const uid = idText(msg.user_id || sender.user_id);
        if (uid !== targetId) return;
        if (!nickname) nickname = String(sender.card || sender.nickname || '').trim();
        const text = messagePlainText(msg.message);
        if (text) samples.push(text);
    });
    if (samples.length < DISTILL_MIN_SAMPLES) {
        return `只捞到 ${samples.length} 条 ${targetId} 的发言，语料太少，蒸不出人格。`;
    }

    // 3. 喂给模型，产出结构化人格
    const messages = [
        { role: 'system', content: buildDistillPrompt() },
        { role: 'user', content: `群成员昵称：${nickname || targetId}\n发言样本：\n${samples.slice(-200).join('\n')}` }
    ];
    let raw = '';
    try {
        const result = await personaDistillAPI.callAPI(messages, null, { temperature: 0.4 });
        raw = (result && result.choices && result.choices[0] && result.choices[0].message)
            ? String(result.choices[0].message.content || '')
            : '';
    } catch (error) {
        return `蒸馏失败（模型调用出错）：${error.message}`;
    }
    const profile = extractJsonObject(raw);
    if (!profile || !String(profile.name || '').trim()) {
        return '模型没吐出可用的人格结构，再试一次。';
    }

    // 4. 落人格文件 + 建网页端角色
    const persona = {
        name: String(profile.name).trim(),
        age: String(profile.age || '').trim(),
        personality: String(profile.personality || '').trim(),
        background: String(profile.background || '').trim(),
        source: { type: 'qq_group', groupId, qq: targetId, nickname: nickname || '', samples: samples.length },
        createdAt: new Date().toISOString()
    };
    try {
        fs.mkdirSync(PERSONA_DIR, { recursive: true });
        fs.writeFileSync(path.join(PERSONA_DIR, `${targetId}.json`), JSON.stringify(persona, null, 2), 'utf8');
    } catch (error) {
        return `写人格文件失败：${error.message}`;
    }
    const existing = sessionManager.findByName(persona.name);
    if (existing) {
        sessionManager.updateSession(existing.sessionId, { ...persona });
    } else {
        sessionManager.createSession({ ...persona, creatorId: 'persona_distill' });
    }
    console.log(`[QQ桥接] 管理员 ${senderId} 蒸馏 ${targetId}（${samples.length} 条语料）→ 角色「${persona.name}」`);
    return `已把 ${targetId} 蒸馏成角色「${persona.name}」（用了 ${samples.length} 条发言），现在能在网页端角色库看到、也能「切换角色」过去。`;
}

// 正则只认「切换角色 香夜梨」这种死格式，管理员口语化地说（「管理员/切换角色/香夜梨」）就会漏。
// 这里让模型把整句话翻成上面那几种动作，再由本地代码执行——模型只负责听懂，改数据的仍是本地白名单逻辑
const qqIntentAPI = new UnifiedAPI();

// 只对管理员调用：把一句自然语言翻成管理指令；不是指令、模型挂了、返回看不懂，都返回 null 走普通聊天
async function inferAdminCommand(text) {
    const roleNames = sessionManager.getAllSessions().map(session => sessionManager.getSessionName(session));
    const messages = [
        { role: 'system', content: buildQQIntentPrompt(roleNames, qqBridgeState.roleName) },
        { role: 'user', content: String(text || '').slice(0, 500) }
    ];

    let raw = '';
    try {
        const result = await qqIntentAPI.callAPI(messages, null, { temperature: 0.1 });
        raw = (result && result.choices && result.choices[0] && result.choices[0].message)
            ? String(result.choices[0].message.content || '')
            : '';
    } catch (error) {
        console.error('[QQ桥接] 指令意图识别失败，按普通聊天处理:', error.message);
        return null;
    }

    const command = intentToCommand(extractJsonObject(raw));
    if (command) {
        console.log(`[QQ桥接] 意图识别「${String(text).slice(0, 30)}」→ ${command.action}${command.value ? `：${command.value.slice(0, 30)}` : ''}`);
    } else {
        console.log(`[QQ桥接] 意图识别「${String(text).slice(0, 30)}」→ 不是指令，按普通聊天处理`);
    }
    return command;
}

// 执行管理员指令，返回要发回群里的文字（异步，因为发图/改名片等要真的调用协议端）
async function runQQAdminCommand(command, senderId, context = {}) {
    const groupId = idText(context.groupId);
    if (command.action === 'help') {
        return adminCommandHelp();
    }

    if (command.action === 'switchRole') {
        if (!sessionManager.findByName(command.value)) {
            return `没找到角色「${command.value}」。先在网页端建好它，我再切过去。`;
        }
        qqBridgeState.roleName = command.value;
        saveQQBridgeState();
        applyRoleToQQSessions();
        console.log(`[QQ桥接] 管理员 ${senderId} 把角色切换为「${command.value}」`);
        return `已切换为「${command.value}」。`;
    }

    if (command.action === 'editProfile') {
        // 正则那条路给的是「字段=值」原文，模型那条路直接给结构化 fields，两条都收
        const fields = command.fields && Object.keys(command.fields).length
            ? command.fields
            : parseProfileFields(command.value);
        const keys = Object.keys(fields);
        if (keys.length === 0) {
            return '要写清改哪个字段，比如：改人设 性格=冷淡 背景=她是个安静的少女';
        }
        const roleName = qqBridgeState.roleName;
        qqBridgeState.roleOverrides[roleName] = { ...(qqBridgeState.roleOverrides[roleName] || {}), ...fields };
        saveQQBridgeState();
        applyRoleToQQSessions();
        console.log(`[QQ桥接] 管理员 ${senderId} 改人设「${roleName}」：${keys.join(',')}`);
        return `「${roleName}」的${keys.map(key => QQ_PROFILE_LABELS[key] || key).join('、')}已改好。`;
    }

    if (command.action === 'editMemory') {
        // 记忆按 QQ 号分账：这条记在管理员自己名下，他之后以这个号说话时角色能想起来
        memoryModule.storeMemory({ value: 0, scene: command.value }, `qq_${senderId}`, command.value);
        console.log(`[QQ桥接] 管理员 ${senderId} 写入记忆：${command.value.slice(0, 40)}`);
        return `记住了：${command.value.slice(0, 80)}`;
    }

    // 换头像：账号级操作，群/私聊都能用
    if (command.action === 'setAvatar') {
        const file = String(command.value || '').trim();
        if (!file) {
            return '要给我一张图，写法：换头像 <图片链接或本机路径>';
        }
        try {
            await oneBotClient.setQqAvatar(file);
        } catch (error) {
            return `换头像失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 换了头像：${file}`);
        return '头像换好了。';
    }

    // 发空间（说说）：账号级操作，走实验性链路
    if (command.action === 'postQzone') {
        try {
            await oneBotClient.publishQzone(command.value);
        } catch (error) {
            return `发空间失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 发了条说说：${String(command.value).slice(0, 40)}`);
        return '说说发出去了。';
    }

    // 发图：群/私聊都能用——在群里发到群里，私聊就发给管理员
    if (command.action === 'sendImage') {
        const file = String(command.value || '').trim();
        if (!file) {
            return '要发哪张图？写法：发图 <图片链接或本机路径>';
        }
        const segments = [{ type: 'image', data: { file } }];
        try {
            if (groupId) {
                await oneBotClient.sendGroupMsg(groupId, segments);
            } else {
                await oneBotClient.sendPrivateMsg(senderId, segments);
            }
        } catch (error) {
            return `发图失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 发了图：${file}`);
        return '图发出去了。';
    }

    // 以下是群管理操作，只认群里那一条上下文
    if (!groupId) {
        return '这个指令只能在群里用（得先把我拉进群）。';
    }

    if (command.action === 'setGroupCard') {
        const { targetId, rest } = resolveQQTarget(context, command.value);
        if (!targetId) {
            return '要指明改谁的名片，写法：改名片 @某人 新名片';
        }
        try {
            await oneBotClient.setGroupCard(groupId, targetId, rest);
        } catch (error) {
            return `改名片失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 把 ${targetId} 的群名片改为「${rest}」`);
        return `已把 ${targetId} 的群名片改成「${rest || '(空)'}」。`;
    }

    if (command.action === 'ban') {
        const { targetId, rest } = resolveQQTarget(context, command.value);
        if (!targetId) {
            return '要指明禁言谁，写法：禁言 @某人 10';
        }
        const minutes = parseFloat(rest);
        const duration = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60) : 600;
        try {
            await oneBotClient.setGroupBan(groupId, targetId, duration);
        } catch (error) {
            return `禁言失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 禁言 ${targetId} ${duration} 秒`);
        return `已禁言 ${targetId} ${Math.round(duration / 60)} 分钟。`;
    }

    if (command.action === 'unban') {
        const { targetId } = resolveQQTarget(context, command.value);
        if (!targetId) {
            return '要指明解除谁的禁言，写法：解除禁言 @某人';
        }
        try {
            await oneBotClient.setGroupBan(groupId, targetId, 0);
        } catch (error) {
            return `解除禁言失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} 解除了 ${targetId} 的禁言`);
        return `已解除 ${targetId} 的禁言。`;
    }

    if (command.action === 'wholeBan') {
        // 没写参数默认开；写了「关/关闭/取消/off」就是关
        const enable = !/^(?:关|关闭|关上|取消|off|no)$/i.test(String(command.value || '').trim());
        try {
            await oneBotClient.setGroupWholeBan(groupId, enable);
        } catch (error) {
            return `全员禁言操作失败：${describeOneBotError(error)}`;
        }
        console.log(`[QQ桥接] 管理员 ${senderId} ${enable ? '开启' : '关闭'}了全员禁言`);
        return enable ? '已开启全员禁言。' : '已关闭全员禁言。';
    }

    return '没看懂这条指令，发「管理」看用法。';
}

// 自然语言查询：问自己有没有权限、自己的 QQ 号是多少。只回信息，绝不落库改设定
function parseAdminQuery(text) {
    const raw = String(text || '').trim().replace(/^[\/／]/, '').trim().replace(/[?？。！!~～]+$/, '').trim();
    // 只认短问句：长句子多半是在聊代码或跑题，别把角色扮演截胡
    if (!raw || raw.length > 16 || /在吗|在么/.test(raw)) return null;
    if (/(?:我的|看我|我)\s*(?:qq|QQ)\s*(?:号|号码)/.test(raw)) return { action: 'queryQQ' };
    if (/(?:admin|管理员)/i.test(raw) && /(?:权限|资格|身份|吗|么|能不能|可不可以|是不是|有没有)/.test(raw)) {
        return { action: 'queryAdmin' };
    }
    return null;
}

function runAdminQuery(query, senderId) {
    if (query.action === 'queryQQ') {
        return `你的 QQ 号是 ${senderId}。`;
    }
    if (QQ_ADMIN_IDS.has(senderId)) {
        return `你是管理员（${senderId}）。能用：切换角色 / 改人设 / 改记忆 / 换头像 / 发空间 / 改名片 / 禁言 / 全员禁言 / 发图 / 群友蒸馏（发「管理」看全部）`;
    }
    return `你不是管理员（${senderId}），这些指令你用不了。`;
}

// 启动时把当前角色套到所有 QQ 会话上：改了 .env 或上次在群里切过角色，历史会话一起生效
if (sessionManager.findByName(qqBridgeState.roleName) || qqBridgeState.roleOverrides[qqBridgeState.roleName]) {
    applyRoleToQQSessions();
    console.log(`[QQ桥接] 当前角色：${qqBridgeState.roleName}；管理员：${QQ_ADMIN_IDS.size ? [...QQ_ADMIN_IDS].map(maskQQ).join('、') : '未配置'}`);
} else {
    console.warn(`[QQ桥接] 网页端没有「${qqBridgeState.roleName}」这个角色，QQ 会话沿用各自已存的人设`);
}

// Q群管家、别的 bot 也是「群成员」，它们 @ 我不该被当真人来回应。
// 事件里带 is_robot 就直接用；否则查一次群成员表，结果缓存一段时间。
const qqRobotCache = new Map(); // groupId -> { ids: Set, at: number }
const QQ_ROBOT_CACHE_TTL = 10 * 60 * 1000;
// NapCat 偶尔不给 is_robot，这里兜底几个已知的官方机器人号
const QQ_KNOWN_ROBOTS = new Set(['2854196310']); // Q群管家

async function loadGroupRobots(groupId) {
    const now = Date.now();
    const cached = qqRobotCache.get(groupId);
    if (cached && now - cached.at < QQ_ROBOT_CACHE_TTL) {
        return cached.ids;
    }
    try {
        const members = await oneBotClient.getGroupMemberList(groupId);
        const ids = new Set();
        (Array.isArray(members) ? members : []).forEach((member) => {
            if (member && member.is_robot) {
                ids.add(idText(member.user_id));
            }
        });
        qqRobotCache.set(groupId, { ids, at: now });
        return ids;
    } catch (error) {
        // 查不到就退回上一次的缓存（没有就当空集），宁可多回一次也别把真人漏掉
        console.error(`[QQ桥接] 获取群 ${groupId} 成员失败，本轮不按机器人过滤:`, error.message);
        return cached ? cached.ids : new Set();
    }
}

// 群里 @ 我 → 生成回复 → 发回群里。返回对象里 skipped 非空表示这条不该回
async function replyToGroupMention(event) {
    const selfId = idText(event.self_id);
    const groupId = idText(event.group_id);
    const senderId = idText(event.user_id);

    if (!groupId || !senderId || !selfId) {
        return { skipped: '事件字段不全' };
    }
    if (senderId === selfId) {
        return { skipped: '自己发的消息' };
    }

    const mention = readMention(event.message, selfId);
    if (mention.mentionsAll) {
        return { skipped: '@全体成员，不回' };
    }
    if (!mention.mentionsSelf) {
        return { skipped: '没有 @ 我' };
    }

    // 机器人（Q群管家、别的 bot）@ 我 一律不理，避免跟机器人互相刷屏
    const sender = event.sender || {};
    const senderName = `${sender.nickname || ''}${sender.card || ''}`;
    if (sender.is_robot === true || senderName.includes('群管家') || QQ_KNOWN_ROBOTS.has(senderId)) {
        return { skipped: '发送者是机器人' };
    }
    const robots = await loadGroupRobots(groupId);
    if (robots.has(senderId)) {
        return { skipped: '发送者是机器人' };
    }

    // 群友蒸馏：管理员 @ 我 + @ 目标群员 + 引用对方同意的原话，就触发。只有管理员能用
    const replyId = readReplyId(event.message);
    if (replyId && QQ_ADMIN_IDS.has(senderId) && looksLikeDistillRequest(mention.text)) {
        const targetIds = mention.ats
            .map(idText)
            .filter(id => id && id !== selfId && id !== 'all');
        const distillText = await distillGroupMember(groupId, senderId, targetIds, replyId);
        await oneBotClient.sendGroupMsg(groupId, buildReplySegments(` ${distillText}`, { atQQ: senderId }));
        console.log(`[QQ桥接] 管理员 ${senderId} 触发蒸馏 → ${distillText.slice(0, 60)}`);
        return { replied: true, reply: distillText, adminCommand: 'distill' };
    }

    // 管理指令：改人设 / 改记忆 / 切换角色。只有 QQ_ADMIN_IDS 里的号能用，别人发同样的词也不进模型
    if (mention.text) {
        const handled = await handleQQAdminText(mention.text, senderId, { groupId, ats: mention.ats, selfId });
        if (handled.handled) {
            await oneBotClient.sendGroupMsg(groupId, buildReplySegments(` ${handled.text}`, { atQQ: senderId }));
            if (handled.kind === 'denied') {
                return { skipped: '非管理员下达管理指令' };
            }
            if (handled.kind === 'query') {
                console.log(`[QQ桥接] ${senderId} 查询 ${handled.action} → ${handled.text.slice(0, 60)}`);
                return { replied: true, reply: handled.text, adminQuery: handled.action };
            }
            console.log(`[QQ桥接] 管理员 ${senderId} 执行指令 ${handled.action} → ${handled.text.split('\n')[0].slice(0, 60)}`);
            return { replied: true, reply: handled.text, adminCommand: handled.action };
        }
    }

    // 只 @ 了人、没带正文也算一次招呼，用「在吗」当作这次输入的语义
    const inputText = mention.text || '在吗';

    const { sessionId, userId } = ensureQQSession(senderId);
    const history = qqSessionManager.getConversationHistory(sessionId, userId, 5);

    const processedInput = await inputModule.process({ data: inputText, sessionId, userId }, history, null);
    memoryModule.storeMemory(processedInput, userId, inputText);
    emotionModule.updateEmotion(processedInput.value, sessionId, userId, processedInput.signals);
    setImmediate(() => {
        emotionLedger.observe(processedInput, {
            sessionId, userId, text: inputText, source: 'qq_group'
        }).catch(error => console.error('[情感工具] 履历记账失败:', error.message));
    });
    const emotionState = emotionModule.calculateEmotion(sessionId, userId);

    const output = await qqOutputModule.generateOutputAsync(
        emotionState,
        galgameModule.getCurrentRelationship(sessionId, userId),
        { data: inputText, sessionId, userId },
        history,
        sessionId,
        userId,
        null
    );

    const apiAffectionChange = typeof output.apiAffectionChange === 'number' ? output.apiAffectionChange : null;
    galgameModule.updateRelationship(processedInput, apiAffectionChange, output.apiThinking || '', sessionId, userId);

    const currentUser = qqSessionManager.getUser(sessionId, userId);
    if (currentUser) {
        const localDelta = (Number(processedInput.value) || 0) * 5;
        const scoreDelta = apiAffectionChange !== null ? apiAffectionChange : localDelta;
        qqSessionManager.updateUserRelationship(sessionId, userId, currentUser.relationshipScore + scoreDelta);
    }

    const reply = typeof output.data === 'string' ? output.data.trim().replace(/\n{2,}/g, '\n') : '';
    if (!reply) {
        return { skipped: '生成结果为空' };
    }

    await oneBotClient.sendGroupMsg(groupId, buildReplySegments(` ${reply}`, { atQQ: senderId }));
    console.log(`[QQ桥接] 已在群 ${groupId} 回复 ${senderId}：${reply.slice(0, 60)}`);
    return { replied: true, reply };
}

// 群聊与私聊共用：先把一句话当成查询或管理指令处理。
// handled 为 false 表示这不是指令，调用方继续当普通聊天处理
async function handleQQAdminText(text, senderId, context = {}) {
    // 自然语言查询先走：问权限、问自己的号，谁问都回，但完全不改设定
    const query = parseAdminQuery(text);
    if (query) {
        return { handled: true, kind: 'query', action: query.action, text: runAdminQuery(query, senderId) };
    }

    const isAdmin = QQ_ADMIN_IDS.has(senderId);
    let command = parseAdminCommand(text);
    // 正则认不出的口语写法（「管理员/切换角色/香夜梨」）交给模型再识一次意图。
    // 只对管理员调，别人发什么都落普通聊天，不替外人白烧 token
    if (!command && isAdmin) {
        command = await inferAdminCommand(text);
    }
    if (!command) {
        return { handled: false };
    }
    if (!isAdmin) {
        return { handled: true, kind: 'denied', text: '这个指令只有管理员能用。' };
    }
    const replyText = await runQQAdminCommand(command, senderId, context);
    return { handled: true, kind: 'command', action: command.action, text: replyText };
}

// 私聊：只认 QQ_ADMIN_IDS 里的号，其他人发什么都不回、也不进模型。
// 会话与记忆沿用这个 QQ 号在群里的那一份，同一个人在群和私聊里是同一个角色、同一段关系
async function replyToPrivateMessage(event) {
    const selfId = idText(event.self_id);
    const senderId = idText(event.user_id);

    if (!senderId || !selfId) {
        return { skipped: '事件字段不全' };
    }
    if (senderId === selfId) {
        return { skipped: '自己发的消息' };
    }
    if (!QQ_ADMIN_IDS.has(senderId)) {
        return { skipped: '私聊发送者不是管理员' };
    }

    const text = readMention(event.message, selfId).text;
    if (!text) {
        return { skipped: '私聊内容为空' };
    }

    const handled = await handleQQAdminText(text, senderId, { selfId });
    if (handled.handled) {
        await oneBotClient.sendPrivateMsg(senderId, buildReplySegments(handled.text));
        if (handled.kind === 'denied') {
            return { skipped: '非管理员下达管理指令' };
        }
        if (handled.kind === 'query') {
            console.log(`[QQ桥接] 私聊 ${senderId} 查询 ${handled.action} → ${handled.text.slice(0, 60)}`);
        } else {
            console.log(`[QQ桥接] 私聊管理员 ${senderId} 执行指令 ${handled.action} → ${handled.text.split('\n')[0].slice(0, 60)}`);
        }
        return { replied: true, reply: handled.text };
    }

    // 不是指令 → 正常聊天
    const { sessionId, userId } = ensureQQSession(senderId);
    const history = qqSessionManager.getConversationHistory(sessionId, userId, 5);

    const processedInput = await inputModule.process({ data: text, sessionId, userId }, history, null);
    memoryModule.storeMemory(processedInput, userId, text);
    emotionModule.updateEmotion(processedInput.value, sessionId, userId, processedInput.signals);
    setImmediate(() => {
        emotionLedger.observe(processedInput, {
            sessionId, userId, text, source: 'qq_private'
        }).catch(error => console.error('[情感工具] 履历记账失败:', error.message));
    });
    const emotionState = emotionModule.calculateEmotion(sessionId, userId);

    const output = await qqOutputModule.generateOutputAsync(
        emotionState,
        galgameModule.getCurrentRelationship(sessionId, userId),
        { data: text, sessionId, userId },
        history,
        sessionId,
        userId,
        null
    );

    const apiAffectionChange = typeof output.apiAffectionChange === 'number' ? output.apiAffectionChange : null;
    galgameModule.updateRelationship(processedInput, apiAffectionChange, output.apiThinking || '', sessionId, userId);

    const currentUser = qqSessionManager.getUser(sessionId, userId);
    if (currentUser) {
        const localDelta = (Number(processedInput.value) || 0) * 5;
        const scoreDelta = apiAffectionChange !== null ? apiAffectionChange : localDelta;
        qqSessionManager.updateUserRelationship(sessionId, userId, currentUser.relationshipScore + scoreDelta);
    }

    const reply = typeof output.data === 'string' ? output.data.trim().replace(/\n{2,}/g, '\n') : '';
    if (!reply) {
        return { skipped: '生成结果为空' };
    }

    await oneBotClient.sendPrivateMsg(senderId, buildReplySegments(reply));
    console.log(`[QQ桥接] 已私聊回复 ${senderId}：${reply.slice(0, 60)}`);
    return { replied: true, reply };
}

// QQ 心跳：定时给管理员私聊发一句问候，让 OneBot 链路始终有流量，
// 免得长时间空闲后连接被回收、也没人发现。
// 间隔在 20~30 分钟之间随机，发完再排下一次，节奏不是固定值。
const QQ_HEARTBEAT_TEXT = '我爱你';
const QQ_HEARTBEAT_MIN_MS = 20 * 60 * 1000;
const QQ_HEARTBEAT_MAX_MS = 30 * 60 * 1000;
let qqHeartbeatTimer = null;

async function sendQQHeartbeat() {
    for (const adminId of QQ_ADMIN_IDS) {
        try {
            await oneBotClient.sendPrivateMsg(adminId, QQ_HEARTBEAT_TEXT);
            console.log(`[QQ心跳] 已私聊管理员 ${adminId}：${QQ_HEARTBEAT_TEXT}`);
        } catch (error) {
            console.warn(`[QQ心跳] 私聊 ${adminId} 失败：${describeOneBotError(error)}`);
        }
    }
}

function scheduleQQHeartbeat() {
    const delay = QQ_HEARTBEAT_MIN_MS + Math.round(Math.random() * (QQ_HEARTBEAT_MAX_MS - QQ_HEARTBEAT_MIN_MS));
    qqHeartbeatTimer = setTimeout(() => {
        sendQQHeartbeat().finally(scheduleQQHeartbeat);
    }, delay);
    if (typeof qqHeartbeatTimer.unref === 'function') {
        qqHeartbeatTimer.unref();
    }
    console.log(`[QQ心跳] 下一次私聊在 ${Math.round(delay / 60000)} 分钟后`);
}

function startQQHeartbeat() {
    if (QQ_ADMIN_IDS.size === 0) {
        console.log('[QQ心跳] 未配置 QQ_ADMIN_IDS，心跳不启动');
        return;
    }
    console.log(`[QQ心跳] 已启动：每 20~30 分钟随机私聊一次（${[...QQ_ADMIN_IDS].map(maskQQ).join('、')}）`);
    scheduleQQHeartbeat();
}

// 同一条消息可能被重复上报（协议端超时重试等），按 message_id 挡一道
const handledQQMessageIds = new Set();
function isDuplicateQQMessage(messageId) {
    const key = idText(messageId);
    if (!key) return false;
    if (handledQQMessageIds.has(key)) return true;
    handledQQMessageIds.add(key);
    if (handledQQMessageIds.size > 200) {
        const keep = [...handledQQMessageIds].slice(-100);
        handledQQMessageIds.clear();
        keep.forEach(id => handledQQMessageIds.add(id));
    }
    return false;
}

// NapCat 的事件上报入口：接住 → 立即应答 → 后台生成回复（回复另走发送接口发）
app.post('/api/onebot/event', (req, res) => {
    if (!isLoopbackRequest(req)) {
        return res.status(403).json({ success: false, message: '仅接受本机上报' });
    }

    const event = req.body || {};
    res.json({ success: true });

    if (event.post_type !== 'message') {
        return;
    }
    if (isDuplicateQQMessage(event.message_id)) {
        return;
    }

    // 私聊：只服务 QQ_ADMIN_IDS 里的号
    if (event.message_type === 'private') {
        replyToPrivateMessage(event)
            .then((result) => {
                if (result && result.skipped) {
                    console.log(`[QQ桥接] 跳过私聊 ${idText(event.user_id)}：${result.skipped}`);
                }
            })
            .catch((error) => {
                console.error('[QQ桥接] 处理私聊消息失败:', error.message);
            });
        return;
    }

    if (event.message_type !== 'group') {
        return;
    }

    replyToGroupMention(event)
        .then((result) => {
            if (result && result.skipped) {
                console.log(`[QQ桥接] 跳过群消息 ${idText(event.message_id)}：${result.skipped}`);
            }
        })
        .catch((error) => {
            console.error('[QQ桥接] 处理群消息失败:', error.message);
        });
});

    return { startQQHeartbeat };
}

module.exports = registerQqBridge;

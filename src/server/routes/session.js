'use strict';

// 从 server/index.js 抽出：会话与角色（创建/列表/详情/加入/删除、用户与对话历史）路由。
// 依赖经 ctx 注入，避免反向 require index.js 造成循环依赖。

const personaProfile = require('../../core/personaProfile');

function registerSessionRoutes(app, ctx) {
    const {
        requireHost,
        serverError,
        authModule,
        sessionManager,
        outputModule,
        canAccessCharacter,
        personaEvolution,
        relationProfile,
        gapNote
    } = ctx;

    // 关系档的用户键：跟主聊完全同一把（先取这个人在会话里的 userId，再套人设世代后缀），
    // 否则界面上看到的和对话里注入的会是两份档
    function resolveRelationUserKey(req, loginSession) {
        const fromRequest = String(
            (req.query && req.query.userId) || (req.body && req.body.userId) || ''
        ).trim();
        const raw = fromRequest
            || (sessionManager.ensureSessionUser(req.params.sessionId, loginSession.username) || {}).userId
            || '';
        if (!raw) return '';
        return sessionManager.getScopedUserId(req.params.sessionId, raw);
    }

    // 建角/改设定后静默推演人格剖面：不阻塞响应，失败只记日志（缺剖面时提示词退回原始设定）
    function refreshPsychProfile(session) {
        try {
            if (!session || !sessionManager.needsPsychProfile(session.sessionId)) return;
            const unifiedAPI = outputModule && outputModule.unifiedAPI;
            if (!unifiedAPI) return;
            const characterConfig = session.characterConfig || {};
            Promise.resolve()
                .then(() => personaProfile.buildProfile({ unifiedAPI, characterConfig }))
                .then((built) => {
                    if (!built) return;
                    if (sessionManager.setPsychProfile(session.sessionId, built.profile, built.meta)) {
                        console.log(`[人格剖面] ${session.sessionId} 已推演（${built.meta.model || 'unknown'}）`);
                    }
                })
                .catch((error) => console.warn('[人格剖面] 生成失败（不影响对话）:', error.message));
        } catch (error) {
            console.warn('[人格剖面] 触发失败（不影响对话）:', error.message);
        }
    }

    app.post('/api/session/create', requireHost, (req, res) => {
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
                refreshPsychProfile(updatedSession);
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
                    refreshPsychProfile(updatedSession);
                    return res.json({ success: true, session: updatedSession, isUpdate: true });
                }

                const newSession = sessionManager.createSession(characterConfig);
                authModule.incrementBotCount(username, newSession.id);
                refreshPsychProfile(newSession);

                res.json({ success: true, session: newSession, isUpdate: false });
            }
        } catch (error) {
            serverError(res, error);
        }
    });

    app.get('/api/session/list', (req, res) => {
        try {
            const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
            const session = authModule.validateSession(sessionId_header);

            // 默认只列在用角色；管理场景可带 includeDormant=1 看休眠中的
            const includeDormant = /^(?:1|true|yes)$/i.test(String(req.query.includeDormant || ''));
            const sessions = sessionManager.getAllSessions({ includeDormant });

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
            serverError(res, error);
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

            // 老角色没有剖面：打开角色页时顺手补一份（异步，不拖慢响应）
            refreshPsychProfile(targetSession);
            res.json({ success: true, session: targetSession });
        } catch (error) {
            serverError(res, error);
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

            // 调试预览也要按「谁」来看：不传 userId 就是陌生人视角，与真实对话一致
            // （对话里 userId 必传；这里不传就直接不注入关系档，别替人凭空建一份）
            const previewUserId = String(req.query.userId || '').trim();
            const previewMemoryUserId = previewUserId
                ? sessionManager.getScopedUserId(req.params.sessionId, previewUserId)
                : null;

            res.json({
                success: true,
                characterConfig: targetSession.characterConfig,
                backgroundWeight: sessionManager.getBackgroundWeight(targetSession.characterConfig),
                characterPrompt: sessionManager.buildCharacterPrompt(req.params.sessionId, previewMemoryUserId),
                systemPrompt: outputModule.buildSystemPrompt(req.params.sessionId)
            });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 💞 关系认定（只读）：她跟「这个人」到底认成了什么，由她在对话里自己写（update_relation_profile），
    // 这里只给她本人和主人看。没有档 = 还是陌生人，一切按原设定来
    app.get('/api/session/:sessionId/relation-profile', (req, res) => {
        try {
            const loginSession = authModule.validateSession(req.headers['x-session-id'] || req.query.sessionId);
            if (!loginSession) {
                return res.status(401).json({ success: false, message: '请先登录' });
            }
            if (!canAccessCharacter(loginSession, req.params.sessionId)) {
                return res.status(403).json({ success: false, message: '无权查看此角色' });
            }
            if (!relationProfile) {
                return res.status(503).json({ success: false, message: '关系档模块未装配' });
            }
            const userKey = resolveRelationUserKey(req, loginSession);
            const profile = userKey ? relationProfile.summary(req.params.sessionId, userKey) : null;
            res.json({ success: true, profile });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 🕳️ 先放过去的未知（只读）：她自己记下的「当时没弄明白、先放过去」的那几条，
    // 只在设置页给她本人和主人看。写入仍然只由她在对话里（note_gap / 说清楚时划掉），这里没有任何写入口。
    // 本机 + 本人双闸：别人连到这台机器也读不到，局域网手机同样被挡
    app.get('/api/session/:sessionId/gaps', requireHost, (req, res) => {
        try {
            const loginSession = authModule.validateSession(req.headers['x-session-id'] || req.query.sessionId);
            if (!loginSession) {
                return res.status(401).json({ success: false, message: '请先登录' });
            }
            if (!canAccessCharacter(loginSession, req.params.sessionId)) {
                return res.status(403).json({ success: false, message: '无权查看此角色' });
            }
            if (!gapNote) {
                return res.status(503).json({ success: false, message: '未知记录模块未装配' });
            }
            // 用户键与主聊、关系档同一把，否则看到的是别人那份
            const userKey = resolveRelationUserKey(req, loginSession);
            const onlyOpen = /^(?:1|true|yes)$/i.test(String(req.query.onlyOpen || ''));
            const gaps = userKey ? gapNote.list(req.params.sessionId, userKey, { onlyOpen }) : [];
            res.json({ success: true, gaps });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 清空重来：删掉这一份关系档，她对这个人退回到原设定了满权重。
    // 只在本机操作：这是把相处结果一笔抹掉，不该由任意登录者远程触发
    app.post('/api/session/:sessionId/relation-profile/clear', requireHost, (req, res) => {
        try {
            const loginSession = authModule.validateSession(req.headers['x-session-id'] || req.query.sessionId);
            if (!loginSession) {
                return res.status(401).json({ success: false, message: '请先登录' });
            }
            if (!canAccessCharacter(loginSession, req.params.sessionId)) {
                return res.status(403).json({ success: false, message: '无权修改此角色' });
            }
            if (!relationProfile) {
                return res.status(503).json({ success: false, message: '关系档模块未装配' });
            }
            const userKey = resolveRelationUserKey(req, loginSession);
            if (!userKey) {
                return res.status(400).json({ success: false, message: '分不清要清谁的档' });
            }
            const cleared = relationProfile.clear(req.params.sessionId, userKey);
            if (!cleared.success) {
                return res.status(500).json({ success: false, message: cleared.reason || '清档失败' });
            }
            res.json({ success: true, existed: cleared.existed === true });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 让她基于最近的相处，自己写下下一版人设与一封信
    app.post('/api/session/:sessionId/evolve', requireHost, async (req, res) => {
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

            if (!authModule.isOwner(loginSession.username, targetSessionId) && loginSession.role !== 'admin') {
                return res.status(403).json({ success: false, message: '无权修改此角色' });
            }

            if (!personaEvolution) {
                return res.status(503).json({ success: false, message: '人设演化模块未装配' });
            }

            // 演化素材按「这个角色与这个登录用户」的相处记录取用
            const userData = sessionManager.ensureSessionUser(targetSessionId, loginSession.username);
            if (!userData) {
                return res.status(500).json({ success: false, message: '创建会话用户失败' });
            }

            // 配了自己的 API 就用她自己的通道，否则回落到全局配置
            const custom = authModule.getCustomApiConfigRaw(loginSession.username);
            const userApiConfig = (custom && custom.enabled && custom.apiUrl) ? custom : null;
            const instruction = typeof req.body?.instruction === 'string'
                ? req.body.instruction.trim().slice(0, 600)
                : '';

            const result = await personaEvolution.evolve({
                sessionId: targetSessionId,
                userId: userData.userId,
                userApiConfig,
                instruction
            });

            res.json({ success: true, ...result });
        } catch (error) {
            serverError(res, error);
        }
    });

    app.delete('/api/session/delete/:sessionId', requireHost, (req, res) => {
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

            const target = sessionManager.getSession(targetSessionId);
            if (!target) {
                return res.status(404).json({ success: false, message: '会话不存在' });
            }

            // 默认让她休眠：档案、记忆、关系分、生活记录都留着，随时可恢复。
            // 真要抹掉，必须显式 purge 并把角色名原样打一遍（二次确认）。
            const body = req.body || {};
            if (body.purge === true) {
                const expected = String((target.characterConfig && target.characterConfig.name) || '').trim();
                if (!expected || String(body.confirmName || '').trim() !== expected) {
                    return res.status(400).json({ success: false, message: '彻底删除需要输入角色名确认' });
                }
                const success = sessionManager.deleteSession(targetSessionId);
                if (!success) {
                    return res.status(404).json({ success: false, message: '会话不存在' });
                }
                authModule.removeBotFromUser(session.username, targetSessionId);
                outputModule.cide.clearWorkspace(targetSessionId);
                return res.json({ success: true, purged: true, message: '已彻底删除（记忆与生活档案仍保留）' });
            }

            const success = sessionManager.dormantSession(targetSessionId, { by: session.username });
            if (success) {
                // 只清内存工作区，不动档案：恢复后她接得回原来的状态
                outputModule.cide.clearWorkspace(targetSessionId);
                res.json({ success: true, dormant: true, message: '角色已休眠，随时可以恢复' });
            } else {
                res.status(404).json({ success: false, message: '会话不存在' });
            }
        } catch (error) {
            serverError(res, error);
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
            serverError(res, error);
        }
    });

    app.post('/api/session/:sessionId/join', requireHost, (req, res) => {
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
            serverError(res, error);
        }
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
            serverError(res, error);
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
            serverError(res, error);
        }
    });

    app.delete('/api/session/:sessionId', requireHost, (req, res) => {
        try {
            const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
            const loginSession = authModule.validateSession(sessionId_header);

            if (!loginSession) {
                return res.status(401).json({ success: false, message: '请先登录' });
            }

            if (!canAccessCharacter(loginSession, req.params.sessionId)) {
                return res.status(403).json({ success: false, message: '无权删除此角色' });
            }

            const target = sessionManager.getSession(req.params.sessionId);
            if (!target) {
                return res.status(404).json({ success: false });
            }
            const body = req.body || {};
            if (body.purge === true) {
                const expected = String((target.characterConfig && target.characterConfig.name) || '').trim();
                if (!expected || String(body.confirmName || '').trim() !== expected) {
                    return res.status(400).json({ success: false, message: '彻底删除需要输入角色名确认' });
                }
                const deleted = sessionManager.deleteSession(req.params.sessionId);
                return res.json({ success: deleted, purged: true });
            }
            // 默认休眠：不抹档案，可恢复
            res.json({ success: sessionManager.dormantSession(req.params.sessionId, { by: loginSession.username }), dormant: true });
        } catch (error) {
            serverError(res, error);
        }
    });

    // ♻️ 恢复休眠角色：档案、记忆、关系分原样回来
    app.post('/api/session/:sessionId/restore', requireHost, (req, res) => {
        try {
            const sessionId_header = req.headers['x-session-id'] || req.query.sessionId;
            const loginSession = authModule.validateSession(sessionId_header);

            if (!loginSession) {
                return res.status(401).json({ success: false, message: '请先登录' });
            }

            if (!canAccessCharacter(loginSession, req.params.sessionId)) {
                return res.status(403).json({ success: false, message: '无权恢复此角色' });
            }

            if (!sessionManager.restoreSession(req.params.sessionId)) {
                return res.status(404).json({ success: false, message: '会话不存在' });
            }

            res.json({ success: true, session: sessionManager.getSession(req.params.sessionId) });
        } catch (error) {
            serverError(res, error);
        }
    });
}

module.exports = registerSessionRoutes;

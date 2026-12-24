'use strict';

// 🔭 好奇心台接口：看状态、开关与额度、立即停止、翻方法库。
// 开关会被拿去花钱，所以除了登录，还要求从跑服务这台机器上操作（requireHost）。
// 身份仍是「请求里的 userId」，与工具侧 activeContext.userId 同源；校验在 core 里再做一次。

function ownerOf(req) {
    const body = req.body || {};
    const raw = req.query.userId || body.userId || (req.user && req.user.username) || '';
    return String(raw).trim();
}

function registerCuriosityRoutes(app, ctx) {
    const { requireLogin, requireHost, serverError, curiosityDesk } = ctx;
    if (!curiosityDesk) return;

    const identity = (req) => ({
        ownerId: ownerOf(req),
        personaId: String(req.query.scope || (req.body && req.body.scope) || '') === 'ai' ? 'ai' : 'role'
    });

    app.get('/api/curiosity', requireLogin, (req, res) => {
        try {
            const status = curiosityDesk.status(identity(req));
            if (!status.ok) {
                return res.status(400).json({ success: false, error: status.error, code: status.code });
            }
            res.json({ success: true, status });
        } catch (error) {
            serverError(res, error);
        }
    });

    app.post('/api/curiosity/config', requireLogin, requireHost, (req, res) => {
        try {
            const body = req.body || {};
            const result = curiosityDesk.setConfig(ownerOf(req), {
                enabled: body.enabled,
                dailyRounds: body.dailyRounds,
                dailyCopies: body.dailyCopies,
                dailyToolCalls: body.dailyToolCalls,
                minIntervalMinutes: body.minIntervalMinutes,
                quietStart: body.quietStart,
                quietEnd: body.quietEnd
            });
            if (!result.ok) {
                return res.status(400).json({ success: false, error: result.error, code: result.code });
            }
            res.json({ success: true, config: result.config });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 立即停止：当天闸门关死，第二天自动恢复
    app.post('/api/curiosity/stop', requireLogin, requireHost, (req, res) => {
        try {
            const body = req.body || {};
            const result = curiosityDesk.stop({ ownerId: ownerOf(req), reason: body.reason });
            if (!result.ok) {
                return res.status(400).json({ success: false, error: result.error, code: result.code });
            }
            res.json({ success: true, stoppedAt: result.stoppedAt });
        } catch (error) {
            serverError(res, error);
        }
    });

    app.get('/api/curiosity/methods', requireLogin, (req, res) => {
        try {
            const result = curiosityDesk.recall(Object.assign(identity(req), {
                query: req.query.query,
                limit: req.query.limit
            }));
            if (!result.ok) {
                return res.status(400).json({ success: false, error: result.error, code: result.code });
            }
            res.json({ success: true, count: result.count, methods: result.methods });
        } catch (error) {
            serverError(res, error);
        }
    });
}

module.exports = registerCuriosityRoutes;

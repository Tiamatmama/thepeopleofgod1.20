'use strict';

// 📮 她的求助信箱接口：对话页右上角那个信封点开就是这些。
// - `GET  /api/self-requests`：列表（默认只给最近 20 条，`status` 可筛，`limit=0` 返回空）
// - `GET  /api/self-requests/count`：红点只问这一个数（未读 / 待处理）
// - `POST /api/self-requests/seen`：标记已读（不传 ids 就是全部清掉）
// - `POST /api/self-requests/:id/approve`：批准——这一刻才真的生效
// - `POST /api/self-requests/:id/reject`：驳回（她自己知道被拒了，不会再来烦）
// - `GET/POST /api/self-requests/config`：权限与频率（总开关、每类开关、每类每日上限）
//
// 收件、配额、去重、状态与生效器都在 core/selfRequest.js，这里只做身份提取与参数透传。

function ownerOf(req) {
    const body = req.body || {};
    const raw = req.query.userId || body.userId || (req.user && req.user.username) || '';
    return String(raw).trim();
}

function registerSelfRequestRoutes(app, ctx) {
    const { requireLogin, serverError, selfRequest } = ctx;
    if (!selfRequest) return;

    app.get('/api/self-requests', requireLogin, (req, res) => {
        try {
            const result = selfRequest.list({
                ownerId: ownerOf(req),
                status: req.query.status,
                limit: req.query.limit
            });
            if (!result.success) return res.status(400).json(result);
            res.json(result);
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.get('/api/self-requests/count', requireLogin, (req, res) => {
        try {
            res.json({ success: true, ...selfRequest.counts(ownerOf(req)) });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/self-requests/seen', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = selfRequest.markSeen({ ownerId: ownerOf(req), ids: body.ids });
            if (!result.success) return res.status(400).json(result);
            res.json(result);
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/self-requests/:id/approve', requireLogin, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await selfRequest.decide({
                ownerId: ownerOf(req),
                id: req.params.id,
                action: 'approve',
                note: body.note,
                // budget 类可以当场改额度/天数：`{"patch":{"tokens":3000,"days":2}}`
                patch: body.patch && typeof body.patch === 'object' ? body.patch : undefined,
                operator: { username: req.user ? req.user.username : '', role: req.user ? req.user.role : '' }
            });
            if (!result.success) return res.status(400).json(result);
            res.json(result);
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/self-requests/:id/reject', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = selfRequest.decide({
                ownerId: ownerOf(req),
                id: req.params.id,
                action: 'reject',
                note: body.note,
                operator: { username: req.user ? req.user.username : '', role: req.user ? req.user.role : '' }
            });
            if (!result.success) return res.status(400).json(result);
            res.json(result);
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.get('/api/self-requests/config', requireLogin, (req, res) => {
        try {
            res.json({ success: true, config: selfRequest.configOf(ownerOf(req)) });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    // 权限是这台机器主人的：改开关与额度只认登录账号，且归属就是他自己
    app.post('/api/self-requests/config', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = selfRequest.setConfig({
                ownerId: ownerOf(req),
                config: body.config || body
            });
            if (!result.success) return res.status(400).json(result);
            res.json(result);
        } catch (error) {
            serverError(res, error, 'status');
        }
    });
}

module.exports = registerSelfRequestRoutes;

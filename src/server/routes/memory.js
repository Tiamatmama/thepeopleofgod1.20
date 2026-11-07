'use strict';

// 🧠 记忆管理：让用户能看、能钉、能在同意后归档，也能还原。
// 硬约束（角色哲学）：删除类动作一律不做，只做可逆的「归档 / 还原」；
// 归档必须由用户显式确认（confirm===true），未确认时返回 409 + needsConfirm，前端据此弹确认框。
// 作用域只从登录会话解析，绝不接受请求参数里的 userId / scope。

module.exports = (app, { requireLogin, serverError, memoryModule }) => {
    const scopeOf = req => memoryModule.normalizeScopeKey(req.user.userId, 'role');

    app.get('/api/memory/list', requireLogin, (req, res) => {
        try {
            const items = memoryModule.listMemoryViews(scopeOf(req), {
                limit: req.query.limit,
                tier: req.query.tier,
                query: req.query.q
            });
            res.json({ success: true, items });
        } catch (error) {
            serverError(res, error);
        }
    });

    app.post('/api/memory/:id/pin', requireLogin, (req, res) => {
        try {
            const pinned = req.body && req.body.pinned === true;
            const ok = memoryModule.setMemoryPinned(scopeOf(req), req.params.id, pinned);
            if (!ok) return res.status(404).json({ success: false, error: '记忆不存在或保存失败' });
            res.json({ success: true, pinned });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 同意闸门：没有 confirm===true 就不动，返回 409 让前端展示「确认归档？」
    app.post('/api/memory/:id/archive', requireLogin, (req, res) => {
        try {
            if (!req.body || req.body.confirm !== true) {
                return res.status(409).json({
                    success: false,
                    needsConfirm: true,
                    error: '归档会让她暂时想不起这条记忆，确认后再试'
                });
            }
            const result = memoryModule.archiveMemoryRecord(scopeOf(req), req.params.id);
            if (!result.ok) return res.status(404).json({ success: false, error: '记忆不存在或保存失败' });
            res.json({ success: true, ...result });
        } catch (error) {
            serverError(res, error);
        }
    });

    app.post('/api/memory/:id/restore', requireLogin, (req, res) => {
        try {
            const tier = req.body && typeof req.body.tier === 'string' ? req.body.tier : 'episodic';
            const result = memoryModule.restoreMemoryRecord(scopeOf(req), req.params.id, tier);
            if (!result.ok) return res.status(404).json({ success: false, error: '记忆不存在或保存失败' });
            res.json({ success: true, ...result });
        } catch (error) {
            serverError(res, error);
        }
    });
};

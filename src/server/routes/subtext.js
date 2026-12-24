'use strict';

// 潜台词残留层只读接口：
// - `GET /api/subtext/state?sessionId=&userId=`：看此刻她心里压着哪些没说出口的半句（带余温 score）
//
// 写入只走对话链路（output.js 旁路观察），这里不提供手动写入，避免脏数据混进语气层。

function registerSubtextRoutes(app, { requireLogin, serverError, subtextStore }) {
    if (!subtextStore) return;

    app.get('/api/subtext/state', requireLogin, (req, res) => {
        try {
            const sessionId = String((req.query && req.query.sessionId) || '').trim();
            const userId = String((req.query && req.query.userId) || '').trim();
            if (!sessionId || !userId) {
                res.status(400).json({ success: false, message: '缺少 sessionId 或 userId' });
                return;
            }
            const items = subtextStore.list(sessionId, userId, 5);
            res.json({ success: true, enabled: subtextStore.enabled, count: items.length, items });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });
}

module.exports = registerSubtextRoutes;

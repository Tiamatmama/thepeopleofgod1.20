'use strict';

// 发起权（核心骨架）管理接口：
// - `GET  /api/initiative/state`：开关、计数、上限、坏档告警
// - `GET  /api/initiative/intentions?limit=`：意图列表（limit 钳制，0 合法）
// - `POST /api/initiative/intentions`：手动发起一条意图 `{title, why?, steps?}`
// - `POST /api/initiative/intentions/update`：改状态 `{id, status, note?}`
// - `POST /api/initiative/toggle`：开关发起权 `{enabled}`（仅本机）
// - `GET  /api/initiative/approvals?limit=`：审批队列（limit 钳制，0 合法；过期的待批自动作废）
// - `POST /api/initiative/approvals/approve`：批准 `{id}`（只改状态并记证据，不代跑不可逆工具；
//   若注入了 onApproved 钩子，由出口适配器在批准后执行“公开”等不可逆动作）
// - `POST /api/initiative/approvals/reject`：驳回 `{id, reason?}`
//
// 自动执行由服务端 20 秒 tick 驱动（core/initiative.js 的 tick），这里只暴露人工审批入口。

function safeNotify(hook, ...args) {
    if (typeof hook !== 'function') return;
    try {
        hook(...args);
    } catch (error) {
        console.warn('[发起权] 审批后处理失败:', error.message);
    }
}

function registerInitiativeRoutes(app, { requireLogin, requireHost, serverError, initiativeStore, onApproved, onRejected, onExpired }) {
    if (!initiativeStore) return;

    app.get('/api/initiative/state', requireLogin, (req, res) => {
        try {
            res.json({ success: true, ...initiativeStore.state() });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.get('/api/initiative/intentions', requireLogin, (req, res) => {
        try {
            const raw = req.query && req.query.limit;
            const items = initiativeStore.list(raw === undefined ? 60 : raw);
            res.json({ success: true, count: items.length, intentions: items });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/initiative/intentions', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = initiativeStore.seed({
                title: body.title,
                why: body.why,
                steps: body.steps,
                source: 'manual',
                createdBy: String((req.session && req.session.username) || '')
            });
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            res.json({ success: true, duplicated: result.duplicated === true, intention: result.intention });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/initiative/intentions/update', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = initiativeStore.update(body.id, { status: body.status, note: body.note });
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            res.json({ success: true, intention: result.intention });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/initiative/toggle', requireHost, (req, res) => {
        try {
            const body = req.body || {};
            const enabled = initiativeStore.toggle(body.enabled === true);
            res.json({ success: true, enabled });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.get('/api/initiative/approvals', requireLogin, (req, res) => {
        try {
            if (typeof initiativeStore.expireStale === 'function') {
                const sweep = initiativeStore.expireStale();
                const expired = Array.isArray(sweep.expired) ? sweep.expired : [];
                for (const approval of expired) safeNotify(onExpired, approval);
            }
            const raw = req.query && req.query.limit;
            const items = initiativeStore.listApprovals(raw === undefined ? 50 : raw);
            res.json({ success: true, count: items.length, approvals: items });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/initiative/approvals/approve', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = initiativeStore.approve(body.id, body.reason);
            if (!result.ok) {
                if (result.expired && result.approval) safeNotify(onExpired, result.approval);
                res.status(400).json({
                    success: false,
                    message: result.error,
                    ...(result.expired ? { expired: true } : {})
                });
                return;
            }
            safeNotify(onApproved, result.approval);
            res.json({ success: true, approval: result.approval, intention: result.intention });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/initiative/approvals/reject', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = initiativeStore.reject(body.id, body.reason);
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            safeNotify(onRejected, result.approval, body.reason);
            res.json({ success: true, approval: result.approval, intention: result.intention });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });
}

module.exports = registerInitiativeRoutes;

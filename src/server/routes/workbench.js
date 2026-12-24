'use strict';

// 工作台（P0 最小接口）：桌面上的物件与摊开的面
// - `GET  /api/workbench?roleId=&objectLimit=&surfaceLimit=`：桌面总览（物件 + 面 + 待批数）
// - `POST /api/workbench/objects`：放一件物件到桌上 `{roleId?, kind?, title, source?, ref?, status?, tags?}`
// - `POST /api/workbench/surfaces`：新开一个面 `{roleId?, title, goal?, itemIds?, steps?}`
// - `POST /api/workbench/surfaces/:id/step`：推进/挂物/搁置/恢复/收口 `{roleId?, action, itemId?, label?}`
// - `POST /api/workbench/objects/:id/place`：把成品摆到出口
//   `{roleId?, outlet, sessionId?, text?, tag?, idempotencyKey?, ttlMs?}`；
//   feed 出口走 core/feedOutlet.js（幂等键 + 入审批，审批通过才公开），其余出口直接记摆放
//
// 数据落盘与四关（坏档隔离、写盘回滚、limit 钳制、去重）都在 core/workbench.js 与 core/privateLife.js。

function roleIdOf(req) {
    const body = req.body || {};
    const query = req.query || {};
    if (body.roleId !== undefined && body.roleId !== null && body.roleId !== '') return body.roleId;
    if (query.roleId !== undefined && query.roleId !== null && query.roleId !== '') return query.roleId;
    return 'default';
}

// 摆放失败的统一出口：物件不存在给 404，其余（出口不认识、缺 sessionId、写盘失败）给 400。
function respondPlaceFailure(res, result) {
    const code = result && result.code;
    res.status(code === 'not_found' ? 404 : 400).json({
        success: false,
        ...(code ? { code } : {}),
        message: (result && result.error) || '摆不出去'
    });
}

function registerWorkbenchRoutes(app, { requireLogin, serverError, workbenchStore, initiativeStore, feedOutlet }) {
    if (!workbenchStore) return;

    app.get('/api/workbench', requireLogin, (req, res) => {
        try {
            const query = req.query || {};
            const desktop = workbenchStore.desktop({
                roleId: roleIdOf(req),
                objectLimit: query.objectLimit === undefined ? 60 : query.objectLimit,
                surfaceLimit: query.surfaceLimit === undefined ? 30 : query.surfaceLimit
            });
            const pendingApprovals = initiativeStore && typeof initiativeStore.pendingApprovalCount === 'function'
                ? initiativeStore.pendingApprovalCount()
                : 0;
            res.json({
                success: true,
                roleId: desktop.roleId,
                objects: desktop.objects,
                surfaces: desktop.surfaces,
                counts: {
                    objects: desktop.objects.length,
                    surfaces: desktop.surfaces.length,
                    pendingApprovals
                },
                warnings: workbenchStore.loadWarnings.slice()
            });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/workbench/objects', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = workbenchStore.addObject({
                roleId: roleIdOf(req),
                kind: body.kind,
                title: body.title,
                source: body.source,
                ref: body.ref,
                status: body.status,
                tags: body.tags
            });
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            res.json({ success: true, duplicated: result.duplicated === true, object: result.object });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/workbench/surfaces', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = workbenchStore.addSurface({
                roleId: roleIdOf(req),
                title: body.title,
                goal: body.goal,
                itemIds: body.itemIds,
                steps: body.steps
            });
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            res.json({ success: true, duplicated: result.duplicated === true, surface: result.surface });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/workbench/surfaces/:id/step', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = workbenchStore.stepSurface({
                roleId: roleIdOf(req),
                id: req.params.id,
                action: body.action,
                itemId: body.itemId,
                label: body.label
            });
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error });
                return;
            }
            res.json({ success: true, duplicated: result.duplicated === true, surface: result.surface });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/workbench/objects/:id/place', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const roleId = roleIdOf(req);
            const outletName = String(body.outlet == null ? '' : body.outlet).trim().toLowerCase();
            if (outletName === 'feed' && feedOutlet && typeof feedOutlet.placeOnFeed === 'function') {
                const placed = feedOutlet.placeOnFeed({
                    roleId,
                    objectId: req.params.id,
                    sessionId: body.sessionId,
                    scope: body.scope,
                    text: body.text,
                    tag: body.tag,
                    idempotencyKey: body.idempotencyKey,
                    ttlMs: body.ttlMs
                });
                if (!placed.ok) {
                    respondPlaceFailure(res, placed);
                    return;
                }
                res.json({
                    success: true,
                    object: placed.object,
                    outlet: placed.outlet,
                    payload: placed.payload,
                    needsApproval: placed.needsApproval === true,
                    duplicated: placed.duplicated === true,
                    idempotencyKey: placed.idempotencyKey,
                    approval: placed.approval || null,
                    ...(placed.published !== undefined ? { published: placed.published === true } : {}),
                    ...(placed.post ? { post: placed.post } : {})
                });
                return;
            }

            const result = workbenchStore.placeObject({
                roleId,
                id: req.params.id,
                outlet: body.outlet,
                idempotencyKey: body.idempotencyKey,
                text: body.text,
                tag: body.tag
            });
            if (!result.ok) {
                respondPlaceFailure(res, result);
                return;
            }
            let approval = null;
            let approvalError = '';
            if (result.needsApproval && initiativeStore && typeof initiativeStore.requestApproval === 'function') {
                const queued = initiativeStore.requestApproval({
                    tool: 'place_object',
                    args: { roleId: String(roleId || 'default'), objectId: result.object.id, outlet: result.outlet.name },
                    note: `把物件摆到出口：${result.outlet.name}`
                });
                if (queued.ok) approval = queued.approval;
                else approvalError = queued.error || '入审批队列失败';
            }
            res.json({
                success: true,
                object: result.object,
                outlet: result.outlet,
                payload: result.payload,
                needsApproval: result.needsApproval,
                approval,
                ...(approvalError ? { approvalError } : {})
            });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });
}

module.exports = registerWorkbenchRoutes;

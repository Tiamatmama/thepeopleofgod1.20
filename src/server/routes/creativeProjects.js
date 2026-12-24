'use strict';

// 🎨 创作项目的 HTTP 接口（页面上看历史、对比、恢复）。
// 母本一律走 core/creativeProjects（与工具调用同一条路径），这里只做身份提取与参数透传。
// 归属：owner 取请求里的 userId（与工具侧 activeContext.userId 同源），缺省回落到登录名；
// persona 取 scope（角色态 / ai 态）。两者都交给 core 再校验一次，路由不做信任假设。

function ownerOf(req) {
    const body = req.body || {};
    const raw = req.query.userId || body.userId || (req.user && req.user.username) || '';
    return String(raw).trim();
}

function personaOf(req) {
    const raw = String(req.query.scope || (req.body && req.body.scope) || '').trim();
    return raw === 'ai' ? 'ai' : 'role';
}

function registerCreativeProjectRoutes(app, ctx) {
    const { requireLogin, serverError, creativeProjects } = ctx;

    const identity = (req) => ({ ownerId: ownerOf(req), personaId: personaOf(req) });

    // 列表：?title= 关键词，?limit= 条数（默认 10，最大 50，0 合法）
    app.get('/api/projects', requireLogin, (req, res) => {
        try {
            const result = creativeProjects.find(Object.assign(identity(req), {
                title: req.query.title,
                limit: req.query.limit
            }));
            if (!result.ok) return res.status(400).json({ success: false, error: result.error, code: result.code });
            res.json({
                success: true,
                count: result.count,
                projects: result.projects,
                warnings: result.warnings
            });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 单个项目：?view=summary|history|geometry，?revision= 指定版本，?cursor= 分页
    app.get('/api/projects/:projectId', requireLogin, (req, res) => {
        try {
            const result = creativeProjects.open(Object.assign(identity(req), {
                projectId: req.params.projectId,
                revision: req.query.revision,
                view: req.query.view,
                cursor: req.query.cursor,
                limit: req.query.limit
            }));
            if (!result.ok) {
                const status = result.code === 'not_found' ? 404 : 400;
                return res.status(status).json({ success: false, error: result.error, code: result.code });
            }
            res.json({ success: true, project: result });
        } catch (error) {
            serverError(res, error);
        }
    });

    // 恢复：把旧版复制成新的当前版（历史不删）
    app.post('/api/projects/:projectId/restore', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = creativeProjects.restore(Object.assign(identity(req), {
                projectId: req.params.projectId,
                sourceRevision: body.sourceRevision,
                expectedRevision: body.expectedRevision,
                requestId: body.requestId
            }));
            if (!result.ok) {
                const status = result.code === 'conflict' ? 409 : (result.code === 'not_found' ? 404 : 400);
                return res.status(status).json({ success: false, error: result.error, code: result.code });
            }
            res.json({ success: true, result });
        } catch (error) {
            serverError(res, error);
        }
    });
}

module.exports = registerCreativeProjectRoutes;

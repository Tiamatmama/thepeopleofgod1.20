'use strict';

// 🛠️ 工具锻造接口：她自己用代码造工具，写完自注册，不用改 src 也不用重启。
// - `GET  /api/toolforge?limit=`：列已生效的锻造工具（含加载警告）
// - `POST /api/toolforge/save`：`{ code }` 校验并落盘生效；同名覆盖（她迭代自己的工具）
// - `POST /api/toolforge/:name/run`：`{ args }` 试跑一次，返回结果与 console 输出
// - `POST /api/toolforge/:name/delete`：删掉这个工具（连源码文件一起）
// - `GET  /api/toolforge/:name/versions`：看历史版本（覆盖保存前自动归档，最多 5 版）
// - `POST /api/toolforge/:name/restore`：`{ version }` 回滚到某一版（当前版照样先归档）
//
// 校验、隔离、原子写、坏件跳过都在 core/toolForge.js，这里只做入参与回包。

function respondFailure(res, result) {
    res.status(400).json({ success: false, message: (result && result.reason) || '操作失败' });
}

function registerToolForgeRoutes(app, { requireLogin, serverError, toolForge }) {
    if (!toolForge) return;

    app.get('/api/toolforge', requireLogin, (req, res) => {
        try {
            const query = req.query || {};
            const listed = toolForge.list(query.limit);
            res.json({ success: true, tools: listed.tools, warnings: listed.warnings });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/toolforge/save', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            if (typeof body.code !== 'string' || !body.code.trim()) {
                res.status(400).json({ success: false, message: '缺少 code' });
                return;
            }
            const result = toolForge.save(body.code);
            if (!result.ok) {
                respondFailure(res, result);
                return;
            }
            res.json({
                success: true,
                created: result.created === true,
                replaced: result.replaced === true,
                tool: {
                    name: result.tool.name,
                    description: result.tool.description,
                    parameters: result.tool.parameters,
                    fileName: result.tool.fileName,
                    size: result.tool.size
                }
            });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/toolforge/:name/run', requireLogin, async (req, res) => {
        try {
            const body = req.body || {};
            const result = await toolForge.run(req.params.name, body.args || {});
            if (!result.ok) {
                res.status(400).json({ success: false, message: result.error, logs: result.logs || [] });
                return;
            }
            res.json({ success: true, name: result.name, value: result.value, logs: result.logs || [] });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/toolforge/:name/delete', requireLogin, (req, res) => {
        try {
            const result = toolForge.remove(req.params.name);
            if (!result.ok) {
                respondFailure(res, result);
                return;
            }
            res.json({ success: true, name: result.name });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.get('/api/toolforge/:name/versions', requireLogin, (req, res) => {
        try {
            const result = toolForge.versionsOf(req.params.name);
            if (!result.ok) {
                respondFailure(res, result);
                return;
            }
            res.json({ success: true, name: result.name, versions: result.versions });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });

    app.post('/api/toolforge/:name/restore', requireLogin, (req, res) => {
        try {
            const body = req.body || {};
            const result = toolForge.restore(req.params.name, body.version);
            if (!result.ok) {
                respondFailure(res, result);
                return;
            }
            res.json({
                success: true,
                name: result.tool.name,
                restoredFrom: result.restoredFrom || '',
                archived: result.archived || ''
            });
        } catch (error) {
            serverError(res, error, 'status');
        }
    });
}

module.exports = registerToolForgeRoutes;

'use strict';

// 硬件建模的文字通道：页面上一句话 → 参数 spec → 构建回执。
// 仅限本机（requireHost），与 hardware.html 的定位一致：独立进程、不接角色 / QQ / 沙箱。

const { designFromText } = require('../../core/hardwareDesign');

function registerHardwareRoutes(app, ctx) {
    const { requireHost } = ctx;

    app.post('/api/hardware/design', requireHost, async (req, res) => {
        const prompt = String((req.body && req.body.prompt) || '').trim();
        if (!prompt) {
            res.status(400).json({ success: false, message: '先说一句你想做什么' });
            return;
        }
        try {
            const result = await designFromText(prompt, { type: req.body && req.body.type });
            res.json(Object.assign({ success: true }, result));
        } catch (error) {
            res.status(502).json({ success: false, message: String(error.message || error).slice(0, 300) });
        }
    });
}

module.exports = registerHardwareRoutes;

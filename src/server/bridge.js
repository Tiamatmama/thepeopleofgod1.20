'use strict';

// 豆包联动：入站信道。
// 豆包（桌面端「定时任务 / 本地电脑」）把生成好的音乐、图片、抓取数据 POST 进来，
// 这里只负责落盘，不解析、不执行、不自动喂给模型；怎么用由上层决定。
// 本机自用，按用户要求不做鉴权与限流；只保留必要的文件名清洗和大小上限，避免写坏目录。

const fs = require('fs');
const path = require('path');
const axios = require('axios');

const INBOX = path.join(__dirname, '../../data/bridge/inbox');
const KINDS = new Set(['music', 'image', 'text', 'data']);
const MAX_BYTES = 30 * 1024 * 1024;

const MANIFEST = {
  version: 1,
  endpoint: 'POST /api/bridge/artifacts',
  kinds: ['music', 'image', 'text', 'data'],
  maxBytes: MAX_BYTES,
  fields: {
    kind: 'music / image / text / data',
    name: '文件名，带扩展名，例如 bgm.mp3',
    contentBase64: '二进制内容的 base64（music / image 用）',
    url: '可公开访问的 http/https 地址，服务端代为下载',
    content: '纯文本内容（text / data 用）',
    meta: '任意附加信息，原样写入同名 .json'
  },
  example: {
    kind: 'music',
    name: 'bgm_01.mp3',
    contentBase64: '<base64>',
    meta: { prompt: '轻快的钢琴曲', duration: 30 }
  }
};

// 文件名只保留安全字符，去掉路径分隔符和控制字符
function safeName(raw, fallback) {
  const base = path.basename(String(raw || '')).replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_').trim();
  return base.slice(0, 80) || fallback;
}

function dayDir(at = new Date()) {
  const day = at.toISOString().slice(0, 10);
  return path.join(INBOX, day);
}

function decodeBase64(raw) {
  const text = String(raw || '').replace(/^data:[^;]+;base64,/, '');
  return Buffer.from(text, 'base64');
}

async function fetchUrl(url) {
  const res = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 60000,
    maxContentLength: MAX_BYTES,
    maxBodyLength: MAX_BYTES
  });
  return Buffer.from(res.data);
}

async function storeArtifact(payload) {
  const kind = String(payload.kind || '').toLowerCase();
  if (!KINDS.has(kind)) throw new Error(`kind 必须是 ${[...KINDS].join(' / ')}`);

  let body;
  if (payload.contentBase64) body = decodeBase64(payload.contentBase64);
  else if (payload.url) body = await fetchUrl(payload.url);
  else if (typeof payload.content === 'string') body = Buffer.from(payload.content, 'utf8');
  else throw new Error('需要 contentBase64、url 或 content 之一');

  if (!body.length) throw new Error('内容为空');
  if (body.length > MAX_BYTES) throw new Error(`超过 ${MAX_BYTES} 字节上限`);

  const dir = path.join(dayDir(), kind);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = Date.now();
  const name = safeName(payload.name, `${kind}_${stamp}`);
  const file = path.join(dir, `${stamp}-${name}`);
  fs.writeFileSync(file, body);
  fs.writeFileSync(`${file}.json`, JSON.stringify({
    kind,
    name,
    bytes: body.length,
    meta: payload.meta || {},
    receivedAt: new Date().toISOString()
  }, null, 2));

  return { ok: true, id: path.basename(file), path: path.relative(path.join(__dirname, '../..'), file), bytes: body.length };
}

function registerBridgeRoutes(app) {
  app.get('/api/bridge/manifest', (req, res) => {
    res.json({ success: true, manifest: MANIFEST });
  });

  app.post('/api/bridge/artifacts', async (req, res) => {
    try {
      res.json(await storeArtifact(req.body || {}));
    } catch (error) {
      res.status(400).json({ ok: false, error: error.message });
    }
  });
}

module.exports = registerBridgeRoutes;
module.exports.storeArtifact = storeArtifact;
module.exports.safeName = safeName;
module.exports.MANIFEST = MANIFEST;

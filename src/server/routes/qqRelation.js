'use strict';

// 🛠️ 关系认定的手动改动通道（仅本机）：平时这份档由她在对话里自己写（工具 update_relation_profile），
// 这里给主人留一个替她写的口子。**只对白名单里的 QQ 号开放**——别人的档仍然只能由她自己认下来。
//
// 为什么按 QQ 号而不是按网页会话：QQ 侧的会话键是「session_qq_<号>_<角色段>」，
// 网页的角色设置页根本列不到它，所以单独开一条按号定位的路。
// 键的拼法必须与 src/server/qq/bridge.js 的 qqSessionIdentity 一致，否则写进去的档她读不到。
const fs = require('fs');
const path = require('path');

const QQ_BRIDGE_SESSION_PREFIX = 'session_qq_';
// 白名单不写进代码：优先用注入（测试），其次 data/qq_manual_uins.json，再其次环境变量 QQ_MANUAL_UINS；
// 一处都没有就把整条通道关掉——私人号不该跟着仓库推出去
const MANUAL_UINS_PATH = path.join(__dirname, '../../../data/qq_manual_uins.json');
const ROLE_KEY_CLEAN = /[\\/:*?"<>|\s]+/g;

function loadManualUins(ctx) {
  if (Array.isArray(ctx.manualUins)) {
    return new Set(ctx.manualUins.map(item => String(item).replace(/\D/g, '')).filter(Boolean));
  }
  const out = new Set();
  const push = (value) => {
    String(value === null || value === undefined ? '' : value)
      .split(/[,;\s]+/)
      .map(item => item.replace(/\D/g, ''))
      .filter(Boolean)
      .forEach(item => out.add(item));
  };
  try {
    if (fs.existsSync(MANUAL_UINS_PATH)) {
      const saved = JSON.parse(fs.readFileSync(MANUAL_UINS_PATH, 'utf8'));
      if (Array.isArray(saved)) push(saved.join(','));
      else if (saved && Array.isArray(saved.uins)) push(saved.uins.join(','));
    }
  } catch (error) {
    console.warn(`[QQ关系] 读白名单失败（${path.basename(MANUAL_UINS_PATH)}）: ${error.message}`);
  }
  push(process.env.QQ_MANUAL_UINS);
  return out;
}

function roleKeyOf(roleName) {
  const raw = String(roleName === null || roleName === undefined ? '' : roleName).trim() || 'default';
  return raw.replace(ROLE_KEY_CLEAN, '_').slice(0, 40) || 'default';
}

// 条目入参：既收数组（[{text, supersedes}]），也收「一行一条、竖线后写被覆盖的设定」的文本
function normalizeTerms(input) {
  const list = Array.isArray(input)
    ? input
    : String(input === null || input === undefined ? '' : input)
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(Boolean);
  return list.map((item) => {
    if (typeof item === 'string') {
      const [text, ...rest] = item.split(/[|｜]/);
      const supersedes = rest.join('|').split(/[、,，;；]/).map(part => part.trim()).filter(Boolean);
      return { text: text.trim(), supersedes };
    }
    const raw = item && typeof item === 'object' ? item : {};
    const supersedes = Array.isArray(raw.supersedes)
      ? raw.supersedes
      : String(raw.supersedes || '').split(/[、,，;；]/);
    return {
      text: String(raw.text === null || raw.text === undefined ? '' : raw.text).trim(),
      supersedes: supersedes.map(part => String(part).trim()).filter(Boolean)
    };
  }).filter(term => term.text);
}

function registerQqRelationRoutes(app, ctx) {
  const { requireHost, serverError, authModule, relationProfile } = ctx;
  // 允许注入状态文件路径：测试用临时档，正式装配用默认那份
  const statePath = ctx.qqBridgeStatePath || path.join(__dirname, '../../../data/qq_bridge_state.json');
  // 白名单在这里定下来（注入 > 本地配置 > 环境变量），空集 = 通道没开
  const manualUins = loadManualUins(ctx);
  // 本机判定沿用服务端那一份（回环 + 本机各网卡）；测试或独立装配时退回只看回环
  const isHostRequest = typeof ctx.isHostRequest === 'function'
    ? ctx.isHostRequest
    : (req) => {
      const ip = String((req.socket && req.socket.remoteAddress) || req.ip || '').replace(/^::ffff:/, '').split('%')[0];
      return ip === '127.0.0.1' || ip === '::1' || ip === '';
    };

  // 只给本机开：读和提交都必须来自跑服务这台机器。局域网里的手机、别的电脑一律不接，
  // 连"只看一眼"也不给——这条通道能替她改动关系认定，不该挂在网络上
  function requireLocalMachine(req, res) {
    if (isHostRequest(req)) return true;
    res.status(403).json({ success: false, message: '这个通道只在本机开：请在跑服务的那台电脑上操作' });
    return false;
  }

  // QQ 侧当前的角色名：与 bridge.js 读的是同一份状态文件，改角色后不用重启就跟着变
  function readRoleName() {
    try {
      const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      return String((state && state.roleName) || '').trim();
    } catch {
      return '';
    }
  }

  // 角色段可配：不传（或传空/纯空白）就沿用桥接当前角色，行为与以前一致；
  // 传了就用它——切过角色以后，旧角色那一段的档也能单独看/改。
  // 只收文本与有限数字，其余类型直接拒，免得把对象拼进路径键
  function normalizeRoleInput(value) {
    if (value === undefined || value === null) return { role: '' };
    if (typeof value === 'number' && Number.isFinite(value)) return { role: String(value) };
    if (typeof value !== 'string') return { error: '角色名只能是文本' };
    return { role: value.trim() };
  }

  // 号 → 会话键 / 用户键；不在白名单或既没指定角色、桥接也没设角色就如实拒掉，不猜
  function resolveIdentity(uinInput, roleInput) {
    const uin = String(uinInput === null || uinInput === undefined ? '' : uinInput).replace(/\D/g, '');
    if (!uin) return { error: '需要 QQ 号（纯数字）' };
    if (!manualUins.size) {
      return { error: '手动通道没开：先把允许的 QQ 号写进 data/qq_manual_uins.json（或环境变量 QQ_MANUAL_UINS）' };
    }
    if (!manualUins.has(uin)) return { error: '这个 QQ 号不在手动改动白名单里' };
    const wanted = normalizeRoleInput(roleInput);
    if (wanted.error) return { error: wanted.error };
    const roleName = wanted.role || readRoleName();
    if (!roleName) return { error: '没指定角色，QQ 桥接也还没设角色名（data/qq_bridge_state.json）' };
    // 角色段要拼进文件名：一律走同一套清洗，用户输入不直接当路径
    const roleKey = roleKeyOf(roleName);
    return {
      uin,
      roleName,
      roleKey,
      roleFrom: wanted.role ? 'explicit' : 'bridge',
      sessionId: `${QQ_BRIDGE_SESSION_PREFIX}${uin}_${roleKey}`,
      userId: `qq_${uin}_${roleKey}`
    };
  }

  function requireLoginHost(req, res) {
    const session = authModule.validateSession(req.headers['x-session-id'] || req.query.sessionId);
    if (!session) {
      res.status(401).json({ success: false, message: '请先登录' });
      return null;
    }
    if (!relationProfile) {
      res.status(503).json({ success: false, message: '关系档模块未装配' });
      return null;
    }
    return session;
  }

  // 读：界面上先看一眼她现在认成了什么样（没有档就是陌生人）
  app.get('/api/qq/relation-profile', requireHost, (req, res) => {
    try {
      if (!requireLocalMachine(req, res)) return;
      if (!requireLoginHost(req, res)) return;
      const identity = resolveIdentity(req.query.uin || req.query.qq, req.query.role);
      if (identity.error) {
        return res.status(400).json({ success: false, message: identity.error });
      }
      res.json({
        success: true,
        uin: identity.uin,
        roleName: identity.roleName,
        roleKey: identity.roleKey,
        roleFrom: identity.roleFrom,
        profile: relationProfile.summary(identity.sessionId, identity.userId)
      });
    } catch (error) {
      serverError(res, error);
    }
  });

  // 写：只并、不整体覆盖；传了 clear 就整份抹掉退回原设定
  app.post('/api/qq/relation-profile', requireHost, (req, res) => {
    try {
      // 提交这一路尤其要挡：别让内网里的人替她改掉关系认定
      if (!requireLocalMachine(req, res)) return;
      if (!requireLoginHost(req, res)) return;
      const body = req.body || {};
      const identity = resolveIdentity(body.uin || body.qq, body.role);
      if (identity.error) {
        return res.status(400).json({ success: false, message: identity.error });
      }

      if (body.clear === true) {
        const cleared = relationProfile.clear(identity.sessionId, identity.userId);
        if (!cleared.success) {
          return res.status(500).json({ success: false, message: cleared.reason || '清档失败' });
        }
        return res.json({ success: true, cleared: true, existed: cleared.existed === true, profile: null });
      }

      const patch = { source: 'owner' };
      if (typeof body.relation === 'string') patch.relation = body.relation;
      if (typeof body.address === 'string') patch.address = body.address;
      const terms = normalizeTerms(body.terms);
      if (terms.length) patch.terms = terms;
      if (!Object.prototype.hasOwnProperty.call(patch, 'relation')
        && !Object.prototype.hasOwnProperty.call(patch, 'address')
        && !terms.length) {
        return res.status(400).json({ success: false, message: '这次没写任何内容：关系 / 称呼 / 条目至少给一项' });
      }

      const saved = relationProfile.upsert(identity.sessionId, identity.userId, patch);
      if (!saved.success) {
        return res.status(500).json({ success: false, message: saved.reason || '没写进去' });
      }
      res.json({
        success: true,
        cleared: saved.cleared === true,
        roleName: identity.roleName,
        roleKey: identity.roleKey,
        profile: saved.profile
          ? relationProfile.summary(identity.sessionId, identity.userId)
          : null
      });
    } catch (error) {
      serverError(res, error);
    }
  });
}

module.exports = registerQqRelationRoutes;
module.exports.normalizeTerms = normalizeTerms;
module.exports.roleKeyOf = roleKeyOf;

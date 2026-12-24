'use strict';

// 🏷️ 出口适配器（P1）：同一件成品不重新生成内容，只换一种摆法。
// 系统内朋友圈是第一个接上的不可逆出口：
//   placeOnFeed → 记录摆放（pending_approval）→ 入审批队列（带过期）
//   onApproved  → 审批通过后才真正发帖（未审批公开 0 次）
//   onRejected / onExpired → 只标记摆放状态，永不公开
// 幂等键防重复发帖：默认 feed:<roleId>:<objectId>，也可显式指定。

const { normalizeRoleKey, clampText, buildOutletPayload, OUTLETS } = require('./workbench');

const MAX_KEY = 128;
// 与 core/privateLife 保持一致：允许中文等 Unicode 字母（QQ 会话 id 带角色名），
// 仍拒绝 . / \ : 空格等能拼路径或穿越目录的字符
const SESSION_ID_RE = /^[\p{L}\p{N}_\-（）()]{1,80}$/u;

function safeSessionKey(raw) {
  const id = String(raw == null ? '' : raw);
  return SESSION_ID_RE.test(id) ? id : '';
}

function normalizeIdempotencyKey(value, fallback = '') {
  const text = String(value == null ? '' : value).trim().slice(0, MAX_KEY);
  return text || fallback;
}

function defaultIdempotencyKey(roleId, objectId) {
  return `feed:${normalizeRoleKey(roleId)}:${clampText(objectId, 80)}`;
}

// 人设分区：role / ai 两档各发各的，未知值一律按 role 处理（存量审批记录没有 scope 字段）
function normalizeScope(raw) {
  return String(raw == null ? '' : raw).trim().toLowerCase() === 'ai' ? 'ai' : 'role';
}

class FeedOutlet {
  constructor({ privateLife = null, workbenchStore = null, initiativeStore = null } = {}) {
    this.privateLife = privateLife;
    this.workbenchStore = workbenchStore;
    this.initiativeStore = initiativeStore;
  }

  findPendingApproval(sessionId, idempotencyKey, scope = 'role') {
    if (!this.initiativeStore || typeof this.initiativeStore.listApprovals !== 'function') return null;
    const zone = normalizeScope(scope);
    const list = this.initiativeStore.listApprovals(50) || [];
    return list.find((approval) => approval
      && approval.status === 'pending'
      && approval.tool === 'place_object'
      && !approval.intentionId
      && approval.args
      && approval.args.outlet === 'feed'
      && approval.args.sessionId === sessionId
      && normalizeScope(approval.args.scope) === zone
      && approval.args.idempotencyKey === idempotencyKey) || null;
  }

  // 待批的纯文本动态（如她把私下写的东西发到 AI 朋友圈）：同一会话 + 同档 + 同幂等键只留一条
  findPendingPost(sessionId, idempotencyKey, scope = 'role') {
    if (!this.initiativeStore || typeof this.initiativeStore.listApprovals !== 'function') return null;
    const zone = normalizeScope(scope);
    const list = this.initiativeStore.listApprovals(50) || [];
    return list.find((approval) => approval
      && approval.status === 'pending'
      && approval.tool === 'post_feed'
      && approval.args
      && approval.args.sessionId === sessionId
      && normalizeScope(approval.args.scope) === zone
      && approval.args.idempotencyKey === idempotencyKey) || null;
  }

  // 没有工作台物件、只有一段文本的入口（P2：她真实的数字活动 → AI 朋友圈）。
  // 规则与摆放一致：未审批公开 0 次，重复提交幂等返回同一条审批 / 同一篇帖。
  proposePost({ roleId = 'default', sessionId, scope = 'ai', text = '', tag = '', idempotencyKey = '' } = {}) {
    if (!this.privateLife || !this.initiativeStore) {
      return { ok: false, code: 'unavailable', error: '朋友圈入口未接线' };
    }
    const session = safeSessionKey(sessionId);
    if (!session) return { ok: false, code: 'bad_request', error: '朋友圈入口需要一个合法的 sessionId' };
    const zone = normalizeScope(scope);
    const clean = clampText(text, 280).replace(/\s+/g, ' ').trim();
    if (!clean) return { ok: false, code: 'bad_request', error: '动态正文不能为空' };
    const key = normalizeRoleKey(roleId);
    const finalKey = normalizeIdempotencyKey(idempotencyKey, defaultIdempotencyKey(`note:${key}`, clean.slice(0, 40)));

    const published = this.privateLife.findPublishedByIdempotencyKey(session, finalKey, zone);
    if (published) {
      return { ok: true, duplicated: true, published: true, needsApproval: false, post: published, idempotencyKey: finalKey };
    }
    const pending = this.findPendingPost(session, finalKey, zone);
    if (pending) {
      return { ok: true, duplicated: true, needsApproval: true, approval: { ...pending }, idempotencyKey: finalKey };
    }

    const args = {
      roleId: key,
      sessionId: session,
      scope: zone,
      idempotencyKey: finalKey,
      text: clean,
      tag: clampText(tag, 6) || '私下'
    };
    const queued = this.initiativeStore.requestApproval({
      tool: 'post_feed',
      args,
      note: `把私下写的东西发到朋友圈：${clean.slice(0, 40)}`
    });
    if (!queued.ok) return { ok: false, code: 'unavailable', error: queued.error || '入审批队列失败' };
    return {
      ok: true,
      duplicated: queued.duplicated === true,
      needsApproval: true,
      approval: queued.approval,
      idempotencyKey: finalKey
    };
  }

  markFailure(roleId, objectId, reason) {    if (!this.workbenchStore || typeof this.workbenchStore.markPlacement !== 'function') return;
    try {
      this.workbenchStore.markPlacement({
        roleId,
        id: objectId,
        outlet: 'feed',
        status: 'approval_failed',
        reason: clampText(reason, 120)
      });
    } catch (error) {
      console.warn('[展台] 标记摆放失败状态出错:', error.message);
    }
  }

  // 把物件摆到系统内朋友圈：先入审批，未通过前不公开；重复摆放返回同一条审批/同一篇帖子。
  placeOnFeed({ roleId = 'default', objectId, sessionId, scope = 'role', text = '', tag = '', idempotencyKey = '', ttlMs } = {}) {
    if (!this.privateLife || !this.workbenchStore) {
      return { ok: false, code: 'unavailable', error: '朋友圈出口未接线' };
    }
    const key = normalizeRoleKey(roleId);
    const session = safeSessionKey(sessionId);
    if (!session) {
      return { ok: false, code: 'bad_request', error: '朋友圈出口需要一个合法的 sessionId' };
    }
    const zone = normalizeScope(scope);
    const object = this.workbenchStore.getObject(key, objectId);
    if (!object) return { ok: false, code: 'not_found', error: '找不到这个物件' };

    const attrs = OUTLETS.feed;
    const outlet = { name: 'feed', ...attrs };
    const finalKey = normalizeIdempotencyKey(idempotencyKey, defaultIdempotencyKey(key, object.id));
    const payload = buildOutletPayload(object, 'feed', { text, tag });

    // 已经公开发过：幂等返回既有帖，不再入审批、不再重复发
    const published = this.privateLife.findPublishedByIdempotencyKey(session, finalKey, zone);
    if (published) {
      if (typeof this.workbenchStore.markPlacement === 'function') {
        this.workbenchStore.placeObject({
          roleId: key,
          id: object.id,
          outlet: 'feed',
          idempotencyKey: finalKey,
          status: 'published'
        });
        this.workbenchStore.markPlacement({
          roleId: key,
          id: object.id,
          outlet: 'feed',
          status: 'published',
          postId: published.id
        });
      }
      const latest = this.workbenchStore.getObject(key, object.id) || object;
      return {
        ok: true,
        duplicated: true,
        published: true,
        needsApproval: false,
        object: latest,
        outlet,
        payload,
        post: published,
        idempotencyKey: finalKey
      };
    }

    // 已经在待批中：返回同一条审批，不重复入队
    const pending = this.findPendingApproval(session, finalKey, zone);
    const placed = this.workbenchStore.placeObject({
      roleId: key,
      id: object.id,
      outlet: 'feed',
      idempotencyKey: finalKey,
      status: 'pending_approval',
      approvalId: pending ? pending.id : ''
    });
    if (!placed.ok) return { ok: false, code: placed.code || 'bad_request', error: placed.error };
    if (pending) {
      return {
        ok: true,
        duplicated: true,
        needsApproval: true,
        object: placed.object,
        outlet,
        payload,
        approval: { ...pending },
        idempotencyKey: finalKey
      };
    }
    if (!this.initiativeStore || typeof this.initiativeStore.requestApproval !== 'function') {
      this.markFailure(key, object.id, '审批队列不可用');
      return { ok: false, code: 'unavailable', error: '审批队列不可用' };
    }

    const args = {
      roleId: key,
      objectId: object.id,
      outlet: 'feed',
      sessionId: session,
      scope: zone,
      idempotencyKey: finalKey,
      text: payload.text,
      tag: payload.tag
    };
    const request = { tool: 'place_object', args, note: `把物件摆到朋友圈：${payload.text.slice(0, 40)}` };
    if (ttlMs !== undefined) request.ttlMs = ttlMs;
    const queued = this.initiativeStore.requestApproval(request);
    if (!queued.ok) {
      this.markFailure(key, object.id, queued.error || '入审批队列失败');
      return { ok: false, code: 'unavailable', error: queued.error || '入审批队列失败' };
    }
    if (queued.duplicated) {
      return {
        ok: true,
        duplicated: true,
        needsApproval: true,
        object: placed.object,
        outlet,
        payload,
        approval: queued.approval,
        idempotencyKey: finalKey
      };
    }
    const marked = this.workbenchStore.markPlacement({
      roleId: key,
      id: object.id,
      outlet: 'feed',
      status: 'pending_approval',
      approvalId: queued.approval.id
    });
    return {
      ok: true,
      needsApproval: true,
      object: marked.ok ? marked.object : placed.object,
      outlet,
      payload,
      approval: queued.approval,
      idempotencyKey: finalKey
    };
  }

  // 审批通过：此刻才把帖子公开发布（未审批公开 0 次），并标记摆放已发布。
  onApproved(approval) {
    // P2：纯文本动态（她私下写的东西）走同一条审批链，批了才进 AI 朋友圈
    if (approval && approval.tool === 'post_feed') {
      const noteArgs = approval.args && typeof approval.args === 'object' ? approval.args : {};
      const noteSession = safeSessionKey(noteArgs.sessionId);
      if (!noteSession || !this.privateLife) return { ok: false, error: '审批记录缺少合法的 sessionId' };
      const noteScope = normalizeScope(noteArgs.scope);
      const noteRole = normalizeRoleKey(noteArgs.roleId);
      const noteKey = normalizeIdempotencyKey(
        noteArgs.idempotencyKey,
        defaultIdempotencyKey(`note:${noteRole}`, String(noteArgs.text || '').slice(0, 40))
      );
      const posted = this.privateLife.publishPost(noteSession, {
        text: noteArgs.text,
        tag: noteArgs.tag,
        scope: noteScope,
        idempotencyKey: noteKey,
        roleId: noteRole,
        approvalId: approval.id,
        source: 'self_direction'
      });
      if (!posted.ok) console.warn('[展台] 审批通过后发帖失败:', posted.error || '未知错误');
      return posted;
    }
    if (!approval || approval.tool !== 'place_object') return { ok: false, skipped: true };
    const args = approval.args && typeof approval.args === 'object' ? approval.args : {};
    if (args.outlet !== 'feed') return { ok: false, skipped: true };
    const session = safeSessionKey(args.sessionId);
    if (!session || !this.privateLife) return { ok: false, error: '审批记录缺少合法的 sessionId' };
    const roleId = normalizeRoleKey(args.roleId);
    const zone = normalizeScope(args.scope);
    const key = normalizeIdempotencyKey(args.idempotencyKey, defaultIdempotencyKey(roleId, args.objectId));
    const published = this.privateLife.publishPost(session, {
      text: args.text,
      tag: args.tag,
      scope: zone,
      idempotencyKey: key,
      objectId: args.objectId,
      roleId,
      approvalId: approval.id,
      source: 'workbench'
    });
    if (!published.ok) {
      console.warn('[展台] 审批通过后发帖失败:', published.error || '未知错误');
      return published;
    }
    if (this.workbenchStore && typeof this.workbenchStore.markPlacement === 'function') {
      try {
        this.workbenchStore.markPlacement({
          roleId,
          id: args.objectId,
          outlet: 'feed',
          status: 'published',
          postId: published.post.id,
          approvalId: approval.id
        });
      } catch (error) {
        console.warn('[展台] 更新摆放状态失败:', error.message);
      }
    }
    return { ok: true, duplicated: published.duplicated === true, post: published.post };
  }

  onRejected(approval, reason = '') {
    if (!approval || approval.tool !== 'place_object') return { ok: false, skipped: true };
    const args = approval.args && typeof approval.args === 'object' ? approval.args : {};
    if (args.outlet !== 'feed') return { ok: false, skipped: true };
    if (!this.workbenchStore || typeof this.workbenchStore.markPlacement !== 'function') return { ok: true };
    return this.workbenchStore.markPlacement({
      roleId: normalizeRoleKey(args.roleId),
      id: args.objectId,
      outlet: 'feed',
      status: 'rejected',
      approvalId: approval.id,
      reason: reason || approval.reason || ''
    });
  }

  onExpired(approval) {
    if (!approval || approval.tool !== 'place_object') return { ok: false, skipped: true };
    const args = approval.args && typeof approval.args === 'object' ? approval.args : {};
    if (args.outlet !== 'feed') return { ok: false, skipped: true };
    if (!this.workbenchStore || typeof this.workbenchStore.markPlacement !== 'function') return { ok: true };
    return this.workbenchStore.markPlacement({
      roleId: normalizeRoleKey(args.roleId),
      id: args.objectId,
      outlet: 'feed',
      status: 'expired',
      approvalId: approval.id,
      reason: '已过期'
    });
  }

  // 扫一遍过期审批并同步摆放状态（路由查询审批时也会走这条）。
  // 另外做一次对账：审批可能在别处被懒过期/已驳回/已批准，摆放不能一直停在 pending_approval。
  sweepExpired(now) {
    if (!this.initiativeStore || typeof this.initiativeStore.expireStale !== 'function') {
      return { ok: true, expired: [] };
    }
    const result = this.initiativeStore.expireStale(now);
    const expired = Array.isArray(result.expired) ? result.expired : [];
    const notified = new Set();
    for (const approval of expired) {
      notified.add(approval.id);
      this.onExpired(approval);
    }
    let reconciled = 0;
    if (this.workbenchStore && typeof this.workbenchStore.allObjects === 'function'
      && typeof this.initiativeStore.getApproval === 'function') {
      for (const entry of this.workbenchStore.allObjects()) {
        const placements = entry.object && Array.isArray(entry.object.placements) ? entry.object.placements : [];
        for (const placement of placements) {
          if (placement.outlet !== 'feed' || placement.status !== 'pending_approval' || !placement.approvalId) continue;
          if (notified.has(placement.approvalId)) continue;
          const approval = this.initiativeStore.getApproval(placement.approvalId);
          if (!approval) continue;
          if (approval.status === 'expired') this.onExpired(approval);
          else if (approval.status === 'rejected') this.onRejected(approval, approval.reason || '');
          else if (approval.status === 'approved') this.onApproved(approval);
          else continue;
          notified.add(placement.approvalId);
          reconciled++;
        }
      }
    }
    return { ...result, expired, reconciled };
  }
}

module.exports = {
  FeedOutlet,
  safeSessionKey,
  normalizeIdempotencyKey,
  defaultIdempotencyKey
};

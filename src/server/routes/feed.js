// 她的动态（朋友圈）路由。
// 内容来自 privateLife 的生活档案：每天 22 点生成「今天」时顺带产出的动态，
// 以及工作台成品摆到「朋友圈」出口后、经审批公开发布的动态（未审批不会出现在这里）。
// 这里只做：读流（带当前摆法）、改摆法（时间线/置顶，即时生效）、点赞、评论（评论会让角色回一句）。
// 刻意不写主会话历史——朋友圈不是私聊，写进去会污染对话上下文。
module.exports = function registerFeedRoutes(app, ctx) {
  const { requireLogin, serverError, privateLife, sessionManager, outputModule, authModule, feedOutlet, selfDirection } = ctx;

  // 人设分区：role = 角色扮演态，ai = AI 态。两档档案互相隔离，未知值按 role 处理
  function scopeOf(req) {
    const body = req.body || {};
    const query = req.query || {};
    const raw = body.scope !== undefined && body.scope !== null && body.scope !== ''
      ? body.scope
      : query.scope;
    return String(raw == null ? '' : raw).trim().toLowerCase() === 'ai' ? 'ai' : 'role';
  }

  // 这个登录账号能不能读这条会话的档案：admin 全通，其余只认 owner
  function canRead(sessionId, user) {
    if (!user) return false;
    if (user.role === 'admin') return true;
    if (authModule && typeof authModule.isOwner === 'function') {
      return authModule.isOwner(user.username, sessionId);
    }
    const session = sessionManager && typeof sessionManager.getSession === 'function'
      ? sessionManager.getSession(sessionId)
      : null;
    const creator = session && session.creatorId;
    return !!creator && (creator === user.userId || creator === user.username);
  }

  // 会话必须真实存在且属于当前账号，避免拿任意 id 探别人的档案
  function resolveSession(req, res) {
    const sessionId = String(req.params.sessionId || '');
    if (!sessionManager || typeof sessionManager.validateSession !== 'function') return null;
    if (!sessionManager.validateSession(sessionId)) {
      res.status(404).json({ success: false, message: '会话不存在' });
      return null;
    }
    if (!canRead(sessionId, req.user)) {
      res.status(403).json({ success: false, message: '无权访问这个角色的动态' });
      return null;
    }
    return sessionId;
  }

  // 取最近的对话，供首次补写时参考；取不到就给空数组，不让它挡住请求
  function recentHistory(sessionId) {
    try {
      const session = sessionManager.getSession(sessionId);
      const userId = session && (session.creatorId || Object.keys(session.users || {})[0]);
      if (!userId) return [];
      return sessionManager.getConversationHistory(sessionId, userId, 12) || [];
    } catch {
      return [];
    }
  }

  app.get('/api/feed/:sessionId', requireLogin, async (req, res) => {
    try {
      const sessionId = resolveSession(req, res);
      if (!sessionId) return;
      const scope = scopeOf(req);

      // 一条动态都没有时补写一次，否则白天打开永远是空页
      if (privateLife.listPosts(sessionId, scope).length === 0) {
        let characterPrompt = '';
        try {
          characterPrompt = sessionManager.buildCharacterPrompt(sessionId) || '';
        } catch {
          characterPrompt = '';
        }
        await privateLife.ensureFirstFeed({
          sessionId,
          scope,
          characterPrompt,
          history: recentHistory(sessionId),
          // 🕰️ 时间线要知道这条生活属于谁（记忆键与它对齐）
          userId: sessionManager.getSession(sessionId)?.creatorId || ''
        });
      }

      const display = typeof privateLife.getFeedDisplay === 'function'
        ? privateLife.getFeedDisplay(sessionId, scope)
        : { mode: 'timeline', pinned: [] };
      res.json({ success: true, scope, posts: privateLife.listPosts(sessionId, scope), display });
    } catch (error) {
      serverError(res, error);
    }
  });

  // 改摆法：`{mode?: 'timeline'|'pinned', pinned?, pin?, unpin?}`；改完直接返回新排序，即时生效
  app.post('/api/feed/:sessionId/display', requireLogin, (req, res) => {
    try {
      const sessionId = resolveSession(req, res);
      if (!sessionId) return;
      if (!privateLife || typeof privateLife.setFeedDisplay !== 'function') {
        res.status(400).json({ success: false, message: '当前档案不支持改摆法' });
        return;
      }
      const scope = scopeOf(req);
      const body = req.body || {};
      const result = privateLife.setFeedDisplay(sessionId, {
        mode: body.mode,
        pinned: body.pinned,
        pin: body.pin,
        unpin: body.unpin
      }, scope);
      if (!result.ok) {
        res.status(400).json({ success: false, message: result.error });
        return;
      }
      res.json({
        success: true,
        scope,
        display: result.display,
        posts: privateLife.listPosts(sessionId, scope)
      });
    } catch (error) {
      serverError(res, error);
    }
  });

  app.post('/api/feed/:sessionId/:postId/like', requireLogin, (req, res) => {
    try {
      const sessionId = resolveSession(req, res);
      if (!sessionId) return;
      const result = privateLife.toggleLike(sessionId, String(req.params.postId || ''), scopeOf(req));
      if (!result) {
        res.status(404).json({ success: false, message: '动态不存在' });
        return;
      }
      res.json({ success: true, ...result });
    } catch (error) {
      serverError(res, error);
    }
  });

  app.post('/api/feed/:sessionId/:postId/comment', requireLogin, async (req, res) => {
    try {
      const sessionId = resolveSession(req, res);
      if (!sessionId) return;
      const scope = scopeOf(req);

      const postId = String(req.params.postId || '');
      const text = String((req.body || {}).text || '').trim();
      if (!text) {
        res.status(400).json({ success: false, message: '评论不能为空' });
        return;
      }

      const hit = privateLife.findPost(sessionId, postId, scope);
      if (!hit) {
        res.status(404).json({ success: false, message: '动态不存在' });
        return;
      }

      const mine = privateLife.addComment(sessionId, postId, 'user', text, scope);

      // 她回一句。失败不影响评论本身已经落下
      let reply = null;
      try {
        let characterPrompt = '';
        try {
          characterPrompt = sessionManager.buildCharacterPrompt(sessionId) || '';
        } catch {
          characterPrompt = '';
        }
        const system = `${String(characterPrompt).slice(0, 1500)}

【你前几天发过的一条动态】${hit.post.text}
【他看到后评论】${text}

请以第一人称回他一句，1-2 句，口语，别解释你为什么这么发，别用括号加动作描写。只输出这一句话。`;
        const result = await outputModule.callModelOnce(
          [{ role: 'system', content: system }, { role: 'user', content: text }],
          [],
          null,
          { maxTokens: 200, sessionId }
        );
        const raw = result?.choices?.[0]?.message?.content || '';
        const clean = String(raw).replace(/^["'「]|["'」]$/g, '').split('\n')[0].trim().slice(0, 200);
        if (clean) {
          reply = privateLife.addComment(sessionId, postId, 'assistant', clean, scope);
        }
      } catch (error) {
        console.warn('[朋友圈] 评论回复生成失败:', error.message);
      }

      res.json({ success: true, scope, comment: mine, reply });
    } catch (error) {
      serverError(res, error);
    }
  });

  // 🌱 她私下写的东西（selfDirection 草稿）→ AI 朋友圈：先入审批，批准后才公开。
  // 归属不写死：先按这条会话的创建者找草稿，找不到再退回自由探索配置的归属。
  app.post('/api/feed/:sessionId/draft', requireLogin, (req, res) => {
    try {
      const sessionId = resolveSession(req, res);
      if (!sessionId) return;
      if (!feedOutlet || typeof feedOutlet.proposePost !== 'function') {
        res.status(400).json({ success: false, message: '朋友圈入口未接线' });
        return;
      }
      if (!selfDirection || typeof selfDirection.readDraft !== 'function') {
        res.status(400).json({ success: false, message: '自由探索记录未装配' });
        return;
      }
      const body = req.body || {};
      const name = String(body.name == null ? '' : body.name).trim();
      if (!name) {
        res.status(400).json({ success: false, message: '要指定一份草稿' });
        return;
      }
      const session = sessionManager.getSession(sessionId);
      const creatorId = session && session.creatorId ? String(session.creatorId) : '';
      let draft = creatorId ? selfDirection.readDraft({ ownerId: creatorId, name }) : null;
      if (!draft || !draft.ok) draft = selfDirection.readDraft({ name });
      if (!draft || !draft.ok) {
        res.status(404).json({ success: false, message: (draft && draft.error) || '这份草稿不在了' });
        return;
      }
      const label = draft.toolName
        ? `${draft.toolName}${draft.description ? `（${draft.description}）` : ''}`
        : draft.name;
      const scope = body.scope ? scopeOf(req) : 'ai';
      const placed = feedOutlet.proposePost({
        roleId: creatorId || 'default',
        sessionId,
        scope,
        text: `给自己写了点东西：${label}`,
        tag: body.tag,
        // 同一份草稿只发一次：幂等键绑定文件名
        idempotencyKey: `feed:draft:${scope}:${draft.name}`
      });
      if (!placed.ok) {
        res.status(400).json({ success: false, message: placed.error || '发不出去' });
        return;
      }
      res.json({
        success: true,
        scope,
        needsApproval: placed.needsApproval === true,
        duplicated: placed.duplicated === true,
        idempotencyKey: placed.idempotencyKey,
        approval: placed.approval || null,
        ...(placed.post ? { post: placed.post } : {})
      });
    } catch (error) {
      serverError(res, error);
    }
  });
};

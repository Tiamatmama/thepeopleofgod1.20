'use strict';

// 🎨 创作项目的工具执行体：project_start / project_find / project_open / project_save / project_restore。
// 从 ToolRegistry 拆出（与 CreativeTools 同模式）：host 提供实例与画板图形转换，这里只做参数整形与措辞。
//
// 身份从调用上下文取（ownerId = 当前登录用户，personaId = 角色态/ai 态），不信任模型自带参数。

class ProjectTools {
  constructor(host) {
    this.host = host;
  }

  projects() {
    return this.host.creativeProjects || null;
  }

  identity() {
    const ctx = this.host.activeContext || {};
    return {
      ownerId: String(ctx.userId || '').trim(),
      personaId: ctx.scope === 'ai' ? 'ai' : 'role'
    };
  }

  // 图形指令 → 画板笔迹：复用 canvas_draw 的同一套转换，保证画出来和存下去是同一份几何
  strokesFromShapes(shapes) {
    if (!Array.isArray(shapes) || !shapes.length) return [];
    const assistant = typeof this.host.assistantTools === 'function' ? this.host.assistantTools() : null;
    if (!assistant || typeof assistant.shapeToStrokes !== 'function') return [];
    const strokes = [];
    for (const shape of shapes) {
      strokes.push(...assistant.shapeToStrokes(shape));
    }
    return strokes;
  }

  checkpointOf(args = {}) {
    const raw = args.checkpoint && typeof args.checkpoint === 'object' ? args.checkpoint : null;
    if (!raw) return null;
    return {
      strokeIndex: raw.strokeIndex,
      stoppingPoint: raw.stoppingPoint,
      stuckAt: raw.stuckAt,
      next: raw.next,
      note: raw.note
    };
  }

  projectStart(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const result = projects.start(Object.assign({}, identity, {
      title: args.title,
      strokes: this.strokesFromShapes(args.shapes),
      checkpoint: this.checkpointOf(args),
      author: typeof args.author === 'string' ? args.author : ''
    }));
    if (!result.ok) return { success: false, error: result.error, code: result.code };
    return {
      success: true,
      projectId: result.projectId,
      revision: result.revision,
      title: result.title,
      strokeCount: result.strokeCount,
      message: `开了「${result.title}」，修订 ${result.revision}，${result.strokeCount} 笔。以后用 projectId=${result.projectId} 打开它。`
    };
  }

  projectFind(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const result = projects.find(Object.assign({}, identity, {
      title: args.title,
      limit: args.limit
    }));
    if (!result.ok) return { success: false, error: result.error, code: result.code };
    const lines = result.projects.map(item => `- ${item.title}（${item.projectId}）修订 ${item.revision}，${item.strokeCount} 笔${item.next ? `，下次从这接：${item.next}` : ''}`);
    return {
      success: true,
      count: result.count,
      projects: result.projects,
      warnings: result.warnings,
      message: result.count
        ? `找到 ${result.count} 个：\n${lines.join('\n')}`
        : '名下还没有创作项目。'
    };
  }

  projectOpen(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const result = projects.open(Object.assign({}, identity, {
      projectId: args.projectId,
      revision: args.revision,
      view: args.view,
      cursor: args.cursor,
      limit: args.limit
    }));
    if (!result.ok) return { success: false, error: result.error, code: result.code };

    if (result.view === 'geometry') {
      return {
        success: true,
        view: 'geometry',
        projectId: result.projectId,
        title: result.title,
        requestedRevision: result.requestedRevision,
        currentRevision: result.currentRevision,
        totalPoints: result.totalPoints,
        cursor: result.cursor,
        nextCursor: result.nextCursor,
        strokes: result.strokes,
        message: `修订 ${result.requestedRevision}（当前 ${result.currentRevision}）共 ${result.totalPoints} 点，这次给了第 ${result.cursor} 点起的一段${result.nextCursor ? `，还有后续，用 cursor=${result.nextCursor} 接着读` : '，已经到底了'}。`
      };
    }
    if (Array.isArray(result.revisions)) {
      const lines = result.revisions.map(item => `- 修订 ${item.revision}：${item.strokeCount} 笔${item.source ? `（从修订 ${item.source} 恢复）` : ''}${item.next ? `，断点：${item.next}` : ''}`);
      return Object.assign({ success: true, view: 'history' }, result, {
        message: `「${result.title}」当前在修订 ${result.currentRevision}：\n${lines.join('\n')}`
      });
    }
    const endpoint = result.finalEndpoint
      ? `最后一笔落在 (${result.finalEndpoint.x}, ${result.finalEndpoint.y})`
      : '还没有笔迹';
    const checkpoint = result.checkpoint;
    const checkpointText = checkpoint
      ? [
        checkpoint.stoppingPoint ? `停在：${checkpoint.stoppingPoint}` : '',
        checkpoint.stuckAt ? `卡在：${checkpoint.stuckAt}` : '',
        checkpoint.next ? `下次从这接：${checkpoint.next}` : '',
        checkpoint.note ? `留话：${checkpoint.note}` : ''
      ].filter(Boolean).join('；')
      : '没有断点记录';
    const pending = result.openQuestions || { count: 0, items: [], more: 0 };
    const pendingText = pending.count
      ? `\n还挂着 ${pending.count} 个没想透的问题：${pending.items.map(item => `「${item.text}」${item.recurring ? `（反复出现 ${item.times} 次）` : ''}`).join('、')}${pending.more ? `，另外还有 ${pending.more} 条` : ''}。`
      : '';
    return Object.assign({ success: true, view: 'summary' }, result, {
      message: `「${result.title}」修订 ${result.requestedRevision}/${result.currentRevision}，${result.strokeCount} 笔，${endpoint}。${checkpointText}${pendingText}`
    });
  }

  projectSave(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const strokes = this.strokesFromShapes(args.shapes);
    if (!strokes.length) return { success: false, error: '没有可存的图形：shapes 为空或坐标不合法' };
    const result = projects.save(Object.assign({}, identity, {
      projectId: args.projectId,
      expectedRevision: args.expectedRevision,
      requestId: args.requestId,
      strokes,
      checkpoint: this.checkpointOf(args),
      author: typeof args.author === 'string' ? args.author : ''
    }));
    if (!result.ok) {
      return {
        success: false,
        error: result.error,
        code: result.code,
        currentRevision: result.currentRevision,
        requestedRevision: result.requestedRevision
      };
    }
    if (result.duplicate) {
      return Object.assign({ success: true }, result, {
        message: result.checkpointOnly
          ? `修订 ${result.revision} 的笔迹没变，只更新了断点。`
          : `这次已经存过了（修订 ${result.revision}），没有重复写。`
      });
    }
    const endpoint = result.finalEndpoint
      ? `，最后一笔落在 (${result.finalEndpoint.x}, ${result.finalEndpoint.y})`
      : '';
    return Object.assign({ success: true }, result, {
      message: `存到修订 ${result.revision}：共 ${result.strokeCount} 笔${endpoint}。`
    });
  }

  projectRestore(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const result = projects.restore(Object.assign({}, identity, {
      projectId: args.projectId,
      sourceRevision: args.sourceRevision,
      expectedRevision: args.expectedRevision,
      requestId: args.requestId,
      checkpoint: this.checkpointOf(args),
      author: typeof args.author === 'string' ? args.author : ''
    }));
    if (!result.ok) {
      return {
        success: false,
        error: result.error,
        code: result.code,
        currentRevision: result.currentRevision,
        requestedRevision: result.requestedRevision
      };
    }
    if (result.duplicate) {
      return Object.assign({ success: true }, result, {
        message: `这次已经恢复过了（修订 ${result.revision}）。`
      });
    }
    return Object.assign({ success: true }, result, {
      message: `已恢复到修订 ${result.revision}（内容取自修订 ${result.restoredFrom}），旧版本都还在，可以再对比或切回去。`
    });
  }

  // 悬着的问题：ask 挂一条、list 看、resolve 收掉、defer 搁一边、reopen 重新提起
  projectQuestion(args = {}) {
    const projects = this.projects();
    if (!projects) return { success: false, error: '创作项目存储未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const action = ['ask', 'list', 'resolve', 'defer', 'reopen', 'recurring'].includes(args.action) ? args.action : 'list';

    // 跨项目看「反复卡住的地方」：这是该给自己造工具的信号
    if (action === 'recurring') {
      const result = projects.recurringProblems(Object.assign({}, identity, {
        minProjects: args.minProjects,
        minTimes: args.minTimes,
        limit: args.limit
      }));
      if (!result.ok) return { success: false, error: result.error, code: result.code };
      const lines = result.items.map(item => `- ${item.text}（${item.projectCount} 个项目都卡在这，累计 ${item.totalTimes} 次）`);
      return Object.assign({ success: true }, result, {
        message: result.count
          ? `反复卡住的地方有 ${result.count} 处：\n${lines.join('\n')}\n如果每次都得自己想一遍，可以考虑给自己造个小工具。`
          : '暂时没有跨项目反复卡住的地方。'
      });
    }

    if (action === 'ask') {
      const result = projects.askQuestion(Object.assign({}, identity, {
        projectId: args.projectId,
        text: args.text,
        revision: args.revision
      }));
      if (!result.ok) return { success: false, error: result.error, code: result.code };
      return {
        success: true,
        duplicate: result.duplicate,
        question: result.question,
        openCount: result.openCount,
        message: result.duplicate
          ? `这个疑问本来就挂着（这是第 ${result.question.times} 次冒出来），没重复记。现在共 ${result.openCount} 个没想透的。`
          : `挂上了：「${result.question.text}」。现在共 ${result.openCount} 个没想透的问题，下次打开这幅画会提醒你。`
      };
    }

    if (action === 'list') {
      const result = projects.listQuestions(Object.assign({}, identity, {
        projectId: args.projectId,
        status: args.status,
        limit: args.limit
      }));
      if (!result.ok) return { success: false, error: result.error, code: result.code };
      const lines = result.questions.map(item => `- ${item.text}（修订 ${item.revision || '?'}，出现过 ${item.times} 次${item.resolution ? `；结论：${item.resolution}` : ''}）`);
      return Object.assign({ success: true }, result, {
        message: result.count
          ? `「${result.title}」有 ${result.count} 条（${result.status}）：\n${lines.join('\n')}`
          : `「${result.title}」没有${result.status === 'all' ? '' : '这类'}问题。`
      });
    }

    const status = action === 'resolve' ? 'resolved' : (action === 'defer' ? 'deferred' : 'open');
    const result = projects.setQuestionStatus(Object.assign({}, identity, {
      projectId: args.projectId,
      questionId: args.questionId,
      status,
      resolution: args.resolution
    }));
    if (!result.ok) return { success: false, error: result.error, code: result.code };
    const label = { resolved: '收掉了', deferred: '先搁一边', open: '重新提起来了' }[status];
    return Object.assign({ success: true }, result, {
      message: `${label}：「${result.question.text}」。还剩 ${result.openCount} 个没想透的。`
    });
  }

  handlers() {
    return {
      project_start: (args) => this.projectStart(args),
      project_find: (args) => this.projectFind(args),
      project_open: (args) => this.projectOpen(args),
      project_save: (args) => this.projectSave(args),
      project_restore: (args) => this.projectRestore(args),
      project_question: (args) => this.projectQuestion(args)
    };
  }
}

module.exports = { ProjectTools };

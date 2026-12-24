'use strict';

// 🔭 好奇心工具：curiosity（一个 schema，六个动作）。
// 身份取自调用上下文；开关、预算、间隔、静默判定、方法库都在 core/curiosity.js。
// 这里只做参数整形与给她的措辞——她要能一眼看出「为什么现在不让做」。

class CuriosityTools {
  constructor(host) {
    this.host = host;
  }

  desk() {
    return this.host.curiosityDesk || null;
  }

  identity() {
    const ctx = this.host.activeContext || {};
    return {
      ownerId: String(ctx.userId || '').trim(),
      personaId: ctx.scope === 'ai' ? 'ai' : 'role'
    };
  }

  formatStatus(status) {
    const today = status.today;
    const lines = [
      `开关：${status.enabled ? '开着' : '关着'}${status.stopped ? '（今天已叫停）' : ''}`,
      `今天：实验 ${today.rounds}/${status.config.dailyRounds} 轮 · 副本 ${today.copies}/${status.config.dailyCopies} 份 · 工具调用 ${today.toolCalls}/${status.config.dailyToolCalls}`,
      status.quiet ? `现在在静默时段（${status.config.quietStart}:00–${status.config.quietEnd}:00）` : '',
      status.nextAllowedAt
        ? `下一次实验最早在 ${new Date(status.nextAllowedAt).toLocaleTimeString('zh-CN', { hour12: false })}`
        : '',
      `方法库：${status.methods.total} 条，其中认定有效 ${status.methods.kept} 条`,
      status.lastMethod ? `最近一条：${status.lastMethod.question} → ${status.lastMethod.method}` : '',
      'token 用量：未接入计量（unmetered），这里只按可数的轮次与调用记账'
    ].filter(Boolean);
    return lines.join('\n');
  }

  curiosity(args = {}) {
    const desk = this.desk();
    if (!desk) return { success: false, error: '好奇心台未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };
    const action = ['status', 'experiment', 'record', 'recall', 'skip', 'stop'].includes(args.action)
      ? args.action
      : 'status';

    if (action === 'status') {
      const status = desk.status(identity);
      if (!status.ok) return { success: false, error: status.error, code: status.code };
      return Object.assign({ success: true }, status, { message: this.formatStatus(status) });
    }

    if (action === 'experiment') {
      const result = desk.experiment(Object.assign({}, identity, {
        question: args.question,
        sourceProjectId: args.projectId || args.sourceProjectId,
        sourceRevision: args.sourceRevision
      }));
      if (!result.ok) {
        return {
          success: false,
          code: result.code,
          error: result.error,
          nextAllowedAt: result.nextAllowedAt,
          remaining: result.remaining
        };
      }
      const from = result.copiedFrom;
      return Object.assign({ success: true }, result, {
        message: `副本开好了：${result.projectId}（从 ${from.projectId} 的修订 ${from.revision} 复制，${from.strokeCount} 笔）。原画没动。今天还剩 ${result.remaining.rounds} 轮实验。${result.quiet ? ' 现在是静默时段，你主动来做的，不算打扰。' : ''}`
      });
    }

    if (action === 'record') {
      const result = desk.record(Object.assign({}, identity, {
        question: args.question,
        method: args.method,
        projectId: args.projectId,
        fromRevision: args.fromRevision,
        toRevision: args.toRevision,
        confidence: args.confidence,
        kept: args.kept
      }));
      if (!result.ok) return { success: false, error: result.error, code: result.code };
      return Object.assign({ success: true }, result, {
        message: `记下了：${result.method.question} → ${result.method.method}${result.method.kept ? '（认定有效）' : ''}。方法库现在 ${result.total} 条。`
      });
    }

    if (action === 'recall') {
      const result = desk.recall(Object.assign({}, identity, {
        query: args.query,
        limit: args.limit
      }));
      if (!result.ok) return { success: false, error: result.error, code: result.code };
      if (!result.count) return Object.assign({ success: true }, result, { message: result.message });
      const lines = result.methods.map(item => `- ${item.question} → ${item.method}${item.kept ? '（认定有效）' : ''}${item.projectId ? `（来自 ${item.projectId} 修订 ${item.fromRevision}→${item.toRevision}）` : ''}`);
      return Object.assign({ success: true }, result, {
        message: `以前记过 ${result.count} 条：\n${lines.join('\n')}`
      });
    }

    if (action === 'skip') {
      const result = desk.skip(Object.assign({}, identity, { note: args.note }));
      return Object.assign({ success: true }, result, {
        message: '这次就什么都不做，记了一笔。'
      });
    }

    const result = desk.stop(Object.assign({}, identity, { reason: args.note }));
    if (!result.ok) return { success: false, error: result.error, code: result.code };
    return Object.assign({ success: true }, result, {
      message: '今天到此为止，闸门关到明天。'
    });
  }

  handlers() {
    return {
      curiosity: (args) => this.curiosity(args)
    };
  }
}

module.exports = { CuriosityTools };

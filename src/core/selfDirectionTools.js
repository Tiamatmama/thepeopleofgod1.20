'use strict';

// 🌱 自由探索的回顾工具：self_drafts（一个 schema，两个动作）。
// 只做两件事：列出她自己写过的草稿、读出其中一份的正文。只读——不执行、不改、不外发。
// 身份取自调用上下文；归属隔离与文件名白名单在 core/selfDirection.js 里。

class SelfDirectionTools {
  constructor(host) {
    this.host = host;
  }

  store() {
    return this.host.selfDirection || null;
  }

  identity() {
    const ctx = this.host.activeContext || {};
    return { ownerId: String(ctx.userId || '').trim() };
  }

  formatList(result) {
    if (result.total === 0) return '你还没私下写过东西。';
    if (result.items.length === 0) {
      return `你私下写过 ${result.total} 份草稿，这次没取（limit=0）。`;
    }
    const lines = result.items.map((item) => {
      const name = item.toolName || item.name;
      return `- ${name}${item.description ? `（${item.description}）` : ''} · ${item.name} · ${item.chars} 字`;
    });
    return `你私下写过 ${result.total} 份草稿，最近 ${result.items.length} 份：\n${lines.join('\n')}\n想细看哪份，就用 read 加文件名。`;
  }

  selfDrafts(args = {}) {
    const store = this.store();
    if (!store) return { success: false, error: '自由探索记录未装配' };
    const identity = this.identity();
    if (!identity.ownerId) return { success: false, error: '缺少调用者身份' };

    if (args.action === 'read') {
      const result = store.readDraft({ ownerId: identity.ownerId, name: args.name });
      if (!result.ok) return { success: false, code: result.code, error: result.error };
      const label = result.toolName ? `${result.name}（${result.toolName}）` : result.name;
      return Object.assign({ success: true }, result, {
        message: `${label}，${result.chars} 字：\n${result.code}\n—— 这只是你自己存的草稿，没有执行过。`
      });
    }

    const result = store.drafts({ ownerId: identity.ownerId, limit: args.limit });
    if (!result.ok) return { success: false, code: result.code, error: result.error };
    return Object.assign({ success: true }, result, { message: this.formatList(result) });
  }

  handlers() {
    return {
      self_drafts: (args) => this.selfDrafts(args)
    };
  }
}

module.exports = { SelfDirectionTools };

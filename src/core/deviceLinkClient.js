'use strict';

const fs = require('fs');
const path = require('path');

// 感知与行动平台（pog-sense）的协议客户端。
// 主项目只认 /v1 接口，不 require 平台任何文件、不装 serialport；
// 平台没启动时全部降级：动作名为空 → robot_action 自动从工具列表消失。

const DEFAULT_BASE_URL = 'http://127.0.0.1:7788';
const REFRESH_MS = 5000;
const INBOX_POLL_MS = 1000;
const REQUEST_TIMEOUT_MS = 10000;
// 平台未配置 token 时会自动生成到兄弟目录的 .token；这里只读配置，不引入代码依赖
const DEFAULT_TOKEN_FILE = path.join(__dirname, '..', '..', '..', 'pog-sense', '.token');

function readSharedToken() {
  try {
    return fs.readFileSync(DEFAULT_TOKEN_FILE, 'utf8').trim();
  } catch {
    return '';
  }
}

class DeviceLinkClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || process.env.POG_SENSE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
    this.token = String(options.token || process.env.POG_SENSE_TOKEN || readSharedToken()).trim();
    this.refreshMs = parseInt(options.refreshMs, 10) || REFRESH_MS;
    this.inboxPollMs = parseInt(options.inboxPollMs, 10) || INBOX_POLL_MS;
    this.requestTimeoutMs = parseInt(options.requestTimeoutMs, 10) || REQUEST_TIMEOUT_MS;

    this.enabled = false;
    this.ready = false;
    this.stopping = false;
    this.onInput = null;
    this.names = [];
    this.serialStatus = null;
    this.refreshTimer = null;
    this.inboxTimer = null;
    this.inboxCursor = 0;
    this.lastError = '';
  }

  // 一键开关：DEVICE_ENABLED=false 时服务器不调这里，也没有任何轮询。
  start(handlers = {}) {
    if (handlers.onInput) this.onInput = handlers.onInput;
    if (this.enabled) return this;
    this.enabled = true;
    this.stopping = false;
    this.refresh();
    this.scheduleRefresh();
    this.pollInbox();
    return this;
  }

  headers() {
    const headers = { 'content-type': 'application/json' };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    return headers;
  }

  async request(pathname, init = {}) {
    const response = await fetch(`${this.baseUrl}${pathname}`, Object.assign({}, init, {
      headers: Object.assign(this.headers(), init.headers || {}),
      signal: AbortSignal.timeout(this.requestTimeoutMs)
    }));
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      throw new Error((data && data.error) || `HTTP ${response.status}`);
    }
    return data;
  }

  // 动作名和设备状态都由平台给：主项目不再读动作表文件
  async refresh() {
    if (!this.enabled) return;
    try {
      const data = await this.request('/v1/capabilities');
      this.ready = true;
      this.lastError = '';
      this.names = Array.isArray(data && data.actions) ? data.actions.slice() : [];
      this.serialStatus = (data && data.serial) || null;
    } catch (error) {
      this.ready = false;
      this.names = [];
      this.serialStatus = null;
      if (this.lastError !== error.message) {
        this.lastError = error.message;
        console.warn(`[设备平台] 不可用（${error.message}），robot_action 暂时下架`);
      }
    }
  }

  scheduleRefresh() {
    if (this.stopping) return;
    this.refreshTimer = setTimeout(async () => {
      await this.refresh();
      this.scheduleRefresh();
    }, this.refreshMs);
    if (this.refreshTimer.unref) this.refreshTimer.unref();
  }

  // 同步接口：工具表构建时不能等网络，这里只返回上次刷新到的快照
  listActionNames() {
    if (!this.enabled || !this.ready) return [];
    return this.names.slice();
  }

  async enqueue(action, meta = {}) {
    try {
      const data = await this.request('/v1/actions', {
        method: 'POST',
        body: JSON.stringify({ action, source: (meta && meta.source) || 'tool' })
      });
      const result = data && data.result;
      if (!result || typeof result !== 'object') {
        return { success: false, error: '设备平台没有返回执行结果' };
      }
      return result;
    } catch (error) {
      this.ready = false;
      return { success: false, error: `设备平台不可用：${error.message}` };
    }
  }

  async status() {
    try {
      const data = await this.request('/v1/capabilities');
      return Object.assign({ success: true }, (data && data.serial) || {});
    } catch (error) {
      return { success: false, error: `设备平台不可用：${error.message}` };
    }
  }

  async pollInbox() {
    if (this.stopping) return;
    try {
      const data = await this.request(`/v1/inbox?since=${this.inboxCursor}`);
      const events = Array.isArray(data && data.events) ? data.events : [];
      for (const event of events) {
        if (typeof event.id === 'number' && event.id > this.inboxCursor) {
          this.inboxCursor = event.id;
        }
        this.handleInput(event);
      }
    } catch {
      // 在线状态只由 refresh 维护：轮询失败不额外改状态，避免把动作名闪掉
    }
    if (this.stopping) return;
    this.inboxTimer = setTimeout(() => this.pollInbox(), this.inboxPollMs);
    if (this.inboxTimer.unref) this.inboxTimer.unref();
  }

  // 设备上行文本走网页端同一条对话链路，处理完再把回复交回平台
  async handleInput(event) {
    if (typeof this.onInput !== 'function') {
      this.replyInput(event.reqId, { error: '服务端未接上对话链路' }).catch(() => {});
      return;
    }
    try {
      const output = await this.onInput(event.text, {
        sessionId: event.sessionId,
        userId: event.userId,
        source: 'device'
      });
      this.replyInput(event.reqId, {
        text: (output && output.data) || '',
        emotion: (output && output.emotion) || null
      }).catch(error => console.warn('[设备平台] 回复设备失败:', error.message));
    } catch (error) {
      console.error('[设备平台] 上行文本处理失败:', error.message);
      this.replyInput(event.reqId, { error: '对话处理失败' }).catch(() => {});
    }
  }

  async replyInput(reqId, payload) {
    return this.request('/v1/reply', {
      method: 'POST',
      body: JSON.stringify(Object.assign({ reqId }, payload))
    });
  }

  stop() {
    this.stopping = true;
    this.enabled = false;
    this.ready = false;
    this.names = [];
    this.serialStatus = null;
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    if (this.inboxTimer) {
      clearTimeout(this.inboxTimer);
      this.inboxTimer = null;
    }
  }
}

module.exports = { DeviceLinkClient };

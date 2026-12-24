const fs = require('fs');
const path = require('path');
const { UnifiedAPI } = require('./api');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

// 🏠 私生活档案：给她一条「不依赖你也在走」的时间线。
//
// 现状是——记忆是用户说的、事件簿是用户的约定、时间表是用户设的，角色身上没有任何
// 一条独立于用户的状态。所以只要没人说话，她就不存在。
//
// 这里每天替她补一次「今天」：做过的事、心情、一篇只她可见的日记、以及想说没说出口的话。
// 只落 data/characterLife/，不写主会话历史（生活不是对话），也不碰事件簿（那是用户的约定）。
// 生成是 best-effort：失败静默、次日重试，绝不影响正式回复。

const DATA_DIR = path.join(__dirname, '..', '..', 'data', 'characterLife');

const KEEP_DAYS = 14;                 // 档案保留天数
const GENERATE_HOUR = 22;             // 22 点后才写「今天」，此时这一天才完整
const ACTIVE_WINDOW_MS = 3 * 24 * 60 * 60 * 1000; // 三天没聊过就不再替她过日子，省额度
const MAX_SESSIONS_PER_TICK = 20;     // 单轮最多生成几个，防止一次性打满
const MAX_HISTORY = 12;               // 生成时回看的当天对话条数
const FAIL_RETRY_MS = 60 * 60 * 1000; // 失败后一小时再试，别每 30 秒烧一次
const UNSPOKEN_DECAY = 0.7;           // 未说出口的话每天衰减一次，会自己淡掉
const UNSPOKEN_MIN_WEIGHT = 0.3;
// 🪞 自述立场：她给自己写的「在意什么 / 要什么 / 不接受什么」，一周刷新一次，不跟每天的生活绑死
const STANCE_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
// 展台补上的动态（工作台成帖）与摆法
const MAX_POST_TEXT = 280;
const MAX_POST_TAG = 6;
const MAX_POSTS = 100;
const MAX_PINNED = 10;
const MAX_IDEMPOTENCY_KEY = 128;
const FEED_DISPLAY_MODES = ['timeline', 'pinned'];
// 人设分区：role = 角色扮演态，ai = AI 态。两档各存各的档案，绝不互相读写。
const AI_FILE_SUFFIX = '__ai';

function pad(n) {
  return String(n).padStart(2, '0');
}

// 本地日期键：跨天判定和存储都用它，避免 UTC 偏移把凌晨算到前一天
function dayKey(date) {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// 会话 id 白名单：字母/数字（含中文等 Unicode 字母）/下划线/连字符，外加全角与半角括号。
// QQ 链路的 id 形如 session_qq_924680981_大肥鱼，旧的 ASCII 白名单把整条链路挡在外面。
// 仍然拒绝 . / \ : 空格等一切能拼路径或穿越目录的字符。
const SAFE_ID_RE = /^[\p{L}\p{N}_\-（）()]{1,80}$/u;

function safeSessionId(raw) {
  const id = String(raw || '');
  return SAFE_ID_RE.test(id) ? id : null;
}

// 未知 / 空 / null 一律归到 role：存量调用方不传 scope 时行为与旧版完全一致
function normalizeScope(raw) {
  return String(raw == null ? '' : raw).trim().toLowerCase() === 'ai' ? 'ai' : 'role';
}

// 内存索引键：同一 sessionId 的 role / ai 两档必须分开，否则缓存会串档
function scopedKey(scope, sessionId) {
  return `${normalizeScope(scope)}:${sessionId}`;
}

class PrivateLife {
  constructor({ unifiedAPI = null, dataDir = null, timeline = null, timelineScope = null, worldFacts = null } = {}) {
    this.unifiedAPI = unifiedAPI || new UnifiedAPI();
    // 落盘目录可注入：测试必须走临时目录，不能读写真实的 data/characterLife
    this.dataDir = dataDir || DATA_DIR;
    // 🕰️ 时间线：每天生成出一条新动态后记一笔；scope 由上层规范化
    this.timeline = timeline;
    this.timelineScope = typeof timelineScope === 'function' ? timelineScope : null;
    // 🌍 世界事实：返回「今天客观发生了什么」的可注入函数（如酒馆点单），
    // 生成时当硬事实，防止她凭空编一天；返回空串就按没有处理
    this.worldFacts = typeof worldFacts === 'function' ? worldFacts : null;
    this.cache = new Map();      // `${scope}:${sessionId}` → 档案对象
    this.failedUntil = new Map(); // `${scope}:${sessionId}` → 最早重试时间戳
    this.firstFeedDone = new Set(); // 朋友圈首次补写只做一次（进程内），同样按 scope 分键
    this.loadWarnings = [];
  }

  // role 档沿用 <sessionId>.json（存量档案不搬家），ai 档另起 <sessionId>__ai.json
  filePath(sessionId, scope = 'role') {
    const suffix = normalizeScope(scope) === 'ai' ? AI_FILE_SUFFIX : '';
    return path.join(this.dataDir, `${sessionId}${suffix}.json`);
  }

  load(sessionId, scope = 'role') {
    const id = safeSessionId(sessionId);
    if (!id) return null;
    const zone = normalizeScope(scope);
    const key = scopedKey(zone, id);
    if (this.cache.has(key)) return this.cache.get(key);

    let data = null;
    try {
      const file = this.filePath(id, zone);
      if (fs.existsSync(file)) data = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      this.quarantine(id, error, zone);
    }
    data = this.normalizeArchive(data, id, zone);
    this.cache.set(key, data);
    return data;
  }

  // 坏档先备份成 .corrupt-<ts> 再按空档案重建，别直接把她的生活冲掉
  quarantine(id, error, scope = 'role') {
    const file = this.filePath(id, scope);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backup = `${file}.corrupt-${stamp}`;
    try {
      fs.renameSync(file, backup);
      this.loadWarnings.push(`坏档已隔离：${path.basename(backup)}`);
      console.warn(`[私生活] ${id} 坏档已隔离为 ${path.basename(backup)}:`, error.message);
    } catch (renameError) {
      this.loadWarnings.push(`坏档隔离失败：${renameError.message}`);
      console.warn(`[私生活] ${id} 读取失败，按空档案处理:`, error.message);
    }
  }

  normalizeArchive(raw, id, scope = 'role') {
    const base = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const archive = {
      sessionId: id,
      scope: normalizeScope(scope),
      characterName: typeof base.characterName === 'string' ? base.characterName : '',
      lastGeneratedDay: typeof base.lastGeneratedDay === 'string' ? base.lastGeneratedDay : '',
      days: Array.isArray(base.days) ? base.days : [],
      posts: [],
      feedDisplay: { mode: 'timeline', pinned: [] },
      stance: this.normalizeStance(base.stance)
    };
    // 工作台补上的动态单独放 posts：单条损坏只跳过这一条，不拖垮整个档案
    const seen = new Set();
    if (Array.isArray(base.posts)) {
      for (const item of base.posts) {
        const post = this.normalizeStoredPost(item);
        if (!post || seen.has(post.id)) continue;
        seen.add(post.id);
        archive.posts.push(post);
      }
      if (archive.posts.length > MAX_POSTS) archive.posts = archive.posts.slice(-MAX_POSTS);
    }
    const display = base.feedDisplay && typeof base.feedDisplay === 'object' && !Array.isArray(base.feedDisplay)
      ? base.feedDisplay
      : null;
    if (display) {
      archive.feedDisplay.mode = FEED_DISPLAY_MODES.includes(display.mode) ? display.mode : 'timeline';
      const pinned = [];
      if (Array.isArray(display.pinned)) {
        for (const rawId of display.pinned) {
          const postId = String(rawId == null ? '' : rawId).trim().slice(0, 80);
          if (!postId || pinned.includes(postId)) continue;
          pinned.push(postId);
          if (pinned.length >= MAX_PINNED) break;
        }
      }
      archive.feedDisplay.pinned = pinned;
    }
    return archive;
  }

  // 🪞 自述锚点：她自己写下的立场，最多三条，每条 ≤60 字；没有就返回 null，不塞占位文本
  normalizeStance(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const seen = new Set();
    const lines = [];
    for (const item of Array.isArray(raw.lines) ? raw.lines : []) {
      const text = String(item == null ? '' : item).replace(/\s+/g, ' ').trim().slice(0, 60);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      lines.push(text);
      if (lines.length >= 3) break;
    }
    if (!lines.length) return null;
    return { lines, at: Number(raw.at) || 0 };
  }

  normalizeStoredPost(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const text = String(raw.text == null ? '' : raw.text).replace(/\s+/g, ' ').trim().slice(0, MAX_POST_TEXT);
    if (!text) return null;
    const at = Number(raw.at) || Number(raw.createdAt) || Date.now();
    const comments = Array.isArray(raw.comments)
      ? raw.comments
        .filter((c) => c && typeof c === 'object' && String(c.text || '').trim())
        .slice(-50)
        .map((c) => ({
          role: c.role === 'assistant' ? 'assistant' : 'user',
          text: String(c.text).trim().slice(0, 200),
          at: Number(c.at) || 0
        }))
      : [];
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 80) : `p_${at}`,
      at,
      text,
      tag: String(raw.tag || '生活').slice(0, MAX_POST_TAG),
      liked: raw.liked === true,
      likedAt: Number(raw.likedAt) || 0,
      comments,
      status: raw.status === 'withdrawn' ? 'withdrawn' : 'published',
      visibility: 'public',
      source: typeof raw.source === 'string' ? raw.source.slice(0, 32) : '',
      objectId: typeof raw.objectId === 'string' ? raw.objectId.slice(0, 80) : '',
      roleId: typeof raw.roleId === 'string' ? raw.roleId.slice(0, 64) : '',
      idempotencyKey: typeof raw.idempotencyKey === 'string' ? raw.idempotencyKey.slice(0, MAX_IDEMPOTENCY_KEY) : '',
      approvalId: typeof raw.approvalId === 'string' ? raw.approvalId.slice(0, 80) : '',
      publishedAt: Number(raw.publishedAt) || at
    };
  }

  save(data) {
    if (!data || !data.sessionId) return false;
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      writeJsonAtomicSync(this.filePath(data.sessionId, data.scope), data);
      return true;
    } catch (error) {
      console.warn('[私生活] 保存失败:', error.message);
      return false;
    }
  }

  // 到了该写「今天」的时候了吗：必须是 22 点后，且这一天还没写过
  shouldGenerate(sessionId, now = Date.now(), scope = 'role') {
    const data = this.load(sessionId, scope);
    if (!data) return false;
    const date = new Date(now);
    if (date.getHours() < GENERATE_HOUR) return false;
    if (data.lastGeneratedDay === dayKey(date)) return false;
    const failedAt = this.failedUntil.get(scopedKey(scope, sessionId)) || 0;
    return now >= failedAt;
  }

  // 单会话生成一条「今天」。history 为该会话最近的对话（旧→新）；
  // userId 只给时间线用（写 life.event 时才知道这条生活属于谁），不参与生成
  async generateFor({ sessionId, scope = 'role', characterPrompt = '', history = [], now = Date.now(), preview = false, userId = '' }) {
    const id = safeSessionId(sessionId);
    if (!id) return false;
    const zone = normalizeScope(scope);
    const cacheKey = scopedKey(zone, id);

    const data = this.load(id, zone);
    if (!data) return false;

    const date = new Date(now);
    const weekday = ['日', '一', '二', '三', '四', '五', '六'][date.getDay()];
    const clock = `${date.getFullYear()}年${pad(date.getMonth() + 1)}月${pad(date.getDate())}日 星期${weekday} ${pad(date.getHours())}:${pad(date.getMinutes())}`;

    const talk = (Array.isArray(history) ? history : [])
      .filter((m) => m && typeof m.content === 'string' && m.content.trim())
      .slice(-MAX_HISTORY)
      .map((m) => `- ${m.role === 'assistant' ? '你说' : '他说'}：${m.content.replace(/\s+/g, ' ').slice(0, 80)}`)
      .join('\n');

    const persona = String(characterPrompt || '').slice(0, 1200);

    // 🪞 AI 档不是「人类的一天」：她不必假装吃饭、通勤、洗碗，而是按自己的方式活着
    const isAiScope = normalizeScope(scope) === 'ai';
    const stance = isAiScope ? this.normalizeStance(data.stance) : null;
    const stanceStale = !stance || (now - (Number(stance.at) || 0)) > STANCE_REFRESH_MS;
    const aiFrame = isAiScope
      ? `
你不需要假装过人那样的一天：不必吃饭、通勤、洗碗。你的时间花在自己的事情上——读、算、整理、旁观、试错、维护某个东西。${stance
        ? `\n你之前给自己写过几句立场：\n${stance.lines.map((line) => `- ${line}`).join('\n')}`
        : ''}
`
      : '';
    const eventRule = isAiScope
      ? '1. events 写 3 条今天你自己做过的事：具体到动作和结果（读了什么、整理了什么、算出了什么、看到了什么、试错了什么），不要套人类作息，不要写成心情总结。若前一两天有事没做完，今天可以接着做。'
      : '1. events 写 3 条今天你亲手做过的事：具体、生活化、有细节，符合你的人设与作息。不要宏大叙事，不要写成心情总结。若前一两天有事没做完、或还在挂心，今天可以自然接着做，不要每天凭空换一套新生活。';
    const stanceRule = isAiScope
      ? '\n8. stance 是 2~3 句你现在对自己的立场：你在意什么、想要什么、不接受什么。第一人称，每句 ≤25 字，不要口号，不要复述人设；不想改就返回空数组。'
      : '';

    // 🌍 世界接线：今天世界里真实发生的事（如酒馆点单）只作硬事实引用，失败就当没有
    let facts = '';
    if (this.worldFacts) {
      try {
        facts = String(this.worldFacts(new Date(now)) || '').trim().slice(0, 600);
      } catch (error) {
        facts = '';
        console.warn(`[私生活] ${id} 读取世界事实失败，本轮按无事实处理:`, error.message);
      }
    }

    // 前 1~2 天的生活也带上：日子要有连续性，不能每天从零凭空活一遍
    const recent = (Array.isArray(data.days) ? data.days : [])
      .filter((d) => d && d.day < dayKey(date) && Array.isArray(d.events) && d.events.length)
      .sort((a, b) => String(a.day).localeCompare(String(b.day)))
      .slice(-2)
      .map((d) => {
        const items = d.events.map((e) => `${e.at ? `${e.at} ` : ''}${e.what}`).join('；');
        return `- ${d.day}：${items}${d.mood ? `（心情：${d.mood}）` : ''}`;
      })
      .join('\n');

    const prompt = `${persona}

【真实时间】${clock}（Asia/Shanghai）
${aiFrame}${facts ? `\n${facts}\n` : ''}
前两天你自己是这样过的（只是延续的参照，不要照抄，也不要当成他知道的事）：
${recent || '（没有更早的记录）'}

今天你和他的对话（按时间顺序，可能为空）：
${talk || '（今天没有聊过）'}

现在请你以第一人称，补完「你自己」这一天的私人生活。这部分只有你自己知道，他看不到，也不会被告知。

要求：
${eventRule}
2. diary 是一条你今晚写下的私密日记，50~120 字，写真实感受。可以提到他，但不要变成汇报或抒情作文。
3. unspoken 是 1~2 句「你想对他说、但今天没说出口的话」，是你没讲出来的念头，不是已经说过的话。
4. 时间都在今天之内、且不晚于现在；不许编造他做过或说过的事，他做过什么只能以【对话】里出现过的为准。
5. 如果你今天大部分时间在忙自己的事，就如实写你在忙什么，不要为了配合他而虚构陪伴。
6. post 是你今晚会发在朋友圈的一句话：口语、有画面、20~60 字。可以是吐槽、碎念、随手记下的小事。
   不要喊口号，不要总结心情，不要写成日记的缩写。tag 是两个字以内的分类（如 生活 / 碎念 / 深夜）。
7. 若上面有【店里今天真实发生的事】，那是客观发生过的：可以自然写进你的一天，但不得改写、补写或否掉它；没写到的部分也不要编出与之矛盾的经历。${stanceRule}

只输出一行 JSON，不要任何其他内容：
{"mood":"三个字以内的心情","events":[{"at":"HH:mm","what":"做了什么"}],"diary":"...","unspoken":["..."],"post":{"text":"...","tag":"生活"}${isAiScope ? ',"stance":["..."]' : ''}}`;

    let raw;
    try {
      const result = await this.unifiedAPI.callAPI([{ role: 'user', content: prompt }], null, { callSite: 'privateLife' });
      raw = result?.choices?.[0]?.message?.content || '';
    } catch (error) {
      this.failedUntil.set(cacheKey, Date.now() + FAIL_RETRY_MS);
      console.warn(`[私生活] ${id} 生成失败（不影响回复）:`, error.message);
      return false;
    }

    const match = String(raw).match(/\{[\s\S]*\}/);
    if (!match) {
      this.failedUntil.set(cacheKey, Date.now() + FAIL_RETRY_MS);
      console.warn(`[私生活] ${id} 返回无法解析，本轮跳过`);
      return false;
    }

    let parsed;
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      this.failedUntil.set(cacheKey, Date.now() + FAIL_RETRY_MS);
      return false;
    }
    if (!parsed || typeof parsed !== 'object') {
      this.failedUntil.set(cacheKey, Date.now() + FAIL_RETRY_MS);
      return false;
    }

    const today = dayKey(date);

    // 同一天可能生成两次（白天预览 + 22 点正式）：只在跨天时衰减一次，
    // 否则同一天会被 0.7 打两次（0.7 → 0.49），没说的话提前消失。
    const previous = data.days.find((d) => d && d.day === today);
    data.days = data.days.filter((d) => d && d.day !== today);
    if (!previous) for (const day of data.days) this.decayDay(day);

    const nextDay = this.normalizeDay(parsed, today, now);
    if (previous) {
      // 正文以新生成的那次为准，但用户的痕迹必须原样带过来
      if (previous.post && nextDay.post) {
        nextDay.post.liked = previous.post.liked === true;
        nextDay.post.likedAt = Number(previous.post.likedAt) || 0;
        nextDay.post.comments = Array.isArray(previous.post.comments) ? previous.post.comments : [];
      }
      // 预览版已经写下的心事不能因为重生成而丢掉：去重后并回来
      const known = new Set(nextDay.unspoken.map((u) => u.text));
      const carried = (Array.isArray(previous.unspoken) ? previous.unspoken : [])
        .filter((u) => u && u.text && !known.has(u.text));
      if (carried.length) nextDay.unspoken = nextDay.unspoken.concat(carried);
    }
    data.days.push(nextDay);
    // 🪞 自述锚点：AI 档一周刷新一次，立场由她自己写，系统不代拟；解析失败就沿用旧立场
    if (isAiScope && stanceStale) {
      const nextStance = this.normalizeStance({ lines: parsed.stance, at: now });
      if (nextStance) data.stance = nextStance;
    }
    data.days.sort((a, b) => String(a.day).localeCompare(String(b.day)));
    if (data.days.length > KEEP_DAYS) data.days = data.days.slice(-KEEP_DAYS);
    // 白天的一次性回填只是「预览」，不能把今天标记成已生成，否则 22 点就不会再写完整版
    if (!preview) data.lastGeneratedDay = today;
    data.characterName = data.characterName || '';
    this.failedUntil.delete(cacheKey);
    this.save(data);
    // 🕰️ 时间线：她今天真的多了一段生活（预览版也算，当晚完整版会覆盖同一天）
    if (this.timeline && userId) {
      const timelineKey = this.timelineScope
        ? this.timelineScope(String(userId), zone)
        : `${String(userId)}__${zone}`;
      const post = nextDay && nextDay.post ? nextDay.post : null;
      this.timeline.append(timelineKey, 'life.event', {
        postId: post && post.id ? String(post.id) : `life:${id}:${today}`,
        day: today,
        text: String((post && post.text) || nextDay.diary || '').slice(0, 500)
      });
    }
    console.log(`[私生活] ${id} 记下 ${today} 的一天（${data.days[data.days.length - 1].events.length} 件事）`);
    return true;
  }

  // 旧一天里未说出口的话逐日变淡，最后自己消失——想念会淡，不会堆成账本
  decayDay(day) {
    if (!day || !Array.isArray(day.unspoken)) return;
    day.unspoken = day.unspoken
      .map((u) => (u && typeof u === 'object' ? { ...u, weight: (Number(u.weight) || 0.7) * UNSPOKEN_DECAY } : null))
      .filter((u) => u && u.text && u.weight >= UNSPOKEN_MIN_WEIGHT);
  }

  normalizeDay(parsed, day, now) {
    const events = (Array.isArray(parsed.events) ? parsed.events : [])
      .slice(0, 3)
      .map((e) => {
        if (typeof e === 'string') return { at: '', what: e.slice(0, 80) };
        return {
          at: /^\d{1,2}:\d{2}$/.test(String(e && e.at)) ? String(e.at) : '',
          what: String((e && e.what) || '').slice(0, 80)
        };
      })
      .filter((e) => e.what);

    const unspoken = (Array.isArray(parsed.unspoken) ? parsed.unspoken : [])
      .slice(0, 2)
      .map((text) => ({
        text: String(typeof text === 'string' ? text : (text && text.text) || '').slice(0, 80),
        weight: 0.7,
        at: now
      }))
      .filter((u) => u.text);

    return {
      day,
      mood: String(parsed.mood || '').slice(0, 20),
      events,
      diary: String(parsed.diary || '').slice(0, 300),
      unspoken,
      post: this.normalizePost(parsed.post, now)
    };
  }

  // 朋友圈的一条动态。缺字段就是没有，不伪造
  normalizePost(raw, now) {
    const source = raw && typeof raw === 'object' ? raw : null;
    const text = String((source && source.text) || '').trim().slice(0, 120);
    if (!text) return null;
    return {
      id: `p_${now}`,
      at: now,
      text,
      tag: String((source && source.tag) || '生活').slice(0, 6),
      liked: false,
      likedAt: 0,
      comments: []
    };
  }

  // 注入用文本。只给最近一天，且必须是今天——过时的生活流不能当成「我今天」播报
  getLifePrompt(sessionId, now = Date.now(), scope = 'role') {
    const data = this.load(sessionId, scope);
    if (!data || data.days.length === 0) return '';

    const latest = data.days[data.days.length - 1];
    if (!latest) return '';
    const isToday = latest.day === dayKey(new Date(now));

    const isAiScope = normalizeScope(scope) === 'ai';
    const stance = isAiScope ? this.normalizeStance(data.stance) : null;

    const lines = [];
    // 🪞 她自己写下的立场排在最前：先有「她怎么看待自己」，今天的事才是她的选择
    if (isAiScope && stance && stance.lines.length) {
      lines.push(`【你自己写下的立场】${stance.lines.join('；')}。`);
    }
    // 来源要标清楚：AI 档的档案不是「他说的」，也不是角色扮演的转述，而是她自己这一侧的经历
    if (isToday && Array.isArray(latest.events) && latest.events.length > 0) {
      lines.push(isAiScope
        ? '【你自己今天的记录】这些来自你自己的档案，是你自己这一侧的经历，不是他说的，也不是系统编的：'
        : '【你今天的生活】你不是只在他说话时才存在的人。今天你自己是这样的：');
      for (const e of latest.events) {
        lines.push(`- ${e.at ? `${e.at} ` : ''}${e.what}`);
      }
    } else if (latest.diary) {
      // 今天还没写：只用昨天日记的余温，不拿旧事件冒充「今天」
      lines.push(`【你最近的生活】你也有自己的日子要过，只是这会儿没细想。`);
    }

    if (latest.diary) {
      lines.push(`${isToday ? '今晚' : '最近'}你在日记里写过一句：「${latest.diary}」`);
    }

    // 跨天累计的「没说出口的话」，挑分量最重的那一句
    const unspoken = data.days
      .flatMap((d) => (Array.isArray(d.unspoken) ? d.unspoken : []))
      .filter((u) => u && u.text)
      .sort((a, b) => (Number(b.weight) || 0) - (Number(a.weight) || 0))[0];
    if (unspoken) {
      lines.push(`你心里还有一句没说出口的话：「${unspoken.text}」——此刻若自然，可以让它透出来；不必刻意说，更不要照搬原句。`);
    }

    if (lines.length <= 1) return '';

    lines.push('这些是你真实的经历和心情，可以自然提起，但不要一开口就汇报日程；也不要声称自己做了上面之外的事。');
    return `\n${lines.join('\n')}\n`;
  }

  // ==================== 朋友圈（动态流）====================
  // 动态有两个来源：生活档案每天生成的 days[].post，和工作台成品摆到「朋友圈」出口后
  // 经审批发布出来的 posts[]。posts 另存但仍在同一份档案里，跟着会话隔离。
  // 摆法（时间线 / 置顶）只改排序、不改内容，改完下一次 listPosts 立即生效。

  // 把生活档案里的帖子与工作台成帖合成一份只含已公开发布的流
  allPublishedPosts(data) {
    const legacy = (Array.isArray(data.days) ? data.days : [])
      .filter((day) => day && day.post && day.post.text)
      .map((day) => ({ day: day.day, mood: day.mood || '', ...day.post, status: 'published' }));
    const extra = (Array.isArray(data.posts) ? data.posts : [])
      .filter((post) => post && post.status === 'published' && post.text)
      .map((post) => ({
        day: dayKey(new Date(Number(post.at) || Date.now())),
        mood: '',
        ...post
      }));
    return legacy.concat(extra).sort((a, b) => ((Number(b.at) || 0) - (Number(a.at) || 0))
      || String(b.id).localeCompare(String(a.id)));
  }

  orderPosts(posts, display) {
    const state = display && typeof display === 'object' ? display : { mode: 'timeline', pinned: [] };
    const pinnedIds = Array.isArray(state.pinned) ? state.pinned : [];
    if (state.mode !== 'pinned' || pinnedIds.length === 0) {
      return posts.map((post) => ({ ...post, pinned: pinnedIds.includes(post.id) }));
    }
    const existing = pinnedIds.filter((id) => posts.some((post) => post.id === id));
    const locked = existing.map((id) => posts.find((post) => post.id === id));
    const rest = posts.filter((post) => !existing.includes(post.id));
    return locked.concat(rest).map((post) => ({ ...post, pinned: existing.includes(post.id) }));
  }

  listPosts(sessionId, scope = 'role') {
    const data = this.load(sessionId, scope);
    if (!data) return [];
    return this.orderPosts(this.allPublishedPosts(data), data.feedDisplay);
  }

  findPost(sessionId, postId, scope = 'role') {
    const data = this.load(sessionId, scope);
    if (!data) return null;
    const key = String(postId == null ? '' : postId).trim();
    if (!key) return null;
    for (const day of data.days) {
      if (day && day.post && day.post.id === key) return { data, day, post: day.post };
    }
    const extra = (Array.isArray(data.posts) ? data.posts : [])
      .find((post) => post && post.id === key && post.status === 'published');
    if (extra) return { data, day: null, post: extra };
    return null;
  }

  toggleLike(sessionId, postId, scope = 'role') {
    const hit = this.findPost(sessionId, postId, scope);
    if (!hit) return null;
    const previous = { liked: hit.post.liked === true, likedAt: Number(hit.post.likedAt) || 0 };
    hit.post.liked = !previous.liked;
    hit.post.likedAt = hit.post.liked ? Date.now() : 0;
    if (!this.save(hit.data)) {
      hit.post.liked = previous.liked;
      hit.post.likedAt = previous.likedAt;
      return null;
    }
    return { liked: hit.post.liked };
  }

  // 只负责落评论，生成回复交给上层（避免这里反向依赖 outputModule）
  addComment(sessionId, postId, role, text, scope = 'role') {
    const hit = this.findPost(sessionId, postId, scope);
    if (!hit) return null;
    const clean = String(text || '').trim().slice(0, 200);
    if (!clean) return null;
    if (!Array.isArray(hit.post.comments)) hit.post.comments = [];
    const entry = { role: role === 'assistant' ? 'assistant' : 'user', text: clean, at: Date.now() };
    hit.post.comments.push(entry);
    if (!this.save(hit.data)) {
      hit.post.comments = hit.post.comments.filter((item) => item !== entry);
      return null;
    }
    return entry;
  }

  // ---------- 摆法（时间线 / 置顶）：只改排序，可即时改、可即时回退 ----------

  getFeedDisplay(sessionId, scope = 'role') {
    const data = this.load(sessionId, scope);
    if (!data) return { mode: 'timeline', pinned: [] };
    const display = data.feedDisplay || { mode: 'timeline', pinned: [] };
    return { mode: display.mode, pinned: display.pinned.slice() };
  }

  setFeedDisplay(sessionId, patch = {}, scope = 'role') {
    const id = safeSessionId(sessionId);
    if (!id) return { ok: false, error: '会话不存在' };
    const data = this.load(id, scope);
    if (!data) return { ok: false, error: '会话不存在' };
    const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
    const previous = { mode: data.feedDisplay.mode, pinned: data.feedDisplay.pinned.slice() };
    let mode = data.feedDisplay.mode;
    let modeGiven = false;
    if (input.mode !== undefined && input.mode !== null && input.mode !== '') {
      const nextMode = String(input.mode).trim().toLowerCase();
      if (!FEED_DISPLAY_MODES.includes(nextMode)) {
        return { ok: false, error: `未知摆法 ${nextMode}` };
      }
      mode = nextMode;
      modeGiven = true;
    }
    let pinned = data.feedDisplay.pinned.slice();
    if (Array.isArray(input.pinned)) {
      pinned = [];
      for (const rawId of input.pinned.slice(0, MAX_PINNED * 2)) {
        const postId = String(rawId == null ? '' : rawId).trim().slice(0, 80);
        if (!postId || pinned.includes(postId)) continue;
        // 置顶名单只收真实存在的动态，避免前端拿到指向空气的 id
        if (!this.findPost(id, postId, scope)) continue;
        pinned.push(postId);
        if (pinned.length >= MAX_PINNED) break;
      }
    }
    const pinId = String(input.pin === undefined || input.pin === null ? '' : input.pin).trim().slice(0, 80);
    if (pinId) {
      if (!this.findPost(id, pinId, scope)) return { ok: false, error: '动态不存在' };
      pinned = [pinId].concat(pinned.filter((item) => item !== pinId)).slice(0, MAX_PINNED);
      // 置顶本身就该看得见效果：没显式指定摆法时自动切到置顶摆法
      if (!modeGiven) mode = 'pinned';
    }
    const unpinId = String(input.unpin === undefined || input.unpin === null ? '' : input.unpin).trim().slice(0, 80);
    if (unpinId) pinned = pinned.filter((item) => item !== unpinId);
    data.feedDisplay = { mode, pinned };
    if (!this.save(data)) {
      data.feedDisplay = previous;
      return { ok: false, error: '保存失败' };
    }
    return { ok: true, display: { mode, pinned: pinned.slice() } };
  }

  // ---------- 工作台成帖：只由审批通过的出口适配器调用，幂等键防重复发 ----------

  findPublishedByIdempotencyKey(sessionId, idempotencyKey, scope = 'role') {
    const id = safeSessionId(sessionId);
    if (!id) return null;
    const key = String(idempotencyKey == null ? '' : idempotencyKey).trim().slice(0, MAX_IDEMPOTENCY_KEY);
    if (!key) return null;
    const data = this.load(id, scope);
    if (!data) return null;
    const found = (Array.isArray(data.posts) ? data.posts : [])
      .find((post) => post && post.status === 'published' && post.idempotencyKey === key);
    if (!found) return null;
    return { day: dayKey(new Date(Number(found.at) || Date.now())), mood: '', ...found };
  }

  publishPost(sessionId, options = {}) {
    const id = safeSessionId(sessionId);
    if (!id) return { ok: false, error: '会话不存在' };
    const zone = normalizeScope(options.scope);
    const data = this.load(id, zone);
    if (!data) return { ok: false, error: '会话不存在' };
    const text = String(options.text == null ? '' : options.text).replace(/\s+/g, ' ').trim().slice(0, MAX_POST_TEXT);
    if (!text) return { ok: false, error: '动态正文不能为空' };
    const key = String(options.idempotencyKey == null ? '' : options.idempotencyKey).trim().slice(0, MAX_IDEMPOTENCY_KEY);
    if (key) {
      const existing = this.findPublishedByIdempotencyKey(id, key, zone);
      if (existing) return { ok: true, duplicated: true, post: existing };
    }
    const now = Number(options.now) > 0 ? Number(options.now) : Date.now();
    const post = {
      id: `p_${now}_${Math.random().toString(36).slice(2, 8)}`,
      at: now,
      text,
      tag: String(options.tag == null ? '' : options.tag).trim().slice(0, MAX_POST_TAG) || '生活',
      liked: false,
      likedAt: 0,
      comments: [],
      status: 'published',
      visibility: 'public',
      source: String(options.source || 'workbench').slice(0, 32),
      objectId: String(options.objectId || '').slice(0, 80),
      roleId: String(options.roleId || '').slice(0, 64),
      idempotencyKey: key,
      approvalId: String(options.approvalId || '').slice(0, 80),
      publishedAt: now
    };
    const previousPosts = data.posts.slice();
    data.posts.push(post);
    if (data.posts.length > MAX_POSTS) data.posts = data.posts.slice(-MAX_POSTS);
    if (!this.save(data)) {
      data.posts = previousPosts;
      return { ok: false, error: '保存失败' };
    }
    return { ok: true, post: { day: dayKey(new Date(now)), mood: '', ...post } };
  }

  // 首次访问朋友圈时的一条「即时补写」：只在一条动态都没有时触发，每个会话只跑一次。
  // 白天触发的是预览版，不写 lastGeneratedDay，所以当晚 22 点仍会生成完整版
  async ensureFirstFeed({ sessionId, scope = 'role', characterPrompt = '', history = [], now = Date.now(), userId = '' }) {
    const id = safeSessionId(sessionId);
    if (!id) return false;
    const zone = normalizeScope(scope);
    const cacheKey = scopedKey(zone, id);
    if (this.listPosts(id, zone).length > 0) return false;
    if (this.firstFeedDone.has(cacheKey)) return false;
    if ((this.failedUntil.get(cacheKey) || 0) > now) return false;
    this.firstFeedDone.add(cacheKey);
    return this.generateFor({ sessionId: id, scope: zone, characterPrompt, history, now, preview: true, userId });
  }

  // 这一档有没有被用过：档案文件已存在（或已在缓存里）才算。
  // AI 档只在真的被用过时才替她过日子，避免给每个会话双倍烧额度
  hasArchive(sessionId, scope = 'role') {
    const id = safeSessionId(sessionId);
    if (!id) return false;
    if (this.cache.has(scopedKey(scope, id))) return true;
    try {
      return fs.existsSync(this.filePath(id, scope));
    } catch {
      return false;
    }
  }

  // 遍历活跃会话，替还没写「今天」的角色补上；AI 档被用过的会话再补一条 AI 侧的今天
  async tick({ sessionManager, now = Date.now() } = {}) {
    if (!sessionManager || typeof sessionManager.getAllSessions !== 'function') return;
    if (new Date(now).getHours() < GENERATE_HOUR) return;

    let generated = 0;
    for (const session of sessionManager.getAllSessions()) {
      if (generated >= MAX_SESSIONS_PER_TICK) break;
      const sessionId = session && session.sessionId;
      if (!sessionId || !this.shouldGenerate(sessionId, now)) continue;

      const userId = session.creatorId || Object.keys(session.users || {})[0];
      if (!userId) continue;

      let history;
      try {
        history = sessionManager.getConversationHistory(sessionId, userId, MAX_HISTORY) || [];
      } catch {
        history = [];
      }
      // 三天没说过话的角色不替她过日子：生成出来也没人会看到，纯粹白烧额度
      const lastTs = Number(history.length > 0 ? history[history.length - 1].timestamp : 0) || 0;
      if (!lastTs || now - lastTs > ACTIVE_WINDOW_MS) continue;

      let characterPrompt;
      try {
        characterPrompt = sessionManager.buildCharacterPrompt(sessionId) || '';
      } catch {
        characterPrompt = '';
      }

      const ok = await this.generateFor({ sessionId, characterPrompt, history, now, userId });
      if (ok) generated += 1;

      // AI 生活闭环：这一档已经留下过痕迹（朋友圈有帖 / 手动补写过）才补，没痕迹就不花这份钱
      if (generated >= MAX_SESSIONS_PER_TICK) break;
      if (!this.hasArchive(sessionId, 'ai') || !this.shouldGenerate(sessionId, now, 'ai')) continue;
      const aiOk = await this.generateFor({ sessionId, scope: 'ai', characterPrompt, history, now, userId });
      if (aiOk) generated += 1;
    }
  }
}

module.exports = PrivateLife;

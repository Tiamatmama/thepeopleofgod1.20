const fs = require('fs');
const path = require('path');

// 情感履历 ledger：记「系统在什么情绪下缺过什么能力」，与「记住用户说过什么」的长期记忆分开存。
// P0：observe() 折算 frustration，把够格的信号落盘。
// P1（影子模式）：聚类 + 四判据打分。结果只写 data/tool_creation_logs.json，永不发起任何申请——
// 这一阶段唯一目的是拿真实数据校准 0.70 / 0.55 / 0.35 这些阈值。
const RECORD_THRESHOLD = 0.35;              // §8.5 低于此不记账
const CANDIDATE_THRESHOLD = 0.50;           // §8.5 进入候选池；也是「值得单开一簇并调模型」的下限
const CLUSTER_SIMILARITY = 0.6;             // §8.6 归簇的 bigram Jaccard 阈值
const FINGERPRINT_GRAM_COUNT = 3;           // §8.6 指纹取簇内频次最高的 3 个 bigram
const CLUSTER_GRAM_LIMIT = 300;             // 簇内 bigram 计数表上限，防长跑无限膨胀
const R_WINDOW_DAYS = 30;                   // §8.7 R 的滑动窗口
const SESSION_DEDUPE_MS = 10 * 60 * 1000;   // §8.7 同会话 10 分钟去重（与 §8.9 同指纹去抖同一个值）
const E_HALF_LIFE_DAYS = 14;                // §8.7 E 的时间半衰期
const N_TRIGGER_COUNTS = [5, 3, 2];         // §8.10 N 判定只在 R 跨过 2/3/5 台阶时触发
const GLOBAL_CREATE_LIMIT = 3;              // §8.8 / §8.9 全局 30 天创建上限
const REJECTED_COOLDOWN_DAYS = 7;           // §8.9 rejected 冷却
const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_LIMIT = 1000;                     // 留痕只保留最近 1000 条，对齐 affection_logs.json

// §8.7 R 台阶表：命中第一个 n ≥ min 的档
const R_LADDER = [
  { min: 5, r: 1.00 },
  { min: 4, r: 0.75 },
  { min: 3, r: 0.55 },
  { min: 2, r: 0.30 },
  { min: 1, r: 0 }
];

// §8.8 准入门槛：必须全部满足
const CREATION_GATE = { S: 0.70, R: 0.55, E: 0.35, N: 0.50, daySpread: 2 };

function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round3(value) {
  return Math.round(value * 1000) / 1000;
}

// 自然日（本地时区）：跨天判据要按用户所在时区算，不能用 UTC
function localDay(timestamp) {
  const date = new Date(timestamp);
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

// bigram 集合：与 memory.js 的 toBigrams() 同一套切法，纯本地运算，不调模型
function toBigrams(text) {
  const clean = String(text || '').replace(/\s+/g, '');
  const grams = new Set();
  for (let i = 0; i < clean.length - 1; i++) {
    grams.add(clean.slice(i, i + 2));
  }
  if (grams.size === 0 && clean.length > 0) {
    grams.add(clean);
  }
  return grams;
}

function jaccard(left, right) {
  if (left.size === 0 || right.size === 0) return 0;
  let intersection = 0;
  for (const gram of left) {
    if (right.has(gram)) intersection++;
  }
  const union = left.size + right.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function rLadderIndex(count) {
  const index = R_LADDER.findIndex(step => count >= step.min);
  return index === -1 ? R_LADDER.length - 1 : index;
}

// 镜像 index.js 的 extractJsonObject：剥掉 markdown 围栏再取最外层 JSON
function extractJsonObject(text) {
  const raw = String(text || '').replace(/```[a-zA-Z]*/g, '').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch (error) {
    return null;
  }
}

class EmotionLedger {
  constructor({ emotionModule, memoryModule, toolRegistry, inputModule } = {}) {
    this.emotionModule = emotionModule;
    // M 判据要召回用户长期记忆，N 判据要现有工具能力清单和一条模型通道，都从主流程注入
    this.memoryModule = memoryModule;
    this.toolRegistry = toolRegistry;
    this.inputModule = inputModule;
    this.storagePath = path.join(__dirname, '../../data/emotion_ledger.json');
    this.logPath = path.join(__dirname, '../../data/tool_creation_logs.json');
    this.data = this.load();
  }

  ensureStorageDir() {
    const dir = path.dirname(this.storagePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }

  createEmptyLedger() {
    return { version: 1, signals: [], clusters: [], trust: {} };
  }

  load() {
    try {
      if (!fs.existsSync(this.storagePath)) return this.createEmptyLedger();
      const parsed = JSON.parse(fs.readFileSync(this.storagePath, 'utf8'));
      const ledger = this.createEmptyLedger();
      if (parsed && typeof parsed === 'object') {
        if (Array.isArray(parsed.signals)) ledger.signals = parsed.signals;
        if (Array.isArray(parsed.clusters)) {
          ledger.clusters = parsed.clusters
            .filter(item => item && typeof item === 'object')
            .map(item => ({
              ...item,
              gramCounts: item.gramCounts && typeof item.gramCounts === 'object' ? item.gramCounts : {},
              signalIds: Array.isArray(item.signalIds) ? item.signalIds : [],
              necessity: item.necessity || null
            }));
        }
        if (parsed.trust && typeof parsed.trust === 'object') ledger.trust = parsed.trust;
      }
      return ledger;
    } catch (error) {
      console.error('[情感工具] 情感履历读取失败，改用空档:', error.message);
      return this.createEmptyLedger();
    }
  }

  save() {
    try {
      this.ensureStorageDir();
      fs.writeFileSync(this.storagePath, JSON.stringify(this.data, null, 2), 'utf8');
    } catch (error) {
      console.error('[情感工具] 情感履历落盘失败:', error.message);
    }
  }

  // 挫败度与正向兴趣：纯本地折算，不调模型
  computeScores(processedInput, sessionId, userId) {
    const emotions = this.emotionModule ? this.emotionModule.getCurrentEmotions(sessionId, userId) : {};
    const value = Number.isFinite(processedInput?.value) ? processedInput.value : 0;
    // 不安 / 低落 / 吃醋 三者取最高，作为「负面情绪底噪」
    const negative = Math.max(emotions.anxious || 0, emotions.sad || 0, emotions.jealous || 0);
    const frustration = clamp01(0.6 * Math.max(0, -value) + 0.4 * negative);
    const positiveInterest = clamp01(0.6 * Math.max(0, value) + 0.4 * (emotions.happy || 0));
    return { value, frustration, positiveInterest };
  }

  async observe(processedInput, { sessionId, userId, text, source } = {}) {
    const { value, frustration, positiveInterest } = this.computeScores(processedInput, sessionId, userId);
    if (frustration < RECORD_THRESHOLD) {
      return { recorded: false, frustration };
    }

    const owner = userId || 'default';
    const timestamp = Date.now();
    // 情绪记本次输入的语义判定（用户带着什么情绪提的诉求）。
    // 不用会话主导情绪：calm 的默认值会恒压过刚叠加的 sad/anxious，记下来恒为 calm，没有参考价值。
    const inputEmotion = processedInput?.emotion;
    const rawIntensity = Number(inputEmotion?.intensity);
    const emotion = inputEmotion?.type
      ? {
          type: inputEmotion.type,
          intensity: Number.isFinite(rawIntensity) ? Math.max(0, Math.min(1, rawIntensity)) : 0.5
        }
      : null;

    const signal = {
      id: `sig_${timestamp}_${Math.random().toString(16).slice(2, 6)}`,
      timestamp,
      userId: owner,
      sessionId: sessionId || 'default',
      day: localDay(timestamp),
      text: typeof text === 'string' ? text.slice(0, 500) : '',
      // 聚类结果：clusterSignal() 里回填，没归进任何簇时保持空
      clusterId: null,
      fingerprint: null,
      value,
      emotion: emotion,
      frustration,
      positiveInterest,
      source: source || 'chat',
      matchedTool: null
    };

    this.data.signals.push(signal);
    if (!Number.isFinite(this.data.trust[owner])) {
      this.data.trust[owner] = 0.5;
    }
    // 先按 P0 的样子落一次盘：聚类与打分要调模型，万一卡在这里也不能把这条信号丢了
    this.save();
    console.log(`[情感工具] 履历记账 ${signal.id} frustration=${frustration.toFixed(2)} source=${signal.source}`);

    // P1 影子模式：聚类 + 四判据打分，结果只写 data/tool_creation_logs.json，永不发起任何申请
    const { cluster, similarity } = await this.clusterSignal(signal);
    if (cluster) {
      await this.scoreCreation(signal, cluster, similarity);
      this.save();
    }

    return { recorded: true, signal };
  }

  // —— P1：聚类 ——

  // 簇的比较集合 = 簇内出现过的所有 bigram ∪ needText 的 bigram。
  // 若只拿「频次最高的 3 个 bigram」当指纹去算 Jaccard，稍长一点的原话永远够不到 0.6，
  // 同一件事会被拆成一堆单次簇；所以指纹只作展示与留痕，判相似度用全量 gram。
  comparisonGrams(cluster) {
    const grams = new Set(Object.keys(cluster.gramCounts || {}));
    for (const gram of toBigrams(cluster.needText)) {
      grams.add(gram);
    }
    return grams;
  }

  // 把一条信号并进簇：累加 bigram 频次、重算指纹、回填信号的簇归属
  absorbIntoCluster(cluster, signal) {
    for (const gram of toBigrams(signal.text)) {
      cluster.gramCounts[gram] = (cluster.gramCounts[gram] || 0) + 1;
    }
    this.pruneGramCounts(cluster);

    cluster.fingerprint = Object.entries(cluster.gramCounts)
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, FINGERPRINT_GRAM_COUNT)
      .map(entry => entry[0])
      .join('|');

    signal.clusterId = cluster.id;
    signal.fingerprint = cluster.fingerprint;
    if (!cluster.signalIds.includes(signal.id)) {
      cluster.signalIds.push(signal.id);
    }
    cluster.lastSeenAt = signal.timestamp;
  }

  pruneGramCounts(cluster) {
    const keys = Object.keys(cluster.gramCounts);
    if (keys.length <= CLUSTER_GRAM_LIMIT) return;
    const kept = keys
      .sort((a, b) => cluster.gramCounts[b] - cluster.gramCounts[a])
      .slice(0, CLUSTER_GRAM_LIMIT);
    const next = {};
    for (const key of kept) next[key] = cluster.gramCounts[key];
    cluster.gramCounts = next;
  }

  async clusterSignal(signal) {
    const grams = toBigrams(signal.text);
    if (grams.size === 0) return { cluster: null, similarity: 0 };

    let best = null;
    let bestSimilarity = 0;
    for (const cluster of this.data.clusters) {
      // 簇按用户隔离：跨用户聚簇会把不同人的诉求混成一件事
      if (cluster.userId !== signal.userId) continue;
      const similarity = jaccard(grams, this.comparisonGrams(cluster));
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        best = cluster;
      }
    }

    if (best && bestSimilarity >= CLUSTER_SIMILARITY) {
      this.absorbIntoCluster(best, signal);
      return { cluster: best, similarity: bestSimilarity };
    }

    // 没归进任何簇：只有够格进候选池的诉求才值得单开一簇（新簇要调一次模型生成 needText）
    if (signal.frustration < CANDIDATE_THRESHOLD) {
      return { cluster: null, similarity: bestSimilarity };
    }

    const cluster = {
      id: `clu_${signal.timestamp}_${Math.random().toString(16).slice(2, 6)}`,
      userId: signal.userId,
      fingerprint: '',
      gramCounts: {},
      needText: null,
      signalIds: [],
      count: 0,
      daySpread: 0,
      avgFrustration: 0,
      positiveInterest: 0,
      necessity: null,
      firstSeenAt: signal.timestamp,
      lastSeenAt: signal.timestamp
    };
    this.data.clusters.push(cluster);
    this.absorbIntoCluster(cluster, signal);
    cluster.needText = await this.summarizeNeed(signal.text);
    return { cluster, similarity: bestSimilarity };
  }

  // 新建簇时调一次模型，把原话蒸馏成一句「用户到底想要什么」，整簇复用，之后不再花钱
  async summarizeNeed(text) {
    const messages = [
      {
        role: 'system',
        content: [
          '你在概括用户诉求的本质：他提出的这件事，究竟想让系统替他做什么。',
          '只输出一句话，不超过 20 个字，不要解释、不要引号、不要列点。',
          `用户原话：${text}`
        ].join('\n')
      }
    ];
    try {
      const result = await this.inputModule.unifiedAPI.callAPI(messages, null, { temperature: 0.1 });
      const need = String(result?.choices?.[0]?.message?.content || '')
        .replace(/[\s"'“”]/g, '')
        .slice(0, 40);
      return need || String(text || '').slice(0, 40);
    } catch (error) {
      // 模型不可用时退回原话：需求描述糙一点，也好过整条履历链路断在这里
      console.error('[情感工具] 需求概括调用失败，退回原话:', error.message);
      return String(text || '').slice(0, 40);
    }
  }

  // —— P1：四判据打分 ——

  // R 的计数基础：30 天窗口内同一簇的信号，同会话 10 分钟内的重复算 1 次
  collectClusterMembers(clusterId, now) {
    const windowStart = now - R_WINDOW_DAYS * DAY_MS;
    const members = this.data.signals
      .filter(signal => signal.clusterId === clusterId && signal.timestamp >= windowStart)
      .sort((a, b) => a.timestamp - b.timestamp);

    const lastSeenBySession = new Map();
    let independent = 0;
    for (const signal of members) {
      const lastSeen = lastSeenBySession.get(signal.sessionId);
      if (lastSeen !== undefined && signal.timestamp - lastSeen < SESSION_DEDUPE_MS) {
        continue;
      }
      lastSeenBySession.set(signal.sessionId, signal.timestamp);
      independent++;
    }
    return { members, independent };
  }

  computeCreationScores(cluster, now) {
    const { members, independent } = this.collectClusterMembers(cluster.id, now);
    const ladderIndex = rLadderIndex(independent);
    const R = R_LADDER[ladderIndex].r;

    // E：14 天半衰期的时间加权均值，再按跨了几个自然日打折——全挤在同一天说明是一时冲动
    let weighted = 0;
    let weightSum = 0;
    const days = new Set();
    for (const signal of members) {
      const deltaDays = Math.max(0, (now - signal.timestamp) / DAY_MS);
      const weight = Math.pow(0.5, deltaDays / E_HALF_LIFE_DAYS);
      weighted += (signal.frustration || 0) * weight;
      weightSum += weight;
      days.add(signal.day);
    }
    const eBase = weightSum > 0 ? weighted / weightSum : 0;
    const daySpread = days.size;
    const E = clamp01(eBase * Math.min(1, 0.5 + 0.25 * daySpread));

    // M：用户长期记忆里有没有这摊事（0.6）+ 该簇的正向兴趣（0.4）
    // 显式锁在角色态分档：M 衡量的是日常陪伴关系里的记忆存量，不含 AI 态那档
    const needText = cluster.needText || '';
    const memHit = this.memoryModule && needText
      ? (this.memoryModule.getRelevantMemories(this.memoryModule.normalizeScopeKey(cluster.userId, 'role'), needText, 5).length > 0 ? 1 : 0)
      : 0;
    const avgFrustration = members.length > 0
      ? members.reduce((sum, signal) => sum + (signal.frustration || 0), 0) / members.length
      : 0;
    const positiveInterest = members.length > 0
      ? members.reduce((sum, signal) => sum + (signal.positiveInterest || 0), 0) / members.length
      : 0;
    const M = clamp01(0.6 * memHit + 0.4 * positiveInterest);

    return { members, independent, ladderIndex, R, E, daySpread, M, memHit, avgFrustration, positiveInterest };
  }

  // N 判据：复用「让模型出 JSON + 本地白名单收敛」范式，认不出当 0（保守，不创建）
  async judgeNecessity(needText) {
    const capabilitiesText = this.toolRegistry ? this.toolRegistry.describeCapabilities() : '';
    if (!capabilitiesText || !needText) {
      return { covered: 0, reason: '缺少能力清单或需求描述，保守按已覆盖处理' };
    }

    const messages = [
      {
        role: 'system',
        content: [
          '你在判断：用户反复提出的这个需求，现有工具能不能满足。',
          '',
          '现有工具清单：',
          capabilitiesText,
          '',
          '用户反复提出的需求：', needText,
          '',
          '只输出一个 JSON 对象，不要解释、不要加 markdown 代码块：',
          '{"covered": 0 | 0.5 | 1, "reason": "一句话理由"}',
          'covered=1 → 现有工具完全做不到；',
          'covered=0.5 → 能做，但要人工绕很大一圈或手工多步；',
          'covered=0 → 现有工具已经能直接做。'
        ].join('\n')
      }
    ];

    try {
      const result = await this.inputModule.unifiedAPI.callAPI(messages, null, { temperature: 0.1 });
      const parsed = extractJsonObject(result?.choices?.[0]?.message?.content);
      const covered = parsed ? parsed.covered : null;
      if (covered === 1 || covered === 0.5 || covered === 0) {
        return { covered, reason: String(parsed.reason || '').slice(0, 200) };
      }
      return { covered: 0, reason: '模型返回值不在白名单内，保守按已覆盖处理' };
    } catch (error) {
      console.error('[情感工具] 必要性判定调用失败，保守按已覆盖处理:', error.message);
      return { covered: 0, reason: '必要性判定调用失败，保守按已覆盖处理' };
    }
  }

  // §8.9 限流：只影响「发起申请的频率上限」，不放松任何审批
  checkRateLimits(cluster, userId, logs, now) {
    const rejected = logs.find(log =>
      log.clusterId === cluster.id &&
      log.event === 'rejected' &&
      log.timestamp >= now - REJECTED_COOLDOWN_DAYS * DAY_MS
    );
    if (rejected) {
      return `该诉求 ${REJECTED_COOLDOWN_DAYS} 天内已被拒绝过，冷却中`;
    }

    const trust = Number.isFinite(this.data.trust[userId]) ? this.data.trust[userId] : 0.5;
    // trust 修正：trust 高放宽到 3 个/24h，低则收紧到 1 个
    const dailyCap = 1 + Math.round(trust * 2);
    const proposedIn24h = logs.filter(log =>
      log.userId === userId &&
      log.timestamp >= now - DAY_MS &&
      (log.event === 'created' || (log.event === 'shadow' && log.decision === 'would_create'))
    ).length;
    if (proposedIn24h >= dailyCap) {
      return `该用户 24 小时内已触发 ${proposedIn24h} 次候选（上限 ${dailyCap}），限流中`;
    }

    return null;
  }

  async scoreCreation(signal, cluster, similarity) {
    const now = Date.now();
    const scores = this.computeCreationScores(cluster, now);
    const { R, E, M, independent, daySpread, members } = scores;

    // 每次打分都把实时统计写回簇，供 §8.4 那套「情绪触发点」直接读
    cluster.count = members.length;
    cluster.daySpread = daySpread;
    cluster.avgFrustration = round3(scores.avgFrustration);
    cluster.positiveInterest = round3(scores.positiveInterest);
    cluster.memHit = scores.memHit;
    cluster.lastScoredAt = now;

    const logs = this.readLogs();

    // 同指纹 10 分钟去抖：连发的重复抱怨算同一次，不重复留痕（R 的计数里已经去过重）
    const debounced = logs.some(log =>
      log.clusterId === cluster.id &&
      log.userId === signal.userId &&
      log.timestamp >= now - SESSION_DEDUPE_MS
    );
    if (debounced) {
      console.log(`[情感工具] P1 影子 ${cluster.fingerprint} 10 分钟内已记过一次，本次不再留痕`);
      return { scores: { S: null, R, E, N: null, M }, decision: 'debounced' };
    }

    // N 最贵：只在 R 跨过 2/3/5 台阶时调一次，结果按台阶缓存，同一台阶内复用
    const trigger = N_TRIGGER_COUNTS.find(count => independent >= count) || null;
    let N = 0;
    let necessityReason = '未跨过 R 台阶，暂不做必要性判定';
    if (trigger) {
      if (!cluster.necessity || cluster.necessity.trigger !== trigger) {
        const judged = await this.judgeNecessity(cluster.needText);
        cluster.necessity = { trigger, covered: judged.covered, reason: judged.reason };
      }
      N = cluster.necessity.covered;
      necessityReason = cluster.necessity.reason;
    }

    const S = 0.35 * R + 0.30 * E + 0.25 * N + 0.10 * M;

    const gateFailures = [];
    if (S < CREATION_GATE.S) gateFailures.push(`S=${S.toFixed(2)}<${CREATION_GATE.S}`);
    if (R < CREATION_GATE.R) gateFailures.push(`R=${R.toFixed(2)}<${CREATION_GATE.R}`);
    if (E < CREATION_GATE.E) gateFailures.push(`E=${E.toFixed(2)}<${CREATION_GATE.E}`);
    if (N < CREATION_GATE.N) gateFailures.push(`N=${N.toFixed(2)}<${CREATION_GATE.N}`);
    if (daySpread < CREATION_GATE.daySpread) gateFailures.push(`跨天=${daySpread}<${CREATION_GATE.daySpread}`);
    const createdIn30d = logs.filter(log =>
      log.event === 'created' && log.timestamp >= now - R_WINDOW_DAYS * DAY_MS
    ).length;
    if (createdIn30d >= GLOBAL_CREATE_LIMIT) {
      gateFailures.push(`30 天内已自主创建 ${createdIn30d} 个 ≥ ${GLOBAL_CREATE_LIMIT}`);
    }

    const limited = this.checkRateLimits(cluster, signal.userId, logs, now);
    const passed = gateFailures.length === 0 && !limited;

    const record = {
      timestamp: now,
      event: limited ? 'cooldown' : 'shadow',
      toolName: null,                       // P1 不生成草案，工具名留空
      fingerprint: cluster.fingerprint,
      clusterId: cluster.id,
      userId: signal.userId,
      scores: { S: round3(S), R, E: round3(E), N, M: round3(M) },
      counts: { independent, daySpread, createdIn30d },
      similarity: round3(similarity),       // 本次原话与最佳簇的 Jaccard，供校准 §8.6 的 0.6 阈值
      emotionContext: {
        type: signal.emotion?.type || null,
        intensity: signal.emotion?.intensity ?? null,
        frustration: round3(signal.frustration)
      },
      decision: limited ? 'cooldown' : (passed ? 'would_create' : 'would_reject'),
      decidedBy: 'shadow_mode',
      reason: limited || (passed ? '影子模式：分数达标，换到 P2 会发起申请' : gateFailures.join('; ')),
      necessityReason
    };
    this.appendLog(logs, record);

    console.log(
      `[情感工具] P1 影子 ${cluster.fingerprint} S=${S.toFixed(2)} R=${R.toFixed(2)} ` +
      `E=${E.toFixed(2)} N=${N.toFixed(2)} M=${M.toFixed(2)} → ${record.decision} | ${record.reason}`
    );
    return { scores: record.scores, decision: record.decision, record };
  }

  // —— P1：留痕（data/tool_creation_logs.json，与 affection_logs.json 同一套追溯风格） ——

  readLogs() {
    try {
      if (!fs.existsSync(this.logPath)) return [];
      const parsed = JSON.parse(fs.readFileSync(this.logPath, 'utf8'));
      return Array.isArray(parsed) ? parsed : [];
    } catch (error) {
      console.error('[情感工具] 创建留痕读取失败，改用空档:', error.message);
      return [];
    }
  }

  appendLog(logs, record) {
    try {
      this.ensureStorageDir();
      logs.push(record);
      fs.writeFileSync(this.logPath, JSON.stringify(logs.slice(-LOG_LIMIT), null, 2), 'utf8');
    } catch (error) {
      console.error('[情感工具] 创建留痕落盘失败:', error.message);
    }
  }
}

module.exports = EmotionLedger;

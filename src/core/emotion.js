const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');
const evolutionParams = require('./evolutionParams').instance;

// 情绪状态层：把「她此刻什么心情」放在对话上下文之外，持久化保存，让心情能跨轮、跨重启延续。
// 设计要点（对应「情感连续性」方案）：
//   1. 双层时间常数：快层（分钟级，管这一轮的反应）+ 慢层（周级，管整体态度/底色）；
//   2. 一阶滤波更新：朝目标插值，而非加减法；被气到之后的残留由惯性自然带过；
//   3. 快层偏离慢层超过阈值才回写慢层，避免「吵一次就抖掉整段关系」；
//   4. 基线可被慢层缓慢改写，闲久往基线回、但回不到原来；
//   5. 快层每次更新叠加极小随机扰动，防止纯积分器跑久漂到极值。
// 状态文件只存数值向量（无任何自由文本），外部内容无法写入状态，防注入天然成立。
const EMOTIONS = ['happy', 'sad', 'shy', 'anxious', 'jealous', 'dependent', 'calm'];

// 快层初值：平和偏愉悦（与旧实现的默认情绪一致）
const DEFAULT_FAST = { happy: 0.2, sad: 0, shy: 0, anxious: 0, jealous: 0, dependent: 0, calm: 0.8 };
// 慢层 / 基线初值：长期底色，平静为主
const DEFAULT_BASELINE = { happy: 0.1, sad: 0, shy: 0, anxious: 0, jealous: 0, dependent: 0, calm: 0.35 };
// 漂移噪声的零向量：OU 过程的噪声状态每维独立，初值全 0
const ZERO_VECTOR = { happy: 0, sad: 0, shy: 0, anxious: 0, jealous: 0, dependent: 0, calm: 0 };

// 以下四个常量只是「代码默认值」：真实生效值一律先查 evolutionParams
// （data/evolution/params.json 可覆盖，未覆盖才用这里的数）。改默认值请同步
// PARAM_SPECS 的 default，否则面板显示与实际行为会对不上。
// 半衰期已全部外置（fastHalfLifeMin / slowHalfLifeDays / baselineHalfLifeDays）：
// 实测消息间隔中位 1.1 分钟、P75 8.6、P90 62.8，原来写死 8 分钟等于每四轮砍一半情绪。
const FILTER_GAIN = 1;                // 快层滤波步长：1 = 直接取当轮目标值，不平滑（惯性交给慢层与冷却窗口）
const SLOW_WRITE_THRESHOLD = 0.20;    // 快层偏离慢层超过此值才回写慢层
const SLOW_WRITE_GAIN = 0.18;         // 回写步长：慢层是周级底色，单次事件只轻推一点，避免忽冷忽热把底色带跑
const NOISE_SIGMA = 0.008;            // 快层随机扰动幅度（OU 关闭时的回退值）
const OU_THETA = 0.15;                // OU 漂移回归速率：每轮把漂移量拉回 0 的比例
const DRIFT_LIMIT = 0.03;             // 单维漂移上限，防止噪声累积跑飞
const SLOW_STEP_CAP = 0.02;           // 慢层单轮最大变化量：防止几十轮就改写周级底色
// 慢层封顶的余量上限：对象权重倍率可以把单轮回写抬高，但最多只给 1.25 倍，
// 否则「几十轮改写底色」的事故防线会被倍率削掉一半。
const SLOW_STEP_CAP_HEADROOM = 1.25;
const OPPOSITE_COUPLING = 0.6;        // 对立维抵消系数：愉悦升则难过降（反之亦然）
const OPPOSITE_EMOTION = { happy: 'sad', sad: 'happy' };
// 负面情绪：推动长期底色时按 negativeBias 放大（人类对负面事件更敏感，权重约 2~3 倍）
const NEGATIVE_EMOTIONS = new Set(['sad', 'anxious', 'jealous']);

const HISTORY_LIMIT = 100;
const STORAGE_PATH = path.join(__dirname, '../../data/emotion_state.json');

// 内部信号（回流环）：角色自身行为（如自主发言被冷落 / 被回应）反过来给情绪带来的涟漪。
// 默认关，须显式开启（INTERNAL_SIGNAL_ENABLED=true）；单次强度有上限、同一来源有冷却，
// 且只动快层、不回写慢层——内部信号只是这一轮的心情涟漪，不许把长期底色带跑。
// 「滤波步长 / 强度上限」两个参数已外置到进化参数层（evolutionParams），代码默认值仍是
// 0.08 / 0.35，运行时先查 data/evolution/params.json 的覆盖值——于是参数过闸即可生效，无需改源码。
const INTERNAL_COOLDOWN_MS = 60 * 1000; // 同一来源两次内部信号的最小间隔
const INTERNAL_LAST_AT_CAP = 1000;      // 冷却账本条目上限：超过才清扫，平时零开销

// 情绪信号（语义类型）→ 7 维目标映射：值为该维的权重，权重越大越接近满值。
// angry 归到 sad+anxious；jealous 略带 anxious；calm 只在真正平静时生效。
const SIGNAL_TARGET_MAP = {
  happy: { happy: 1 },
  sad: { sad: 1 },
  shy: { shy: 1 },
  anxious: { anxious: 1 },
  jealous: { jealous: 1, anxious: 0.5 },
  dependent: { dependent: 1 },
  angry: { sad: 1, anxious: 0.75 },
  calm: { calm: 1 }
};

function clamp01(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(1, num));
}

// 读进化参数：未登记返回 null，此时回落到代码默认值。
// 注意 0 是合法值（如滞回 0 = 纯 argmax），不能用 `|| 默认值` 这种写法兜底。
function paramOf(name, fallback) {
  const raw = evolutionParams.get(name);
  if (raw === null || raw === undefined) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) ? num : fallback;
}

// 归一化一条 7 维向量：缺字段/非法值一律回落到 fallback
function normalizeVector(raw, fallback) {
  const out = {};
  EMOTIONS.forEach((emotion) => {
    const value = raw && Number.isFinite(Number(raw[emotion])) ? Number(raw[emotion]) : fallback[emotion];
    out[emotion] = clamp01(value);
  });
  return out;
}

class EmotionModule {
  constructor() {
    // 每档状态：{ fast, slow, baseline, history, fastAt, slowAt, baselineAt }
    this.states = {};
    // 内部信号节流：记录「某个来源 × 某档」上次写入的时间
    this.internalLastAt = {};
    // 主导情绪滞回：记住上一轮的主角，避免 argmax 每轮翻面（阈值与冷却走 evolutionParams）
    this.lastDominant = {};
    // 自适应滞回的冷却计数：key → 还剩几轮锁定，切换后重置
    this.switchCooldown = {};
    // 对象权重提供者（自调权重表）：按对话对象 userId 返回 0~1 的关切权重
    this.weightProvider = null;
    this.load();
  }

  // 接消费点：由宿主注入「按对象取权重」的函数；未注入或返回空按中性处理
  setWeightProvider(provider) {
    this.weightProvider = typeof provider === 'function' ? provider : null;
  }

  // 把对象权重换成快慢层倍率：默认权重 0.5 对应 1.0（完全不改旧行为），
  // 权重 0.05~1 映射到倍率 0.55~1.5——越在意的人，快层被推得越满、慢层回写越深。
  weightFactor(sessionId, userId) {
    if (typeof this.weightProvider !== 'function') return 1;
    try {
      const raw = this.weightProvider(userId, sessionId);
      if (raw === null || raw === undefined || raw === '') return 1;
      const weight = Number(raw);
      if (!Number.isFinite(weight)) return 1;
      return 0.5 + Math.max(0, Math.min(1, weight));
    } catch (error) {
      console.warn('[情绪] 读取对象权重失败，按中性倍率处理:', error.message);
      return 1;
    }
  }

  // 情绪按「角色会话 × 用户」二维分档：同一角色下不同登录用户各存一份，互不影响
  // key 格式：sessionId|userId；userId 缺省 default
  buildKey(sessionId, userId) {
    const sid = sessionId || 'default';
    const uid = (typeof userId === 'string' && userId.trim()) ? userId.trim() : 'default';
    return `${sid}|${uid}`;
  }

  // —— 持久化 ——

  load() {
    try {
      if (!fs.existsSync(STORAGE_PATH)) return;
      const parsed = JSON.parse(fs.readFileSync(STORAGE_PATH, 'utf8'));
      // 滞回记忆一并恢复：否则重启后第一轮又退回纯 argmax，主导情绪会突然跳一次
      const last = parsed && parsed.lastDominant && typeof parsed.lastDominant === 'object'
        ? parsed.lastDominant
        : null;
      if (last) {
        Object.entries(last).forEach(([key, value]) => {
          if (typeof value === 'string' && EMOTIONS.includes(value)) this.lastDominant[key] = value;
        });
      }
      const stored = parsed && parsed.states && typeof parsed.states === 'object' ? parsed.states : null;
      if (!stored) return;
      Object.entries(stored).forEach(([key, raw]) => {
        if (!raw || typeof raw !== 'object') return;
        const now = Date.now();
        this.states[key] = {
          fast: normalizeVector(raw.fast, DEFAULT_FAST),
          slow: normalizeVector(raw.slow, DEFAULT_BASELINE),
          baseline: normalizeVector(raw.baseline, DEFAULT_BASELINE),
          drift: normalizeVector(raw.drift, ZERO_VECTOR),
          history: Array.isArray(raw.history) ? raw.history.slice(-HISTORY_LIMIT) : [],
          fastAt: Number.isFinite(raw.fastAt) ? raw.fastAt : now,
          slowAt: Number.isFinite(raw.slowAt) ? raw.slowAt : now,
          baselineAt: Number.isFinite(raw.baselineAt) ? raw.baselineAt : now
        };
      });
    } catch (error) {
      console.error('[情绪] 状态读取失败，改用空档:', error.message);
    }
  }

  save() {
    try {
      // 原子写：先写临时文件再 rename，崩溃/断电时不会留下半截 JSON 导致下次读取失败
      // lastDominant 跟着一起落盘：重启后主导情绪才能接着上一轮，而不是重新 argmax 跳一次
      writeJsonAtomicSync(STORAGE_PATH, { version: 1, states: this.states, lastDominant: this.lastDominant });
    } catch (error) {
      console.error('[情绪] 状态落盘失败:', error.message);
    }
  }

  // 取得某档状态；不存在则初始化一份
  getEmotionState(sessionId, userId) {
    const key = this.buildKey(sessionId, userId);
    if (!this.states[key]) {
      const now = Date.now();
      this.states[key] = {
        fast: { ...DEFAULT_FAST },
        slow: { ...DEFAULT_BASELINE },
        baseline: { ...DEFAULT_BASELINE },
        drift: { ...ZERO_VECTOR },
        history: [],
        fastAt: now,
        slowAt: now,
        baselineAt: now
      };
    }
    return this.states[key];
  }

  // —— 时间投影（纯读取，不写回；避免「看一眼就掉一档」）——

  // 把一层按半衰期朝其目标投影到 now
  projectLayer(current, target, halfLifeMs, lastAt, now) {
    const factor = Math.pow(0.5, Math.max(0, now - lastAt) / halfLifeMs);
    const out = {};
    EMOTIONS.forEach((emotion) => {
      out[emotion] = target[emotion] + (current[emotion] - target[emotion]) * factor;
    });
    return out;
  }

  // 快/慢都朝基线回落，基线则朝慢层缓漂 → 长期看基线被事件改写，回不到原来。
  // 慢层与基线是互相牵引的耦合系统，必须联立求解，不能一层层各自投影：
  // 若先让慢层落回旧基线、再让基线去追已经衰完的慢层，长间隔会把「基线漂移」整段抹掉。
  // 联立 dS/dt = -a(S-B)、dB/dt = -b(B-S)（a=慢层速率，b=基线速率）有解析解：
  //   D(t) = D0·e^{-(a+b)t}
  //   S(t) = S0 − a·D0·(1−e^{-(a+b)t})/(a+b)
  //   B(t) = S(t) − D(t)
  // 长时间后二者收敛到同一偏移平衡点 S0 − a·D0/(a+b)，该点通常不为 0 → 回不到原样成立。
  projectState(state, now) {
    const dt = Math.max(0, now - state.slowAt);
    const a = Math.LN2 / this.slowHalfLifeMs();
    const b = Math.LN2 / this.baselineHalfLifeMs();
    const x = (a + b) * dt;
    const decay = Math.exp(-x);
    const u = (-Math.expm1(-x)) / (a + b); // 数值稳定的 (1−e^{-x})/(a+b)
    const slow = {};
    const baseline = {};
    EMOTIONS.forEach((emotion) => {
      const s0 = state.slow[emotion];
      const d0 = s0 - state.baseline[emotion];
      const s1 = s0 - a * d0 * u;
      slow[emotion] = clamp01(s1);
      baseline[emotion] = clamp01(s1 - d0 * decay);
    });
    // 快层朝「慢层」回落（而非直接跳回长期基线）：此刻心情回落到最近心境，
    // 这样短时间多次同向互动能在快层累积，而不是每次都被打回基线。
    const fast = this.projectLayer(state.fast, slow, this.fastHalfLifeMs(), state.fastAt, now);
    return { fast, slow, baseline };
  }

  // 把投影结果落盘并推进时间基准（只有写路径会调用）
  advanceState(state) {
    const now = Date.now();
    const projected = this.projectState(state, now);
    state.fast = projected.fast;
    state.slow = projected.slow;
    state.baseline = projected.baseline;
    state.fastAt = now;
    state.slowAt = now;
    state.baselineAt = now;
  }

  // 按真实经过时间把情绪投影到此刻（只算不写回）
  projectEmotions(sessionId = 'default', userId = 'default', now = Date.now()) {
    return this.projectState(this.getEmotionState(sessionId, userId), now).fast;
  }

  // 滞回式 argmax：只有在「刚切换过」的冷却窗口内，挑战者才必须领先 hysteresis。
  // 纯 argmax 会让主导情绪每轮翻面（实测游程 3.8 轮）；但固定阈值又不分场合地锁死
  // （实测游程被抬到 9.4，情绪不再响应输入）。所以改成冷却窗口：刚变过就稳住，窗口外放开。
  dominantOf(vector, previous = null, hysteresis = 0, cooldownLeft = 0) {
    let maxEmotion = 'calm';
    let maxIntensity = vector.calm;
    EMOTIONS.forEach((emotion) => {
      if (vector[emotion] > maxIntensity) {
        maxEmotion = emotion;
        maxIntensity = vector[emotion];
      }
    });
    if (previous && previous !== maxEmotion && hysteresis > 0 && cooldownLeft > 0) {
      const current = Number(vector[previous]);
      if (Number.isFinite(current) && current + hysteresis >= maxIntensity) {
        return previous;
      }
    }
    return maxEmotion;
  }

  // 冷却轮数：0 等于关掉滞回
  cooldownTurns() {
    return Math.max(0, Math.round(paramOf('hysteresisCooldown', 2)));
  }

  // 统一解析主导情绪并维护冷却窗口：切换发生后锁住 cooldown 轮，未切换则逐轮递减。
  // calculateEmotion 与 getDominantEmotion 都走这里，避免两处逻辑分叉。
  resolveDominant(vector, key) {
    const previous = this.lastDominant[key] || null;
    const left = this.switchCooldown[key] || 0;
    const dominant = this.dominantOf(vector, previous, this.hysteresis(), left);
    if (previous && dominant !== previous) {
      this.switchCooldown[key] = this.cooldownTurns();
    } else if (left > 0) {
      this.switchCooldown[key] = left - 1;
    }
    this.lastDominant[key] = dominant;
    return dominant;
  }

  // 当前生效的滞回阈值：进化参数未登记或非法时回落到 0.05
  hysteresis() {
    const value = Number(evolutionParams.get('emotionHysteresis'));
    return Number.isFinite(value) ? value : 0.05;
  }

  // 三层时间常数走进化参数，运行时改 data/evolution/params.json 即可生效，无需改源码。
  // 默认值取舍来自真实消息间隔：中位 1.1 分钟、P75 8.6、P90 62.8——
  // 原来的 8 分钟半衰期会让四分之一的轮次情绪砍半、十分之一几乎重置。
  fastHalfLifeMs() {
    return paramOf('fastHalfLifeMin', 40) * 60 * 1000;
  }

  slowHalfLifeMs() {
    return paramOf('slowHalfLifeDays', 5) * 86400000;
  }

  baselineHalfLifeMs() {
    return paramOf('baselineHalfLifeDays', 21) * 86400000;
  }

  // 获取主导情绪：带上轮主角与冷却窗口，冷却中短暂的情绪抬升不会立刻抢走主导
  getDominantEmotion(sessionId = 'default', userId = 'default') {
    const key = this.buildKey(sessionId, userId);
    return this.resolveDominant(this.projectEmotions(sessionId, userId), key);
  }

  // 返回**稀疏目标**：只含本轮被命中的维度，其余交给时间衰减。
  // 不能以 baseline 为底——baseline 会被事件改写，用它作底等于让情绪「自己续命」：
  // 负面事件抬高 baseline 后，下一轮的底也跟着高，悲伤不需要新刺激就能自维持
  // （实测 20 轮纯正向之后 sad 反而从 0.256 涨到 0.451）。
  targetFromInput(inputValue) {
    const target = {};
    if (inputValue > 0.5) {
      target.happy = 0.9;
    } else if (inputValue < -0.3) {
      target.sad = 0.8;
      target.anxious = 0.6;
    } else if (inputValue > 0.3) {
      target.happy = 0.6;
    } else if (inputValue > 0) {
      target.happy = 0.45;
    }
    return target;
  }

  // 由情绪信号列表推出稀疏目标向量：按语义类型映射到 7 维，取各维最大值（支持复合情绪）。
  // 目标值 = 0.5 + 0.45×intensity×weight；未命中的维度不出现在结果里，由衰减负责。
  // 出现非 calm 信号时把 calm 目标压到 0：平静感当轮退位——否则残留的高位 calm（衰减后≈0.5+）
  // 会在单轮内压死任何新情绪（实测 43% 的强信号轮主导仍是 calm）。
  targetFromSignal(signals) {
    const target = {};
    if (!Array.isArray(signals) || signals.length === 0) return target;
    let hasNonCalm = false;
    signals.forEach((signal) => {
      const map = SIGNAL_TARGET_MAP[signal?.type];
      if (!map) return;
      const raw = Number(signal.intensity);
      const intensity = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0.5;
      if (signal?.type !== 'calm') hasNonCalm = true;
      Object.entries(map).forEach(([emotion, weight]) => {
        const level = 0.5 + 0.45 * intensity * weight;
        target[emotion] = Math.max(target[emotion] || 0, level);
      });
    });
    if (hasNonCalm) target.calm = 0;
    return target;
  }

  // 更新情绪
  updateEmotion(inputValue, sessionId = 'default', userId = 'default', signals = null) {
    const state = this.getEmotionState(sessionId, userId);
    // 重逢判定必须在投影之前：advanceState 会把 fastAt 推到 now，间隔信息随后就没了
    const gapMs = Date.now() - Number(state.fastAt || Date.now());
    // 先把旧情绪按真实经过时间落到此刻，再叠加本次的变化
    this.advanceState(state);
    // 对象权重倍率（自调权重表）：中性 1.0；快层步长、慢层回写、重逢回弹都乘它
    const factor = this.weightFactor(sessionId, userId);
    // 久别重逢：间隔够长且关系分够高时，给快层一次正向回弹（只动快层）
    this.applyReunion(state, gapMs, factor);

    const value = Number.isFinite(Number(inputValue)) ? Number(inputValue) : 0;
    // 有情绪信号则按类型驱动对应维度；否则回退到标量倾向值（向后兼容旧调用方）
    const target = Array.isArray(signals) && signals.length > 0
      ? this.targetFromSignal(signals)
      : this.targetFromInput(value);

    const gain = paramOf('emotionFilterGain', FILTER_GAIN);
    const theta = paramOf('ouDriftTheta', OU_THETA);
    const sigma = paramOf('ouDriftSigma', NOISE_SIGMA);
    EMOTIONS.forEach((emotion) => {
      // 一阶滤波：只推进本轮被命中的维度，未命中的交给时间衰减
      if (emotion in target) {
        const diff = target[emotion] - state.fast[emotion];
        // 倍率只加速收敛、不越过目标：factor > 1 时单轮步长可能超过 diff，
        // 直接相加会跨过 target 被 clamp01 顶满，高权重对象反而失去梯度
        const rawStep = gain * factor * diff;
        const step = factor > 1
          ? Math.max(-Math.abs(diff), Math.min(Math.abs(diff), rawStep))
          : rawStep;
        state.fast[emotion] = clamp01(state.fast[emotion] + step);
      }
      // OU 随机漂移：dx = −θ·x·dt + σ·dW，离散化为 x ← (1−θ)x + σ·N(0,1)
      // 原来的 ±0.008 是独立白噪声，与轮次间隔无关，看起来是「原地抖」而不是「心情游走」；
      // OU 的回归项让噪声不会累积跑飞，上限 DRIFT_LIMIT 再兜一层底。
      const drift = (1 - theta) * (state.drift[emotion] || 0) + sigma * (Math.random() * 2 - 1);
      state.drift[emotion] = Math.max(-DRIFT_LIMIT, Math.min(DRIFT_LIMIT, drift));
      state.fast[emotion] = clamp01(state.fast[emotion] + state.drift[emotion]);
    });

    // 快层偏离慢层超过阈值才回写慢层：小波动不惊动长期底色。
    // 另加两条约束，都是慢层动力学诊断出来的真问题：
    //   ① 单轮封顶：不封顶时 50 轮正向就把周级底色从 0.10 推到 0.70，等于二十句话改写关系；
    //   ② 对立维抵消：原来 7 维各自独立回写，负面只抬高 sad、不压低 happy，
    //      结果被伤过之后 happy 与 sad 同时高位，主导情绪随机跳。
    const writeThreshold = paramOf('slowWriteThreshold', SLOW_WRITE_THRESHOLD);
    const writeGain = paramOf('slowWriteGain', SLOW_WRITE_GAIN) * factor;
    const slowStepCap = paramOf('slowStepCap', SLOW_STEP_CAP);
    // 封顶乘倍率但只给 1.25 倍余量：权重越高刻得越深，同时保住「防改写」的天花板
    const stepCap = Math.min(slowStepCap * factor, slowStepCap * SLOW_STEP_CAP_HEADROOM);
    const coupling = paramOf('oppositeCoupling', OPPOSITE_COUPLING);
    const negBias = paramOf('negativeBias', 2);
    EMOTIONS.forEach((emotion) => {
      // 只回写本轮真实发生的情绪：快层残留（衰减中的旧情绪）不得改写长期底色。
      // 否则会出现「负面续命」——20 轮纯正向里，上一轮残留的 sad 仍在推动 slow.sad 上涨。
      if (!(emotion in target)) return;
      const diff = state.fast[emotion] - state.slow[emotion];
      if (Math.abs(diff) <= writeThreshold) return;
      let step = Math.max(-stepCap, Math.min(stepCap, writeGain * diff));
      // 负面加权：难过/焦虑/吃醋往上推时放大，正向保持原速
      if (step > 0 && NEGATIVE_EMOTIONS.has(emotion)) step *= Math.max(1, negBias);
      state.slow[emotion] = clamp01(state.slow[emotion] + step);
      const opposite = OPPOSITE_EMOTION[emotion];
      if (opposite && step > 0) {
        state.slow[opposite] = clamp01(state.slow[opposite] - step * coupling);
      }
    });

    state.history.push({ emotions: { ...state.fast }, timestamp: Date.now() });
    if (state.history.length > HISTORY_LIMIT) {
      state.history.shift();
    }
    this.save();
  }

  // 久别重逢：久未开口后重新说话，气氛该往上提一点，而不是接着上次的余温继续冷。
  // 关系分用慢层的愉悦 + 依赖做代理（长期越正向越强），回弹只动快层、绝不回写慢层——
  // 重逢是一次短暂的心情上扬，不是长期底色改写。
  applyReunion(state, gapMs, factor = 1) {
    const gapHours = paramOf('reunionGapHours', 12);
    const boostBase = paramOf('reunionBoost', 0.08);
    if (!(boostBase > 0) || !(gapMs > gapHours * 3600000)) return { applied: false };
    const relation = clamp01(state.slow.happy + state.slow.dependent * 0.5 + 0.3);
    const scale = Number.isFinite(factor) ? factor : 1;
    const boost = boostBase * relation * scale;
    state.fast.happy = clamp01(state.fast.happy + boost);
    state.fast.dependent = clamp01(state.fast.dependent + boost * 0.6);
    state.fast.sad = clamp01(state.fast.sad - boost * 0.4);
    state.fast.anxious = clamp01(state.fast.anxious - boost * 0.4);
    return { applied: true, boost };
  }

  // 内部信号开关：默认关，须显式开启。每次调用实时读环境变量，便于运行时开关与测试。
  isInternalSignalEnabled() {
    return process.env.INTERNAL_SIGNAL_ENABLED === 'true';
  }

  // 施加一条「内部信号」：角色自身行为（如自主发言被冷落 / 被回应）回流成情绪涟漪。
  // 与外部输入的五重隔离：①默认关；②只认已知信号类型；③单次强度封顶；④同一来源有冷却；
  // ⑤只推快层、绝不回写慢层。任何一步不满足都不写状态，返回 applied:false 并说明原因。
  applyInternalSignal(signal, { sessionId = 'default', userId = 'default', source = 'internal' } = {}) {
    if (!this.isInternalSignalEnabled()) {
      return { applied: false, reason: 'disabled' };
    }
    const type = signal && signal.type;
    if (!SIGNAL_TARGET_MAP[type]) {
      return { applied: false, reason: 'unknown-signal' };
    }
    const now = Date.now();
    const key = `${this.buildKey(sessionId, userId)}#${source}`;
    if (now - (this.internalLastAt[key] || 0) < INTERNAL_COOLDOWN_MS) {
      return { applied: false, reason: 'cooldown' };
    }
    const raw = Number(signal.intensity);
    const intensity = Math.min(evolutionParams.get('internalIntensityCap'), Number.isFinite(raw) ? Math.max(0, raw) : 0);
    if (!(intensity > 0)) {
      return { applied: false, reason: 'zero-intensity' };
    }

    const state = this.getEmotionState(sessionId, userId);
    this.advanceState(state);

    const target = this.targetFromSignal([{ type, intensity }]);
    const gain = evolutionParams.get('internalFilterGain');
    EMOTIONS.forEach((emotion) => {
      if (!(emotion in target)) return;
      const next = state.fast[emotion] + gain * (target[emotion] - state.fast[emotion]);
      const noise = (Math.random() * 2 - 1) * NOISE_SIGMA;
      state.fast[emotion] = clamp01(next + noise);
    });
    // 刻意不跑慢层回写：内部信号只掀快层涟漪，不动周级底色

    state.history.push({ emotions: { ...state.fast }, timestamp: now, origin: 'internal', source });
    if (state.history.length > HISTORY_LIMIT) {
      state.history.shift();
    }
    this.internalLastAt[key] = now;
    this.pruneInternalLastAt(now);
    this.save();
    return { applied: true, type, intensity, source };
  }

  // 冷却账本清扫：只保留仍在冷却窗口内的记录——过期的既不再拦人，也没必要留着。
  // 平时条目不多时零开销（仅比一次长度），超过上限才真正遍历回收，保证账本有界。
  pruneInternalLastAt(now = Date.now()) {
    const keys = Object.keys(this.internalLastAt);
    if (keys.length <= INTERNAL_LAST_AT_CAP) return;
    keys.forEach((k) => {
      if (now - this.internalLastAt[k] >= INTERNAL_COOLDOWN_MS) delete this.internalLastAt[k];
    });
  }

  // 计算情绪状态（只读状态层，不改情绪数值；但会推进主导情绪的滞回记忆）
  calculateEmotion(sessionId = 'default', userId = 'default') {
    const now = Date.now();
    const key = this.buildKey(sessionId, userId);
    const { fast, slow } = this.projectState(this.getEmotionState(sessionId, userId), now);
    // 快层主导走自适应滞回：这里是 output.js 注入提示词、网页状态接口的共同来源，
    // 若仍用纯 argmax，滞回等于只挂在没人调用的 getDominantEmotion 上，注入的情绪照样每轮翻面。
    const dominantEmotion = this.resolveDominant(fast, key);
    const slowEmotion = this.dominantOf(slow);
    return {
      type: dominantEmotion,
      intensity: fast[dominantEmotion],
      timestamp: now,
      // 慢层心境：供提示词注入「最近这段时间」的长期语气
      slow: { type: slowEmotion, intensity: slow[slowEmotion] }
    };
  }

  // 慢层心境（单独取用）
  getSlowMood(sessionId = 'default', userId = 'default', now = Date.now()) {
    const slow = this.projectState(this.getEmotionState(sessionId, userId), now).slow;
    const type = this.dominantOf(slow);
    return { type, intensity: slow[type] };
  }

  // 获取情绪历史
  getEmotionHistory(sessionId = 'default', userId = 'default') {
    return this.getEmotionState(sessionId, userId).history;
  }

  // 获取当前情绪状态（按时间投影到此刻，同样不写回）
  getCurrentEmotions(sessionId = 'default', userId = 'default') {
    return this.projectEmotions(sessionId, userId);
  }

  // 重置情绪状态
  resetEmotions(sessionId = 'default', userId = 'default') {
    const key = this.buildKey(sessionId, userId);
    delete this.states[key];
    this.getEmotionState(sessionId, userId);
    this.save();
  }
}

module.exports = EmotionModule;

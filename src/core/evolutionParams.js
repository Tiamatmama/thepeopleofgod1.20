/**
 * 进化参数外置层（沙箱进化闸 · 参数档）
 *
 * 背景：原本「可进化参数」全是写死在 src 里的 const（如 emotion.js 的
 * INTERNAL_FILTER_GAIN）。若闸门直接改这些常量，等于自动改源码。
 * 因此照抄 globalConfig.js 的既有模式，把参数抽成一层 data 覆盖层：
 *   默认值仍留在代码里（PARAM_SPECS[].default），运行时先查
 *   data/evolution/params.json，有覆盖就用覆盖值。
 *
 * 于是「参数过闸自动生效」= 写一个 data JSON，一个字的源码都不用动；
 * 「回滚」= 删掉覆盖项，回到代码默认值。
 *
 * 只认登记在 PARAM_SPECS 里的名字；未登记的一律忽略——杜绝瞎改。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { writeJsonAtomicSync } = require('../storage/atomicWrite');

// 参数登记表：name → { module, default, min, max, label, description }
// module 用于面板分组与闸门白名单；default 必须与源码常量保持一致。
const PARAM_SPECS = {
    internalFilterGain: {
        module: 'emotion',
        default: 0.08,
        min: 0.01,
        max: 0.4,
        label: '内部信号滤波步长',
        description: '角色自身行为回流给情绪带来的涟漪强度，越大越敏感'
    },
    internalIntensityCap: {
        module: 'emotion',
        default: 0.35,
        min: 0.05,
        max: 1,
        label: '内部信号强度上限',
        description: '单次内部信号能推动情绪的最大强度'
    },
    emotionHysteresis: {
        module: 'emotion',
        default: 0.03,
        min: 0,
        max: 0.5,
        label: '主导情绪滞回',
        description: '刚切换主导后的冷却窗口内，挑战者要领先多少才允许再换；窗口外直接 argmax'
    },
    hysteresisCooldown: {
        module: 'emotion',
        default: 1,
        min: 0,
        max: 10,
        label: '滞回冷却轮数',
        description: '主导情绪切换后锁定的轮数：0 等于关掉滞回（每轮纯 argmax），越大越不容易连着翻面。固定阈值实测会把平均游程从 5.9 抬到 9.4，改成冷却窗口后只锁住刚变过的那几轮；实测冷却 1 轮最贴输入（run 6.59 vs 输入 5.52）'
    },
    fastHalfLifeMin: {
        module: 'emotion',
        default: 8,
        min: 2,
        max: 240,
        label: '快层半衰期（分钟）',
        description: '这一轮的心情多久衰减一半。对照实验结论：40 分钟会与滞回叠加成双重平滑（run 9.38，比输入的 5.52 高 70%），8 分钟配自适应冷却最贴真实轨迹（repeat 0.881 / run 6.59）'
    },
    slowHalfLifeDays: {
        module: 'emotion',
        default: 5,
        min: 1,
        max: 60,
        label: '慢层半衰期（天）',
        description: '整体心境的回落速度：一次吵架影响到多久'
    },
    baselineHalfLifeDays: {
        module: 'emotion',
        default: 21,
        min: 1,
        max: 365,
        label: '基线漂移半衰期（天）',
        description: '长期底色被事件改写后多久稳定下来；越大越「回不到原来」'
    },
    emotionFilterGain: {
        module: 'emotion',
        default: 1,
        min: 0.05,
        max: 1,
        label: '快层滤波步长',
        description: '一次事件朝目标走多远。对照实验结论：快层不该平滑——0.35 会让引擎比输入明显更连贯（run 6.59 vs 5.52），1 时几乎完全贴住输入（0.843/5.32）。惯性由慢层与冷却窗口负责，不是靠快层拖延'
    },
    slowWriteThreshold: {
        module: 'emotion',
        default: 0.20,
        min: 0.02,
        max: 0.5,
        label: '慢层回写阈值',
        description: '快层偏离慢层多少才允许改写长期底色；对照实验中 0.12 配合长半衰期会放大惯性，0.20 最贴输入'
    },
    slowWriteGain: {
        module: 'emotion',
        default: 0.18,
        min: 0.02,
        max: 0.5,
        label: '慢层回写步长',
        description: '每次回写能推动长期底色多少；太小则长期关系不被事件改变'
    },
    slowStepCap: {
        module: 'emotion',
        default: 0.02,
        min: 0.005,
        max: 0.1,
        label: '慢层单轮封顶',
        description: '单轮最多推动长期底色多少。诊断发现不封顶时 50 轮正向就能把周级底色从 0.10 推到 0.70，等于「二十句话改写一段关系」'
    },
    oppositeCoupling: {
        module: 'emotion',
        default: 0.6,
        min: 0,
        max: 1,
        label: '对立维抵消系数',
        description: '愉悦上升时难过同比例下降（反之亦然）。原来 7 维各自独立回写，被伤过之后 happy 与 sad 会同时处于高位，主导情绪随机跳'
    },
    negativeBias: {
        module: 'emotion',
        default: 2,
        min: 1,
        max: 4,
        label: '负面加权',
        description: '难过/焦虑/吃醋推动长期底色的倍数。人类对负面事件更敏感，权重通常是对正向的 2~3 倍；原来两者对称，导致「十次伤害才抵得上一次开心」'
    },
    ouDriftTheta: {
        module: 'emotion',
        default: 0.15,
        min: 0,
        max: 0.9,
        label: 'OU 漂移回归速率',
        description: '情绪随机游走的均值回归强度：越大漂移越快回到 0，0 等于纯随机游走'
    },
    ouDriftSigma: {
        module: 'emotion',
        default: 0.012,
        min: 0,
        max: 0.05,
        label: 'OU 漂移强度',
        description: '每轮随机游走的步长；替代原来固定 ±0.008 的白噪声，让情绪自然游走而非原地抖动'
    },
    reunionGapHours: {
        module: 'emotion',
        default: 6,
        min: 1,
        max: 168,
        label: '重逢判定间隔（小时）',
        description: '超过这个间隔再说话算「久别重逢」。真实间隔分位：P90=1.05h、P95=5.23h、P99=41.5h——原来的 12h 只覆盖 2% 的轮次，6h 覆盖约 5%，正好落在「隔夜/隔半天」这个真实场景'
    },
    reunionBoost: {
        module: 'emotion',
        default: 0.08,
        min: 0,
        max: 0.3,
        label: '重逢回弹幅度',
        description: '重逢时愉悦/依赖抬升、难过/焦虑压低的基准量，实际按关系强度缩放'
    }
};

function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
}

class EvolutionParams {
    constructor(options = {}) {
        const root = (options && options.root) || path.join(__dirname, '..', '..');
        this.file = path.join(root, 'data', 'evolution', 'params.json');
        this.overrides = this.loadOverrides();
    }

    // 读覆盖层：越界值夹到边界，非法值/未登记名字一律丢弃
    loadOverrides() {
        try {
            if (!fs.existsSync(this.file)) return {};
            const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
            const values = (raw && raw.params) || {};
            const clean = {};
            Object.keys(values).forEach((name) => {
                const spec = PARAM_SPECS[name];
                if (!spec) return;
                const num = Number(values[name]);
                if (!Number.isFinite(num)) return;
                clean[name] = clamp(num, spec.min, spec.max);
            });
            return clean;
        } catch (error) {
            console.error('[进化参数] 读取失败，改用代码默认值:', error.message);
            return {};
        }
    }

    // 取当前生效值：登记在册才认，未登记返回 null
    get(name) {
        const spec = PARAM_SPECS[name];
        if (!spec) return null;
        if (Object.prototype.hasOwnProperty.call(this.overrides, name)) {
            return this.overrides[name];
        }
        return spec.default;
    }

    has(name) {
        return !!PARAM_SPECS[name];
    }

    // 写覆盖值：越界夹到边界；未登记或非法值返回 null（不写）
    set(name, value) {
        const spec = PARAM_SPECS[name];
        if (!spec) return null;
        const num = Number(value);
        if (!Number.isFinite(num)) return null;
        this.overrides[name] = clamp(num, spec.min, spec.max);
        this.persist();
        return this.overrides[name];
    }

    // 抹掉某个参数（或全部）的覆盖，回到代码默认值
    reset(name) {
        if (name) {
            delete this.overrides[name];
        } else {
            this.overrides = {};
        }
        this.persist();
        return this.list();
    }

    // 快照 / 回滚：给闸门做「改坏了能退回去」用
    snapshot() {
        return { params: { ...this.overrides } };
    }

    restore(snapshot) {
        const incoming = (snapshot && snapshot.params) || {};
        this.overrides = {};
        Object.keys(incoming).forEach((name) => {
            const spec = PARAM_SPECS[name];
            const num = Number(incoming[name]);
            if (!spec || !Number.isFinite(num)) return;
            this.overrides[name] = clamp(num, spec.min, spec.max);
        });
        this.persist();
        return this.list();
    }

    // 对外清单：当前值 / 默认值 / 边界 / 是否被覆盖，供面板与闸门展示
    list() {
        return Object.keys(PARAM_SPECS).map((name) => {
            const spec = PARAM_SPECS[name];
            const overridden = Object.prototype.hasOwnProperty.call(this.overrides, name);
            return {
                name,
                module: spec.module,
                label: spec.label,
                description: spec.description,
                min: spec.min,
                max: spec.max,
                default: spec.default,
                value: overridden ? this.overrides[name] : spec.default,
                overridden
            };
        });
    }

    persist() {
        try {
            fs.mkdirSync(path.dirname(this.file), { recursive: true });
            writeJsonAtomicSync(this.file, { params: { ...this.overrides } });
        } catch (error) {
            console.error('[进化参数] 保存失败:', error.message);
        }
    }
}

// 进程内单例：消费点（如 emotion.js）与闸门共用同一个实例，
// 于是闸门 promote 后消费点立刻读到新值（跨进程需重启，见定稿 §7）。
const instance = new EvolutionParams();

module.exports = { EvolutionParams, PARAM_SPECS, instance };

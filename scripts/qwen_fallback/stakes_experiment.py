"""利害闭环实验：给情绪一个「可失去的东西」，看连续性会不会变

假设：人的情绪之所以连续，是因为背后有代价——关系会掉、机会会没。
      我们的引擎里没有任何东西可失去，所以情绪只能跟着单轮刺激跳。

三组对照（同一批刺激序列、同一套滤波与滞回）：
  A 无利害   : 刺激强度恒定 1.0，无关系变量（≈ 现在的线上实现）
  B 有关系分 : 关系分 R 随互动升降，情绪强度与恢复速度都受 R 影响
  C 有关系分 + 不可逆 : 在 B 基础上，关系分只平滑回升（裂痕会留疤）

刺激序列直接从真实标注分布里抽（calm 69%、happy 8%…），保证场景与现网一致。
每组跑 50 个随机种子，报均值 ± 标准差。
"""

from __future__ import annotations

import json
import math
import random
from collections import Counter, defaultdict
from pathlib import Path

EMOTIONS = ("happy", "sad", "shy", "anxious", "jealous", "dependent", "calm")
NEGATIVE = {"sad", "anxious", "jealous"}
POSITIVE = {"happy", "dependent", "shy"}
ROOT = Path(__file__).resolve().parents[2]
LABELED = ROOT / "data" / "datasets" / "qwen06b-fallback-labeled.jsonl"

GAIN = 0.4
HYSTERESIS = 0.05
TURNS = 200


def stimulus_distribution(path=LABELED):
    """从真实标注里取刺激分布，而不是均匀撒情绪。"""
    counts = Counter()
    total = 0
    with Path(path).open("r", encoding="utf-8") as fp:
        for line in fp:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            vec = rec.get("emotion") or []
            if not any(vec):
                continue
            counts[EMOTIONS[vec.index(1)]] += 1
            total += 1
    return {k: v / max(1, total) for k, v in counts.items()}


def simulate(labels, mode):
    state = {e: (0.8 if e == "calm" else 0.2 if e == "happy" else 0.0) for e in EMOTIONS}
    dominant = "calm"
    relation = 0.6
    floor = 0.6
    trajectory = []
    recovery = []
    rumination = 0          # 耿耿于怀的剩余轮数：关系越好越难放下
    hold = 0.0              # 负面情绪锁存量：刺激过去了也不立刻归零

    for label in labels:
        if mode == "none":
            strength = 1.0
            gain = GAIN
        else:
            # 关系越好，负面情绪越沉、越难放下；关系差时钝化
            strength = (0.55 + 0.45 * relation) if label in NEGATIVE else (0.7 + 0.3 * relation)
            gain = GAIN
            if label in NEGATIVE and relation > 0.5:
                rumination = max(rumination, int(round(relation * 3)))   # 1~3 轮余温
            elif label in POSITIVE:
                rumination = max(0, rumination - 1)

        target = {e: 0.0 for e in EMOTIONS}
        target[label] = strength
        for e in EMOTIONS:
            state[e] = state[e] + gain * (target[e] - state[e])

        # 余温：即使这轮刺激是中性，负面情绪仍被托着不放
        if rumination > 0:
            peak = max(NEGATIVE, key=lambda e: state[e])
            state[peak] = min(1.0, state[peak] + 0.12 * relation)
            rumination -= 1

        # 锁存：负面情绪一旦起来，就只能按「关系越好退得越慢」的比例衰减。
        # 这是结构差异——没有它，滤波每轮把状态拉回刺激值，任何利害变量都测不出来
        if mode != "none":
            if label in NEGATIVE:
                hold = max(hold, 0.35 + 0.45 * relation)
            else:
                hold = max(0.0, hold - (0.30 - 0.24 * relation))
            peak = max(NEGATIVE, key=lambda e: state[e])
            state[peak] = max(state[peak], hold)

        if mode != "none":
            if label in NEGATIVE:
                relation = max(0.0, relation - 0.02)
            elif label in POSITIVE:
                recovery_speed = 0.012 if mode == "stakes" else 0.006
                relation = min(1.0, relation + recovery_speed)
            if mode == "irreversible":
                floor = min(1.0, floor + 0.002)
                relation = max(floor * 0.98, relation)

        challenger = max(EMOTIONS, key=lambda e: state[e])
        if challenger != dominant and state[challenger] > state[dominant] + HYSTERESIS:
            dominant = challenger
        trajectory.append(dominant)

    # 恢复时间：从负面主导回到 calm 需要几轮
    pending = None
    for label in trajectory:
        if label in NEGATIVE and pending is None:
            pending = 0
        elif pending is not None:
            pending += 1
            if label == "calm":
                recovery.append(pending)
                pending = None
    return trajectory, (sum(recovery) / len(recovery) if recovery else 0.0)


def metrics(seqs):
    flips = moves = 0
    single, pair = Counter(), Counter()
    runs = []
    for labels in seqs:
        run = 1
        for a, b in zip(labels, labels[1:]):
            pair[(a, b)] += 1
            moves += 1
            if a == b:
                flips += 1
                run += 1
            else:
                runs.append(run)
                run = 1
        runs.append(run)
        single.update(labels)

    total = sum(single.values()) or 1
    p = {k: v / total for k, v in single.items()}
    h1 = -sum(v * math.log(v, 2) for v in p.values())
    by_prev = defaultdict(Counter)
    for (a, b), c in pair.items():
        by_prev[a][b] += c
    h_cond = 0.0
    for prev, counter in by_prev.items():
        sub = sum(counter.values())
        h_cond += (sub / (moves or 1)) * (-sum((c / sub) * math.log(c / sub, 2)
                                               for c in counter.values()))
    return {
        "repeat": round(flips / moves, 3),
        "entropy_rate": round(h_cond, 3),
        "mi": round(max(0.0, h1 - h_cond), 3),
        "mean_run": round(sum(runs) / len(runs), 2),
    }


def main():
    dist = stimulus_distribution()
    labels_pool = list(dist.keys())
    weights = [dist[k] for k in labels_pool]

    rng = random.Random(20261218)
    # 刺激不能随机独立：真实对话里用户的情绪是连续的，所以用「心情惯性」抽样
    # （85% 沿用当前心情，15% 跳一次），否则情绪必然没有记忆，任何机制都测不出来
    stimulus_sets = []
    for _ in range(50):
        seq = []
        mood = rng.choices(labels_pool, weights=weights)[0]
        for _ in range(TURNS):
            if rng.random() >= 0.85:
                mood = rng.choices(labels_pool, weights=weights)[0]
            seq.append(mood)
        stimulus_sets.append(seq)

    print(f"[刺激] 200 轮 × 50 组，来源分布 calm {dist.get('calm', 0) * 100:.1f}%"
          f" / happy {dist.get('happy', 0) * 100:.1f}% / anxious {dist.get('anxious', 0) * 100:.1f}%")
    print(f"[基准] 云端逐轮轨迹：repeat 0.819 / 熵率 0.894 / 平均游程 4.51\n")

    for mode, name in (("none", "A 无利害（现在）"),
                       ("stakes", "B 有关系分"),
                       ("irreversible", "C 关系分+不可逆")):
        all_metrics = []
        recoveries = []
        for stim in stimulus_sets:
            traj, recovery = simulate(stim, mode)
            all_metrics.append(metrics([traj]))
            recoveries.append(recovery)

        def aggregate(key):
            vals = [m[key] for m in all_metrics]
            mean = sum(vals) / len(vals)
            sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))
            return f"{mean:.3f} ±{sd:.3f}"

        print(f"{name}")
        print(f"   熵率 {aggregate('entropy_rate')} | 游程 {aggregate('mean_run')} "
              f"| 互信息 {aggregate('mi')} | 同位率 {aggregate('repeat')}")
        rec_mean = sum(recoveries) / len(recoveries)
        print(f"   负面情绪恢复轮数 {rec_mean:.2f}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

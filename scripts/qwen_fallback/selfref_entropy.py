"""自指熵元胞（等效实现）—— 训练状态自调控 + 情感连续性检测

与普通元胞自动机的差别（按你的定义）：
  普通 CA：规则固定，状态被动演化。
  本实现：每步先算系统自身熵 H，再由 H 选本轮规则（死寂 / 混沌边缘 / 混沌），
          规则改变后演化出新状态，下一步 H 又变——闭环自指，没有任何固定 schedule。

它是一个**确定性反馈控制器**：给定同一初始状态与同一熵阀值，轨迹完全可复现，
所以既能当训练侧的优化器调度器，也能当情绪连续性的参照轨迹。

训练侧用法（等效迁移）：
    ca = SelfRefEntropyCA()
    for batch in loader:
        hint = ca.optimizer_hint(state_entropy_of(model_probe))   # lr / momentum / wd
        apply(hint); loss.backward(); opt.step()
        ca.step(current_state)      # 状态跟着走，下一轮规则由新熵决定

情感连续性检测：
    把每轮主导情绪压成 7 维向量当元胞状态，比较真实序列与 CA 轨迹的
    熵率、相邻延续率、转移矩阵 KL，判断「情绪是否连续演化」而不是随机跳变。
"""

from __future__ import annotations

import argparse
import json
import math
import random
from collections import Counter, defaultdict
from pathlib import Path

EMOTIONS = ("happy", "sad", "shy", "anxious", "jealous", "dependent", "calm")
ROOT = Path(__file__).resolve().parents[2]


def state_entropy(vec) -> float:
    """归一化香农熵：全 0 记 0（死寂），分布均匀记 1（完全混沌）。"""
    total = sum(max(0.0, float(v)) for v in vec)
    if total <= 0:
        return 0.0
    probs = [max(0.0, float(v)) / total for v in vec]
    h = -sum(p * math.log(p, 2) for p in probs if p > 0)
    return h / math.log(len(probs), 2)


class SelfRefEntropyCA:
    """规则由自身熵决定，不写死、不训练、无梯度。"""

    def __init__(self, size=len(EMOTIONS), low=0.18, high=0.62, seed=7):
        self.size = size
        self.low = low           # 低于此熵 = 死寂（无变化）
        self.high = high         # 高于此熵 = 完全混沌
        self.rng = random.Random(seed)
        self.state = [0.0] * size
        self.state[EMOTIONS.index("calm")] = 1.0   # 初始态：平静
        self.history = []

    def regime(self, h) -> str:
        if h < self.low:
            return "dead"
        if h > self.high:
            return "chaos"
        return "edge"

    def _neighbor_mean(self, i):
        left = self.state[(i - 1) % self.size]
        right = self.state[(i + 1) % self.size]
        return (left + right) / 2

    def step(self, hint_state=None):
        """推进一步。hint_state 给了就用它当本轮状态（训练侧传模型探针熵）。"""
        if hint_state is not None:
            self.state = [max(0.0, float(v)) for v in hint_state][: self.size]
        h = state_entropy(self.state)
        regime = self.regime(h)

        if regime == "dead":
            # 死寂：强扰动，把系统推出不动点（对应训练里学习率放大 + 加噪）
            eps = 0.35
            self.state = [
                (1 - eps) * s + eps * self.rng.random() for s in self.state
            ]
        elif regime == "edge":
            # 混沌边缘：只做局部耦合，保留结构（对应小步长 + 动量）
            alpha = 0.25
            self.state = [
                max(0.0, s + alpha * (self._neighbor_mean(i) - s))
                for i, s in enumerate(self.state)
            ]
        else:
            # 混沌：收紧分布（相对熵下降），把系统拉回混沌边缘。
            # 注意不能拉向均值——均值就是均匀分布，等于把熵顶到 1，永远出不了混沌。
            beta = 3.0
            sharpened = [max(s, 1e-9) ** beta for s in self.state]
            total = sum(sharpened) or 1.0
            self.state = [s / total for s in sharpened]

        total = sum(self.state) or 1.0
        self.state = [s / total for s in self.state]
        new_h = state_entropy(self.state)
        self.history.append({"h": round(h, 4), "regime": regime, "h_next": round(new_h, 4)})
        return {"regime": regime, "h": h, "h_next": new_h}

    def optimizer_hint(self, h=None):
        """把熵翻译成优化超参：这是「训练方式跟着变」的落点。"""
        h = state_entropy(self.state) if h is None else float(h)
        regime = self.regime(h)
        if regime == "dead":
            return {"regime": regime, "lr": 3e-3, "momentum": 0.0, "weight_decay": 0.0, "noise": 0.05}
        if regime == "edge":
            return {"regime": regime, "lr": 5e-4, "momentum": 0.9, "weight_decay": 1e-4, "noise": 0.0}
        return {"regime": regime, "lr": 5e-5, "momentum": 0.95, "weight_decay": 1e-3, "noise": 0.0}

    def run(self, steps=200):
        for _ in range(steps):
            self.step()
        return self.history


# ---------------------------------------------------------------- 情感连续性检测

def load_sequences(path):
    """按 session 分组、按 ts 排序，得到每轮的主导情绪序列。"""
    seqs = defaultdict(list)
    with Path(path).open("r", encoding="utf-8") as fp:
        for line in fp:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            vec = rec.get("emotion") or []
            if not any(vec):
                continue
            dominant = EMOTIONS[vec.index(1)]        # 多标签取第一命中位即可
            seqs[rec.get("session") or "?"].append((rec.get("ts") or 0, dominant))

    out = []
    for session, items in seqs.items():
        items.sort(key=lambda x: x[0])
        labels = [label for _, label in items]
        if len(labels) >= 3:                     # 至少三拍才算一条序列
            out.append(labels)
    return out


def continuity_metrics(seqs):
    """相邻延续率 + 熵率 + 转移矩阵。"""
    flips = moves = 0
    single = Counter()
    pair = Counter()
    for labels in seqs:
        for label in labels:
            single[label] += 1
        for a, b in zip(labels, labels[1:]):
            pair[(a, b)] += 1
            moves += 1
            if a == b:
                flips += 1

    total = sum(single.values()) or 1
    p_single = {k: v / total for k, v in single.items()}
    h_single = -sum(p * math.log(p, 2) for p in p_single.values())

    # 熵率 H(next|prev)：条件分布按 prev 归一
    by_prev = defaultdict(Counter)
    for (a, b), count in pair.items():
        by_prev[a][b] += count
    h_cond = 0.0
    for prev, counter in by_prev.items():
        subtotal = sum(counter.values())
        p_prev = subtotal / (moves or 1)
        h_cond += p_prev * (-sum((c / subtotal) * math.log(c / subtotal, 2)
                                 for c in counter.values()))

    return {
        "sessions": len(seqs),
        "moves": moves,
        "repeat_rate": round(flips / moves, 4) if moves else 0.0,
        "h_single": round(h_single, 4),
        "entropy_rate": round(h_cond, 4),
        "mutual_info": round(max(0.0, h_single - h_cond), 4),
    }


def ca_trajectory_stats(steps=400, seed=7):
    ca = SelfRefEntropyCA(seed=seed)
    ca.run(steps)
    regimes = Counter(item["regime"] for item in ca.history)
    entropies = [item["h"] for item in ca.history]
    return {
        "steps": steps,
        "regime_mix": dict(regimes),
        "entropy_min": round(min(entropies), 4),
        "entropy_max": round(max(entropies), 4),
        "entropy_mean": round(sum(entropies) / len(entropies), 4),
        "edge_ratio": round(regimes["edge"] / steps, 4),
    }


def load_benchmark_sequences(bench_dir=None):
    """读 data/benchmark-emotion/emo-*.json 的「主导轨迹」+ judge 情感连贯分。

    这批是云端跑基准时逐轮记下的情绪序列（20 轮），与训练集的单轮标注互相独立，
    用来交叉验证「情绪连续性」到底是数据问题还是判定问题。
    """
    bench_dir = Path(bench_dir or (ROOT / "data/benchmark-emotion"))
    seqs, judges = [], []
    for path in sorted(bench_dir.glob("emo-*.json")):
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        for row in doc.get("table") or []:
            raw_traj = row.get("主导轨迹")
            # 字段可能是数组也可能是空格分隔的字符串，两种都收
            tokens = ([str(t) for t in raw_traj] if isinstance(raw_traj, list)
                      else str(raw_traj or "").split())
            labels = [t for t in tokens if t in EMOTIONS]
            if len(labels) < 3:
                continue
            seqs.append(labels)
            judge = row.get("judge") or {}
            score = judge.get("情感连贯")
            if isinstance(score, (int, float)):
                judges.append((labels, float(score)))
    return seqs, judges


def continuity_vs_judge(pairs):
    """每条轨迹的相邻同位率与 judge 情感连贯分的相关性，检验指标是否说得通。"""
    if len(pairs) < 3:
        return {"n": len(pairs), "pearson": None}
    xs, ys = [], []
    for labels, score in pairs:
        repeats = sum(1 for a, b in zip(labels, labels[1:]) if a == b)
        xs.append(repeats / max(1, len(labels) - 1))
        ys.append(score)
    n = len(xs)
    mx, my = sum(xs) / n, sum(ys) / n
    cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    vx = math.sqrt(sum((x - mx) ** 2 for x in xs))
    vy = math.sqrt(sum((y - my) ** 2 for y in ys))
    pearson = cov / (vx * vy) if vx and vy else 0.0
    return {
        "n": n,
        "repeat_rate_mean": round(mx, 4),
        "judge_mean": round(my, 4),
        "pearson": round(pearson, 4),
    }


def lagged_mutual_info(seqs, k):
    """k 阶滞后互信息：I(e_t ; e_{t+k})，用来看情绪记忆有多长。"""
    pair = Counter()
    for labels in seqs:
        for a, b in zip(labels, labels[k:]):
            pair[(a, b)] += 1
    total = sum(pair.values())
    if not total:
        return 0.0
    pa, pb = Counter(), Counter()
    for (a, b), count in pair.items():
        pa[a] += count
        pb[b] += count
    mi = 0.0
    for (a, b), count in pair.items():
        pab = count / total
        mi += pab * math.log(pab / ((pa[a] / total) * (pb[b] / total)), 2)
    return mi


def run_length_stats(seqs):
    """游程：换情绪前平均能撑几轮，比转移矩阵直观。"""
    runs, lengths = 0, []
    for labels in seqs:
        current = 1
        for a, b in zip(labels, labels[1:]):
            if a == b:
                current += 1
            else:
                lengths.append(current)
                current = 1
        lengths.append(current)
        runs += len(lengths) - (len(lengths) - sum(1 for _ in labels))
    mean_run = sum(lengths) / len(lengths) if lengths else 0.0
    return {"runs": len(lengths), "mean_run_length": round(mean_run, 3),
            "max_run_length": max(lengths) if lengths else 0}


def detector_table(bench_dir=None):
    """多方向检测 + 与 judge「情感连贯」的相关性排行。

    只看单一转移熵容易被 calm 占比稀释，这里同时上五种探测器，
    用人工评分当标尺，看哪种指标真正贴合「连贯」。
    """
    bench_dir = Path(bench_dir or (ROOT / "data/benchmark-emotion"))
    rows = []
    for path in sorted(bench_dir.glob("emo-*.json")):
        try:
            doc = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        for row in doc.get("table") or []:
            raw = row.get("主导轨迹")
            tokens = [str(t) for t in raw] if isinstance(raw, list) else str(raw or "").split()
            labels = [t for t in tokens if t in EMOTIONS]
            judge = row.get("judge") or {}
            score = judge.get("情感连贯")
            if len(labels) < 3 or not isinstance(score, (int, float)):
                continue
            fast = {k: float(v) for k, v in (row.get("快层") or {}).items() if k in EMOTIONS}
            slow = {k: float(v) for k, v in (row.get("慢层") or {}).items() if k in EMOTIONS}
            fast_total = sum(fast.values()) or 1.0
            slow_total = sum(slow.values()) or 1.0
            divergence = sum(abs(fast.get(e, 0) / fast_total - slow.get(e, 0) / slow_total)
                             for e in EMOTIONS) / 2
            runs = sum(1 for a, b in zip(labels, labels[1:]) if a != b) + 1
            rows.append({
                "judge": float(score),
                "repeat_rate": sum(1 for a, b in zip(labels, labels[1:]) if a == b) / (len(labels) - 1),
                "calm_ratio": labels.count("calm") / len(labels),
                "mean_run": len(labels) / runs,
                "fast_slow_divergence": divergence,
                "switch_count": runs - 1,
            })

    def pearson(xs, ys):
        n = len(xs)
        mx, my = sum(xs) / n, sum(ys) / n
        cov = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
        vx = math.sqrt(sum((x - mx) ** 2 for x in xs))
        vy = math.sqrt(sum((y - my) ** 2 for y in ys))
        return cov / (vx * vy) if vx and vy else 0.0

    ys = [r["judge"] for r in rows]
    out = {"n": len(rows), "metrics": {}}
    for key in ("repeat_rate", "calm_ratio", "mean_run", "fast_slow_divergence", "switch_count"):
        xs = [r[key] for r in rows]
        out["metrics"][key] = {
            "pearson": round(pearson(xs, ys), 4),
            "mean": round(sum(xs) / len(xs), 4),
        }
    return out


def main(argv=None):
    parser = argparse.ArgumentParser(description="自指熵元胞：训练自调控 + 情感连续性")
    parser.add_argument("--data", default=str(ROOT / "data/datasets/qwen06b-fallback-labeled.jsonl"))
    parser.add_argument("--steps", type=int, default=400)
    args = parser.parse_args(argv)

    seqs = load_sequences(args.data)
    metrics = continuity_metrics(seqs)
    ca_stats = ca_trajectory_stats(args.steps)

    print("[训练集：单轮标注拼出的序列]")
    print(json.dumps(metrics, ensure_ascii=False, indent=2))

    bench_seqs, bench_pairs = load_benchmark_sequences()
    if bench_seqs:
        print("[基准集：云端逐轮轨迹（benchmark-emotion）]")
        print(json.dumps(continuity_metrics(bench_seqs), ensure_ascii=False, indent=2))
        print("[连贯分校验：相邻同位率 vs judge 情感连贯]")
        print(json.dumps(continuity_vs_judge(bench_pairs), ensure_ascii=False, indent=2))
        for k in (1, 2, 3):
            print(f"[滞后互信息 k={k}] 训练集 {lagged_mutual_info(seqs, k):.3f} bit"
                  f" / 基准集 {lagged_mutual_info(bench_seqs, k):.3f} bit")
        print("[游程] 训练集 " + json.dumps(run_length_stats(seqs))
              + " / 基准集 " + json.dumps(run_length_stats(bench_seqs)))
        print("[多探测器 × judge 情感连贯 相关性]")
        print(json.dumps(detector_table(), ensure_ascii=False, indent=2))

    print("[自指熵元胞轨迹]")
    print(json.dumps(ca_stats, ensure_ascii=False, indent=2))
    print("[优化器提示（由当前熵决定，非固定 schedule）]")
    ca = SelfRefEntropyCA()
    for _ in range(3):
        hint = ca.optimizer_hint()
        print(json.dumps(hint, ensure_ascii=False))
        ca.step()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""引擎参数扫描：主导情绪为什么一直在跳

现状（src/core/emotion.js）：
  FILTER_GAIN = 0.4       一次事件朝目标走 40%，步子很大
  dominantOf() = 纯 argmax，没有滞回、没有最小停留时间
  → 只要两轮刺激不同，主导情绪几乎必然翻面

做法：把云端标出的情绪当成「每轮的刺激目标」，按引擎的滤波规则回放真实对话，
      扫 FILTER_GAIN（步长）与 HYSTERESIS（换主导要领先多少）两个参数，
      看哪组参数能把序列拉到基准集的水平（游程≈4.5、熵率≈0.89）。

基准（data/benchmark-emotion 实测）：repeat 0.82 / 熵率 0.89 / 平均游程 4.51
"""

from __future__ import annotations

import argparse
import json
import math
from collections import Counter, defaultdict
from pathlib import Path

EMOTIONS = ("happy", "sad", "shy", "anxious", "jealous", "dependent", "calm")
ROOT = Path(__file__).resolve().parents[2]

DEFAULT_FAST = {"happy": 0.2, "sad": 0, "shy": 0, "anxious": 0, "jealous": 0,
                "dependent": 0, "calm": 0.8}
EVENT_STRENGTH = 1.0        # 一轮刺激把目标维度推到 1.0


def load_turn_labels(path):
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
            seqs[rec.get("session") or "?"].append(
                (rec.get("ts") or 0, EMOTIONS[vec.index(1)])
            )
    out = []
    for items in seqs.values():
        items.sort(key=lambda x: x[0])
        labels = [label for _, label in items]
        if len(labels) >= 3:
            out.append(labels)
    return out


def simulate(labels, gain, hysteresis):
    """按引擎规则回放一条序列，返回每轮的主导情绪。"""
    state = dict(DEFAULT_FAST)
    dominant = "calm"
    out = []
    for label in labels:
        target = {e: 0.0 for e in EMOTIONS}
        target[label] = EVENT_STRENGTH
        for e in EMOTIONS:
            state[e] = state[e] + gain * (target[e] - state[e])

        challenger = max(EMOTIONS, key=lambda e: state[e])
        # 滞回：挑战者必须领先当前主导超过阈值，才允许换
        if challenger != dominant and state[challenger] > state[dominant] + hysteresis:
            dominant = challenger
        out.append(dominant)
    return out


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
        "repeat_rate": round(flips / moves, 3) if moves else 0,
        "h_single": round(h1, 3),
        "entropy_rate": round(h_cond, 3),
        "mi": round(max(0.0, h1 - h_cond), 3),
        "mean_run": round(sum(runs) / len(runs), 2) if runs else 0,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="引擎参数扫描")
    parser.add_argument("--data", default=str(ROOT / "data/datasets/qwen06b-fallback-labeled.jsonl"))
    args = parser.parse_args(argv)

    seqs = load_turn_labels(args.data)
    print(f"[数据] {len(seqs)} 条会话序列，总轮次 {sum(len(s) for s in seqs)}")
    print(f"[基准] repeat 0.819 / 熵率 0.894 / 平均游程 4.51（benchmark-emotion 实测）\n")

    header = f"{'步长':>6} {'滞回':>6} | {'同位率':>7} {'熵率':>6} {'互信息':>7} {'平均游程':>8}"
    print(header)
    print("-" * len(header.encode('gbk', errors='ignore')))

    best = None
    for gain in (0.2, 0.3, 0.4, 0.6, 0.8):
        for hysteresis in (0.0, 0.05, 0.1, 0.2, 0.35):
            sim = [simulate(s, gain, hysteresis) for s in seqs]
            m = metrics(sim)
            # 距离基准的综合偏差：熵率与游程各占一半，越小越接近人判的连贯
            score = abs(m["entropy_rate"] - 0.894) + abs(m["mean_run"] - 4.51) / 10
            mark = ""
            if best is None or score < best[0]:
                best = (score, gain, hysteresis, m)
                mark = "  ←"
            print(f"{gain:>6.2f} {hysteresis:>6.2f} | {m['repeat_rate']:>7.3f} "
                  f"{m['entropy_rate']:>6.3f} {m['mi']:>7.3f} {m['mean_run']:>8.2f}{mark}")

    print(f"\n[最接近基准] 步长={best[1]}, 滞回={best[2]} → {json.dumps(best[3], ensure_ascii=False)}")
    print("[当前线上参数] 步长=0.40（FILTER_GAIN）, 滞回=0（纯 argmax）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

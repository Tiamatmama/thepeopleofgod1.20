"""语气（tone）驱动的连续性检测

不依赖情绪标签，只看文本自身的语气特征，检验两件事：
  1. 语气本身是否连续（相邻轮位移、lag-1 自相关、档位转移熵）
  2. 语气变化能否预测情绪切换（若可预测，语气就能当免标注的连续性探测器）

特征分四组，分别看哪组最有用：
  particles  语气词（呀/呢/吧/嘛/啦/哦/哼/喵…）密度
  punct      标点（！？…，）密度与结尾类型
  length     句长、句子数
  action     括号动作描写（（笑）/(叹气)）数量
  elongation 拖长（~、～、叠字如「嗯嗯」）

跑法：
  python scripts/qwen_fallback/tone_continuity.py --boot 5
"""

from __future__ import annotations

import argparse
import json
import math
import random
import re
from collections import Counter, defaultdict
from pathlib import Path

EMOTIONS = ("happy", "sad", "shy", "anxious", "jealous", "dependent", "calm")
ROOT = Path(__file__).resolve().parents[2]

PARTICLES = "呀呢吧嘛啦哦噢唔诶唉哼喵噗嘁欸呐咯嘞哇"
FEATURE_GROUPS = {
    "particles": lambda t: [
        sum(t.count(ch) for ch in PARTICLES) / max(1, len(t)),
    ],
    "punct": lambda t: [
        t.count("！") / max(1, len(t)) * 100,
        t.count("？") / max(1, len(t)) * 100,
        t.count("…") / max(1, len(t)) * 100 + t.count("...") * 0.5,
        t.count("，") / max(1, len(t)) * 100,
    ],
    "length": lambda t: [
        len(t) / 100.0,
        len([s for s in re.split(r"[。！？…]", t) if s.strip()]) / 4.0,
    ],
    "action": lambda t: [
        len(re.findall(r"[（(][^）)]{1,12}[）)]", t)),
    ],
    "elongation": lambda t: [
        len(re.findall(r"[~～]", t)),
        len(re.findall(r"(.)\1", t)) / 10.0,
    ],
}


def vectorize(text, groups=None):
    groups = groups or list(FEATURE_GROUPS)
    vec = []
    for name in groups:
        vec.extend(FEATURE_GROUPS[name](text))
    return vec


def cosine_distance(a, b):
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    if not na or not nb:
        return 1.0
    return max(0.0, min(2.0, 1 - dot / (na * nb)))


def load_pairs(path):
    """返回 [(text_a, text_b, emotion_changed)]，同一 session 内按 ts 相邻。"""
    seqs = defaultdict(list)
    with Path(path).open("r", encoding="utf-8") as fp:
        for line in fp:
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            text = (rec.get("response") or "").strip()
            vec = rec.get("emotion") or []
            if len(text) < 2 or not any(vec):
                continue
            seqs[rec.get("session") or "?"].append(
                (rec.get("ts") or 0, text, EMOTIONS[vec.index(1)])
            )

    pairs = []
    for items in seqs.values():
        items.sort(key=lambda x: x[0])
        for (_, t1, e1), (_, t2, e2) in zip(items, items[1:]):
            pairs.append((t1, t2, e1 != e2))
    return pairs


def point_biserial(xs, flags):
    """tone 距离与「情绪是否变化」的点双列相关。"""
    n = len(xs)
    if n < 3:
        return 0.0
    ones = [x for x, f in zip(xs, flags) if f]
    zeros = [x for x, f in zip(xs, flags) if not f]
    if not ones or not zeros:
        return 0.0
    m1, m0 = sum(ones) / len(ones), sum(zeros) / len(zeros)
    mx = sum(xs) / n
    sd = math.sqrt(sum((x - mx) ** 2 for x in xs) / n)
    if sd == 0:
        return 0.0
    p = len(ones) / n
    return (m1 - m0) / sd * math.sqrt(p * (1 - p))


def best_threshold_accuracy(xs, flags):
    """用 tone 距离单阀值判「情绪是否变化」的正确率。"""
    if not xs:
        return 0.0, 0.0
    order = sorted(set(xs))
    best = (0.0, 0.0)
    for cut in order:
        correct = sum(1 for x, f in zip(xs, flags) if (x >= cut) == f)
        acc = correct / len(xs)
        if acc > best[0]:
            best = (acc, cut)
    return best


def autocorr(values):
    if len(values) < 3:
        return 0.0
    mean = sum(values) / len(values)
    var = sum((v - mean) ** 2 for v in values)
    if var == 0:
        return 0.0
    cov = sum((a - mean) * (b - mean) for a, b in zip(values, values[1:]))
    return cov / var


def run_once(pairs, groups, rng, sample_ratio=0.8):
    sessions = list(range(len(pairs)))
    keep = set(rng.sample(sessions, max(3, int(len(sessions) * sample_ratio))))
    subset = [pairs[i] for i in sessions if i in keep]

    dists, flags = [], []
    group_dists = {g: [] for g in groups}
    for a, b, changed in subset:
        full_a, full_b = vectorize(a, groups), vectorize(b, groups)
        dists.append(cosine_distance(full_a, full_b))
        flags.append(changed)
        for g in groups:
            group_dists[g].append(cosine_distance(vectorize(a, [g]), vectorize(b, [g])))

    acc, cut = best_threshold_accuracy(dists, flags)
    r = point_biserial(dists, flags)
    return {
        "pairs": len(subset),
        "mean_tone_dist": round(sum(dists) / len(dists), 4),
        "corr_tone_vs_emotion_change": round(r, 4),
        "best_acc": round(acc, 4),
        "best_cut": round(cut, 4),
        "group_corr": {g: round(point_biserial(group_dists[g], flags), 4) for g in groups},
        "autocorr_particles": round(autocorr([v[0] for v in
                                             [FEATURE_GROUPS["particles"](p[0]) for p in subset]]), 4),
    }


def control_test(pairs):
    """对照组：真实相邻 vs 随机配对。

    语气distance 若真有时间耦合，相邻对必须显著小于随机对；
    若两者接近，说明「语气连续」根本不存在，前面的弱相关只是噪声。
    """
    rng = random.Random(11)
    adj = [cosine_distance(vectorize(a), vectorize(b)) for a, b, _ in pairs]
    rand = []
    for _ in range(len(pairs)):
        a = rng.choice(pairs)[0]
        b = rng.choice(pairs)[1]
        rand.append(cosine_distance(vectorize(a), vectorize(b)))
    mean_adj = sum(adj) / len(adj)
    mean_rand = sum(rand) / len(rand)
    return {
        "adjacent": round(mean_adj, 4),
        "random": round(mean_rand, 4),
        "gap": round(mean_rand - mean_adj, 4),
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description="语气驱动的连续性检测")
    parser.add_argument("--data", default=str(ROOT / "data/datasets/qwen06b-fallback-labeled.jsonl"))
    parser.add_argument("--boot", type=int, default=5)
    parser.add_argument("--min-chars", type=int, default=0, help="只保留长度达标的两侧回复")
    args = parser.parse_args(argv)

    pairs = load_pairs(args.data)
    if args.min_chars > 0:
        pairs = [p for p in pairs if len(p[0]) >= args.min_chars and len(p[1]) >= args.min_chars]
    groups = list(FEATURE_GROUPS)
    print(f"[样本] 相邻轮对数 {len(pairs)}，其中情绪切换 {sum(1 for p in pairs if p[2])} 对"
          f"（{sum(1 for p in pairs if p[2]) / max(1, len(pairs)) * 100:.1f}%）")
    print(f"[对照] " + json.dumps(control_test(pairs), ensure_ascii=False))

    rng = random.Random(20261218)
    runs = [run_once(pairs, groups, rng) for _ in range(max(1, args.boot))]

    def stat(key):
        vals = [r[key] for r in runs]
        mean = sum(vals) / len(vals)
        sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))
        return round(mean, 4), round(sd, 4)

    print(f"[多跑 {len(runs)} 次，每次随机留 80% 相邻对]")
    for key in ("mean_tone_dist", "corr_tone_vs_emotion_change", "best_acc", "best_cut",
                "autocorr_particles"):
        mean, sd = stat(key)
        print(f"  {key:32s} {mean:>8}  ±{sd}")
    print("  [各特征组与情绪切换的相关性]")
    for g in groups:
        vals = [r["group_corr"][g] for r in runs]
        mean = sum(vals) / len(vals)
        sd = math.sqrt(sum((v - mean) ** 2 for v in vals) / len(vals))
        print(f"    {g:12s} {mean:>8}  ±{round(sd, 4)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

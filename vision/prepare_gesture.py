#!/usr/bin/env python3
"""把 HaGRID 分片转成 ImageFolder，供手势分类微调。

注意：HF 上这个数据集一个 parquet 分片只有一类（约 2 万张），分片顺序 = 类别顺序。
`datasets` 的 streaming 在镜像上会卡死，所以先下分片再本地读。

下载（按需，每片约 480MB）：
    见 vision/fetch_hagrid.md 或直接 curl 对应 data/train-0000X-of-00026-*.parquet

用法：
    python prepare_gesture.py --parquet /root/hagrid/*.parquet --per-class 300

产物：
    datasets/gesture/{train,val}/<中文手势名>/*.jpg
"""

import argparse
import io
import json
import random
from pathlib import Path

# 兜底类别表（与 parquet 元数据里的 ClassLabel 一致）
FALLBACK_NAMES = [
    "call", "dislike", "fist", "four", "like", "mute", "ok", "one", "palm", "peace",
    "peace_inverted", "rock", "stop", "stop_inverted", "three", "three2", "two_up",
    "two_up_inverted",
]

# HaGRID 原始标签 → 前端 ALLOWED_GESTURES 里的中文值；None 表示不要
LABEL_MAP = {
    "ok": "OK",
    "like": "竖拇指",
    "fist": "握拳",
    "one": "数字1",
    "peace": "数字2",
    "two_up": "数字2",
    "three": "数字3",
    "four": "数字4",
    "palm": "张开手掌",
    "stop": "张开手掌",
}
WANTED = {v for v in LABEL_MAP.values() if v}


def class_names(pf):
    raw = (pf.metadata.metadata or {}).get(b"huggingface")
    if raw:
        try:
            info = json.loads(raw.decode("utf-8"))
            names = info["info"]["features"]["label"]["names"]
            if names:
                return list(names)
        except Exception:
            pass
    return FALLBACK_NAMES


def shard_label(pf, names):
    """一个分片只有一类，读第一行就够。"""
    first = next(pf.iter_batches(batch_size=1, columns=["label"]), None)
    if first is None or first.num_rows == 0:
        return None
    idx = int(first.to_pylist()[0]["label"])
    return names[idx] if 0 <= idx < len(names) else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--parquet", nargs="+", required=True)
    parser.add_argument("--per-class", type=int, default=300)
    parser.add_argument("--val-ratio", type=float, default=0.15)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--out", default="datasets/gesture")
    args = parser.parse_args()

    import pyarrow.parquet as pq
    from PIL import Image

    out = Path(args.out).resolve()
    random.seed(args.seed)
    counts = {}
    skipped = 0

    for path in args.parquet:
        pf = pq.ParquetFile(path)
        names = class_names(pf)
        raw_label = shard_label(pf, names)
        gesture = LABEL_MAP.get((raw_label or "").lower())
        size_mb = Path(path).stat().st_size / 1e6
        if not gesture:
            print(f"[gesture] 跳过 {Path(path).name}（{raw_label}，{size_mb:.0f}MB）", flush=True)
            continue
        print(f"[gesture] {Path(path).name} → {gesture}（{raw_label}，{size_mb:.0f}MB）", flush=True)

        for batch in pf.iter_batches(batch_size=32, columns=["image", "label"]):
            if counts.get(gesture, 0) >= args.per_class:
                break
            for row in batch.to_pylist():
                if counts.get(gesture, 0) >= args.per_class:
                    break
                img = row.get("image") or {}
                buf = img.get("bytes") if isinstance(img, dict) else img
                if not buf:
                    skipped += 1
                    continue
                try:
                    image = Image.open(io.BytesIO(buf)).convert("RGB")
                except Exception:
                    skipped += 1
                    continue
                part = "val" if random.random() < args.val_ratio else "train"
                folder = out / part / gesture
                folder.mkdir(parents=True, exist_ok=True)
                index = counts.get(gesture, 0)
                image.save(folder / f"hagrid_{index:05d}.jpg", quality=90)
                counts[gesture] = index + 1

        if not WANTED - set(counts):
            break

    print("[gesture] 每类数量：" + ", ".join(f"{k}={v}" for k, v in sorted(counts.items())))
    missing = WANTED - set(counts)
    if missing:
        print("[gesture] 缺类别：" + ", ".join(sorted(missing)))
    if not counts:
        raise SystemExit("一张都没保存，检查分片里是否有目标类别")


if __name__ == "__main__":
    main()

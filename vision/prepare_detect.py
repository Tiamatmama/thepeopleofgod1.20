#!/usr/bin/env python3
"""把 COCO 子集转成 YOLO 格式，用于微调物体检测。

数据来自 HF 镜像上的 detection-datasets/coco。注意：该数据集每个 parquet 分片约 484MB，
`datasets` 的 streaming 走 range 读会在镜像上卡死，所以改成「先下分片、再本地读」。
一个分片约 2900 张图，足够 1500 张的目标量。

下载一个分片：
    mkdir -p /root/coco && cd /root/coco
    curl -L -C - -o shard0.parquet \
      "https://hf-mirror.com/datasets/detection-datasets/coco/resolve/main/data/train-00000-of-00040-67e35002d152155c.parquet"

用法：
    python prepare_detect.py --parquet /root/coco/shard0.parquet --limit 1500

产物：
    datasets/detect/images/{train,val}/*.jpg
    datasets/detect/labels/{train,val}/*.txt
    datasets/detect/data.yaml
"""

import argparse
import io
import json
import random
from pathlib import Path

# 标准 COCO 80 类，顺序即 YOLO 的 class index（与 yolo11n.pt 输出一致）
COCO80 = [
    "person", "bicycle", "car", "motorcycle", "airplane", "bus", "train", "truck", "boat",
    "traffic light", "fire hydrant", "stop sign", "parking meter", "bench", "bird", "cat",
    "dog", "horse", "sheep", "cow", "elephant", "bear", "zebra", "giraffe", "backpack",
    "umbrella", "handbag", "tie", "suitcase", "frisbee", "skis", "snowboard", "sports ball",
    "kite", "baseball bat", "baseball glove", "skateboard", "surfboard", "tennis racket",
    "bottle", "wine glass", "cup", "fork", "knife", "spoon", "bowl", "banana", "apple",
    "sandwich", "orange", "broccoli", "carrot", "hot dog", "pizza", "donut", "cake", "chair",
    "couch", "potted plant", "bed", "dining table", "toilet", "tv", "laptop", "mouse",
    "remote", "keyboard", "cell phone", "microwave", "oven", "toaster", "sink", "refrigerator",
    "book", "clock", "vase", "scissors", "teddy bear", "hair drier", "toothbrush",
]
NAME_TO_IDX = {name: idx for idx, name in enumerate(COCO80)}

# 只收这些类别：摄像头场景里常见，也是 liveVision 中文映射覆盖的部分
TARGET_NAMES = {
    "person", "cat", "dog", "backpack", "umbrella", "handbag", "bottle", "wine glass",
    "cup", "fork", "knife", "spoon", "bowl", "banana", "apple", "sandwich", "chair",
    "couch", "potted plant", "dining table", "tv", "laptop", "mouse", "remote",
    "keyboard", "cell phone", "book", "clock", "vase", "scissors", "teddy bear",
}
TARGET_IDX = {NAME_TO_IDX[name] for name in TARGET_NAMES}


def resolve_idx(raw):
    """这个分片的 category 是 0-based index（已实测：0=person 占绝大多数，最大 79）。"""
    if isinstance(raw, str):
        return NAME_TO_IDX.get(raw.strip().lower())
    try:
        num = int(raw)
    except (TypeError, ValueError):
        return None
    return num if 0 <= num < len(COCO80) else None


def iter_boxes(objects):
    """objects 可能是 {bbox: [...], category: [...]} 或 [{bbox, category}, ...]。"""
    if isinstance(objects, dict):
        bboxes = objects.get("bbox") or []
        cats = objects.get("category") or []
        for box, cat in zip(bboxes, cats):
            yield box, cat
    elif isinstance(objects, list):
        for item in objects:
            if isinstance(item, dict):
                yield item.get("bbox"), item.get("category")


def to_yolo_line(idx, box, width, height):
    # 实测这个分片的 bbox 是 xyxy（按 xywh 解释会有 77% 越界）
    raw_x1, raw_y1, raw_x2, raw_y2 = (float(v) for v in box[:4])
    x1 = max(0.0, min(raw_x1, raw_x2, width))
    y1 = max(0.0, min(raw_y1, raw_y2, height))
    x2 = max(0.0, min(max(raw_x1, raw_x2), width))
    y2 = max(0.0, min(max(raw_y1, raw_y2), height))
    bw = x2 - x1
    bh = y2 - y1
    if bw <= 1 or bh <= 1:
        return None
    cx = (x1 + bw / 2) / width
    cy = (y1 + bh / 2) / height
    return f"{idx} {cx:.6f} {cy:.6f} {bw / width:.6f} {bh / height:.6f}"


def iter_samples(parquet_path, batch_size=16):
    """本地 parquet 逐批读，避免把整片图像一次性读进内存。

    列结构不完全固定：image 可能是 {'bytes','path'} 也可能直接是 binary；
    objects 可能是 [{bbox, category}] 或 {bbox:[...], category:[...]}。
    """
    import pyarrow.parquet as pq

    pf = pq.ParquetFile(parquet_path)
    cols = set(pf.schema_arrow.names)
    want = [c for c in ("image", "objects", "image_id", "width", "height") if c in cols]
    for batch in pf.iter_batches(batch_size=batch_size, columns=want):
        for row in batch.to_pylist():
            yield row


def image_bytes(row):
    raw = row.get("image")
    if isinstance(raw, dict):
        return raw.get("bytes")
    if isinstance(raw, (bytes, bytearray)):
        return bytes(raw)
    return None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--parquet", nargs="+", required=True, help="本地 parquet 分片路径")
    parser.add_argument("--limit", type=int, default=1500, help="最多保存多少张图")
    parser.add_argument("--min-boxes", type=int, default=1, help="一张图至少几个目标框")
    parser.add_argument("--val-ratio", type=float, default=0.1)
    parser.add_argument("--seed", type=int, default=0)
    parser.add_argument("--out", default="datasets/detect")
    args = parser.parse_args()

    from PIL import Image

    out = Path(args.out).resolve()
    for sub in ("images/train", "images/val", "labels/train", "labels/val"):
        (out / sub).mkdir(parents=True, exist_ok=True)

    random.seed(args.seed)

    saved = 0
    skipped = 0
    stat = {}
    seen = 0
    for path in args.parquet:
        for row in iter_samples(path):
            if saved >= args.limit:
                break
            seen += 1
            buf = image_bytes(row)
            if not buf:
                skipped += 1
                continue
            try:
                image = Image.open(io.BytesIO(buf)).convert("RGB")
            except Exception:
                skipped += 1
                continue
            width, height = image.size

            lines = []
            for box, cat in iter_boxes(row.get("objects") or {}):
                idx = resolve_idx(cat)
                if idx is None or idx not in TARGET_IDX:
                    continue
                line = to_yolo_line(idx, box, float(width), float(height))
                if line:
                    lines.append(line)
            if len(lines) < args.min_boxes:
                skipped += 1
                continue

            part = "val" if random.random() < args.val_ratio else "train"
            stem = "coco_" + str(row.get("image_id") or f"{path[-12:]}_{seen}")
            image.save(out / "images" / part / f"{stem}.jpg", quality=92)
            (out / "labels" / part / f"{stem}.txt").write_text(
                "\n".join(lines) + "\n", encoding="utf-8"
            )
            saved += 1
            for line in lines:
                key = int(line.split()[0])
                stat[key] = stat.get(key, 0) + 1
            if saved % 100 == 0:
                print(f"[prepare] 已保存 {saved} 张，跳过 {skipped} 张，已读 {seen} 行", flush=True)
        if saved >= args.limit:
            break

    if saved == 0:
        raise SystemExit("[prepare] 一张都没存下：检查 parquet 列名或 objects 结构")

    data = {
        "path": str(out),
        "train": "images/train",
        "val": "images/val",
        "names": {i: name for i, name in enumerate(COCO80)},
    }
    (out / "data.yaml").write_text(
        "# 自动生成：COCO 子集，80 类完整声明\n" + json.dumps(data, ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    print(f"[prepare] 完成：{saved} 张图，{skipped} 张不含目标被跳过")
    top = sorted(stat.items(), key=lambda kv: -kv[1])[:10]
    print("[prepare] 框最多的类别：" + ", ".join(f"{COCO80[k]}={v}" for k, v in top))


if __name__ == "__main__":
    main()

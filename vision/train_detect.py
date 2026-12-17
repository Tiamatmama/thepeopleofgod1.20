#!/usr/bin/env python3
"""在自建 COCO 子集上微调 YOLO11n（CPU 友好参数）。

权重从 hf-mirror 拉（GitHub releases 在部分网络下不可达）。
用法：
    source .venv/bin/activate
    python train_detect.py --epochs 30 --imgsz 320 --batch 8

产物：
    runs/detect/weights/best.pt
    weights/detect_best.pt
"""

import argparse
import shutil
import urllib.request
from pathlib import Path

WEIGHTS_URL = "https://hf-mirror.com/Ultralytics/YOLO11/resolve/main/yolo11n.pt"
ROOT = Path(__file__).resolve().parent


def ensure_weights(path: Path) -> Path:
    if path.exists() and path.stat().st_size > 1_000_000:
        return path
    path.parent.mkdir(parents=True, exist_ok=True)
    print(f"[weights] 下载 {WEIGHTS_URL}")
    tmp = path.with_suffix(".part")
    with urllib.request.urlopen(WEIGHTS_URL, timeout=120) as resp, tmp.open("wb") as fh:
        shutil.copyfileobj(resp, fh)
    tmp.replace(path)
    print(f"[weights] 已保存 {path} ({path.stat().st_size / 1e6:.1f} MB)")
    return path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default=str(ROOT / "datasets/detect/data.yaml"))
    parser.add_argument("--weights", default=str(ROOT / "weights/yolo11n.pt"))
    parser.add_argument("--epochs", type=int, default=30)
    parser.add_argument("--imgsz", type=int, default=320)
    parser.add_argument("--batch", type=int, default=8)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--patience", type=int, default=8)
    parser.add_argument("--name", default="detect")
    args = parser.parse_args()

    from ultralytics import YOLO

    weights = ensure_weights(Path(args.weights))
    model = YOLO(str(weights))
    model.train(
        data=args.data,
        epochs=args.epochs,
        imgsz=args.imgsz,
        batch=args.batch,
        device="cpu",
        workers=args.workers,
        project=str(ROOT / "runs"),
        name=args.name,
        exist_ok=True,
        amp=False,
        cache=False,
        patience=args.patience,
        plots=False,
        seed=0,
    )

    best = ROOT / "runs" / args.name / "weights" / "best.pt"
    if best.exists():
        target = ROOT / "weights" / "detect_best.pt"
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy(best, target)
        print(f"[train] best 已复制到 {target}")
    else:
        print(f"[train] 没找到 {best}，训练可能失败了")


if __name__ == "__main__":
    main()

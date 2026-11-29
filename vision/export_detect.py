#!/usr/bin/env python3
"""把微调后的检测器导出成浏览器可用的 ONNX。

用法：
    source .venv/bin/activate
    python export_detect.py            # fp32
    python export_detect.py --int8     # 额外出一份动态量化版本（体积约 1/4）

产物：
    public/models/yolo11n_home.onnx
    public/models/yolo11n_home.json    # imgsz + 80 类名单，前端按这个解码
"""

import argparse
import json
import shutil
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent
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


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--weights", default=str(ROOT / "weights/detect_best.pt"))
    parser.add_argument("--imgsz", type=int, default=320)
    parser.add_argument("--int8", action="store_true")
    parser.add_argument("--name", default="yolo11n_home")
    args = parser.parse_args()

    from ultralytics import YOLO

    weights = Path(args.weights)
    if not weights.exists():
        raise SystemExit(f"找不到权重 {weights}，先跑 train_detect.py")

    model = YOLO(str(weights))
    exported = model.export(
        format="onnx",
        imgsz=args.imgsz,
        opset=12,
        simplify=True,
        dynamic=False,
        device="cpu",
    )
    exported = Path(exported)

    models_dir = REPO / "public" / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    target = models_dir / f"{args.name}.onnx"
    shutil.copy(exported, target)
    print(f"[export] {target} ({target.stat().st_size / 1e6:.1f} MB)")

    meta = {"imgsz": args.imgsz, "names": COCO80, "scoreThreshold": 0.35}
    (models_dir / f"{args.name}.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
    )

    if args.int8:
        from onnxruntime.quantization import QuantType, quantize_dynamic

        int8_path = models_dir / f"{args.name}_int8.onnx"
        quantize_dynamic(str(target), str(int8_path), weight_type=QuantType.QInt8)
        print(f"[export] {int8_path} ({int8_path.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    main()

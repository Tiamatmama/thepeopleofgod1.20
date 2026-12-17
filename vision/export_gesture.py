#!/usr/bin/env python3
"""把手势分类器导出成浏览器 ONNX。

用法：
    source .venv/bin/activate
    python export_gesture.py

产物：
    public/models/gesture.onnx
    public/models/gesture.json   # 类别名 + 预处理参数，前端按同一套做归一化
"""

import argparse
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = ROOT.parent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--ckpt", default=str(ROOT / "checkpoints/gesture.pt"))
    parser.add_argument("--name", default="gesture")
    args = parser.parse_args()

    import torch

    ckpt_path = Path(args.ckpt)
    if not ckpt_path.exists():
        raise SystemExit(f"找不到 {ckpt_path}，先跑 train_gesture.py")
    ckpt = torch.load(ckpt_path, map_location="cpu", weights_only=False)

    from train_gesture import build_model

    model = build_model(len(ckpt["classes"]), pretrained=False)
    model.load_state_dict(ckpt["state_dict"])
    model.eval()

    size = int(ckpt.get("size", 224))
    dummy = torch.zeros(1, 3, size, size)
    models_dir = REPO / "public" / "models"
    models_dir.mkdir(parents=True, exist_ok=True)
    onnx_path = models_dir / f"{args.name}.onnx"

    torch.onnx.export(
        model,
        dummy,
        str(onnx_path),
        input_names=["input"],
        output_names=["logits"],
        opset_version=12,
        dynamic_axes={"input": {0: "batch"}, "logits": {0: "batch"}},
    )

    meta = {
        "size": size,
        "labels": ckpt["classes"],
        "mean": ckpt.get("mean", [0.485, 0.456, 0.406]),
        "std": ckpt.get("std", [0.229, 0.224, 0.225]),
        "valAcc": ckpt.get("val_acc"),
    }
    (models_dir / f"{args.name}.json").write_text(
        json.dumps(meta, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    print(f"[export] {onnx_path} ({onnx_path.stat().st_size / 1e6:.1f} MB) 类别={meta['labels']}")


if __name__ == "__main__":
    main()

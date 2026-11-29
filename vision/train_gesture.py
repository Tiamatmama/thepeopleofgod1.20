#!/usr/bin/env python3
"""用手部特写训练 MobileNetV3-small 手势分类器（CPU 可跑）。

用法：
    source .venv/bin/activate
    python train_gesture.py --epochs 12 --batch 32

产物：
    checkpoints/gesture.pt
"""

import argparse
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
MEAN = [0.485, 0.456, 0.406]
STD = [0.229, 0.224, 0.225]


def build_model(num_classes, pretrained=True):
    import torch.nn as nn
    from torchvision import models

    weights = None
    if pretrained:
        weights = models.MobileNet_V3_Small_Weights.DEFAULT
    model = models.mobilenet_v3_small(weights=weights)
    in_features = model.classifier[3].in_features
    model.classifier[3] = nn.Linear(in_features, num_classes)
    return model


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--data", default=str(ROOT / "datasets/gesture"))
    parser.add_argument("--epochs", type=int, default=12)
    parser.add_argument("--batch", type=int, default=32)
    parser.add_argument("--lr", type=float, default=1e-3)
    parser.add_argument("--size", type=int, default=224)
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--out", default=str(ROOT / "checkpoints/gesture.pt"))
    args = parser.parse_args()

    import torch
    import torch.nn as nn
    from torch.utils.data import DataLoader
    from torchvision import transforms
    from torchvision.datasets import ImageFolder

    torch.set_num_threads(max(1, torch.get_num_threads()))
    train_tf = transforms.Compose([
        transforms.RandomResizedCrop(args.size, scale=(0.7, 1.0)),
        transforms.RandomHorizontalFlip(),
        transforms.ColorJitter(0.2, 0.2, 0.2),
        transforms.ToTensor(),
        transforms.Normalize(MEAN, STD),
    ])
    val_tf = transforms.Compose([
        transforms.Resize(int(args.size * 1.14)),
        transforms.CenterCrop(args.size),
        transforms.ToTensor(),
        transforms.Normalize(MEAN, STD),
    ])

    train_ds = ImageFolder(str(Path(args.data) / "train"), transform=train_tf)
    val_ds = ImageFolder(str(Path(args.data) / "val"), transform=val_tf)
    if train_ds.class_to_idx != val_ds.class_to_idx:
        raise SystemExit("train/val 类别不一致，请重跑 prepare_gesture.py")

    train_loader = DataLoader(train_ds, batch_size=args.batch, shuffle=True, num_workers=args.workers)
    val_loader = DataLoader(val_ds, batch_size=args.batch, shuffle=False, num_workers=args.workers)

    model = build_model(len(train_ds.classes))
    criterion = nn.CrossEntropyLoss()
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=args.epochs)

    best_acc = 0.0
    for epoch in range(1, args.epochs + 1):
        started = time.time()
        model.train()
        running = 0.0
        seen = 0
        for images, labels in train_loader:
            optimizer.zero_grad()
            loss = criterion(model(images), labels)
            loss.backward()
            optimizer.step()
            running += loss.item() * labels.size(0)
            seen += labels.size(0)
        scheduler.step()

        model.eval()
        correct = 0
        total = 0
        with torch.no_grad():
            for images, labels in val_loader:
                pred = model(images).argmax(dim=1)
                correct += (pred == labels).sum().item()
                total += labels.size(0)
        acc = correct / max(1, total)
        print(f"[gesture] epoch {epoch}/{args.epochs} loss={running / max(1, seen):.4f} "
              f"val_acc={acc:.3f} ({time.time() - started:.0f}s)")

        if acc >= best_acc:
            best_acc = acc
            out = Path(args.out)
            out.parent.mkdir(parents=True, exist_ok=True)
            torch.save({
                "state_dict": model.state_dict(),
                "classes": train_ds.classes,
                "size": args.size,
                "mean": MEAN,
                "std": STD,
                "val_acc": acc,
            }, out)
            print(f"[gesture] 保存 {out} (val_acc={acc:.3f})")


if __name__ == "__main__":
    main()

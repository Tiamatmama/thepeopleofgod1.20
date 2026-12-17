#!/usr/bin/env bash
# 建一个只给视觉微调用的 venv。CPU 版 torch 从官方 cpu 索引装，避免拖 CUDA 依赖。
set -euo pipefail
cd "$(dirname "$0")"

PY="${PYTHON:-python3}"
VENV="${VENV_DIR:-.venv}"
"$PY" -m venv "$VENV"
. "$VENV/bin/activate"
python -m pip install -U pip -i https://pypi.tuna.tsinghua.edu.cn/simple
python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple

echo "完成。之后用 'source vision/.venv/bin/activate' 进入环境。"

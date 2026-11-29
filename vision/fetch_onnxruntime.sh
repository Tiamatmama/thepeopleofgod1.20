#!/usr/bin/env bash
# 把 onnxruntime-web 的运行时文件拉进 public/vendor，供浏览器离线加载。
set -euo pipefail
D="$(cd "$(dirname "$0")/.." && pwd)/public/vendor/onnxruntime"
B="https://cdn.jsdelivr.net/npm/onnxruntime-web@1.19.2/dist"
mkdir -p "$D"
for f in ort.min.js ort-wasm-simd-threaded.jsep.wasm ort-wasm-simd-threaded.wasm ort-wasm-simd.wasm ort-wasm-threaded.wasm ort-wasm.wasm; do
  if curl -s -f --max-time 180 -o "$D/$f" "$B/$f"; then
    echo "ok $f $(stat -c%s "$D/$f")"
  else
    echo "miss $f"
  fi
done

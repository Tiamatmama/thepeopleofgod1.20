# vision 索引

自建 ONNX 视觉模型的训练/导出流水线。产物供 `public/live-vision.js` 在浏览器里推理，原图不出本机。

## 当前状态（2026-11-29）

- **物体检测走 MediaPipe**：`public/models/efficientdet_lite0.tflite`（浏览器内，10fps）。官方 YOLO11n int8 物体模型（原 `yolo11n_home.onnx`）已删除，不再加载。
- **人体姿态用社区微调版**：`public/models/yolo11n_posture.onnx` 来自 `Lunar255/hearth-fall-yolo11n-onnx`（底座 `melihuzunoglu/human-fall-detection`，AGPL-3.0），是官方 YOLO11n 在「人 · 跌倒/坐/站」上继续训练的微调权重。固定输入 416×416，输出 `[1,7,3549]`，3 类：倒地 / 坐着 / 站着；页面每 300ms 推理一次，用 IoU>0.3 匹配到 person 框，服务端优先采用模型动作。
- **手势模型保留**：`gesture.onnx`（8 类），val_acc 0.746 / ONNX 0.666，页面加载失败时静默回退 MediaPipe。
- **训练链已停**：数据集已删除，torch 已从 venv 卸载。脚本保留，等有真实标注数据时重跑 `setup.sh` 即可。

## 文件

| 文件 | 职责 |
|---|---|
| `setup.sh` | 建 venv 并装依赖（torch 走 aliyun 镜像，其余走清华源）。`VENV_DIR` / `PYTHON` 可覆盖 |
| `requirements.txt` | ultralytics / datasets / pillow / numpy / onnx / onnxruntime |
| `prepare_detect.py` | COCO → YOLO 格式，流式抽取并按 31 个常用类过滤；产出 `datasets/detect/{images,labels}/{train,val}` + `data.yaml` |
| `train_detect.py` | yolo11n @320 CPU 微调，best 权重落到 `weights/detect_best.pt` |
| `export_detect.py` | 导出 YOLO 物体模型 + 同名 json（imgsz / names / scoreThreshold）；当前产物已删除，脚本仅留作备用 |
| `prepare_gesture.py` | HaGRID 流式抽取，标签映射到前端 `ALLOWED_GESTURES` 的中文值，落成 ImageFolder |
| `train_gesture.py` | MobileNetV3-small 微调，保存 `checkpoints/gesture.pt` |
| `export_gesture.py` | 导出 `public/models/gesture.onnx` + json（size / labels / mean / std / valAcc） |
| `fetch_onnxruntime.sh` | 从 jsdelivr 拉 onnxruntime-web 到 `public/vendor/onnxruntime/` |

## 关键参数（改前先看）

- 物体检测：MediaPipe efficientdet_lite0，score 0.3，最多 10 个目标。
- 姿态模型：输入 416×416，letterbox 灰边 114，score 0.35，无内置 NMS（前端按类别取最大分）。
- YOLO11 输出 `[1, 4+nc, N]`，前端兼容转置形态。
- `data.yaml` 的 names 保留完整 80 类，避免微调砍掉类别头。

## 产物

| 文件 | 大小 | 说明 |
|---|---|---|
| `public/models/efficientdet_lite0.tflite` | 4.5MB | MediaPipe 物体检测（浏览器内） |
| `public/models/yolo11n_posture.onnx` | 10.5MB | 社区微调 YOLO11n，跌倒/坐/站 3 类，固定 416 输入 |
| `public/models/gesture.onnx` | 5.9MB | MobileNetV3-small，8 类手势 |

## 测试

- 服务端消费姿态结果的单测：`node --test test/liveVision.test.js`（含「模型姿态优先于框高推断」用例）。
- 浏览器实跑：打开 `/live-vision.html`，控制台出现「已加载人体姿态模型（坐/站/跌倒）」即为生效；物体检测由 MediaPipe 提供。

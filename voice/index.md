# voice 索引

本地 TTS 兜底服务（Kokoro-82M v1.1-zh，ONNX）。**主链路仍是智谱 GLM 云 API**，本目录只在云端失败时被调用，云端正常时完全不参与。

## 文件

| 文件 | 职责 |
|---|---|
| `tts_server.py` | 本地 HTTP 服务，`127.0.0.1:41950`（`VOICE_PORT` 可覆盖）。`POST /synthesize {text, voice, speed}` → wav。合成前把中文逗号「，」替换成顿号「、」，把长停顿压成极短停顿 |
| `models/model_quantized.onnx` | Kokoro 88MB 量化声学模型 |
| `models/config.json`、`models/tokenizer.json` | 采样率、音色列表、文本前端配置 |
| `voices/*.bin` | 4 个中文女声：`zf_xiaobei` / `zf_xiaoni` / `zf_xiaoxiao` / `zf_xiaoyi`（各 ~0.5MB） |
| `samples/HEARME_*.wav` | 开源参考音（同源于 hexgrad/Kokoro-82M-v1.1-zh），供比对与换音色试听 |
| `out/*.wav` | 试听产物，可随时删除，不参与运行 |

## 调用方

[src/core/tts.js](../src/core/tts.js) 的 `synthesizeLocal()`：云端 `synthesize()` 抛错时自动退回本地；本地未启动则照旧返回失败，不改变原有行为。地址可用 `VOICE_LOCAL_URL` 覆盖，音色用 `VOICE_LOCAL_NAME`（默认 `zf_xiaoyi`）。

## 音色染色

默认音色 `zf_xiaoyi`，合成后由 `synthesizeLocal()` 调系统 `ffmpeg` 做一层“甜音色”：升 5 个半音（`asetrate` + `aresample` + `atempo` 还原时长）、`highpass=120` 切低频、3kHz `+4dB`、`treble +6dB`。参数与 `voice/out/audition_xiaoyi_sweet3.wav` 一致。ffmpeg 不在 PATH 或执行失败时退回原始音频，不阻塞合成。停顿走文本层：`tts_server.py` 把「，」换成「、」，实测停顿约 66ms。

## 启动

```bash
/root/vision-venv/bin/python voice/tts_server.py
```

依赖装在 WSL 的 `/root/vision-venv`（`kokoro_onnx` / `misaki` / `onnxruntime` / `soundfile`），**不含 torch**——推理走 ONNX Runtime。

## 端口约定

`41950` 为本地 TTS 专用。`41888` 是主服务，`41900` 是硬件建模通道，不得占用。

## 性能（CPU 实测）

RTF ≈ 1.6，3 秒语音约 5 秒合成。无 GPU 时这是上限，换更小模型或降采样率才能再快。

## 测试

无单测。手动验证：

```bash
curl -s -X POST http://127.0.0.1:41950/synthesize \
  -H 'Content-Type: application/json' \
  -d '{"text":"你好呀","voice":"zf_xiaoxiao"}' --output /tmp/t.wav
```

#!/usr/bin/env python3
"""大肥鱼的本地语音服务（Kokoro-82M，CPU）。

只做一件事：把文本合成成 wav，供 Node 端兜底调用。
- 模型：voice/models/model_quantized.onnx（88MB）
- 音色：voice/voices/voices.bin（中文女声 4 个）
- 中文分词：misaki ZHG2P（jieba + pypinyin），不经过 espeak

启动：
    /root/vision-venv/bin/python voice/tts_server.py
接口：
    GET  /health             -> {"ok": true, "voices": [...]}
    POST /synthesize         -> {"file": "...", "duration": 1.23}
         body: {"text": "...", "voice": "zf_xiaoxiao", "speed": 1.0}
"""

import json
import os
import threading
import time
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import numpy as np
from kokoro_onnx import Kokoro
from misaki.zh import ZHG2P

BASE = os.path.dirname(os.path.abspath(__file__))
MODEL = os.path.join(BASE, "models", "model_quantized.onnx")
VOICES = os.path.join(BASE, "voices", "voices.bin")
OUT = os.path.join(BASE, "out")
PORT = int(os.environ.get("VOICE_PORT", "41950"))
DEFAULT_VOICE = os.environ.get("VOICE_DEFAULT", "zf_xiaoyi")
MAX_TEXT = 600

os.makedirs(OUT, exist_ok=True)

print("[voice] 加载模型…", flush=True)
_kokoro = Kokoro(MODEL, VOICES)
_g2p = ZHG2P(version="1.0")
_lock = threading.Lock()          # ORT session 不保证并发安全，串行化
_voice_names = sorted(
    name for name in np.load(VOICES).files if name.startswith("zf_")
)
print(f"[voice] 就绪，音色 {_voice_names}", flush=True)


def synthesize(text, voice, speed):
    if voice not in _voice_names:
        voice = DEFAULT_VOICE
    # 逗号换顿号：把「，」的长停顿压成「、」的极短停顿，听感更紧凑
    text = text.replace("，", "、")
    phonemes, _ = _g2p(text)
    with _lock:
        samples, sr = _kokoro.create(phonemes, voice=voice, speed=speed, is_phonemes=True)
    pcm = np.clip(samples, -1.0, 1.0)
    name = f"{uuid.uuid4().hex[:12]}.wav"
    path = os.path.join(OUT, name)
    with wave.open(path, "wb") as fh:
        fh.setnchannels(1)
        fh.setsampwidth(2)
        fh.setframerate(sr)
        fh.writeframes((pcm * 32767).astype(np.int16).tobytes())
    return name, len(samples) / sr


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def _json(self, code, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.startswith("/health"):
            self._json(200, {"ok": True, "voices": _voice_names, "default": DEFAULT_VOICE})
            return
        self._json(404, {"error": "not found"})

    def do_POST(self):
        if not self.path.startswith("/synthesize"):
            self._json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length") or 0)
            data = json.loads(self.rfile.read(length) or b"{}")
            text = str(data.get("text") or "").strip()
            if not text:
                self._json(400, {"error": "text 不能为空"})
                return
            if len(text) > MAX_TEXT:
                text = text[:MAX_TEXT]
            voice = str(data.get("voice") or DEFAULT_VOICE)
            speed = float(data.get("speed") or 1.0)
            speed = min(1.6, max(0.7, speed))
            started = time.time()
            name, duration = synthesize(text, voice, speed)
            self._json(200, {
                "file": name,
                "duration": round(duration, 2),
                "cost": round(time.time() - started, 2),
                "voice": voice
            })
        except Exception as exc:
            self._json(500, {"error": f"{type(exc).__name__}: {exc}"})


if __name__ == "__main__":
    # 只监听本机，不对外暴露
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"[voice] http://127.0.0.1:{PORT}", flush=True)
    server.serve_forever()

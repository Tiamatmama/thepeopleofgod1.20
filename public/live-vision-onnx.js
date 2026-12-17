'use strict';

// ONNX 版视觉模型：社区微调的 YOLO11n 人体姿态检测器 + MobileNetV3 手势分类器。
// 物体检测交给 MediaPipe；模型或运行时缺失时页面照常回退，不阻塞主流程。
// 原图仍然只在浏览器内解码，不上传。

(function () {
  const ORT_URL = '/vendor/onnxruntime/ort.min.js';
  // 社区微调版：官方 YOLO11n 在「人 · 跌倒/坐/站」数据上继续训练，只用来看人的姿态；
  // 物体检测交给 MediaPipe，这里不再加载官方 YOLO 物体模型
  const POSTURE_META = '/models/yolo11n_posture.json';
  const POSTURE_MODEL = '/models/yolo11n_posture.onnx';
  const GESTURE_META = '/models/gesture.json';
  const GESTURE_MODEL = '/models/gesture.onnx';
  const PAD_COLOR = 114;

  let ortPromise = null;

  function loadOrt() {
    if (window.ort) return Promise.resolve(window.ort);
    if (ortPromise) return ortPromise;
    ortPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = ORT_URL;
      script.onload = () => {
        if (!window.ort) {
          reject(new Error('onnxruntime 未就绪'));
          return;
        }
        window.ort.env.wasm.wasmPaths = '/vendor/onnxruntime/';
        // 页面没有 COOP/COEP，关掉多线程以避免依赖 SharedArrayBuffer
        window.ort.env.wasm.numThreads = 1;
        resolve(window.ort);
      };
      script.onerror = () => reject(new Error(`加载 ${ORT_URL} 失败`));
      document.head.appendChild(script);
    });
    return ortPromise;
  }

  async function fetchJson(url) {
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error(`${url} HTTP ${res.status}`);
    return res.json();
  }

  // 等比例缩放 + 灰边填充，保持和训练时的 letterbox 一致
  function letterbox(source, size) {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = `rgb(${PAD_COLOR},${PAD_COLOR},${PAD_COLOR})`;
    ctx.fillRect(0, 0, size, size);
    const sw = source.videoWidth || source.width;
    const sh = source.videoHeight || source.height;
    const scale = Math.min(size / sw, size / sh);
    const dw = Math.round(sw * scale);
    const dh = Math.round(sh * scale);
    const dx = Math.round((size - dw) / 2);
    const dy = Math.round((size - dh) / 2);
    ctx.drawImage(source, dx, dy, dw, dh);
    return { canvas, scale, dx, dy, sw, sh };
  }

  function toTensorData(ctx, size) {
    const { data } = ctx.getImageData(0, 0, size, size);
    const pixels = size * size;
    const out = new Float32Array(pixels * 3);
    for (let i = 0; i < pixels; i += 1) {
      const src = i * 4;
      out[i] = data[src] / 255;
      out[pixels + i] = data[src + 1] / 255;
      out[pixels * 2 + i] = data[src + 2] / 255;
    }
    return out;
  }

  function iou(a, b) {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const inter = ix * iy;
    if (inter <= 0) return 0;
    return inter / (a.w * a.h + b.w * b.h - inter);
  }

  function nms(boxes, iouThreshold) {
    const kept = [];
    const sorted = boxes.slice().sort((a, b) => b.score - a.score);
    sorted.forEach((candidate) => {
      if (kept.some((item) => iou(item, candidate) > iouThreshold)) return;
      kept.push(candidate);
    });
    return kept;
  }

  // YOLO11 导出后一般是 [1, 4+nc, N]；也兼容转置过的 [1, N, 4+nc]
  function decodeYolo(output, meta, box) {
    const dims = output.dims;
    const data = output.data;
    const nc = meta.names.length;
    const rows = 4 + nc;
    let anchors;
    let at;
    if (dims.length === 3 && dims[1] === rows) {
      anchors = dims[2];
      at = (anchor, idx) => data[idx * anchors + anchor];
    } else if (dims.length === 3 && dims[2] === rows) {
      anchors = dims[1];
      at = (anchor, idx) => data[anchor * rows + idx];
    } else {
      throw new Error(`不认识的输出形状 ${JSON.stringify(dims)}`);
    }

    const threshold = meta.scoreThreshold || 0.35;
    const candidates = [];
    for (let a = 0; a < anchors; a += 1) {
      let best = -1;
      let bestScore = 0;
      for (let c = 0; c < nc; c += 1) {
        const score = at(a, 4 + c);
        if (score > bestScore) {
          bestScore = score;
          best = c;
        }
      }
      if (best < 0 || bestScore < threshold) continue;
      const cx = at(a, 0);
      const cy = at(a, 1);
      const w = at(a, 2);
      const h = at(a, 3);
      const x = (cx - w / 2 - box.dx) / box.scale / box.sw;
      const y = (cy - h / 2 - box.dy) / box.scale / box.sh;
      const nw = w / box.scale / box.sw;
      const nh = h / box.scale / box.sh;
      if (nw <= 0.005 || nh <= 0.005) continue;
      candidates.push({
        label: meta.names[best] || 'object',
        score: bestScore,
        box: {
          x: Math.max(0, Math.min(1, x)),
          y: Math.max(0, Math.min(1, y)),
          w: Math.min(nw, 1),
          h: Math.min(nh, 1)
        }
      });
    }
    return nms(candidates, 0.45);
  }

  async function createYoloDetector(metaUrl, modelUrl) {
    const meta = await fetchJson(metaUrl);
    const ort = await loadOrt();
    const size = meta.imgsz || 320;
    const session = await ort.InferenceSession.create(modelUrl, { executionProviders: ['wasm'] });
    const inputName = session.inputNames[0];

    return {
      backend: 'onnx',
      size,
      // 返回结构对齐 live-vision 的 track 数组；异步交给调用方 await
      async detect(video) {
        if (!video || video.readyState < 2) return [];
        const box = letterbox(video, size);
        const ctx = box.canvas.getContext('2d', { willReadFrequently: true });
        const tensor = new ort.Tensor('float32', toTensorData(ctx, size), [1, 3, size, size]);
        const feeds = {};
        feeds[inputName] = tensor;
        const result = await session.run(feeds);
        const output = result[session.outputNames[0]];
        if (!output) return [];
        return decodeYolo(output, meta, box);
      }
    };
  }

  function createPostureDetector() {
    return createYoloDetector(POSTURE_META, POSTURE_MODEL);
  }

  async function createGestureClassifier() {
    const meta = await fetchJson(GESTURE_META);
    const ort = await loadOrt();
    const session = await ort.InferenceSession.create(GESTURE_MODEL, { executionProviders: ['wasm'] });
    const size = meta.size || 224;
    const mean = meta.mean || [0.485, 0.456, 0.406];
    const std = meta.std || [0.229, 0.224, 0.225];
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const labels = meta.labels || [];
    return {
      labels,
      // region: {x,y,w,h} 归一化坐标
      async classify(video, region) {
        if (!video || video.readyState < 2) return null;
        const sw = video.videoWidth;
        const sh = video.videoHeight;
        ctx.drawImage(
          video,
          region.x * sw, region.y * sh, region.w * sw, region.h * sh,
          0, 0, size, size
        );
        const { data } = ctx.getImageData(0, 0, size, size);
        const pixels = size * size;
        const input = new Float32Array(pixels * 3);
        for (let i = 0; i < pixels; i += 1) {
          const src = i * 4;
          input[i] = (data[src] / 255 - mean[0]) / std[0];
          input[pixels + i] = (data[src + 1] / 255 - mean[1]) / std[1];
          input[pixels * 2 + i] = (data[src + 2] / 255 - mean[2]) / std[2];
        }
        const tensor = new ort.Tensor('float32', input, [1, 3, size, size]);
        const feeds = {};
        feeds[session.inputNames[0]] = tensor;
        const result = await session.run(feeds);
        const logits = result[session.outputNames[0]].data;
        let best = 0;
        for (let i = 1; i < logits.length; i += 1) {
          if (logits[i] > logits[best]) best = i;
        }
        return { label: labels[best] || '', index: best };
      }
    };
  }

  window.LiveVisionOnnx = { createPostureDetector, createGestureClassifier };
})();

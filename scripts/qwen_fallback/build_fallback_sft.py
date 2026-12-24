"""Qwen3-0.6B 本机兜底模型 —— 微调数据构建（字段级 emotion）

对齐对象：src/core/localLLM.js 的 buildPrompt()/complete()
  prompt 的拼法必须和推理时完全一致，否则训练和上线是两套格式：
    1. 首行固定「请用简短自然的中文接着对话，只输出回复正文。」
    2. 只取最近 6 轮 user/assistant，越近越优先
    3. 最近一条用户消息最多 260 字，更早的轮次各最多 90 字
    4. 总预算 maxPromptChars（默认 420 字）
    5. 末轮是用户时补一行「你：」等模型续写
  本文件把同一套规则复刻成 Python，改动任何一条都要同步改回 localLLM.js。

样本格式（一行一条，emotion 追加在最后）
    {
      "id":       "sha1(prompt+response) 前 12 位",
      "prompt":   "请用简短自然的中文接着对话，只输出回复正文。\n用户：...\n你：",
      "response": "模型该学会的那句回复",
      "emotion":  [0,0,0,0,0,0,1],     # 7 维 0/1，顺序见 EMOTIONS，末尾字段
      "labels":   ["calm"],            # emotion 的可读形式，人工核对用
      "intensity": 0.4,
      "source":   "session | qq_session",
      "session":  "session_xxx",
      "ts":       1797512049171
    }

emotion 的语义：这条 response **本身表达的情绪**，由规则从正文打标（纯 0.6B 体量，
不指望它学多标签推理，字段只作辅助监督 / 条件化输入）。

两种用法（训练侧自己选，数据侧都支持）：
  A. 纯 SFT：只用 prompt + response，emotion 字段忽略
  B. 条件化：把 emotion 转成短串拼进 prompt 首行，例如
     「请用简短自然的中文接着对话，只输出回复正文。当前情绪：害羞(0.6)」
     转串逻辑见 emotion_prefix()，保证训练与推理用同一函数
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from collections import Counter
from pathlib import Path

# ---------------------------------------------------------------- 与 localLLM.js 对齐的常量

MAX_PROMPT_CHARS = 420
MAX_TURNS = 6
CAP_NEAREST = 260
CAP_EARLIER = 90
HEADER = "请用简短自然的中文接着对话，只输出回复正文。"

EMOTIONS = ("happy", "sad", "shy", "anxious", "jealous", "dependent", "calm")
EMOTION_INDEX = {name: i for i, name in enumerate(EMOTIONS)}
DEFAULT_INTENSITY = 0.4

# 规则线索词：判定 response 自身表达的情绪。
# TODO(你): 想换成语义模型 / effort 更强的标注时，只替换 EmotionLabeler.label 的实现
KEYWORD_RULES = {
    "happy": ("哈哈", "嘿嘿", "开心", "高兴", "太好了", "好耶", "喜欢", "笑死"),
    "sad": ("难过", "伤心", "失望", "呜呜", "委屈", "想哭", "算了"),
    "shy": ("害羞", "脸红", "不好意思", "别这样", "讨厌啦", "别看"),
    "anxious": ("担心", "害怕", "不安", "怎么办", "会不会", "慌"),
    "jealous": ("吃醋", "凭什么", "又在跟", "谁啊", "不理你"),
    "dependent": ("陪我", "别走", "不要走", "离不开", "想你了", "别丢下"),
    "calm": (),
}

ROOT = Path(__file__).resolve().parents[2]
DATA_DIR = ROOT / "data"
OUT_DIR = DATA_DIR / "datasets"

MIN_RESPONSE_CHARS = 2
MAX_RESPONSE_CHARS = 300


# ---------------------------------------------------------------- 打标

class EmotionLabeler:
    def label(self, text: str):
        hits = [name for name, words in KEYWORD_RULES.items()
                if words and any(word in text for word in words)]
        if not hits:
            vector = [0] * len(EMOTIONS)
            vector[EMOTION_INDEX["calm"]] = 1
            return vector, ["calm"], 0.2
        vector = [0] * len(EMOTIONS)
        for name in hits:
            vector[EMOTION_INDEX[name]] = 1
        return vector, hits, DEFAULT_INTENSITY


def emotion_prefix(labels, intensity):
    """条件化训练用：把 7 维结果压成一句可拼进 prompt 的短串。"""
    if not labels:
        return ""
    return f"当前情绪：{'、'.join(labels)}({intensity:.1f})"


# ---------------------------------------------------------------- prompt 复刻

def text_of(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return " ".join(p.get("text", "") for p in content
                        if isinstance(p, dict) and p.get("type") == "text")
    return ""


def build_prompt(history, end_index, max_chars=MAX_PROMPT_CHARS, header=HEADER):
    """history[:end_index] 是模型可见的上下文，history[end_index] 是要学的回复。

    与 localLLM.buildPrompt 的差别只有一处：那边用 messages 的最近 6 条，
    这里按「回复之前的所有消息」取最近的 6 条，语义等价。
    """
    turns = []
    used = 0
    for i in range(end_index - 1, -1, -1):
        if len(turns) >= MAX_TURNS:
            break
        msg = history[i]
        role = msg.get("role")
        if role not in ("user", "assistant"):
            continue
        text = re.sub(r"\s+", " ", text_of(msg.get("content"))).strip()
        if not text:
            continue
        room = max_chars - used
        if room <= 10:
            break
        cap = min(CAP_NEAREST if not turns else CAP_EARLIER, room)
        turns.insert(0, {"role": role, "text": text[:cap]})
        used += min(len(text), cap)

    if not turns:
        return ""
    lines = [header]
    for turn in turns:
        lines.append(f"{'用户' if turn['role'] == 'user' else '你'}：{turn['text']}")
    if turns[-1]["role"] == "user":
        lines.append("你：")
    return "\n".join(lines)


# ---------------------------------------------------------------- 读取

def iter_sessions(base_dir, tag):
    for path in sorted(base_dir.rglob("*.json")):
        try:
            with path.open("r", encoding="utf-8") as fp:
                doc = json.load(fp)
        except (OSError, json.JSONDecodeError):
            print(f"[跳过] 解析失败: {path.name}", file=sys.stderr)
            continue
        session_id = doc.get("sessionId") or path.stem
        for user in (doc.get("users") or {}).values():
            history = user.get("conversationHistory") or []
            for idx, msg in enumerate(history):
                if msg.get("role") != "assistant":
                    continue
                reply = re.sub(r"\s+", " ", text_of(msg.get("content"))).strip()
                if not (MIN_RESPONSE_CHARS <= len(reply) <= MAX_RESPONSE_CHARS):
                    continue
                prompt = build_prompt(history, idx)
                if not prompt:
                    continue
                yield {
                    "prompt": prompt,
                    "response": reply,
                    "source": tag,
                    "session": session_id,
                    "ts": msg.get("timestamp") or 0,
                }


# ---------------------------------------------------------------- 构建

def build(out_dir=OUT_DIR, limit=0, conditional=False):
    labeler = EmotionLabeler()
    records, seen = [], set()

    for tag, base in (("session", DATA_DIR / "sessions"),
                      ("qq_session", DATA_DIR / "qq_sessions")):
        count = 0
        for raw in iter_sessions(base, tag):
            rid = hashlib.sha1(
                f"{raw['prompt']}\x00{raw['response']}".encode("utf-8")
            ).hexdigest()[:12]
            if rid in seen:
                continue
            seen.add(rid)
            vector, labels, intensity = labeler.label(raw["response"])
            prompt = raw["prompt"]
            if conditional:                     # 条件化：情绪拼进首行
                extra = emotion_prefix(labels, intensity)
                if extra:
                    prompt = prompt.replace(HEADER, f"{HEADER}{extra}", 1)
            records.append({
                "id": rid,
                "prompt": prompt,
                "response": raw["response"],
                "emotion": vector,
                "labels": labels,
                "intensity": round(intensity, 2),
                "source": raw["source"],
                "session": raw["session"],
                "ts": raw["ts"],
            })
            count += 1
            if limit and len(records) >= limit:
                break
        print(f"[载入] {tag}: {count} 条", file=sys.stderr)
        if limit and len(records) >= limit:
            break

    out_dir.mkdir(parents=True, exist_ok=True)
    suffix = "cond" if conditional else "sft"
    jsonl_path = out_dir / f"qwen06b-fallback-{suffix}.jsonl"
    with jsonl_path.open("w", encoding="utf-8") as fp:
        for rec in records:
            fp.write(json.dumps(rec, ensure_ascii=False) + "\n")

    stats = {
        "total": len(records),
        "by_source": dict(Counter(r["source"] for r in records)),
        "by_label": dict(Counter(label for r in records for label in r["labels"])),
        "multilabel": sum(1 for r in records if len(r["labels"]) > 1),
        "avg_prompt_chars": round(sum(len(r["prompt"]) for r in records) / max(1, len(records)), 1),
        "avg_response_chars": round(sum(len(r["response"]) for r in records) / max(1, len(records)), 1),
        "class_order": list(EMOTIONS),
    }
    stats_path = out_dir / f"qwen06b-fallback-{suffix}.stats.json"
    with stats_path.open("w", encoding="utf-8") as fp:
        json.dump(stats, fp, ensure_ascii=False, indent=2)

    print(f"[写出] {jsonl_path}  共 {len(records)} 条")
    print(f"[统计] {json.dumps(stats, ensure_ascii=False)}")
    return jsonl_path, stats


# ---------------------------------------------------------------- 训练侧（你来补）

# TODO(你): 只按约定接，数据侧不用再改
#   from torch.utils.data import Dataset
#   class FallbackSFT(Dataset):
#       def __getitem__(self, i):
#           r = self.records[i]
#           # 条件化版：prompt 已含「当前情绪：…」，直接 tokenize(prompt + response)
#           # 纯 SFT 版：忽略 emotion，标签仍只用 response 部分算 loss
#           ...
#   注意两点：
#     1. loss 只回传 response 段（prompt 段 label 置 -100），否则 0.6B 会学成复读提示词
#     2. 切分按 session 走，避免同一段对话跨 train/val


def main(argv=None):
    parser = argparse.ArgumentParser(description="构建 Qwen3-0.6B 兜底模型微调数据")
    parser.add_argument("--out", default=str(OUT_DIR))
    parser.add_argument("--limit", type=int, default=0, help="最多多少条，0 不限")
    parser.add_argument("--conditional", action="store_true",
                        help="把 emotion 拼进 prompt 首行（条件化训练），默认纯 SFT")
    args = parser.parse_args(argv)
    build(out_dir=Path(args.out), limit=args.limit, conditional=args.conditional)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

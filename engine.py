"""字幕工作台的後端核心：設定、ffmpeg、語音辨識、文字對齊、Claude 翻譯、燒錄。"""
from __future__ import annotations

import difflib
import json
import os
import re
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from array import array
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import httpx

ROOT = Path(__file__).resolve().parent
DATA = ROOT / "data"
PROJECTS = DATA / "projects"
FONTS = DATA / "fonts"
EXPORTS = DATA / "exports"
CONFIG_FILE = DATA / "config.json"
for _d in (DATA, PROJECTS, FONTS, EXPORTS):
    _d.mkdir(parents=True, exist_ok=True)

try:  # 讀 .env（可選）
    from dotenv import load_dotenv

    load_dotenv(ROOT / ".env")
except Exception:  # noqa: BLE001
    pass

NO_WINDOW = getattr(subprocess, "CREATE_NO_WINDOW", 0)

# ───────────────────────── 設定 ─────────────────────────

DEFAULT_CONFIG = {
    "elevenlabs_api_key": "",
    "anthropic_api_key": "",
    "stt_model": "scribe_v3",
    "claude_model": "claude-opus-5-5",
    "ai_provider": "gemini",
    "gemini_api_key": "",
    "gemini_model": "gemini-flash-latest",
    "keyterms": [],
    "replacements": [],  # [[錯, 對], ...]
}
_cfg_lock = threading.Lock()


def load_config() -> dict:
    cfg = dict(DEFAULT_CONFIG)
    if CONFIG_FILE.exists():
        try:
            cfg.update(json.loads(CONFIG_FILE.read_text("utf-8")))
        except Exception:  # noqa: BLE001
            pass
    return cfg


def save_config(patch: dict) -> dict:
    with _cfg_lock:
        cfg = load_config()
        cfg.update(patch)
        write_json(CONFIG_FILE, cfg)
        return cfg


def elevenlabs_key(cfg: dict) -> str:
    return (cfg.get("elevenlabs_api_key") or os.environ.get("ELEVENLABS_API_KEY") or "").strip()


def gemini_key(cfg: dict) -> str:
    return (cfg.get("gemini_api_key") or os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()


def anthropic_key(cfg: dict) -> str:
    return (cfg.get("anthropic_api_key") or os.environ.get("ANTHROPIC_API_KEY") or "").strip()


def write_json(path: Path, data) -> None:
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False), "utf-8")
    os.replace(tmp, path)


# ───────────────────────── 背景工作 ─────────────────────────

JOBS: dict[str, dict] = {}


def new_job(kind: str) -> dict:
    job = {"id": uuid.uuid4().hex[:12], "kind": kind, "status": "running", "stage": "", "progress": 0.0,
           "error": None, "result": None, "started": time.time()}
    JOBS[job["id"]] = job
    return job


def run_job(job: dict, fn, *args) -> None:
    def wrap():
        try:
            job["result"] = fn(job, *args)
            job["status"] = "done"
            job["progress"] = 1.0
        except UserError as e:
            job["status"] = "error"
            job["error"] = str(e)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            job["status"] = "error"
            job["error"] = f"{type(e).__name__}: {e}"

    threading.Thread(target=wrap, daemon=True).start()


class UserError(Exception):
    """可以直接顯示給使用者看的錯誤。"""


# ───────────────────────── ffmpeg ─────────────────────────


def ffmpeg_exe() -> str:
    p = shutil.which("ffmpeg")
    if p:
        return p
    import imageio_ffmpeg

    return imageio_ffmpeg.get_ffmpeg_exe()


def probe(path: Path) -> dict:
    """用 ffmpeg -i 讀出長度、解析度、fps。"""
    r = subprocess.run([ffmpeg_exe(), "-hide_banner", "-i", str(path)], capture_output=True,
                       creationflags=NO_WINDOW)
    err = r.stderr.decode("utf-8", "replace")
    info = {"duration": 0.0, "width": 0, "height": 0, "fps": 30.0, "hasVideo": False, "hasAudio": False}
    m = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", err)
    if m:
        info["duration"] = int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3])
    for line in err.splitlines():
        if "Video:" in line and not info["hasVideo"] and "attached pic" not in line:
            info["hasVideo"] = True
            m2 = re.search(r"\b(\d{2,5})x(\d{2,5})\b", line)
            if m2:
                info["width"], info["height"] = int(m2[1]), int(m2[2])
            m3 = re.search(r"([\d.]+)\s*fps", line)
            if m3:
                info["fps"] = float(m3[1])
            rot = re.search(r"rotate\s*:\s*(-?\d+)", err) or re.search(r"rotation of (-?[\d.]+)", err)
            if rot and abs(round(float(rot[1]))) % 180 == 90:
                info["width"], info["height"] = info["height"], info["width"]
        if "Audio:" in line:
            info["hasAudio"] = True
    return info


def run_ffmpeg(args: list[str], duration: float, on_progress=None, cwd: Path | None = None) -> None:
    cmd = [ffmpeg_exe(), "-hide_banner", "-nostats", "-progress", "pipe:1", "-y", *args]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, cwd=cwd,
                            creationflags=NO_WINDOW)
    tail: list[str] = []

    def drain_err():
        for raw in proc.stderr:  # type: ignore[union-attr]
            tail.append(raw.decode("utf-8", "replace").rstrip())
            del tail[:-30]

    t = threading.Thread(target=drain_err, daemon=True)
    t.start()
    for raw in proc.stdout:  # type: ignore[union-attr]
        line = raw.decode("utf-8", "replace").strip()
        if line.startswith("out_time_us=") or line.startswith("out_time_ms="):
            try:
                us = int(line.split("=", 1)[1])
                if on_progress and duration > 0:
                    on_progress(min(1.0, us / 1e6 / duration))
            except ValueError:
                pass
    proc.wait()
    t.join(timeout=2)
    if proc.returncode != 0:
        raise UserError("ffmpeg 處理失敗：" + " / ".join(x for x in tail[-4:] if x))


def extract_audio(src: Path, dst: Path, duration: float, on_progress=None) -> None:
    run_ffmpeg(["-i", str(src), "-vn", "-ac", "1", "-ar", "16000", "-c:a", "libmp3lame", "-b:a", "64k",
                str(dst)], duration, on_progress)


PEAKS_RATE = 100  # 每秒幾個波形點


def compute_peaks(audio: Path) -> list[int]:
    r = subprocess.run([ffmpeg_exe(), "-hide_banner", "-v", "error", "-i", str(audio), "-ac", "1", "-ar", "8000",
                        "-f", "s16le", "pipe:1"], capture_output=True, creationflags=NO_WINDOW)
    a = array("h")
    a.frombytes(r.stdout[: len(r.stdout) // 2 * 2])
    step = 8000 // PEAKS_RATE
    out = []
    for i in range(0, len(a), step):
        seg = a[i:i + step]
        if not seg:
            break
        v = max(max(seg), -min(seg))
        out.append(min(1000, v * 1000 // 32768))
    return out


# ───────────────────────── 語音辨識（ElevenLabs Scribe） ─────────────────────────

ELEVEN_URL = "https://api.elevenlabs.io/v1/speech-to-text"


def clean_keyterms(terms: list[str]) -> list[str]:
    out = []
    for t in terms:
        t = re.sub(r"[<>{}\[\]\\]", "", str(t)).strip()
        if not t or len(t) > 50 or len(t.split()) > 5 or t in out:
            continue
        out.append(t)
    return out[:1000]


def eleven_transcribe(audio: Path, cfg: dict, lang: str | None, diarize: bool, keyterms: list[str]) -> dict:
    key = elevenlabs_key(cfg)
    if not key:
        raise UserError("還沒設定 ElevenLabs API Key（右上角「設定」）。")
    models = [cfg.get("stt_model") or "scribe_v3"]
    for m in ("scribe_v3", "scribe_v2"):
        if m not in models:
            models.append(m)
    last_err = ""
    for model in models:
        data: dict = {"model_id": model, "timestamps_granularity": "character", "tag_audio_events": "false",
                      "diarize": "true" if diarize else "false"}
        if lang:
            data["language_code"] = lang
        if keyterms:
            data["keyterms"] = keyterms
        with audio.open("rb") as f:
            try:
                r = httpx.post(ELEVEN_URL, headers={"xi-api-key": key}, data=data,
                               files={"file": (audio.name, f, "audio/mpeg")},
                               timeout=httpx.Timeout(1800, connect=30))
            except httpx.HTTPError as e:
                raise UserError(f"連不上 ElevenLabs：{e}") from e
        if r.status_code == 200:
            out = r.json()
            out["_model"] = model
            return out
        body = r.text[:500]
        if "api_key_id_used_as_api_key" in body:
            raise UserError("貼到的是 Key 的「ID」，不是 Key 本身。請到 ElevenLabs → Developers → API Keys 重新建立一把，"
                            "複製建立當下顯示、以 sk_ 開頭的那串，再貼到「設定」。")
        if r.status_code == 401 or "authentication_error" in body or "invalid_api_key" in body:
            raise UserError("ElevenLabs API Key 無效或沒有 Speech to Text 權限，請到「設定」重新貼上（應以 sk_ 開頭）。")
        if r.status_code in (400, 404, 422) and "model" in body.lower():
            last_err = body
            continue  # 換下一個模型再試
        raise UserError(f"ElevenLabs 回傳 {r.status_code}：{body}")
    raise UserError(f"ElevenLabs 不接受這些模型：{last_err}")


CJK_RE = re.compile(r"[　-鿿豈-﫿＀-￯㐀-䶿]")


def _is_cjk(ch: str) -> bool:
    return bool(CJK_RE.match(ch))


def normalize_words(resp: dict, script: str = "tw") -> list[dict]:
    """把辨識結果攤平成「每個字一筆」：{c, s, e, w, spk}。w = 原本的詞編號（斷句時避免把詞切開）。"""
    words = resp.get("words") or []
    if not words and resp.get("transcripts"):
        words = resp["transcripts"][0].get("words") or []
    conv = _converter(script)
    toks: list[dict] = []
    widx = 0
    for w in words:
        typ = w.get("type") or "word"
        text = w.get("text") or ""
        if typ == "audio_event" or not text:
            continue
        s = w.get("start")
        e = w.get("end")
        spk = w.get("speaker_id")
        if typ == "spacing":
            if text.strip() == "":
                toks.append({"c": " ", "s": s, "e": e, "w": -1, "spk": spk})
            continue
        widx += 1
        chars = w.get("characters") or []
        pieces: list[tuple[str, float | None, float | None]] = []
        if chars and "".join(c.get("text") or "" for c in chars) == text:
            for c in chars:
                for ch in c.get("text") or "":
                    pieces.append((ch, c.get("start"), c.get("end")))
        else:
            cps = list(text)
            n = len(cps)
            if s is not None and e is not None and n:
                d = (e - s) / n
                pieces = [(ch, s + d * i, s + d * (i + 1)) for i, ch in enumerate(cps)]
            else:
                pieces = [(ch, s, e) for ch in cps]
        # 簡轉繁：以「詞」為單位轉，字數不變才套用
        if conv:
            orig = "".join(p[0] for p in pieces)
            new = conv.convert(orig)
            if len(new) != len(orig):
                new = "".join(conv.convert(ch) if len(conv.convert(ch)) == 1 else ch for ch in orig)
            pieces = [(new[i], p[1], p[2]) for i, p in enumerate(pieces)]
        for ch, cs, ce in pieces:
            if ch.isspace():
                toks.append({"c": " ", "s": cs, "e": ce, "w": -1, "spk": spk})
            else:
                toks.append({"c": ch, "s": cs, "e": ce, "w": widx, "spk": spk})
    _fill_missing_times(toks)
    # 兩個中文字（或標點）中間的空白拿掉；英文單字之間的空白留著
    out: list[dict] = []
    for i, t in enumerate(toks):
        if t["c"] == " ":
            prev = out[-1]["c"] if out else ""
            nxt = next((x["c"] for x in toks[i + 1:] if x["c"] != " "), "")
            if not prev or not nxt or prev == " " or _is_cjk(prev) or _is_cjk(nxt):
                continue
        out.append(t)
    for t in out:
        t["s"] = round(float(t["s"]), 3)
        t["e"] = round(max(float(t["e"]), float(t["s"])), 3)
    return out


def _fill_missing_times(toks: list[dict]) -> None:
    n = len(toks)
    i = 0
    last = 0.0
    while i < n:
        if toks[i]["s"] is None or toks[i]["e"] is None:
            j = i
            while j < n and (toks[j]["s"] is None or toks[j]["e"] is None):
                j += 1
            nxt = toks[j]["s"] if j < n else last + 0.2 * (j - i)
            d = max(0.0, (nxt - last)) / max(1, j - i)
            for k in range(i, j):
                toks[k]["s"] = last + d * (k - i)
                toks[k]["e"] = last + d * (k - i + 1)
            i = j
        else:
            last = toks[i]["e"]
            i += 1


_CONV_CACHE: dict = {}


def _converter(script: str):
    if script != "tw":
        return None
    if "tw" not in _CONV_CACHE:
        try:
            import opencc

            _CONV_CACHE["tw"] = opencc.OpenCC("s2tw")
        except Exception:  # noqa: BLE001
            _CONV_CACHE["tw"] = None
    return _CONV_CACHE["tw"]


# ───────────────────────── 文字對齊（匯入修正字幕用） ─────────────────────────


def align_text(old_chars: list[str], old_times: list[list[float]], new_text: str) -> list[list[float]]:
    """把新文字的每個字對到舊文字的時間；對不到的字用前後時間平均分配。"""
    new = list(new_text)
    times: list[list[float] | None] = [None] * len(new)
    # 長文分段對齊（每段 1500 字、只採用前 80%），避免 SequenceMatcher 在超長序列上太慢。
    # 只取「相同的字」的時間，其他字之後用前後時間內插。
    a_pos = 0
    b_pos = 0
    chunk = 1500
    while b_pos < len(new):
        last = b_pos + chunk >= len(new)
        b_end = len(new) if last else b_pos + chunk
        a_end = len(old_chars) if last else min(len(old_chars), a_pos + int(chunk * 1.3) + 200)
        sm = difflib.SequenceMatcher(None, old_chars[a_pos:a_end], new[b_pos:b_end], autojunk=False)
        commit = b_end if last else b_pos + int(chunk * 0.8)
        next_a = a_pos
        for blk in sm.get_matching_blocks():
            for k in range(blk.size):
                bj = b_pos + blk.b + k
                if bj >= commit:
                    break
                ai = a_pos + blk.a + k
                times[bj] = list(old_times[ai])
                next_a = ai + 1
        b_pos = commit
        a_pos = next_a
    _interpolate(times)
    return [[round(t[0], 3), round(t[1], 3)] for t in times]  # type: ignore[index]


def _interpolate(times: list) -> None:
    n = len(times)
    i = 0
    while i < n:
        if times[i] is None:
            j = i
            while j < n and times[j] is None:
                j += 1
            left = times[i - 1][1] if i > 0 else (times[j][0] if j < n else 0.0)
            right = times[j][0] if j < n else left + 0.15 * (j - i)
            if right < left:
                right = left
            d = (right - left) / (j - i)
            for k in range(i, j):
                times[k] = [left + d * (k - i), left + d * (k - i + 1)]
            i = j
        else:
            i += 1


# ───────────────────────── Claude：翻譯、章節 ─────────────────────────

LANG_NAMES = {"en": "English", "ja": "Japanese", "ko": "Korean", "zh-TW": "Traditional Chinese (Taiwan)",
              "zh-CN": "Simplified Chinese", "es": "Spanish", "fr": "French", "de": "German", "th": "Thai",
              "vi": "Vietnamese", "id": "Indonesian"}


GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta"


def gemini_models(cfg: dict) -> list[str]:
    """這把 Key 能用、支援 generateContent 的模型（新的在前）。"""
    key = gemini_key(cfg)
    if not key:
        return []
    out, token = [], ""
    for _ in range(5):
        r = httpx.get(f"{GEMINI_BASE}/models", params={"pageSize": 1000, **({"pageToken": token} if token else {})},
                      headers={"x-goog-api-key": key}, timeout=30)
        if r.status_code != 200:
            break
        d = r.json()
        for m in d.get("models", []):
            if "generateContent" in m.get("supportedGenerationMethods", []):
                out.append(m["name"].removeprefix("models/"))
        token = d.get("nextPageToken") or ""
        if not token:
            break
    keep = [m for m in out if m.startswith("gemini") and not re.search(r"tts|image|embedding|audio|live|robotics|computer", m)]
    return sorted(keep, reverse=True)


def _gemini_json(cfg: dict, system: str, prompt: str, schema: dict) -> dict:
    key = gemini_key(cfg)
    if not key:
        raise UserError("還沒設定 Gemini API Key：到 aistudio.google.com → Get API key 免費建立，再貼到「設定」。")
    model = (cfg.get("gemini_model") or "gemini-flash-latest").removeprefix("models/")
    body = {
        "systemInstruction": {"parts": [{"text": system}]},
        "contents": [{"role": "user", "parts": [{"text": prompt + "\n\nReturn only JSON that matches this JSON Schema:\n"
                                                          + json.dumps(schema, ensure_ascii=False)}]}],
        "generationConfig": {"responseMimeType": "application/json", "temperature": 0.3, "maxOutputTokens": 65536},
    }

    def call(m: str):
        return httpx.post(f"{GEMINI_BASE}/models/{m}:generateContent", headers={"x-goog-api-key": key},
                          json=body, timeout=httpx.Timeout(600, connect=30))

    try:
        r = call(model)
        if r.status_code == 404:  # 模型名稱過期：自動換成這把 Key 能用的最新 flash
            alt = next((m for m in gemini_models(cfg) if "flash" in m and "lite" not in m), None)
            if alt:
                r = call(alt)
    except httpx.HTTPError as e:
        raise UserError("連不上 Gemini API，請檢查網路。") from e
    if r.status_code in (400, 401, 403) and ("API_KEY_INVALID" in r.text or "API key not valid" in r.text):
        raise UserError("Gemini API Key 無效，請到「設定」重新貼上（aistudio.google.com → Get API key）。")
    if r.status_code == 429:
        raise UserError("Gemini 用量太快或超過免費額度，請稍等一分鐘再試。")
    if r.status_code != 200:
        try:
            msg = r.json()["error"]["message"]
        except Exception:  # noqa: BLE001
            msg = r.text[:300]
        raise UserError(f"Gemini 錯誤 {r.status_code}：{msg}")
    d = r.json()
    cand = (d.get("candidates") or [{}])[0]
    reason = cand.get("finishReason")
    if not cand.get("content"):
        block = (d.get("promptFeedback") or {}).get("blockReason")
        raise UserError(f"Gemini 沒有回覆（{block or reason or '未知原因'}），可能是內容被安全過濾。")
    if reason == "MAX_TOKENS":
        raise UserError("回覆太長被截斷，請減少一次處理的句數。")
    text = "".join(p.get("text", "") for p in cand["content"].get("parts", []) if not p.get("thought"))
    text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text.strip())
    try:
        return json.loads(text)
    except json.JSONDecodeError as e:
        raise UserError("Gemini 回傳的格式不對，請再試一次。") from e


def _ai_json(cfg: dict, system: str, prompt: str, schema: dict) -> dict:
    if (cfg.get("ai_provider") or "gemini") == "claude":
        return _claude_json(cfg, system, prompt, schema)
    return _gemini_json(cfg, system, prompt, schema)


def _claude(cfg: dict):
    import anthropic

    key = anthropic_key(cfg)
    return anthropic.Anthropic(api_key=key) if key else anthropic.Anthropic()


def _claude_json(cfg: dict, system: str, prompt: str, schema: dict) -> dict:
    import anthropic

    client = _claude(cfg)
    try:
        resp = client.beta.messages.create(
            model=cfg.get("claude_model") or "claude-opus-5-5",
            max_tokens=16000,
            betas=["server-side-fallback-2026-07-01"],
            fallbacks="default",
            system=system,
            output_config={"format": {"type": "json_schema", "schema": schema}},
            messages=[{"role": "user", "content": prompt}],
        )
    except anthropic.AuthenticationError as e:
        raise UserError("Claude 認證失敗：請在「設定」填 Anthropic API Key，或在終端機執行 ant auth login。") from e
    except anthropic.PermissionDeniedError as e:
        raise UserError(f"Claude 拒絕存取：{e.message}") from e
    except anthropic.RateLimitError as e:
        raise UserError("Claude 用量太快被限流，請稍後再試。") from e
    except anthropic.APIStatusError as e:
        raise UserError(f"Claude 錯誤 {e.status_code}：{e.message}") from e
    except anthropic.APIConnectionError as e:
        raise UserError("連不上 Claude API，請檢查網路。") from e
    except TypeError as e:  # 沒有任何認證
        raise UserError("找不到 Claude 認證：請在「設定」填 Anthropic API Key，或執行 ant auth login。") from e
    if resp.stop_reason == "refusal":
        raise UserError("Claude 拒絕了這段內容。")
    if resp.stop_reason == "max_tokens":
        raise UserError("回覆太長被截斷，請減少一次處理的句數。")
    text = next((b.text for b in resp.content if b.type == "text"), "")
    return json.loads(text)


TRANSLATE_SYSTEM = (
    "You translate video subtitles. The input is a list of short subtitle lines cut from one continuous "
    "spoken monologue or conversation, in order. Lines are often fragments of a sentence. Translate each line "
    "so that, read in sequence, the translations flow naturally as speech, while each translation still "
    "corresponds to the words in its own line (do not move content between lines unless word order forces "
    "it). Keep translations short and subtitle-friendly, spoken register, no trailing period on fragments. "
    "Keep names, brands and technical terms accurate. Return one item per input line with the same index."
)

TRANSLATE_SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {
        "type": "object", "properties": {"i": {"type": "integer"}, "t": {"type": "string"}},
        "required": ["i", "t"], "additionalProperties": False}}},
    "required": ["items"],
    "additionalProperties": False,
}


def translate_job(job: dict, cfg: dict, lines: list[dict], target: str, glossary: list[str]) -> dict:
    lang = LANG_NAMES.get(target, target)
    chunk = 120
    chunks = [lines[i:i + chunk] for i in range(0, len(lines), chunk)]
    done = [0]
    job["stage"] = f"翻譯中（{len(lines)} 句）"

    def work(ci: int) -> dict:
        part = chunks[ci]
        before = lines[max(0, ci * chunk - 8):ci * chunk]
        ctx = "\n".join(f"- {x['text']}" for x in before)
        items = "\n".join(json.dumps({"i": n, "t": x["text"]}, ensure_ascii=False) for n, x in enumerate(part))
        prompt = (f"Target language: {lang}\n"
                  + (f"Glossary / names to keep consistent: {', '.join(glossary)}\n" if glossary else "")
                  + (f"Previous lines (context only, do not translate):\n{ctx}\n" if ctx else "")
                  + f"Lines to translate (JSON per line):\n{items}")
        data = _ai_json(cfg, TRANSLATE_SYSTEM, prompt, TRANSLATE_SCHEMA)
        out = {}
        for it in data.get("items", []):
            if 0 <= it.get("i", -1) < len(part):
                out[part[it["i"]]["id"]] = it.get("t", "")
        done[0] += 1
        job["progress"] = done[0] / len(chunks)
        return out

    result: dict = {}
    with ThreadPoolExecutor(max_workers=4) as ex:
        for part in ex.map(work, range(len(chunks))):
            result.update(part)
    return {"translations": result}


CHAPTER_SCHEMA = {
    "type": "object",
    "properties": {"chapters": {"type": "array", "items": {
        "type": "object", "properties": {"t": {"type": "number"}, "title": {"type": "string"}},
        "required": ["t", "title"], "additionalProperties": False}}},
    "required": ["chapters"],
    "additionalProperties": False,
}


def chapters_job(job: dict, cfg: dict, lines: list[dict], lang: str) -> dict:
    job["stage"] = "整理章節"
    body = "\n".join(f"[{x['s']:.0f}] {x['text']}" for x in lines)
    prompt = (f"Below is a timestamped transcript (seconds in brackets). Create YouTube chapter markers: "
              f"3 to 15 chapters depending on length, first one at 0, each at the start of a topic, titles "
              f"short (under 20 characters) and written in {LANG_NAMES.get(lang, lang)}. "
              f"Use the start time of the line where the topic begins.\n\n{body}")
    data = _ai_json(cfg, "You structure video transcripts into chapters.", prompt, CHAPTER_SCHEMA)
    ch = sorted(data.get("chapters", []), key=lambda c: c["t"])
    if ch:
        ch[0]["t"] = 0
    return {"chapters": ch}


# ───────────────────────── 字型 ─────────────────────────


_FONT_CACHE: dict[str, dict] = {}


def _name(names, nid: int) -> str | None:
    best = None
    for rec in names.names:
        if rec.nameID != nid:
            continue
        try:
            s = rec.toUnicode()
        except Exception:  # noqa: BLE001
            continue
        if rec.langID in (0x409, 0) or best is None:
            best = s
    return best


def font_info(path: Path) -> dict:
    """字型的家族名稱（優先用 typographic family）與粗細。"""
    key = f"{path}|{path.stat().st_mtime}"
    if key in _FONT_CACHE:
        return _FONT_CACHE[key]
    info = {"family": path.stem, "weight": 400}
    try:
        from fontTools.ttLib import TTFont

        f = TTFont(str(path), fontNumber=0, lazy=True)
        names = f["name"]
        info["family"] = _name(names, 16) or _name(names, 1) or path.stem
        if "OS/2" in f:
            info["weight"] = int(f["OS/2"].usWeightClass or 400)
    except Exception:  # noqa: BLE001
        pass
    _FONT_CACHE[key] = info
    return info


def font_family(path: Path) -> str:
    return font_info(path)["family"]


def list_fonts() -> list[dict]:
    out = []
    for p in sorted(FONTS.iterdir()):
        if p.suffix.lower() in (".ttf", ".otf", ".ttc", ".woff", ".woff2"):
            out.append({"file": p.name, **font_info(p), "free": p.name.startswith("free-")})
    return out


# 免費可商用（SIL Open Font License）的中文字型，從 Google Fonts 下載
FREE_FONTS = [
    {"key": "notosanstc", "family": "Noto Sans TC", "name": "思源黑體", "q": "Noto+Sans+TC:wght@400;700;900",
     "desc": "最常用的字幕字型，清楚好讀"},
    {"key": "notoseriftc", "family": "Noto Serif TC", "name": "思源宋體", "q": "Noto+Serif+TC:wght@400;700;900",
     "desc": "明體，適合電影感、文青風"},
    {"key": "chironheihk", "family": "Chiron Hei HK", "name": "昭源黑體", "q": "Chiron+Hei+HK:wght@400;700;900",
     "desc": "思源黑體的改良版，字形較現代"},
    {"key": "chironsunghk", "family": "Chiron Sung HK", "name": "昭源宋體", "q": "Chiron+Sung+HK:wght@400;700",
     "desc": "思源宋體的改良版"},
    {"key": "lxgwwenkaitc", "family": "LXGW WenKai TC", "name": "霞鶩文楷", "q": "LXGW+WenKai+TC:wght@400;700",
     "desc": "楷書手寫感，溫柔、有人味"},
    {"key": "cactusclassicalserif", "family": "Cactus Classical Serif", "name": "仙人掌明體",
     "q": "Cactus+Classical+Serif", "desc": "古典書籍感的明體（檔案較大，約 28 MB）"},
    {"key": "huninn", "family": "Huninn", "name": "jf open 粉圓", "q": "Huninn", "desc": "圓體，可愛、輕鬆"},
    {"key": "iansui", "family": "Iansui", "name": "芫荽", "q": "Iansui", "desc": "手寫風格，親切"},
]


def free_fonts_status() -> list[dict]:
    have = {p.name.split("-")[1] for p in FONTS.glob("free-*")}
    return [{k: v for k, v in f.items() if k != "q"} | {"installed": f["key"] in have} for f in FREE_FONTS]


def download_free_font(job: dict, key: str) -> dict:
    f = next((x for x in FREE_FONTS if x["key"] == key), None)
    if not f:
        raise UserError("沒有這個字型")
    job["stage"] = "查詢字型檔"
    css = httpx.get(f"https://fonts.googleapis.com/css2?family={f['q']}", headers={"User-Agent": "curl/8"},
                    timeout=30).text
    files = re.findall(r"font-weight:\s*(\d+);[^}]*?src:\s*url\((https://[^)]+\.ttf)\)", css, re.S)
    if not files:
        raise UserError("Google Fonts 沒有回傳字型檔，請稍後再試。")
    for n, (w, url) in enumerate(files):
        job["stage"] = f"下載 {f['name']}（{n + 1}/{len(files)}）"
        dst = FONTS / f"free-{key}-{w}.ttf"
        tmp = dst.with_suffix(".part")
        with httpx.stream("GET", url, timeout=httpx.Timeout(300, connect=30), follow_redirects=True) as r:
            r.raise_for_status()
            total = int(r.headers.get("content-length") or 0)
            got = 0
            with open(tmp, "wb") as out:
                for chunk in r.iter_bytes(1 << 16):
                    out.write(chunk)
                    got += len(chunk)
                    if total:
                        job["progress"] = (n + got / total) / len(files)
        tmp.replace(dst)
    return {"fonts": list_fonts()}


# ───────────────────────── 燒錄字幕 ─────────────────────────


def burn_job(job: dict, folder: Path, src: Path, quality: str) -> dict:
    info = probe(src)
    job["stage"] = "燒錄字幕"
    out = folder / "output.mp4"
    preset, crf = ("veryfast", "20") if quality == "fast" else ("medium", "18")
    fontsdir = os.path.relpath(FONTS, folder).replace("\\", "/")
    vf = f"ass=subs.ass:fontsdir={fontsdir}"
    run_ffmpeg(["-i", src.name, "-vf", vf, "-c:v", "libx264", "-preset", preset, "-crf", crf,
                "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", out.name],
               info["duration"], lambda p: job.__setitem__("progress", p), cwd=folder)
    try:
        src.unlink()
    except OSError:
        pass
    return {"file": out.name}

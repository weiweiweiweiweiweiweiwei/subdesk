"""字幕工作台：本機伺服器。執行：python server.py，然後打開 http://127.0.0.1:8765"""
from __future__ import annotations

import json
import math
import os
import random
import re
import shutil
import subprocess
import time
import uuid
import wave
from array import array
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

import engine as E

app = FastAPI(title="字幕工作台")
STATIC = E.ROOT / "static"
SAFE_ID = re.compile(r"^[a-zA-Z0-9_-]{4,40}$")


def pdir(pid: str) -> Path:
    if not SAFE_ID.match(pid):
        raise HTTPException(400, "bad id")
    d = E.PROJECTS / pid
    if not d.exists():
        raise HTTPException(404, "找不到專案")
    return d


def read_project(pid: str) -> dict:
    return json.loads((pdir(pid) / "project.json").read_text("utf-8"))


async def save_body(request: Request, dst: Path) -> int:
    n = 0
    with dst.open("wb") as f:
        async for chunk in request.stream():
            f.write(chunk)
            n += len(chunk)
    return n


def safe_name(name: str, default: str = "file") -> str:
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", name or "").strip(" .")
    return name[:120] or default


# ───────────────────────── 系統 / 設定 ─────────────────────────


@app.get("/api/health")
def health():
    cfg = E.load_config()
    try:
        ff = E.ffmpeg_exe()
    except Exception:  # noqa: BLE001
        ff = ""
    return {"ffmpeg": bool(ff), "elevenlabs": bool(E.elevenlabs_key(cfg)), "anthropicKey": bool(E.anthropic_key(cfg)),
            "geminiKey": bool(E.gemini_key(cfg)), "aiProvider": cfg.get("ai_provider") or "gemini"}


@app.get("/api/settings")
def get_settings():
    cfg = E.load_config()
    mask = lambda k: (k[:4] + "…" + k[-4:]) if len(k) > 10 else ("已設定" if k else "")  # noqa: E731
    return {"elevenlabs_api_key": mask(E.elevenlabs_key(cfg)), "anthropic_api_key": mask(E.anthropic_key(cfg)),
            "gemini_api_key": mask(E.gemini_key(cfg)), "gemini_model": cfg.get("gemini_model") or "gemini-flash-latest",
            "ai_provider": cfg.get("ai_provider") or "gemini",
            "stt_model": cfg["stt_model"], "claude_model": cfg["claude_model"]}


@app.get("/api/gemini/models")
def list_gemini_models():
    return {"models": E.gemini_models(E.load_config())}


@app.post("/api/settings")
async def set_settings(request: Request):
    body = await request.json()
    patch = {}
    for k in ("elevenlabs_api_key", "anthropic_api_key", "gemini_api_key", "gemini_model", "ai_provider",
              "stt_model", "claude_model"):
        v = body.get(k)
        if v is None or v == "":
            continue
        patch[k] = "" if v == "__clear__" else str(v).strip()
    el = patch.get("elevenlabs_api_key")
    if el and not el.startswith("sk_"):
        raise E.UserError("這不是 ElevenLabs 的 API Key：真正的 Key 以 sk_ 開頭，只在建立當下顯示一次。"
                          "列表上看到的那串是 Key ID，不能用。請重新建立一把再貼上。")
    gk = patch.get("gemini_api_key")
    if gk and (len(gk) < 30 or " " in gk):
        raise E.UserError("這看起來不是完整的 Gemini API Key，請到 aistudio.google.com → Get API key 複製整串。")
    E.save_config(patch)
    return get_settings()


@app.get("/api/dict")
def get_dict():
    cfg = E.load_config()
    return {"keyterms": cfg.get("keyterms", []), "replacements": cfg.get("replacements", [])}


@app.post("/api/dict")
async def set_dict(request: Request):
    body = await request.json()
    keyterms = [str(x).strip() for x in body.get("keyterms", []) if str(x).strip()]
    reps = [[str(a), str(b)] for a, b in body.get("replacements", []) if str(a)]
    E.save_config({"keyterms": keyterms, "replacements": reps})
    return get_dict()


# ───────────────────────── 字型 ─────────────────────────


@app.get("/api/fonts")
def fonts():
    return E.list_fonts()


@app.post("/api/fonts")
async def upload_font(request: Request, name: str):
    name = safe_name(name, "font.ttf")
    if Path(name).suffix.lower() not in (".ttf", ".otf", ".ttc", ".woff", ".woff2"):
        raise HTTPException(400, "只接受 .ttf / .otf / .ttc / .woff / .woff2")
    await save_body(request, E.FONTS / name)
    return E.list_fonts()


@app.delete("/api/fonts/{file}")
def delete_font(file: str):
    p = E.FONTS / safe_name(file)
    if p.exists():
        p.unlink()
    return E.list_fonts()


@app.get("/api/fonts/free")
def free_fonts():
    return E.free_fonts_status()


@app.post("/api/fonts/free/{key}")
def install_free_font(key: str):
    job = E.new_job("font")
    E.run_job(job, E.download_free_font, key)
    return {"job": job["id"]}


# 我的樣式：存起來的字幕樣式，可以設成新專案的預設
@app.get("/api/styles")
def get_styles():
    cfg = E.load_config()
    return {"styles": cfg.get("styles") or [], "default": cfg.get("default_style")}


@app.post("/api/styles")
async def set_styles(request: Request):
    body = await request.json()
    patch = {}
    if "styles" in body:
        patch["styles"] = body["styles"]
    if "default" in body:
        patch["default_style"] = body["default"]
    E.save_config(patch)
    return get_styles()


@app.get("/fonts/{file}")
def get_font(file: str):
    p = E.FONTS / safe_name(file)
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p)


# ───────────────────────── 專案 ─────────────────────────


@app.get("/api/projects")
def list_projects():
    out = []
    for d in E.PROJECTS.iterdir():
        f = d / "project.json"
        if not f.exists():
            continue
        try:
            p = json.loads(f.read_text("utf-8"))
        except Exception:  # noqa: BLE001
            continue
        lines = p.get("lines") or []
        chars = sum(len(re.sub(r"\s", "", ln.get("text", ""))) for ln in lines)
        dur = p.get("media", {}).get("duration", 0) or 0
        out.append({"id": p["id"], "name": p.get("name", ""), "updatedAt": p.get("updatedAt", 0),
                    "duration": dur, "lines": len(lines), "chars": chars,
                    "cpm": round(chars / (dur / 60)) if dur > 1 else 0,
                    "lang": p.get("lang") or "", "script": p.get("script") or "tw",
                    "thumb": (d / "thumb.jpg").exists(), "status": p.get("status", "ready")})
    out.sort(key=lambda x: x["updatedAt"], reverse=True)
    return out


@app.get("/api/projects/{pid}")
def get_project(pid: str):
    return read_project(pid)


@app.put("/api/projects/{pid}")
async def put_project(pid: str, request: Request):
    d = pdir(pid)
    body = await request.json()
    p = read_project(pid)
    for k in ("name", "lines", "style", "settings", "chapters", "trLang", "media"):
        if k in body:
            p[k] = body[k]
    if "tokens" in body and body["tokens"]:
        p["tokens"] = body["tokens"]
    p["updatedAt"] = time.time()
    E.write_json(d / "project.json", p)
    return {"ok": True, "updatedAt": p["updatedAt"]}


@app.delete("/api/projects/{pid}")
def delete_project(pid: str):
    shutil.rmtree(pdir(pid), ignore_errors=True)
    return {"ok": True}


@app.get("/api/projects/{pid}/audio")
def project_audio(pid: str):
    p = pdir(pid) / "audio.mp3"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="audio/mpeg")


@app.get("/api/projects/{pid}/media")
def project_media(pid: str):
    d = pdir(pid)
    for f in d.glob("media.*"):
        return FileResponse(f)
    raise HTTPException(404)


@app.get("/api/projects/{pid}/thumb")
def project_thumb(pid: str):
    p = pdir(pid) / "thumb.jpg"
    if not p.exists():
        raise HTTPException(404)
    return FileResponse(p, media_type="image/jpeg", headers={"Cache-Control": "no-cache"})


@app.post("/api/projects/{pid}/thumb")
async def save_thumb(pid: str, request: Request):
    """瀏覽器從你電腦上的影片截一張圖傳過來（舊專案沒有縮圖時用）"""
    await save_body(request, pdir(pid) / "thumb.jpg")
    return {"ok": True}


def make_thumb(src: Path, dst: Path, duration: float) -> None:
    try:
        t = min(max(duration * 0.1, 0), 5)
        subprocess.run([E.ffmpeg_exe(), "-hide_banner", "-v", "error", "-y", "-ss", f"{t:.2f}", "-i", str(src),
                        "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "4", str(dst)],
                       capture_output=True, timeout=60, creationflags=E.NO_WINDOW)
    except Exception:  # noqa: BLE001  縮圖失敗不影響辨識
        pass


@app.get("/api/projects/{pid}/peaks")
def project_peaks(pid: str):
    p = pdir(pid) / "peaks.json"
    if not p.exists():
        return {"rate": E.PEAKS_RATE, "peaks": []}
    return {"rate": E.PEAKS_RATE, "peaks": json.loads(p.read_text("utf-8"))}


def new_project(name: str, media: dict, extra: dict | None = None) -> tuple[str, Path]:
    pid = time.strftime("%Y%m%d") + "-" + uuid.uuid4().hex[:6]
    d = E.PROJECTS / pid
    d.mkdir(parents=True)
    p = {"id": pid, "name": name, "createdAt": time.time(), "updatedAt": time.time(), "status": "processing",
         "media": media, "tokens": [], "lines": [], "style": None, "settings": None, "chapters": [],
         **(extra or {})}
    E.write_json(d / "project.json", p)
    return pid, d


@app.post("/api/projects/upload")
async def upload_project(request: Request, name: str, lang: str = "", script: str = "tw", diarize: int = 0,
                         keyterms: int = 1, size: int = 0):
    fname = safe_name(name, "media")
    pid, d = new_project(Path(fname).stem, {"fileName": fname, "size": size},
                         {"lang": lang or None, "script": script})
    src = d / ("source" + (Path(fname).suffix.lower() or ".bin"))
    await save_body(request, src)
    job = E.new_job("transcribe")
    job["project"] = pid
    cfg = E.load_config()
    terms = E.clean_keyterms(cfg.get("keyterms", [])) if keyterms else []
    E.run_job(job, transcribe_job, pid, d, src, lang or None, script, bool(diarize), terms, cfg)
    return {"project": pid, "job": job["id"]}


def transcribe_job(job, pid, d: Path, src: Path, lang, script, diarize, terms, cfg):
    job["stage"] = "讀取檔案"
    info = E.probe(src)
    if not info["hasAudio"]:
        raise E.UserError("這個檔案裡沒有聲音軌。")
    p = read_project(pid)
    p["media"].update(info)
    E.write_json(d / "project.json", p)
    if info["hasVideo"]:
        make_thumb(src, d / "thumb.jpg", info["duration"])
    job["stage"] = "抽取聲音"
    audio = d / "audio.mp3"
    E.extract_audio(src, audio, info["duration"], lambda x: job.__setitem__("progress", x * 0.15))
    try:
        src.unlink()  # 影片本身不需要留，瀏覽器直接播你電腦上的原檔
    except OSError:
        pass
    job["stage"] = "產生波形"
    E.write_json(d / "peaks.json", E.compute_peaks(audio))
    job["progress"] = 0.2
    return asr_step(job, pid, d, audio, lang, script, diarize, terms, cfg)


@app.post("/api/projects/{pid}/retranscribe")
def retranscribe(pid: str, lang: str = "", script: str = "tw", diarize: int = 0, keyterms: int = 1):
    d = pdir(pid)
    audio = d / "audio.mp3"
    if not audio.exists():
        raise HTTPException(400, "這個專案沒有留下聲音檔，請刪掉後重新上傳。")
    p = read_project(pid)
    lang = lang or p.get("lang") or ""
    script = p.get("script") or script
    cfg = E.load_config()
    terms = E.clean_keyterms(cfg.get("keyterms", [])) if keyterms else []
    job = E.new_job("transcribe")
    job["project"] = pid
    if not (d / "peaks.json").exists():
        E.write_json(d / "peaks.json", E.compute_peaks(audio))
    E.run_job(job, asr_step, pid, d, audio, lang or None, script, bool(diarize), terms, cfg)
    return {"project": pid, "job": job["id"]}


def asr_step(job, pid, d: Path, audio: Path, lang, script, diarize, terms, cfg):
    job["stage"] = "AI 語音辨識中"
    job["progress"] = 0.2
    t0 = time.time()
    resp = E.eleven_transcribe(audio, cfg, lang, diarize, terms)
    (d / "asr_raw.json").write_text(json.dumps(resp, ensure_ascii=False), "utf-8")
    job["stage"] = "整理逐字時間軸"
    tokens = E.normalize_words(resp, script)
    if not tokens:
        raise E.UserError("沒有辨識到任何說話內容。")
    p = read_project(pid)
    p.update({"tokens": tokens, "status": "ready", "updatedAt": time.time(),
              "asr": {"model": resp.get("_model"), "language": resp.get("language_code"),
                      "languageProb": resp.get("language_probability"), "secs": round(time.time() - t0, 1)}})
    E.write_json(d / "project.json", p)
    return {"project": pid}


# ───────── 示範專案：不需要 API Key，用來試介面 ─────────

DEMO_SCRIPT = [
    ("那", 0.4), ("我也覺得我需要有一個計劃", 0.5), ("讓", 0.35), ("我自己", 0.3), ("踏上一個", 0.2),
    ("穩定的", 0.25), ("人生道路嘛", 0.7), ("但是現實是", 0.4), ("好像沒有", 0.6), ("嗯", 0.5),
    ("剛起床大腦還沒開機", 0.5), ("但現實就是", 0.3), ("我現在整個就像是", 0.4), ("我昨天寫了一個", 0.35),
    ("我覺得很", 0.3), ("我把它具象化了", 0.15), ("我說", 0.6), ("呃", 0.4), ("每天早上先寫三頁", 0.4),
    ("不管寫什麼都可以", 0.5), ("寫完再去開電腦", 0.4), ("這樣一整天會比較清楚", 0.8),
]


def _demo_tokens() -> list[dict]:
    rnd = random.Random(7)
    t = 0.6
    toks = []
    w = 0
    for phrase, pause in DEMO_SCRIPT:
        w += 1
        for i, ch in enumerate(phrase):
            dur = rnd.uniform(0.16, 0.26)
            if i and i % 2 == 0:
                w += 1
            toks.append({"c": ch, "s": round(t, 3), "e": round(t + dur, 3), "w": w, "spk": "speaker_0"})
            t += dur + rnd.uniform(0.0, 0.04)
        t += pause
    return toks


def _demo_wav(path: Path, toks: list[dict], dur: float) -> None:
    sr = 16000
    buf = array("h", bytes(2 * int(sr * dur)))
    rnd = random.Random(3)
    for tk in toks:
        s, e = int(tk["s"] * sr), int(tk["e"] * sr)
        f = rnd.uniform(140, 260)
        amp = rnd.uniform(5000, 12000)
        n = max(1, e - s)
        for i in range(n):
            env = math.sin(math.pi * i / n)
            x = math.sin(2 * math.pi * f * i / sr) + 0.4 * math.sin(2 * math.pi * f * 2.03 * i / sr)
            buf[s + i] = int(max(-32000, min(32000, amp * env * x + rnd.uniform(-400, 400))))
    with wave.open(str(path), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes(buf.tobytes())


@app.post("/api/projects/demo")
def demo_project():
    toks = _demo_tokens()
    dur = math.ceil(toks[-1]["e"] + 1.5)
    pid, d = new_project("示範專案", {"fileName": "demo.mp4", "size": 0})
    wav = d / "demo.wav"
    _demo_wav(wav, toks, dur)
    media = d / "media.mp4"
    E.run_ffmpeg(["-f", "lavfi", "-i", f"testsrc2=size=1280x720:rate=30:duration={dur}", "-i", str(wav),
                  "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest",
                  str(media)], dur)
    E.extract_audio(wav, d / "audio.mp3", dur)
    wav.unlink()
    make_thumb(media, d / "thumb.jpg", dur)
    E.write_json(d / "peaks.json", E.compute_peaks(d / "audio.mp3"))
    p = read_project(pid)
    p["media"].update(E.probe(media))
    p["media"]["served"] = True
    p.update({"tokens": toks, "status": "ready", "lang": "zh"})
    E.write_json(d / "project.json", p)
    return {"project": pid}


# ───────────────────────── 工作狀態 ─────────────────────────


@app.get("/api/jobs/{jid}")
def job_status(jid: str):
    job = E.JOBS.get(jid)
    if not job:
        raise HTTPException(404, "找不到這個工作（伺服器可能重開過）")
    return {k: v for k, v in job.items() if k != "folder"} | {"elapsed": round(time.time() - job["started"], 1)}


# ───────────────────────── 對齊 / 翻譯 / 章節 ─────────────────────────


@app.post("/api/align")
async def align(request: Request):
    body = await request.json()
    chars = body["chars"]
    times = body["times"]
    if len(chars) != len(times):
        raise HTTPException(400, "chars/times 長度不同")
    return {"times": E.align_text(chars, times, body["text"])}


@app.post("/api/translate")
async def translate(request: Request):
    body = await request.json()
    lines = [{"id": x["id"], "text": x["text"]} for x in body["lines"] if x.get("text", "").strip()]
    if not lines:
        raise HTTPException(400, "沒有要翻譯的字幕")
    job = E.new_job("translate")
    E.run_job(job, E.translate_job, E.load_config(), lines, body.get("target", "en"), body.get("glossary") or [])
    return {"job": job["id"]}


@app.post("/api/chapters")
async def chapters(request: Request):
    body = await request.json()
    job = E.new_job("chapters")
    E.run_job(job, E.chapters_job, E.load_config(), body["lines"], body.get("lang", "zh-TW"))
    return {"job": job["id"]}


# ───────────────────────── 燒錄 ─────────────────────────


def clean_exports(max_age: float):
    """燒錄出來的影片很大，下載完就沒用了：清掉舊的。"""
    now = time.time()
    for d in E.EXPORTS.iterdir():
        try:
            if now - d.stat().st_mtime > max_age:
                shutil.rmtree(d, ignore_errors=True)
        except OSError:
            pass


clean_exports(0)  # 重新啟動後舊的下載連結本來就失效了


@app.post("/api/burn/prepare")
async def burn_prepare(request: Request):
    body = await request.json()
    clean_exports(3 * 3600)
    job = E.new_job("burn")
    job["status"] = "waiting"
    folder = E.EXPORTS / job["id"]
    folder.mkdir(parents=True)
    (folder / "subs.ass").write_text(body["ass"], "utf-8-sig")
    job["folder"] = str(folder)
    job["quality"] = body.get("quality", "fast")
    job["name"] = safe_name(body.get("name", "output"), "output")
    return {"job": job["id"]}


@app.post("/api/burn/{jid}/upload")
async def burn_upload(jid: str, request: Request, ext: str = ".mp4"):
    job = E.JOBS.get(jid)
    if not job or job["status"] != "waiting":
        raise HTTPException(404)
    folder = Path(job["folder"])
    ext = ext if re.match(r"^\.[a-zA-Z0-9]{1,5}$", ext) else ".mp4"
    src = folder / ("input" + ext.lower())
    job["status"] = "running"
    job["stage"] = "接收影片"
    await save_body(request, src)
    E.run_job(job, E.burn_job, folder, src, job["quality"])
    return {"job": jid}


@app.get("/api/burn/{jid}/download")
def burn_download(jid: str):
    job = E.JOBS.get(jid)
    if not job or job["status"] != "done":
        raise HTTPException(404)
    f = Path(job["folder"]) / job["result"]["file"]
    return FileResponse(f, media_type="video/mp4", filename=job["name"] + "_字幕.mp4")


# ───────────────────────── 前端 ─────────────────────────


@app.exception_handler(E.UserError)
async def user_error(_, exc: E.UserError):
    return JSONResponse({"detail": str(exc)}, status_code=400)



@app.post("/api/shutdown")
def shutdown():
    """沒有終端機視窗時，從網頁關掉 SubDesk。"""
    import threading

    threading.Timer(0.4, lambda: os._exit(0)).start()
    return {"ok": True}

app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")


def _already_running(port: int) -> bool:
    import socket

    with socket.socket() as s:
        s.settimeout(0.5)
        return s.connect_ex(("127.0.0.1", port)) == 0


if __name__ == "__main__":
    import sys
    import threading
    import webbrowser

    import uvicorn

    port = int(os.environ.get("PORT", "8765"))
    url = f"http://127.0.0.1:{port}"
    if sys.stdout is None:  # 用 pythonw（沒有視窗）啟動：把訊息寫到 data/server.log
        log = open(E.DATA / "server.log", "a", encoding="utf-8", buffering=1)  # noqa: SIM115
        sys.stdout = sys.stderr = log
    if _already_running(port):  # 已經開著了：只打開網頁
        if os.environ.get("OPEN_BROWSER") == "1":
            webbrowser.open(url)
        sys.exit(0)
    print(f"\n  SubDesk 字幕工作台已啟動： {url}\n  （關掉這個視窗就會停止）\n")
    if os.environ.get("OPEN_BROWSER") == "1":
        threading.Timer(1.2, lambda: webbrowser.open(url)).start()
    uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")

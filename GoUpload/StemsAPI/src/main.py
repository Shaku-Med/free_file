"""
StemsAPI - Demucs stem separation for the player's audio visualizer, and a
CLAP listener that describes a track's genre, mood, instruments and tempo.

Same trust model as MusicDetector: lives on the private docker network, never
published. Every request must carry X-Internal-Secret; GoUpload is the only
caller, and it posts FLAC as the raw request body. It answers with band
energy curves or a short description, never audio, so nothing it returns can
be turned back into the upload. Both share one worker, so only one model is
ever busy at a time.
"""

import asyncio
import hmac
import logging
import os
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

from fastapi import FastAPI, Header, HTTPException, Request


def _int_env(name: str, default: int, low: int, high: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        raise SystemExit(f"{name} must be a whole number")
    if not low <= value <= high:
        raise SystemExit(f"{name} must be from {low} to {high}")
    return value


PORT = _int_env("STEMS_API_PORT", 3010, 1, 65535)
SECRET = os.environ.get("STEMS_API_SECRET", "")
MODEL_PATH = os.environ.get("STEMS_MODEL", "")
MODEL_SHA256 = os.environ.get("STEMS_MODEL_SHA256", "")
CLAP_DIR = os.environ.get("CLAP_MODEL_DIR", "")
CLAP_SHA256 = os.environ.get("CLAP_MODEL_SHA256", "")
AST_DIR = os.environ.get("AST_MODEL_DIR", "")
AST_SHA256 = os.environ.get("AST_MODEL_SHA256", "")
THREADS = _int_env("STEMS_THREADS", 2, 1, 16)
MAX_SECONDS = _int_env("STEMS_MAX_SECONDS", 1200, 30, 1800)
MAX_QUEUE = _int_env("STEMS_MAX_QUEUE", 2, 0, 16)
MAX_UPLOAD_BYTES = _int_env("STEMS_MAX_UPLOAD_BYTES", 256 * 1024 * 1024, 1024 * 1024, 1024 * 1024 * 1024)

# Torch and BLAS read these when they load; set before the separator imports.
for _var in ("OMP_NUM_THREADS", "OPENBLAS_NUM_THREADS", "MKL_NUM_THREADS"):
    os.environ.setdefault(_var, str(THREADS))

logging.basicConfig(level=logging.INFO, format="[stemsapi] %(message)s")
log = logging.getLogger("stemsapi")

if len(SECRET) < 32:
    raise SystemExit("STEMS_API_SECRET must be set (32+ characters) - refusing to start without auth")
if not MODEL_PATH or len(MODEL_SHA256) != 64:
    raise SystemExit("STEMS_MODEL and STEMS_MODEL_SHA256 must be set")
if not CLAP_DIR or len(CLAP_SHA256) != 64 or not AST_DIR or len(AST_SHA256) != 64:
    raise SystemExit("CLAP_MODEL_DIR, CLAP_MODEL_SHA256, AST_MODEL_DIR and AST_MODEL_SHA256 must be set")

import describe  # noqa: E402
import separator  # noqa: E402

ACCEPT_LIMIT = 1 + MAX_QUEUE
_executor = ThreadPoolExecutor(max_workers=1)
_admit_lock = asyncio.Lock()
_inflight = 0
_model = None
_describer = None


@asynccontextmanager
async def lifespan(_: FastAPI):
    global _model, _describer
    _sweep_stale_tmp()
    started = time.monotonic()
    _model = separator.load_model(MODEL_PATH, MODEL_SHA256)
    _describer = describe.Describer(CLAP_DIR, CLAP_SHA256, AST_DIR, AST_SHA256, THREADS)
    log.info(
        "ready: htdemucs, ast and clap loaded in %.1fs threads=%d max=%ds queue=%d port=%d",
        time.monotonic() - started, THREADS, MAX_SECONDS, MAX_QUEUE, PORT,
    )
    yield


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


def _check_secret(provided: str | None, route: str) -> None:
    if not provided or not hmac.compare_digest(provided.encode(), SECRET.encode()):
        log.warning("rejected %s: missing or wrong X-Internal-Secret", route)
        raise HTTPException(status_code=401, detail="unauthorized")


def _unlink(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _sweep_stale_tmp(max_age_seconds: int = 3600) -> None:
    tmp = tempfile.gettempdir()
    now = time.time()
    for name in os.listdir(tmp):
        if not name.startswith("st_"):
            continue
        path = os.path.join(tmp, name)
        try:
            if now - os.path.getmtime(path) > max_age_seconds:
                os.unlink(path)
        except OSError:
            pass


async def _spool_to_tmp(request: Request) -> str:
    """The raw body, streamed to disk under the size cap. Not multipart: that
    would be parsed and written out whole before the secret was ever looked at."""
    declared = request.headers.get("content-length")
    if declared is not None and (not declared.isdigit() or int(declared) > MAX_UPLOAD_BYTES):
        raise HTTPException(status_code=413, detail="file too large")
    fd, path = tempfile.mkstemp(prefix="st_", suffix=".flac")
    size = 0
    try:
        with os.fdopen(fd, "wb") as f:
            async for chunk in request.stream():
                size += len(chunk)
                if size > MAX_UPLOAD_BYTES:
                    raise HTTPException(status_code=413, detail="file too large")
                f.write(chunk)
    except Exception:
        _unlink(path)
        raise
    if size == 0:
        _unlink(path)
        raise HTTPException(status_code=400, detail="empty file")
    return path


def _run_separate(path: str) -> dict:
    wav = separator.decode(path, MAX_SECONDS, timeout=600, input_format="flac")
    if wav.shape[1] < separator.FRAME:
        raise ValueError("audio too short")
    return separator.to_json(separator.separate_bands(_model, wav, THREADS))


def _run_describe(path: str) -> dict:
    def mono(rate: int):
        return separator.decode(
            path, describe.MAX_SECONDS, timeout=300, input_format="flac", channels=1, rate=rate,
        )[0]

    return _describer.describe(mono(describe.SAMPLE_RATE), mono(describe.audioset.SAMPLE_RATE))


async def _serve(request: Request, secret: str | None, route: str, work) -> tuple[dict, float]:
    """Secret, then a place in line, then the body: nothing is read from a
    caller that fails either check."""
    _check_secret(secret, route)
    if request.headers.get("content-type", "").split(";")[0].strip() != "audio/flac":
        raise HTTPException(status_code=415, detail="send audio/flac")

    global _inflight
    async with _admit_lock:
        if _inflight >= ACCEPT_LIMIT:
            raise HTTPException(status_code=503, detail="busy", headers={"Retry-After": "60"})
        _inflight += 1

    started = time.monotonic()
    path = None
    try:
        path = await _spool_to_tmp(request)
        loop = asyncio.get_running_loop()
        result = await loop.run_in_executor(_executor, work, path)
    except HTTPException:
        raise
    except Exception as exc:
        log.warning("%s failed after %.1fs: %s", route, time.monotonic() - started, type(exc).__name__)
        raise HTTPException(status_code=422, detail="could not read audio")
    finally:
        if path:
            _unlink(path)
        async with _admit_lock:
            _inflight -= 1
    return result, time.monotonic() - started


@app.post("/separate")
async def separate(request: Request, x_internal_secret: str | None = Header(default=None)):
    result, took = await _serve(request, x_internal_secret, "/separate", _run_separate)
    log.info(
        "separated %.0fs of audio in %.0fs (%.2fx) frames=%d",
        result["duration"], took, result["duration"] / took if took else 0, result["frames"],
    )
    return result


@app.post("/describe")
async def describe_track(request: Request, x_internal_secret: str | None = Header(default=None)):
    result, took = await _serve(request, x_internal_secret, "/describe", _run_describe)
    log.info("described %.0fs of audio in %.1fs: %s", result["seconds"], took, result.get("tags", "not music"))
    return result


@app.get("/health")
def health():
    return {"status": "ok", "inflight": _inflight}


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host="0.0.0.0", port=PORT, log_level="warning")

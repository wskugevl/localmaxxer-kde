#!/usr/bin/env python3
"""Local openWakeWord ONNX listener helper over PipeWire (pw-record --raw).

Modes:
  --check [--model hey_jarvis] [--vad 0.5]
  --init  [--model hey_jarvis]
  --serve --model hey_jarvis --threshold 0.38 --vad 0.5 --patience 2 --cooldown 2.5 [--source MIC]

JSONL protocol in --serve mode:
  stdin:  {"cmd":"pause"} | {"cmd":"resume"} | {"cmd":"status"} | {"cmd":"quit"}
  stdout: {"event":"ready",...} | {"event":"wake","model":...,"score":...}
          {"event":"paused"} | {"event":"resumed"} | {"event":"status",...} | {"event":"error","message":...}
"""

from __future__ import annotations

import argparse
import json
import logging
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time

SAMPLE_RATE = 16000
CHUNK_SAMPLES = 1280  # 80 ms @ 16 kHz (openWakeWord native frame size)
CHUNK_BYTES = CHUNK_SAMPLES * 2
_SAFE_NAME_RE = re.compile(r"^[A-Za-z0-9._-]+$")


class WakePatienceTracker:
    """Counts consecutive 80 ms frames >= threshold to suppress single-frame spikes."""

    def __init__(self, threshold: float, patience: int = 2) -> None:
        self.threshold = float(threshold)
        self.patience = max(1, int(patience))
        self._streaks: dict[str, int] = {}

    def update(self, name: str, score: float) -> bool:
        if float(score) >= self.threshold:
            n = self._streaks.get(name, 0) + 1
            if n >= self.patience:
                self._streaks.clear()
                return True
            self._streaks[name] = n
            return False
        self._streaks[name] = 0
        return False

    def reset(self) -> None:
        self._streaks.clear()


def _emit(payload: dict) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def _model_dir() -> Path | None:
    try:
        import openwakeword  # type: ignore[import-untyped]
    except Exception:
        return None
    return Path(openwakeword.__file__).resolve().parent / "resources" / "models"


def _resolve_model(model_spec: str, mdir: Path | None) -> Path | None:
    s = model_spec.strip()
    if not s:
        return None
    if s.lower().endswith(".onnx") or "/" in s or s.startswith("~"):
        p = Path(s).expanduser()
        return p if p.is_file() else None
    if ".." in s or not _SAFE_NAME_RE.fullmatch(s) or mdir is None or not mdir.is_dir():
        return None
    exact = mdir / f"{s}.onnx"
    if exact.is_file():
        return exact
    matches = sorted(p for p in mdir.glob(f"{s}_v*.onnx") if p.is_file())
    if not matches:
        matches = sorted(p for p in mdir.glob(f"{s}*.onnx") if p.is_file())
    return matches[-1] if matches else None


def check_status(model_name: str, vad_threshold: float) -> dict:
    if shutil.which("pw-record") is None:
        return {"ok": False, "detail": "pw-record introuvable (PipeWire requis)", "model": model_name, "models_dir": ""}
    try:
        import onnxruntime  # noqa: F401
    except Exception as exc:
        return {"ok": False, "detail": f"onnxruntime absent ({exc})", "model": model_name, "models_dir": ""}
    try:
        import openwakeword  # noqa: F401
    except Exception as exc:
        return {"ok": False, "detail": f"openwakeword absent ({exc})", "model": model_name, "models_dir": ""}

    mdir = _model_dir()
    if mdir is None or not mdir.is_dir():
        return {"ok": False, "detail": "dossier modèles openWakeWord introuvable", "model": model_name, "models_dir": ""}
    missing: list[str] = []
    for base in ("melspectrogram.onnx", "embedding_model.onnx"):
        if not (mdir / base).is_file():
            missing.append(base)
    resolved = _resolve_model(model_name, mdir)
    if resolved is None:
        missing.append(f"{model_name}*.onnx")
    if vad_threshold > 0 and not (mdir / "silero_vad.onnx").is_file():
        missing.append("silero_vad.onnx")
    if missing:
        return {
            "ok": False,
            "detail": f"modèles ONNX manquants ({', '.join(missing)})",
            "model": model_name,
            "models_dir": str(mdir),
        }
    return {
        "ok": True,
        "detail": f"ONNX prêt ({resolved.name})",
        "model": model_name,
        "models_dir": str(mdir),
    }


def init_models(model_name: str) -> int:
    import openwakeword.utils as oww_utils  # type: ignore[import-untyped]

    if model_name.lower().endswith(".onnx") or "/" in model_name:
        oww_utils.download_models(model_names=[])
    else:
        oww_utils.download_models(model_names=[model_name])
    st = check_status(model_name, 0.0)
    _emit(st)
    return 0 if st["ok"] else 1


def _reset_model(model) -> None:
    try:
        model.reset()
    except Exception:
        pass
    vad = getattr(model, "vad", None)
    if vad is not None:
        fn = getattr(vad, "reset_states", None)
        if callable(fn):
            try:
                fn()
            except Exception:
                pass


def _stop_proc(proc: subprocess.Popen[bytes] | None, close_stdout: bool = False) -> None:
    """Terminate pw-record. Only the thread that reads proc.stdout may close it (close_stdout=True):
    closing it from read_cmds() while the main thread is blocked in read() raises
    'RuntimeError: reentrant call' / undefined behaviour."""
    if proc is None:
        return
    if proc.poll() is None:
        proc.terminate()
        try:
            proc.wait(timeout=1.0)
        except subprocess.TimeoutExpired:
            proc.kill()
            try:
                proc.wait(timeout=1.0)
            except subprocess.TimeoutExpired:
                pass
    if close_stdout and proc.stdout is not None:
        try:
            proc.stdout.close()
        except (OSError, ValueError, RuntimeError):
            pass


def serve(args: argparse.Namespace) -> int:
    st = check_status(args.model, args.vad)
    if not st["ok"]:
        _emit({"event": "error", "message": st["detail"]})
        return 1

    import numpy as np
    from openwakeword.model import Model  # type: ignore[import-untyped]

    logging.getLogger("openwakeword").setLevel(logging.WARNING)
    onnx_path = _resolve_model(args.model, _model_dir())
    assert onnx_path is not None
    kwargs = {"wakeword_models": [str(onnx_path)], "inference_framework": "onnx"}
    if args.vad > 0:
        kwargs["vad_threshold"] = float(args.vad)
    model = Model(**kwargs)
    tracker = WakePatienceTracker(args.threshold, args.patience)

    shutdown = threading.Event()
    paused = threading.Event()
    cond = threading.Condition()
    proc_holder: list[subprocess.Popen[bytes] | None] = [None]
    proc_lock = threading.Lock()
    # model.predict() / _reset_model() and the tracker are only touched by the main thread;
    # read_cmds() requests a reset through this event instead of racing ONNX.
    reset_pending = threading.Event()
    last_trigger = 0.0

    def consume_reset() -> None:
        if reset_pending.is_set():
            reset_pending.clear()
            tracker.reset()
            _reset_model(model)

    def close_active() -> None:
        with proc_lock:
            p = proc_holder[0]
            proc_holder[0] = None
        _stop_proc(p)

    def read_cmds() -> None:
        for raw in sys.stdin:
            line = raw.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
                cmd = str(msg.get("cmd") or "").lower()
            except Exception:
                continue
            if cmd == "pause":
                paused.set()
                close_active()
                _emit({"event": "paused"})
                with cond:
                    cond.notify_all()
            elif cmd == "resume":
                reset_pending.set()
                paused.clear()
                _emit({"event": "resumed"})
                with cond:
                    cond.notify_all()
            elif cmd == "status":
                _emit({"event": "status", "paused": paused.is_set(), "model": args.model})
            elif cmd == "quit":
                shutdown.set()
                paused.set()
                close_active()
                with cond:
                    cond.notify_all()
                return
        shutdown.set()
        paused.set()
        close_active()
        with cond:
            cond.notify_all()

    t_cmd = threading.Thread(target=read_cmds, daemon=True)
    t_cmd.start()
    _emit({"event": "ready", "model": args.model, "detail": st["detail"]})

    failures = 0
    while not shutdown.is_set():
        if paused.is_set():
            close_active()
            with cond:
                cond.wait(timeout=0.25)
            continue

        cmd = ["pw-record", "--raw", "--format=s16", f"--rate={SAMPLE_RATE}", "--channels=1", "--latency=80ms"]
        if args.source:
            cmd.append(f"--target={args.source}")
        cmd.append("-")

        t0 = time.monotonic()
        try:
            proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, bufsize=0)
        except OSError as exc:
            _emit({"event": "error", "message": f"pw-record failed: {exc}"})
            failures += 1
            with cond:
                cond.wait(timeout=min(15.0, 0.5 * (2 ** min(failures, 5))))
            continue

        with proc_lock:
            # A pause/quit may have arrived while spawning: close_active() could not see this proc yet.
            late = paused.is_set() or shutdown.is_set()
            if not late:
                proc_holder[0] = proc
        if late:
            _stop_proc(proc, close_stdout=True)
            continue

        buf = bytearray()
        consume_reset()
        tracker.reset()
        triggered = False
        try:
            assert proc.stdout is not None
            while not shutdown.is_set() and not paused.is_set():
                chunk = proc.stdout.read(CHUNK_BYTES - len(buf))
                if not chunk:
                    break
                buf.extend(chunk)
                if len(buf) < CHUNK_BYTES:
                    continue
                frame = bytes(buf[:CHUNK_BYTES])
                del buf[:CHUNK_BYTES]
                audio = np.frombuffer(frame, dtype=np.int16)
                consume_reset()
                preds = model.predict(audio)
                now = time.monotonic()
                if (now - last_trigger) < args.cooldown:
                    tracker.reset()
                    continue
                for name, raw_score in preds.items():
                    score = float(raw_score)
                    if tracker.update(str(name), score):
                        triggered = True
                        last_trigger = now
                        _reset_model(model)
                        # Release PipeWire mic BEFORE emitting wake so Electron can capture immediately.
                        paused.set()
                        close_active()
                        _emit({"event": "wake", "model": str(name), "score": round(score, 4)})
                        break
        except (OSError, ValueError):
            pass
        finally:
            with proc_lock:
                if proc_holder[0] is proc:
                    proc_holder[0] = None
            _stop_proc(proc, close_stdout=True)

        if shutdown.is_set() or paused.is_set():
            if triggered:
                failures = 0
            continue

        if (time.monotonic() - t0) < 1.0:
            failures += 1
            wait_s = min(15.0, 0.5 * (2 ** min(failures, 5)))
            _emit({"event": "error", "message": f"pw-record exited early (rc={proc.returncode}), retry in {wait_s:.1f}s"})
            with cond:
                cond.wait(timeout=wait_s)
        else:
            failures = 0
            with cond:
                cond.wait(timeout=0.5)

    close_active()
    return 0


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="LocalMaxxer KDE openWakeWord helper")
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--init", action="store_true")
    parser.add_argument("--serve", action="store_true")
    parser.add_argument("--model", default="hey_jarvis")
    parser.add_argument("--threshold", type=float, default=0.38)
    parser.add_argument("--vad", type=float, default=0.5)
    parser.add_argument("--patience", type=int, default=2)
    parser.add_argument("--cooldown", type=float, default=2.5)
    parser.add_argument("--source", default="")
    args = parser.parse_args(argv)

    if args.check:
        st = check_status(args.model, args.vad)
        _emit(st)
        return 0 if st["ok"] else 1
    if args.init:
        return init_models(args.model)
    return serve(args)


if __name__ == "__main__":
    raise SystemExit(main())

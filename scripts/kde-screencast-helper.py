#!/usr/bin/env python3
"""KDE Plasma 6 Wayland ScreenCast portal + GStreamer pipewiresrc helper.

Supports:
  --init-only --token-file PATH [--width W]   Approve portal once and store restore_token.
  --once      --token-file PATH --out PATH    Grab one frame (PNG/JPEG) and exit.
  (default)   --token-file PATH [--width W]   Persistent READY / GRAB_FRESH / GRAB / QUIT protocol.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
import secrets
import sys


def _write_atomic(path: Path, data: bytes, mode: int = 0o600) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.replace(tmp, path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def _portal_call(bus, method: str, params, reply_type=None, fd_list=None):
    from gi.repository import Gio

    if fd_list is not None:
        return bus.call_with_unix_fd_list_sync(
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.ScreenCast",
            method,
            params,
            reply_type,
            Gio.DBusCallFlags.NONE,
            30000,
            fd_list,
            None,
        )
    return bus.call_sync(
        "org.freedesktop.portal.Desktop",
        "/org/freedesktop/portal/desktop",
        "org.freedesktop.portal.ScreenCast",
        method,
        params,
        reply_type,
        Gio.DBusCallFlags.NONE,
        30000,
        None,
    )


def _portal_call_and_wait(bus, method: str, params, handle_token: str, timeout_s: float = 45.0):
    from gi.repository import Gio, GLib

    sender = bus.get_unique_name().lstrip(":").replace(".", "_")
    expected_path = f"/org/freedesktop/portal/desktop/request/{sender}/{handle_token}"
    loop = GLib.MainLoop()
    result: dict[str, object] = {"done": False, "code": -1, "data": {}, "timed_out": False}

    def on_response(_conn, _sender, _path, _iface, _signal, parameters, _user_data):
        code, data = parameters.unpack()
        result["code"] = int(code)
        result["data"] = dict(data) if isinstance(data, dict) else {}
        result["done"] = True
        if loop.is_running():
            loop.quit()

    def on_timeout():
        result["timed_out"] = True
        if loop.is_running():
            loop.quit()
        return False

    sub_id = bus.signal_subscribe(
        "org.freedesktop.portal.Desktop",
        "org.freedesktop.portal.Request",
        "Response",
        expected_path,
        None,
        Gio.DBusSignalFlags.NONE,
        on_response,
        None,
    )
    timer_id = GLib.timeout_add(int(timeout_s * 1000), on_timeout)
    try:
        res = _portal_call(bus, method, params, GLib.VariantType("(o)"))
        actual_path = str(res.unpack()[0])
        if actual_path != expected_path:
            bus.signal_unsubscribe(sub_id)
            sub_id = bus.signal_subscribe(
                "org.freedesktop.portal.Desktop",
                "org.freedesktop.portal.Request",
                "Response",
                actual_path,
                None,
                Gio.DBusSignalFlags.NONE,
                on_response,
                None,
            )
            expected_path = actual_path
        if not result["done"]:
            loop.run()
    finally:
        if not result["timed_out"]:
            GLib.source_remove(timer_id)
        bus.signal_unsubscribe(sub_id)
    return int(result["code"]), dict(result["data"]), expected_path  # type: ignore[arg-type]


def _close_session(bus, session_handle: str) -> None:
    from gi.repository import Gio

    try:
        bus.call_sync(
            "org.freedesktop.portal.Desktop",
            session_handle,
            "org.freedesktop.portal.Session",
            "Close",
            None,
            None,
            Gio.DBusCallFlags.NONE,
            2000,
            None,
        )
    except Exception:
        pass


def _save_rgb_image(out_path: Path, raw_rgb: bytes, w: int, h: int, stride: int = 0) -> None:
    from PIL import Image

    row_stride = stride if stride >= w * 3 else (((w * 3) + 3) & ~3)
    if len(raw_rgb) >= row_stride * h:
        img = Image.frombytes("RGB", (w, h), raw_rgb, "raw", "RGB", row_stride, 1)
    else:
        img = Image.frombytes("RGB", (w, h), raw_rgb)
    fmt = "JPEG" if out_path.suffix.lower() in (".jpg", ".jpeg") else "PNG"
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_path.with_name(f".{out_path.name}.tmp.{os.getpid()}.{secrets.token_hex(4)}")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "wb") as fh:
            img.save(fh, format=fmt)
        os.replace(tmp, out_path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


def run_screencast(init_only: bool, once_out: str, token_file: str, max_width: int) -> int:
    import gi

    gi.require_version("Gio", "2.0")
    gi.require_version("Gst", "1.0")
    from gi.repository import Gio, GLib, Gst

    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    token_path = Path(token_file) if token_file else None
    saved_token = ""
    if token_path is not None and token_path.is_file():
        try:
            saved_token = token_path.read_text(encoding="utf-8").strip()
        except OSError:
            saved_token = ""

    def tok(prefix: str) -> str:
        return f"lmx_{prefix}_{secrets.token_hex(6)}"

    ht1, sht = tok("cs"), tok("sess")
    code, data, req_path = _portal_call_and_wait(
        bus,
        "CreateSession",
        GLib.Variant("(a{sv})", ({"handle_token": GLib.Variant("s", ht1), "session_handle_token": GLib.Variant("s", sht)},)),
        ht1,
        timeout_s=15.0,
    )
    if code != 0 or "session_handle" not in data:
        print(json.dumps({"ok": False, "error": f"CreateSession failed (code={code}, path={req_path})"}), flush=True)
        return 1
    session_handle = str(data["session_handle"])

    try:
        ht2 = tok("ss")
        opts = {
            "handle_token": GLib.Variant("s", ht2),
            "types": GLib.Variant("u", 1),
            "multiple": GLib.Variant("b", False),
            "cursor_mode": GLib.Variant("u", 2),
            "persist_mode": GLib.Variant("u", 2),
        }
        if saved_token:
            opts["restore_token"] = GLib.Variant("s", saved_token)
        code, _d, req_path2 = _portal_call_and_wait(
            bus,
            "SelectSources",
            GLib.Variant("(oa{sv})", (session_handle, opts)),
            ht2,
            timeout_s=15.0,
        )
        if code != 0:
            print(json.dumps({"ok": False, "error": f"SelectSources failed (code={code}, path={req_path2})"}), flush=True)
            return 1

        ht3 = tok("st")
        code, start_data, req_path3 = _portal_call_and_wait(
            bus,
            "Start",
            GLib.Variant("(osa{sv})", (session_handle, "", {"handle_token": GLib.Variant("s", ht3)})),
            ht3,
            timeout_s=60.0,
        )
        if code != 0:
            print(json.dumps({"ok": False, "error": f"Start cancelled or failed (code={code}, path={req_path3})"}), flush=True)
            return 1

        streams = start_data.get("streams") or []
        if not streams:
            print(json.dumps({"ok": False, "error": "No stream returned by portal"}), flush=True)
            return 1
        node_id = int(streams[0][0])
        props = streams[0][1] if len(streams[0]) > 1 and isinstance(streams[0][1], dict) else {}
        orig_w, orig_h = (int(x) for x in (props.get("size") or (1920, 1080)))

        new_token = str(start_data.get("restore_token") or "")
        token_saved = False
        if token_path is not None and new_token:
            _write_atomic(token_path, new_token.encode("utf-8"))
            token_saved = True

        if init_only:
            print(json.dumps({"ok": True, "node_id": node_id, "orig_width": orig_w, "orig_height": orig_h, "token_saved": token_saved}), flush=True)
            return 0

        fd_res, out_fd_list = _portal_call(
            bus,
            "OpenPipeWireRemote",
            GLib.Variant("(oa{sv})", (session_handle, {})),
            GLib.VariantType("(h)"),
            fd_list=Gio.UnixFDList(),
        )
        pw_fd = int(out_fd_list.get(int(fd_res.unpack()[0])))
        pipeline = None
        try:
            if max_width > 0 and orig_w > max_width:
                out_w = max_width
                out_h = max(1, round(orig_h * (max_width / orig_w)))
            else:
                out_w, out_h = orig_w, orig_h

            Gst.init(None)
            pipe_str = (
                f"pipewiresrc fd={pw_fd} path={node_id} do-timestamp=true ! "
                f"videoconvert ! videoscale ! "
                f"video/x-raw,format=RGB,width={out_w},height={out_h} ! "
                f"appsink name=sink max-buffers=1 drop=true sync=false"
            )
            pipeline = Gst.parse_launch(pipe_str)
            sink = pipeline.get_by_name("sink")
            pipeline.set_state(Gst.State.PLAYING)

            sample = sink.emit("try-pull-sample", 4 * Gst.SECOND)
            if sample is None:
                print("ERR timeout", flush=True)
                return 1

            if once_out:
                buf = sample.get_buffer()
                ok, map_info = buf.map(Gst.MapFlags.READ)
                if not ok:
                    print("ERR map", flush=True)
                    return 1
                try:
                    raw_rgb = bytes(map_info.data)
                finally:
                    buf.unmap(map_info)
                stride = 0
                try:
                    gi.require_version("GstVideo", "1.0")
                    from gi.repository import GstVideo

                    vmeta = GstVideo.buffer_get_video_meta(buf)
                    if vmeta is not None and vmeta.n_planes > 0:
                        stride = int(vmeta.stride[0])
                except Exception:
                    stride = 0
                _save_rgb_image(Path(once_out), raw_rgb, out_w, out_h, stride=stride)
                print(f"OK {out_w} {out_h}", flush=True)
                return 0

            print(f"READY {orig_w} {orig_h} {out_w} {out_h}", flush=True)
            for raw_line in sys.stdin:
                line = raw_line.strip()
                if not line or line == "QUIT":
                    break
                is_fresh = line.startswith("GRAB_FRESH ")
                if is_fresh or line.startswith("GRAB "):
                    out_path = Path(line.split(" ", 1)[1].strip())
                    s = None
                    if is_fresh:
                        for _ in range(4):
                            q = sink.emit("try-pull-sample", 0)
                            if q is None:
                                break
                            s = q
                    if s is None:
                        s = sink.emit("try-pull-sample", 2 * Gst.SECOND)
                    if s is None:
                        print("ERR timeout", flush=True)
                        continue
                    buf = s.get_buffer()
                    ok, map_info = buf.map(Gst.MapFlags.READ)
                    if not ok:
                        print("ERR map", flush=True)
                        continue
                    try:
                        _write_atomic(out_path, bytes(map_info.data))
                    finally:
                        buf.unmap(map_info)
                    print(f"OK {orig_w} {orig_h} {out_w} {out_h}", flush=True)
                else:
                    print("ERR unknown_cmd", flush=True)
            return 0
        finally:
            if pipeline is not None:
                try:
                    pipeline.set_state(Gst.State.NULL)
                except Exception:
                    pass
            try:
                os.close(pw_fd)
            except OSError:
                pass
    finally:
        _close_session(bus, session_handle)


def main(argv: list[str]) -> int:
    init_only = "--init-only" in argv
    once_out = ""
    token_file = ""
    max_width = 1280
    i = 0
    while i < len(argv):
        if argv[i] == "--token-file" and i + 1 < len(argv):
            token_file = argv[i + 1]
            i += 2
            continue
        if argv[i] == "--width" and i + 1 < len(argv):
            max_width = int(argv[i + 1])
            i += 2
            continue
        if argv[i] == "--out" and i + 1 < len(argv):
            once_out = argv[i + 1]
            i += 2
            continue
        i += 1
    try:
        return run_screencast(init_only, once_out, token_file, max_width)
    except Exception as exc:
        print(json.dumps({"ok": False, "error": str(exc)}), flush=True)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

"""Live Blender tools for Omer Balika.

The headless tools in blender_server.py start a fresh `blender --background` per call. These tools instead talk
to ONE running, visible Blender (started with addon/ruxt_blender_addon.py) over a localhost socket, so the user
watches the scene being built, and Omer can read what the user changed by hand.

Security: the add-on listens on 127.0.0.1 only and every request carries a random token that the add-on writes to
~/.ruxt/blender_bridge.json. Scripts run through live_run_script may only write inside the project folder (the
add-on enforces that with a scoped guard); the paths of previews and saves are computed here, never taken raw
from the model.
"""

import json
import os
import secrets
import socket
import subprocess
import time
from pathlib import Path

from ruxt_mcp_base import ToolError, bounded_int

HERE = Path(__file__).resolve().parent
ADDON = HERE.parent / "addon" / "ruxt_blender_addon.py"
MAX_SCRIPT_BYTES = 200_000
LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1"}


def bridge_file():
    return Path(os.environ.get("RUXT_BRIDGE_FILE") or (Path.home() / ".ruxt" / "blender_bridge.json"))


class BridgeError(ToolError):
    """Blender is not reachable or refused the command."""


def read_bridge():
    path = bridge_file()
    try:
        info = json.loads(path.read_text(encoding="utf-8"))
        port = int(info["port"])
        token = str(info["token"])
    except (OSError, ValueError, KeyError, TypeError):
        raise BridgeError("No live Blender session. Call live_start first.")
    if str(info.get("host", "127.0.0.1")) not in LOCAL_HOSTS or not 1 <= port <= 65535:
        raise BridgeError("The bridge file does not point at a local Blender; refusing to connect.")
    return "127.0.0.1", port, token


def bridge_call(cmd, args=None, timeout=60):
    """Send one command to the live Blender and return its result dict."""
    host, port, token = read_bridge()
    request = json.dumps({"id": secrets.token_hex(4), "token": token, "cmd": cmd, "args": args or {}}) + "\n"
    try:
        with socket.create_connection((host, port), timeout=5) as sock:
            sock.settimeout(timeout)
            sock.sendall(request.encode("utf-8"))
            buf = b""
            while b"\n" not in buf:
                chunk = sock.recv(65536)
                if not chunk:
                    raise BridgeError("Blender closed the connection.")
                buf += chunk
    except socket.timeout:
        raise BridgeError(f"Blender did not answer within {timeout}s (it may be busy or showing a dialog).")
    except OSError:
        raise BridgeError("Blender is not reachable (closed or bridge stopped). Call live_start.")
    reply = json.loads(buf.split(b"\n", 1)[0].decode("utf-8", "replace"))
    if not reply.get("ok"):
        raise ToolError(f"Blender: {reply.get('error', 'command failed')}")
    return reply["result"]


def is_alive():
    try:
        return bridge_call("ping", timeout=5)
    except ToolError:
        return None


def register(server, workspace, blend_file, require_blender, png_name_re, pid_schema, file_schema):
    """Add the live_* tools to `server`."""

    @server.tool(
        "live_start",
        "Open a visible Blender window with the RuXt bridge enabled (or reuse one that is already running). "
        "Optionally open a .blend from a project. Call this once before any other live_* tool.",
        {"project_id": pid_schema, "file": {**file_schema, "description": "Optional .blend in the project to open"}},
    )
    def live_start(args):
        info = is_alive()
        if info:
            return {"ok": True, "already_running": True, **info}
        exe = require_blender()
        if not ADDON.is_file():
            raise ToolError("The Blender add-on file is missing from the agent package.")
        cmd = [exe]
        if args.get("file"):
            cmd.append(str(blend_file(args.get("project_id"), args.get("file"))))
        cmd += ["--python", str(ADDON)]
        if not args.get("file"):
            cmd += ["--", "--ruxt-fresh"]  # new design: start from an empty scene instead of the splash + default cube
        bridge_file().unlink(missing_ok=True)  # a stale file from a crashed session must not be trusted
        flags = (subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP) if os.name == "nt" else 0
        subprocess.Popen(cmd, creationflags=flags, stdin=subprocess.DEVNULL,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        deadline = time.time() + 90
        while time.time() < deadline:
            time.sleep(1.0)
            info = is_alive()
            if info:
                return {"ok": True, "already_running": False, **info}
        raise ToolError("Blender started but the bridge did not come up within 90s. Check for a Blender startup dialog.")

    @server.tool("live_status", "Is a live Blender session connected? Returns the Blender version and open file.")
    def live_status(_args):
        info = is_alive()
        if not info:
            return {"ok": True, "connected": False, "hint": "Call live_start.", "_soft": True}
        return {"ok": True, "connected": True, **info}

    @server.tool("live_scene_info",
                 "Read the current live scene: objects (transforms, materials, modifiers), selection, collections, render settings. "
                 "Includes changes the user made by hand.",
                 {"max_objects": {"type": "integer", "description": "1-1000, default 200"}})
    def live_scene_info(args):
        n = bounded_int(args.get("max_objects"), 200, 1, 1000, "max_objects")
        return {"ok": True, "scene": bridge_call("scene_info", {"max_objects": n})}

    @server.tool("live_object_info", "Details of one object in the live scene (dimensions, mesh stats, light/camera data).",
                 {"name": {"type": "string", "description": "Exact object name"}}, ["name"])
    def live_object_info(args):
        name = args.get("name")
        if not isinstance(name, str) or not name or len(name) > 200:
            raise ToolError("name must be an object name.")
        return {"ok": True, "object": bridge_call("object_info", {"name": name})}

    @server.tool(
        "live_run_script",
        "Run Blender Python (bpy) in the LIVE session as ONE visible build step. The user watches the model grow: the Blender status bar "
        "shows the step title, the objects this step created get highlighted, the view keeps the whole model in frame, and a snapshot "
        "appears in the RuXt build timeline. Build in many small steps (one body part or one concern per call, e.g. 'Body', 'Head', "
        "'Beak', 'Wings'), each with a short human `step` title, and say one line in chat before each step. Changes can be undone with "
        "Ctrl+Z. Scripts may only write inside the project folder and cannot start programs or use the network.",
        {"project_id": pid_schema, "script": {"type": "string", "description": "Blender Python source for this step only"},
         "step": {"type": "string", "description": "Short title shown to the user, max 80 chars, e.g. 'Beak'"},
         "new_build": {"type": "boolean", "description": "true on the FIRST step of a new design: clears the previous build timeline"},
         "frame": {"type": "boolean", "description": "Keep the whole model in view after the step (default true)"},
         "snapshot": {"type": "boolean", "description": "Save a timeline snapshot after the step (default true)"},
         "timeout_s": {"type": "integer", "description": "5-600, default 120"}},
        ["project_id", "script"],
    )
    def live_run_script(args):
        pdir = workspace.project_dir(args.get("project_id"))
        script = args.get("script")
        if not isinstance(script, str) or not script.strip():
            raise ToolError("script (Blender Python) is required.")
        if len(script.encode("utf-8")) > MAX_SCRIPT_BYTES:
            raise ToolError(f"script is larger than {MAX_SCRIPT_BYTES} bytes; split it into stages.")
        timeout = bounded_int(args.get("timeout_s"), 120, 5, 600, "timeout_s")
        step = args.get("step")
        if step is not None and not isinstance(step, str):
            raise ToolError("step must be a short text title.")
        runs = pdir / "_runs"
        runs.mkdir(exist_ok=True)
        log = runs / f"live-{time.strftime('%Y%m%d-%H%M%S')}-{secrets.token_hex(2)}.py"
        log.write_text(script, encoding="utf-8")  # audit trail of what ran in the live session
        payload = {"code": script, "allowed_dirs": [str(pdir)], "step": (step or "").strip()[:80],
                   "new_build": bool(args.get("new_build")), "frame": args.get("frame", True) is not False,
                   "snapshot": args.get("snapshot", True) is not False}
        result = bridge_call("execute_code", payload, timeout=timeout)
        out = {"ok": result.get("executed", False), "script_log": workspace.rel(log), **result}
        if not out["ok"]:
            out["error"] = result.get("error", "The script failed.")
        return out

    @server.tool("live_screenshot",
                 "Capture the 3D viewport of the live Blender to a PNG in the project's previews folder. Use it to check your work.",
                 {"project_id": pid_schema, "output_name": {"type": "string", "description": "PNG name, default live-view.png"}},
                 ["project_id"])
    def live_screenshot(args):
        pdir = workspace.project_dir(args.get("project_id"))
        name = args.get("output_name") or "live-view.png"
        if not png_name_re.match(name):
            raise ToolError("output_name must be a plain name ending in .png.")
        previews = pdir / "previews"
        previews.mkdir(exist_ok=True)
        out = previews / name
        res = bridge_call("screenshot", {"path": str(out)}, timeout=60)
        if not out.is_file() or out.stat().st_size == 0:
            raise ToolError("Blender reported success but no screenshot was written.")
        return {"ok": True, "preview": workspace.rel(out), "method": res.get("method"), "bytes": out.stat().st_size}

    @server.tool(
        "live_render",
        "Render the live scene's active camera to a PNG in the project's previews folder (or an animation into previews/<name>/).",
        {"project_id": pid_schema, "output_name": {"type": "string", "description": "PNG name, default live-render.png"},
         "engine": {"type": "string", "enum": ["CYCLES", "BLENDER_EEVEE", "BLENDER_EEVEE_NEXT", "BLENDER_WORKBENCH"]},
         "resolution_x": {"type": "integer", "description": "64-7680"}, "resolution_y": {"type": "integer", "description": "64-4320"},
         "samples": {"type": "integer", "description": "Cycles samples 1-4096"},
         "animation": {"type": "boolean", "description": "Render the whole frame range as a PNG sequence"},
         "timeout_s": {"type": "integer", "description": "10-1800, default 300"}},
        ["project_id"],
    )
    def live_render(args):
        pdir = workspace.project_dir(args.get("project_id"))
        name = args.get("output_name") or "live-render.png"
        if not png_name_re.match(name):
            raise ToolError("output_name must be a plain name ending in .png.")
        timeout = bounded_int(args.get("timeout_s"), 300, 10, 1800, "timeout_s")
        previews = pdir / "previews"
        previews.mkdir(exist_ok=True)
        cmd = {"engine": args.get("engine"),
               "resolution_x": bounded_int(args.get("resolution_x"), None, 64, 7680, "resolution_x"),
               "resolution_y": bounded_int(args.get("resolution_y"), None, 64, 4320, "resolution_y"),
               "samples": bounded_int(args.get("samples"), None, 1, 4096, "samples")}
        if args.get("animation"):
            folder = previews / name[:-4]
            folder.mkdir(exist_ok=True)
            cmd.update(animation=True, path=str(folder / "frame_"))
            res = bridge_call("render", cmd, timeout=timeout)
            return {"ok": True, "animation": True, "folder": workspace.rel(folder), "frames": res.get("frames")}
        cmd["path"] = str(previews / name)
        res = bridge_call("render", cmd, timeout=timeout)
        out = previews / name
        if not out.is_file() or out.stat().st_size == 0:
            raise ToolError("Blender finished but no render image was written.")
        return {"ok": True, "preview": workspace.rel(out), "bytes": out.stat().st_size, "resolution": res.get("resolution")}

    @server.tool("live_save", "Save the live scene as a .blend inside the project (use the same name again to overwrite).",
                 {"project_id": pid_schema, "file": {**file_schema, "description": ".blend name to save as, e.g. scene.blend"}},
                 ["project_id", "file"])
    def live_save(args):
        path = blend_file(args.get("project_id"), args.get("file"), must_exist=False)
        bridge_call("save", {"path": str(path)}, timeout=120)
        if not path.is_file() or path.stat().st_size == 0:
            raise ToolError("Blender reported success but the file was not written.")
        return {"ok": True, "saved_file": path.name, "bytes": path.stat().st_size}

    @server.tool("live_open", "Open a saved project .blend in the live Blender (unsaved changes in the current scene are lost).",
                 {"project_id": pid_schema, "file": file_schema}, ["project_id", "file"])
    def live_open(args):
        path = blend_file(args.get("project_id"), args.get("file"))
        bridge_call("open", {"path": str(path)}, timeout=120)
        return {"ok": True, "opened": path.name}

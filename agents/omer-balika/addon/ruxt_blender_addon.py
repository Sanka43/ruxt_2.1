"""RuXt Blender Bridge: lets the RuXt Blender agent drive a LIVE Blender session.

Runs inside Blender. It opens a TCP server on 127.0.0.1 only, protected by a random token, and executes
a small set of commands on Blender's main thread (the only thread where bpy is safe).

Two ways to start it:
  * install as an add-on (Edit > Preferences > Add-ons > Install...), then use the "RuXt" tab in the 3D
    view sidebar (N key) and press "Start bridge", or
  * launch Blender with   blender --python ruxt_blender_addon.py   (the RuXt agent does this for you).

Wire protocol: one JSON object per line.
  request : {"id": 1, "token": "...", "cmd": "scene_info", "args": {...}}
  response: {"id": 1, "ok": true, "result": {...}}   or   {"id": 1, "ok": false, "error": "..."}
The port and token are written to  ~/.ruxt/blender_bridge.json  so the local MCP server can find them.
"""

bl_info = {
    "name": "RuXt Blender Bridge",
    "author": "RuXt",
    "version": (1, 0, 0),
    "blender": (3, 6, 0),
    "location": "View3D > Sidebar > RuXt",
    "description": "Local socket bridge so the RuXt Blender agent can control this Blender session",
    "category": "Interface",
}

import atexit
import contextlib
import io
import json
import os
import queue
import secrets
import socket
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path

try:
    import bpy
except ImportError:  # imported outside Blender (tests); only the pure helpers are usable
    bpy = None

HOST = "127.0.0.1"
DEFAULT_PORT = 9876
PORT_TRIES = 10
MAX_LINE = 4 * 1024 * 1024
COMMAND_TIMEOUT = 600  # seconds the socket thread waits for the main thread
BRIDGE_FILE = Path(os.environ.get("RUXT_BRIDGE_FILE") or (Path.home() / ".ruxt" / "blender_bridge.json"))

STEP_DIR = BRIDGE_FILE.parent / "blender-ui" / "steps"
MAX_STEPS = 200
_steps = []      # finished build steps, oldest first (plain dicts, read from the socket thread)
_current = {}    # the step that is running right now (empty when idle)
_step_lock = threading.Lock()

_state = {"server": None, "thread": None, "token": None, "port": None, "stop": False}
_jobs = queue.Queue()

# ---------------------------------------------------------------------------------------------
# Script guard: only active while a user script runs (a process-wide guard would also block
# Blender's own work). It stops generated code from starting programs, using the network, loading
# native libraries, or modifying files outside the allowed folders. Guard rail, not a sandbox.
# ---------------------------------------------------------------------------------------------

_guard = threading.local()
_guard_installed = False
_WRITE_FLAGS = sum(getattr(os, n, 0) for n in ("O_WRONLY", "O_RDWR", "O_APPEND", "O_CREAT", "O_TRUNC"))
_PROCESS_EVENTS = {"subprocess.Popen", "os.system", "os.exec", "os.posix_spawn", "os.spawn",
                   "os.startfile", "ctypes.dlopen", "ctypes.dlsym"}
_NETWORK_EVENTS = {"socket.connect", "socket.bind", "socket.sendto", "socket.getaddrinfo",
                   "socket.gethostbyname", "socket.gethostbyaddr", "socket.getnameinfo"}
_MUTATING = {"os.remove": (0,), "os.rmdir": (0,), "os.mkdir": (0,), "os.chmod": (0,), "os.truncate": (0,),
             "os.rename": (0, 1), "os.symlink": (1,), "os.link": (1,), "shutil.rmtree": (0,),
             "shutil.move": (0, 1), "shutil.copyfile": (1,), "shutil.copytree": (1,)}


def _canon(p):
    return os.path.normcase(os.path.realpath(p))


def _inside(path, allowed):
    if isinstance(path, (bytes, bytearray)):
        path = os.fsdecode(path)
    if not isinstance(path, (str, os.PathLike)):
        return True  # file descriptors etc.
    target = _canon(os.fspath(path))
    for root in allowed:
        try:
            if os.path.commonpath([root, target]) == root:
                return True
        except ValueError:
            continue
    return False


def _audit(event, args):
    allowed = getattr(_guard, "allowed", None)
    if allowed is None:
        return  # no user script running on this thread
    if event in _PROCESS_EVENTS:
        raise PermissionError(f"RuXt guard blocked {event}: scripts may not start other programs")
    if event in _NETWORK_EVENTS:
        raise PermissionError(f"RuXt guard blocked {event}: scripts have no network permission")
    if event == "open":
        path, mode, flags = (tuple(args) + (None, None, None))[:3]
        writing = (isinstance(mode, str) and any(c in mode for c in "wax+")) or \
                  (isinstance(flags, int) and flags & _WRITE_FLAGS)
        if writing and not _inside(path, allowed):
            raise PermissionError(f"RuXt guard blocked writing outside the project folder ({path})")
        return
    for i in _MUTATING.get(event, ()):
        if i < len(args) and not _inside(args[i], allowed):
            raise PermissionError(f"RuXt guard blocked {event} outside the project folder ({args[i]})")


def _ensure_guard():
    global _guard_installed
    if not _guard_installed:
        sys.addaudithook(_audit)
        _guard_installed = True


@contextlib.contextmanager
def guarded(allowed_dirs):
    _ensure_guard()
    _guard.allowed = [_canon(d) for d in allowed_dirs]
    try:
        yield
    finally:
        _guard.allowed = None


# ---------------------------------------------------------------------------------------------
# Commands (all run on Blender's main thread)
# ---------------------------------------------------------------------------------------------

def _vec(v):
    return [round(float(x), 5) for x in v]


def _blend_info():
    return {
        "blender_version": ".".join(str(x) for x in bpy.app.version),
        "file": bpy.data.filepath or None,
        "is_dirty": bool(bpy.data.is_dirty),
    }


def cmd_ping(_a):
    return {"pong": True, **_blend_info()}


def cmd_scene_info(a):
    limit = max(1, min(int(a.get("max_objects", 200)), 1000))
    scene = bpy.context.scene
    objs = []
    for ob in list(scene.objects)[:limit]:
        objs.append({
            "name": ob.name, "type": ob.type, "location": _vec(ob.location),
            "rotation_euler": _vec(ob.rotation_euler), "scale": _vec(ob.scale),
            "parent": ob.parent.name if ob.parent else None,
            "collections": [c.name for c in ob.users_collection],
            "visible": ob.visible_get(),
            "materials": [s.material.name for s in ob.material_slots if s.material],
            "modifiers": [m.type for m in ob.modifiers],
        })
    r = scene.render
    return {
        **_blend_info(),
        "scene": scene.name,
        "scenes": [s.name for s in bpy.data.scenes],
        "object_count": len(scene.objects),
        "objects": objs,
        "truncated": len(scene.objects) > limit,
        "active_object": bpy.context.view_layer.objects.active.name if bpy.context.view_layer.objects.active else None,
        "selected": [o.name for o in scene.objects if o.select_get()],
        "collections": [c.name for c in bpy.data.collections],
        "materials": [m.name for m in bpy.data.materials],
        "frame": {"start": scene.frame_start, "end": scene.frame_end, "current": scene.frame_current, "fps": r.fps},
        "render": {"engine": r.engine, "resolution": [r.resolution_x, r.resolution_y],
                   "percentage": r.resolution_percentage, "camera": scene.camera.name if scene.camera else None},
        "unit_system": scene.unit_settings.system,
    }


def cmd_object_info(a):
    ob = bpy.data.objects.get(str(a.get("name", "")))
    if ob is None:
        raise ValueError(f"No object named {a.get('name')!r}")
    info = {
        "name": ob.name, "type": ob.type, "location": _vec(ob.location),
        "rotation_euler": _vec(ob.rotation_euler), "scale": _vec(ob.scale),
        "dimensions": _vec(ob.dimensions), "parent": ob.parent.name if ob.parent else None,
        "modifiers": [{"name": m.name, "type": m.type} for m in ob.modifiers],
        "materials": [s.material.name for s in ob.material_slots if s.material],
        "visible": ob.visible_get(),
    }
    if ob.type == "MESH":
        me = ob.data
        info["mesh"] = {"vertices": len(me.vertices), "edges": len(me.edges), "polygons": len(me.polygons)}
    if ob.type == "LIGHT":
        info["light"] = {"type": ob.data.type, "energy": ob.data.energy, "color": _vec(ob.data.color)}
    if ob.type == "CAMERA":
        info["camera"] = {"lens": ob.data.lens, "type": ob.data.type}
    return info


def _find_view3d():
    for win in bpy.context.window_manager.windows:
        for area in win.screen.areas:
            if area.type == "VIEW_3D":
                region = next((r for r in area.regions if r.type == "WINDOW"), None)
                if region:
                    return win, area, region
    return None


def cmd_screenshot(a):
    """Capture the 3D viewport to a PNG (needs a Blender window); falls back to a small OpenGL render."""
    out = Path(str(a.get("path") or Path(tempfile.gettempdir()) / "ruxt_blender_view.png"))
    out.parent.mkdir(parents=True, exist_ok=True)
    found = _find_view3d()
    if found:
        win, area, region = found
        with bpy.context.temp_override(window=win, area=area, region=region):
            bpy.ops.screen.screenshot_area(filepath=str(out))
        return {"path": str(out), "method": "viewport"}
    scene, r = bpy.context.scene, bpy.context.scene.render
    old = (r.resolution_x, r.resolution_y, r.resolution_percentage, r.filepath, r.image_settings.file_format)
    try:
        r.resolution_x, r.resolution_y, r.resolution_percentage = 960, 540, 100
        r.image_settings.file_format = "PNG"
        r.filepath = str(out)
        bpy.ops.render.opengl(write_still=True, view_context=False)
    finally:
        r.resolution_x, r.resolution_y, r.resolution_percentage, r.filepath, r.image_settings.file_format = old
    return {"path": str(out), "method": "opengl_render"}


def _exec_script(a):
    code = a.get("code")
    if not isinstance(code, str) or not code.strip():
        raise ValueError("code must be a non-empty string")
    allowed = [d for d in (a.get("allowed_dirs") or []) if isinstance(d, str)]
    import math, random
    ns = {"__name__": "__ruxt_script__", "bpy": bpy, "math": math, "random": random}
    try:
        import bmesh, mathutils
        ns.update(bmesh=bmesh, mathutils=mathutils, Vector=mathutils.Vector, Euler=mathutils.Euler)
    except ImportError:
        pass
    buf = io.StringIO()
    try:
        compiled = compile(code, "<ruxt_script>", "exec")
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf), guarded(allowed):
            exec(compiled, ns)
    except BaseException as exc:  # SystemExit/KeyboardInterrupt from a script must not kill Blender
        tb = traceback.format_exc(limit=6)
        return {"executed": False, "error": f"{type(exc).__name__}: {exc}", "traceback": tb[-3000:], "output": buf.getvalue()[-6000:]}
    return {"executed": True, "output": buf.getvalue()[-6000:], **_blend_info()}


# ---- "watch it being built": per-step status bar text, highlight of what was added, framing, snapshot ----

def _set_status(text):
    try:
        bpy.context.workspace.status_text_set(text)
    except Exception:
        pass


def _redraw_viewports():
    try:
        for win in bpy.context.window_manager.windows:
            for area in win.screen.areas:
                area.tag_redraw()
    except Exception:
        pass


def _highlight_and_frame(created, frame_scene):
    """Select what the step just added (orange outline) and keep the whole model in view."""
    try:
        objs = [bpy.data.objects[n] for n in created if n in bpy.data.objects]
        view_layer = bpy.context.view_layer
        if frame_scene:
            found = _find_view3d()
            body = [o for o in bpy.context.scene.objects if o.type not in ("CAMERA", "LIGHT", "EMPTY") and o.visible_get()]
            if found and body:
                for o in bpy.context.scene.objects:
                    o.select_set(o in body)
                prefs = bpy.context.preferences.view
                old_smooth = prefs.smooth_view
                prefs.smooth_view = 0  # jump, so the snapshot taken right after already shows the final framing
                win, area, region = found
                try:
                    with bpy.context.temp_override(window=win, area=area, region=region):
                        bpy.ops.view3d.view_selected(use_all_regions=False)
                finally:
                    prefs.smooth_view = old_smooth
        for o in bpy.context.scene.objects:
            o.select_set(False)
        for o in objs:
            if o.visible_get():
                o.select_set(True)
        if objs:
            view_layer.objects.active = objs[0]
    except Exception:
        pass  # a presentation nicety must never fail the user's script


def cmd_execute_code(a):
    """Run a script. With `step` (a short title) the run is shown as one build step the user can watch."""
    step = str(a.get("step") or "").strip()[:80]
    if a.get("new_build"):
        with _step_lock:
            _steps.clear()
        if STEP_DIR.is_dir():
            for f in STEP_DIR.glob("step-*.png"):
                with contextlib.suppress(OSError):
                    f.unlink()
    with _step_lock:
        n = (_steps[-1]["n"] + 1) if _steps else 1
    before = {o.name for o in bpy.data.objects}
    t0 = time.time()
    if step:
        _current.clear()
        _current.update(n=n, title=step, started=t0)
        _set_status(f"RuXt  |  Step {n}: {step} ...")
        _redraw_viewports()
    result = _exec_script(a)
    if not step:
        return result
    created = sorted(o.name for o in bpy.data.objects if o.name not in before)
    ok = bool(result.get("executed"))
    image = None
    if ok:
        _highlight_and_frame(created, a.get("frame", True))
        _redraw_viewports()
        if a.get("snapshot", True):
            try:
                STEP_DIR.mkdir(parents=True, exist_ok=True)
                image = f"step-{n:03d}.png"
                cmd_screenshot({"path": str(STEP_DIR / image)})
            except Exception:
                image = None
    record = {"n": n, "title": step, "ok": ok, "created": created[:40], "created_count": len(created),
              "ms": int((time.time() - t0) * 1000), "image": image, "at": time.time()}
    if not ok:
        record["error"] = result.get("error")
    with _step_lock:
        _steps.append(record)
        del _steps[:-MAX_STEPS]
    _current.clear()
    _set_status(f"RuXt  |  Step {n} done: {step}" if ok else f"RuXt  |  Step {n} failed: {step}")
    return {**result, "step": n, "created": created[:40], "snapshot": image}


def steps_snapshot():
    """Plain data for the UI; safe to call from the socket thread while a script runs on the main thread."""
    with _step_lock:
        done = list(_steps)
    cur = dict(_current)
    return {"steps": done, "current": ({"n": cur["n"], "title": cur["title"],
                                         "running_ms": int((time.time() - cur["started"]) * 1000)} if cur else None)}


def cmd_render(a):
    scene = bpy.context.scene
    r = scene.render
    out = Path(str(a.get("path") or Path(tempfile.gettempdir()) / "ruxt_render.png"))
    out.parent.mkdir(parents=True, exist_ok=True)
    animation = bool(a.get("animation", False))
    if a.get("engine") in ("CYCLES", "BLENDER_EEVEE", "BLENDER_EEVEE_NEXT", "BLENDER_WORKBENCH"):
        r.engine = a["engine"]
    if a.get("resolution_x"):
        r.resolution_x = int(a["resolution_x"])
    if a.get("resolution_y"):
        r.resolution_y = int(a["resolution_y"])
    if a.get("samples") and r.engine == "CYCLES":
        scene.cycles.samples = int(a["samples"])
    if scene.camera is None:
        raise ValueError("The scene has no active camera; create one and set scene.camera first.")
    r.filepath = str(out)
    if animation:
        bpy.ops.render.render(animation=True)
        return {"path": str(out), "animation": True, "frames": [scene.frame_start, scene.frame_end]}
    r.image_settings.file_format = "PNG"
    bpy.ops.render.render(write_still=True)
    return {"path": str(out), "animation": False, "resolution": [r.resolution_x, r.resolution_y]}


def cmd_save(a):
    path = a.get("path")
    if path:
        bpy.ops.wm.save_as_mainfile(filepath=str(path))
    elif bpy.data.filepath:
        bpy.ops.wm.save_mainfile()
    else:
        raise ValueError("This project has never been saved; pass a path.")
    return {"saved": bpy.data.filepath}


def cmd_open(a):
    path = Path(str(a.get("path", "")))
    if path.suffix.lower() != ".blend" or not path.is_file():
        raise ValueError("path must be an existing .blend file")
    bpy.ops.wm.open_mainfile(filepath=str(path))
    return {"opened": str(path)}


def cmd_export(a):
    path = Path(str(a.get("path", "")))
    ext = path.suffix.lower()
    selected = bool(a.get("selected_only", False))
    path.parent.mkdir(parents=True, exist_ok=True)
    if ext in (".glb", ".gltf"):
        bpy.ops.export_scene.gltf(filepath=str(path), use_selection=selected)
    elif ext == ".fbx":
        bpy.ops.export_scene.fbx(filepath=str(path), use_selection=selected)
    elif ext == ".obj":
        if hasattr(bpy.ops.wm, "obj_export"):
            bpy.ops.wm.obj_export(filepath=str(path), export_selected_objects=selected)
        else:
            bpy.ops.export_scene.obj(filepath=str(path), use_selection=selected)
    else:
        raise ValueError("Supported export types: .glb .gltf .fbx .obj")
    return {"exported": str(path)}


def cmd_import(a):
    path = Path(str(a.get("path", "")))
    ext = path.suffix.lower()
    if not path.is_file():
        raise ValueError("path must be an existing file")
    if ext in (".glb", ".gltf"):
        bpy.ops.import_scene.gltf(filepath=str(path))
    elif ext == ".fbx":
        bpy.ops.import_scene.fbx(filepath=str(path))
    elif ext == ".obj":
        if hasattr(bpy.ops.wm, "obj_import"):
            bpy.ops.wm.obj_import(filepath=str(path))
        else:
            bpy.ops.import_scene.obj(filepath=str(path))
    else:
        raise ValueError("Supported import types: .glb .gltf .fbx .obj")
    return {"imported": str(path)}



# ---- looking at the work: named camera angles, material shading, and numeric checks ----------------------------

AXIS_VIEWS = {"front": "FRONT", "back": "BACK", "left": "LEFT", "right": "RIGHT", "top": "TOP", "bottom": "BOTTOM"}
SHADINGS = ("WIREFRAME", "SOLID", "MATERIAL", "RENDERED")
BODY_TYPES = {"MESH", "CURVE", "SURFACE", "META", "FONT"}


def _body_objects():
    return [o for o in bpy.context.scene.objects if o.type in BODY_TYPES and o.visible_get()]


def _set_shading_everywhere(kind):
    """Material preview shows the colours the agent assigns; solid mode does not."""
    if kind not in SHADINGS:
        return
    for win in bpy.context.window_manager.windows:
        for area in win.screen.areas:
            if area.type == "VIEW_3D":
                area.spaces.active.shading.type = kind


def cmd_shading(a):
    kind = str(a.get("shading", "")).upper()
    if kind not in SHADINGS:
        raise ValueError(f"shading must be one of {', '.join(SHADINGS)}")
    _set_shading_everywhere(kind)
    return {"shading": kind}


def _frame_bodies(win, area, region):
    """Frame every visible model object in this viewport, then give the user's selection back."""
    body = _body_objects()
    if not body:
        return
    sel = [o.name for o in bpy.context.scene.objects if o.select_get()]
    active = bpy.context.view_layer.objects.active
    prefs = bpy.context.preferences.view
    old_smooth = prefs.smooth_view
    try:
        for o in bpy.context.scene.objects:
            o.select_set(o in body)
        prefs.smooth_view = 0
        with bpy.context.temp_override(window=win, area=area, region=region):
            bpy.ops.view3d.view_selected(use_all_regions=False)
    finally:
        prefs.smooth_view = old_smooth
        for o in bpy.context.scene.objects:
            o.select_set(o.name in sel)
        if active and active.name in bpy.data.objects:
            bpy.context.view_layer.objects.active = active


def _scale_png(path, max_width):
    img = bpy.data.images.load(str(path))
    try:
        w, h = img.size
        if max_width and w > max_width:
            img.scale(int(max_width), max(1, int(h * max_width / w)))
            img.filepath_raw = str(path)
            img.file_format = "PNG"
            img.save()
    finally:
        bpy.data.images.remove(img)


def cmd_capture(a):
    """Capture the 3D viewport from one or more named angles without disturbing the user's own view.
    views: front back left right top bottom iso iso_back camera current."""
    import math
    from mathutils import Euler
    views = [str(v) for v in (a.get("views") or ["current"])][:6]
    out_dir = Path(str(a.get("dir") or Path(tempfile.gettempdir()) / "ruxt_views"))
    out_dir.mkdir(parents=True, exist_ok=True)
    prefix = "".join(c for c in str(a.get("prefix") or "view") if c.isalnum() or c in "-_")[:40] or "view"
    max_width = max(160, min(int(a.get("max_width") or 800), 2000))
    shading = str(a.get("shading") or "").upper() or None
    if shading and shading not in SHADINGS:
        raise ValueError(f"shading must be one of {', '.join(SHADINGS)}")
    found = _find_view3d()
    if not found:
        raise ValueError("No 3D viewport is open in Blender, so there is nothing to capture.")
    win, area, region = found
    space = area.spaces.active
    r3d = space.region_3d
    saved = (r3d.view_rotation.copy(), r3d.view_location.copy(), r3d.view_distance, r3d.view_perspective, space.shading.type)
    prefs = bpy.context.preferences.view
    old_smooth = prefs.smooth_view
    shots = []
    try:
        prefs.smooth_view = 0
        if shading:
            space.shading.type = shading
        for v in views:
            if v == "current":
                pass
            elif v in AXIS_VIEWS:
                with bpy.context.temp_override(window=win, area=area, region=region):
                    bpy.ops.view3d.view_axis(type=AXIS_VIEWS[v])
                _frame_bodies(win, area, region)
            elif v in ("iso", "iso_back"):
                r3d.view_perspective = "PERSP"
                r3d.view_rotation = Euler((math.radians(63), 0, math.radians(38 if v == "iso" else 218))).to_quaternion()
                _frame_bodies(win, area, region)
            elif v == "camera":
                if bpy.context.scene.camera is None:
                    shots.append({"view": v, "error": "the scene has no active camera"})
                    continue
                with bpy.context.temp_override(window=win, area=area, region=region):
                    bpy.ops.view3d.view_camera()
            else:
                shots.append({"view": v, "error": "unknown view"})
                continue
            _redraw_viewports()
            path = out_dir / f"{prefix}-{v}.png"
            with bpy.context.temp_override(window=win, area=area, region=region):
                bpy.ops.screen.screenshot_area(filepath=str(path))
            _scale_png(path, max_width)
            shots.append({"view": v, "path": str(path)})
    finally:
        prefs.smooth_view = old_smooth
        r3d.view_rotation, r3d.view_location, r3d.view_distance, r3d.view_perspective = saved[0], saved[1], saved[2], saved[3]
        space.shading.type = saved[4] if not a.get("keep_shading") else space.shading.type
        _redraw_viewports()
    return {"shots": shots, "shading": space.shading.type}


def _hex(color):
    r, g, b = (max(0, min(255, int(round(c ** (1 / 2.2) * 255)))) for c in color[:3])
    return f"#{r:02x}{g:02x}{b:02x}"


def _base_color(ob):
    for slot in ob.material_slots:
        mat = slot.material
        if not mat:
            continue
        if mat.use_nodes and mat.node_tree:
            node = next((n for n in mat.node_tree.nodes if n.type == "BSDF_PRINCIPLED"), None)
            if node is not None:
                return {"material": mat.name, "base_color": _hex(node.inputs["Base Color"].default_value)}
        return {"material": mat.name, "base_color": _hex(mat.diffuse_color)}
    return None


def cmd_inspect(a):
    """Numbers instead of eyes: sizes and positions of every part, loose/floating parts, left-right asymmetry,
    parts outside the camera frame, colours. Lets a model without vision still check proportions and contact."""
    from mathutils import Vector
    tol_frac = 0.01
    body = _body_objects()[:150]
    parts = []
    for o in body:
        corners = [o.matrix_world @ Vector(c) for c in o.bound_box]
        mn = [min(c[i] for c in corners) for i in range(3)]
        mx = [max(c[i] for c in corners) for i in range(3)]
        parts.append({"name": o.name, "type": o.type, "min": _vec(mn), "max": _vec(mx),
                      "size": _vec([mx[i] - mn[i] for i in range(3)]), "center": _vec([(mx[i] + mn[i]) / 2 for i in range(3)]),
                      "parent": o.parent.name if o.parent else None, "modifiers": [m.type for m in o.modifiers],
                      "color": _base_color(o)})
    result = {"part_count": len(parts), "shading": None, "parts": parts}
    found = _find_view3d()
    if found:
        result["shading"] = found[1].spaces.active.shading.type
    if not parts:
        return result
    omin = [min(p["min"][i] for p in parts) for i in range(3)]
    omax = [max(p["max"][i] for p in parts) for i in range(3)]
    size = [omax[i] - omin[i] for i in range(3)]
    diag = max(1e-6, (size[0] ** 2 + size[1] ** 2 + size[2] ** 2) ** 0.5)
    tol = diag * tol_frac
    result["overall"] = {"min": _vec(omin), "max": _vec(omax), "size": _vec(size), "height_z": round(size[2], 4),
                         "lowest_z": round(omin[2], 4)}

    def gap(p, q):
        d = [max(p["min"][i] - q["max"][i], q["min"][i] - p["max"][i], 0.0) for i in range(3)]
        return (d[0] ** 2 + d[1] ** 2 + d[2] ** 2) ** 0.5

    floating = []
    if len(parts) > 1:
        for p in parts:
            nearest = min(gap(p, q) for q in parts if q is not p)
            if nearest > tol:
                floating.append({"name": p["name"], "gap_to_nearest_part": round(nearest, 4)})
    result["floating_parts"] = floating

    asym = []
    names = {p["name"]: p for p in parts}
    cx0 = (omin[0] + omax[0]) / 2
    for name, p in names.items():
        for left, right in (("_L", "_R"), (".L", ".R"), ("_l", "_r"), (".l", ".r"), ("Left", "Right"), ("left", "right")):
            if left in name:
                other = names.get(name.replace(left, right, 1))
                if other:
                    dsz = max(abs(p["size"][i] - other["size"][i]) for i in range(3))
                    dpos = abs((p["center"][0] - cx0) + (other["center"][0] - cx0))
                    if dsz > 0.1 * max(p["size"]) or dpos > 0.05 * diag:
                        asym.append({"pair": [name, other["name"]], "size_difference": round(dsz, 4), "mirror_offset": round(dpos, 4)})
    result["asymmetric_pairs"] = asym

    cam = bpy.context.scene.camera
    if cam is not None:
        from bpy_extras.object_utils import world_to_camera_view
        scene = bpy.context.scene
        outside = []
        for o in body:
            pts = [world_to_camera_view(scene, cam, o.matrix_world @ Vector(c)) for c in o.bound_box]
            if all(not (0 <= v.x <= 1 and 0 <= v.y <= 1) for v in pts):
                outside.append(o.name)
        result["outside_camera"] = outside
    else:
        result["outside_camera"] = None
    result["lights"] = [o.name for o in bpy.context.scene.objects if o.type == "LIGHT"]
    result["camera"] = cam.name if cam else None
    return result


COMMANDS = {
    "ping": cmd_ping, "scene_info": cmd_scene_info, "object_info": cmd_object_info,
    "screenshot": cmd_screenshot, "execute_code": cmd_execute_code, "render": cmd_render,
    "save": cmd_save, "capture": cmd_capture, "inspect": cmd_inspect, "shading": cmd_shading, "open": cmd_open, "export": cmd_export, "import": cmd_import,
}


def dispatch(cmd, args):
    """Run one command. Pure function of (cmd, args); the caller decides which thread it runs on."""
    fn = COMMANDS.get(cmd)
    if fn is None:
        raise ValueError(f"Unknown command {cmd!r}. Known: {', '.join(sorted(COMMANDS))}")
    return fn(args if isinstance(args, dict) else {})


# ---------------------------------------------------------------------------------------------
# Socket server (background thread) + main-thread executor
# ---------------------------------------------------------------------------------------------

def _process_jobs():
    """bpy.app.timers callback: run queued commands on the main thread."""
    try:
        for _ in range(8):
            job = _jobs.get_nowait()
            try:
                job["result"] = {"ok": True, "result": dispatch(job["cmd"], job["args"])}
            except BaseException as exc:
                job["result"] = {"ok": False, "error": f"{type(exc).__name__}: {exc}"}
            job["done"].set()
    except queue.Empty:
        pass
    return None if _state["stop"] else 0.05


def _handle_line(raw):
    try:
        msg = json.loads(raw)
    except json.JSONDecodeError:
        return {"ok": False, "error": "invalid JSON"}
    if not isinstance(msg, dict):
        return {"ok": False, "error": "request must be a JSON object"}
    reply = {"id": msg.get("id")}
    if not secrets.compare_digest(str(msg.get("token", "")), _state["token"] or "!"):
        return {**reply, "ok": False, "error": "unauthorized"}
    if msg.get("cmd") == "steps":  # no bpy involved: answer at once even while a script is running
        return {**reply, "ok": True, "result": steps_snapshot()}
    job = {"cmd": msg.get("cmd"), "args": msg.get("args") or {}, "done": threading.Event(), "result": None}
    _jobs.put(job)
    if not job["done"].wait(COMMAND_TIMEOUT):
        return {**reply, "ok": False, "error": "timed out waiting for Blender's main thread"}
    return {**reply, **job["result"]}


def _serve_client(conn):
    with conn:
        conn.settimeout(1.0)
        buf = b""
        while not _state["stop"]:
            try:
                chunk = conn.recv(65536)
            except socket.timeout:
                continue
            except OSError:
                return
            if not chunk:
                return
            buf += chunk
            if len(buf) > MAX_LINE and b"\n" not in buf:
                return
            while b"\n" in buf:
                line, buf = buf.split(b"\n", 1)
                if line.strip():
                    out = json.dumps(_handle_line(line.decode("utf-8", "replace"))) + "\n"
                    try:
                        conn.sendall(out.encode("utf-8"))
                    except OSError:
                        return


def _accept_loop(server):
    server.settimeout(0.5)
    while not _state["stop"]:
        try:
            conn, _addr = server.accept()
        except socket.timeout:
            continue
        except OSError:
            return
        threading.Thread(target=_serve_client, args=(conn,), daemon=True).start()


def _write_bridge_file():
    BRIDGE_FILE.parent.mkdir(parents=True, exist_ok=True)
    BRIDGE_FILE.write_text(json.dumps({
        "host": HOST, "port": _state["port"], "token": _state["token"], "pid": os.getpid(),
        "blender_version": ".".join(str(x) for x in bpy.app.version),
    }), encoding="utf-8")
    with contextlib.suppress(OSError):
        os.chmod(BRIDGE_FILE, 0o600)


def start(port=DEFAULT_PORT):
    if _state["server"] is not None:
        return _state["port"]
    server = None
    for p in range(port, port + PORT_TRIES):
        s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            s.bind((HOST, p))
            server = s
            break
        except OSError:
            s.close()
    if server is None:
        raise RuntimeError(f"No free port in {port}-{port + PORT_TRIES - 1}")
    server.listen(4)
    _state.update(server=server, port=server.getsockname()[1], token=secrets.token_urlsafe(24), stop=False)
    _state["thread"] = threading.Thread(target=_accept_loop, args=(server,), daemon=True)
    _state["thread"].start()
    bpy.app.timers.register(_process_jobs, first_interval=0.05, persistent=True)
    _write_bridge_file()
    atexit.register(stop)  # closing Blender must not leave a stale bridge file behind
    print(f"[RuXt] Blender bridge listening on {HOST}:{_state['port']}")
    return _state["port"]


def stop():
    _state["stop"] = True
    server, _state["server"] = _state["server"], None
    if server:
        with contextlib.suppress(OSError):
            server.close()
    with contextlib.suppress(Exception):
        if bpy.app.timers.is_registered(_process_jobs):
            bpy.app.timers.unregister(_process_jobs)
    with contextlib.suppress(OSError):
        BRIDGE_FILE.unlink()
    _state.update(token=None, port=None)


# ---------------------------------------------------------------------------------------------
# Blender UI + registration
# ---------------------------------------------------------------------------------------------

if bpy is not None:
    class RUXT_OT_toggle(bpy.types.Operator):
        bl_idname = "ruxt.toggle_bridge"
        bl_label = "Start / stop RuXt bridge"

        def execute(self, _context):
            if _state["server"] is None:
                start()
            else:
                stop()
            return {"FINISHED"}

    class RUXT_PT_panel(bpy.types.Panel):
        bl_label = "RuXt Agent Bridge"
        bl_idname = "RUXT_PT_panel"
        bl_space_type = "VIEW_3D"
        bl_region_type = "UI"
        bl_category = "RuXt"

        def draw(self, _context):
            col = self.layout.column()
            running = _state["server"] is not None
            col.label(text=f"Listening on 127.0.0.1:{_state['port']}" if running else "Bridge stopped")
            col.operator("ruxt.toggle_bridge", text="Stop bridge" if running else "Start bridge")

    _CLASSES = (RUXT_OT_toggle, RUXT_PT_panel)

    def register():
        for c in _CLASSES:
            bpy.utils.register_class(c)

    def unregister():
        stop()
        for c in reversed(_CLASSES):
            bpy.utils.unregister_class(c)


def _fresh_start():
    """Launched by the agent for a new design: replace the startup scene (and the splash screen that covers
    the viewport) with an empty one. Reloading the startup file closes every popup; it keeps user preferences."""
    try:
        bpy.ops.wm.read_homefile(use_empty=True)
        _set_shading_everywhere("MATERIAL")  # colours the agent assigns show up while the user watches
    except Exception as exc:
        print(f"[RuXt] could not reset the startup scene: {exc}")
    return None


if __name__ == "__main__" and bpy is not None:  # blender --python ruxt_blender_addon.py
    register()
    start()
    if "--ruxt-fresh" in sys.argv:
        bpy.app.timers.register(_fresh_start, first_interval=1.5, persistent=True)

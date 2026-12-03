"""The local Quantum Designer app: a Flask service that listens only on 127.0.0.1, plus the interface in static/.

All state is in memory (a single-user prototype): model → voxel grid → processed grid.
Each change invalidates the results after it, and the *_id counters let the interface drop stale responses.
"""
import argparse
import hashlib
import json
import os
import re
import struct
import threading
import time
import traceback
import uuid
import webbrowser
from concurrent.futures import ThreadPoolExecutor, as_completed
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlparse

import numpy as np
from flask import Flask, Response, abort, jsonify, request, send_from_directory
from werkzeug.exceptions import HTTPException

import assets
import atlas
import emulator
import levelset
import material
import nations
import pipeline
import qrng
import shaders
import subdivide
import tiling

ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(__file__).resolve().parent / "static"
INPUT, GRIDS, OUTPUT = ROOT / "input", ROOT / "grids", ROOT / "output"

MODEL_TYPES = {".stl", ".obj", ".ply", ".glb", ".off", ".fbx", ".gltf", ".usdz", ".zip"}
GRID_SIZES = (16, 32, 64, 128, 256)
MODES = ("gaussian", "emulator", "atlas", "nations", "subdivide")
# Evolve changes territory over its whole world every turn: a box around the model, not the whole grid. The limit is on the cells of
# that box, so a small model can evolve on a fine grid. 128³ is about 2 million cells; beyond the limit each turn takes too long.
NATIONS_MAX_CELLS = 6_000_000
ATLAS_TIMEOUT = 15 * 60
ATLAS_POLL = 2.0
ATLAS_PARALLEL = 3      # tiles running on Atlas at once
# One job holds at most 2**DEFAULT_BITS numbers. Each number in a result is about 23 bytes, so 2**16 is about 1.5 MB, within the 2 MB limit;
# 2**15 (32³) has already succeeded on the real service. On really hitting the limit it is halved automatically and remembered.
DEFAULT_BITS = 16
MIN_BITS = 12
MAX_FINE = 256          # largest side of the level set's fine grid (quantum grid × refine factor)

# main() may overwrite these: the folder that holds the key (outside OneDrive) and the Atlas address
def _default_home():
    """~/.quantum-sculpting. The project used to be called Quantum cup: when the old folder exists and the new one does not, the old one stays in use."""
    new, old = Path.home() / ".quantum-sculpting", Path.home() / ".quantum-cup"
    return old if old.exists() and not new.exists() else new


HOME = Path(os.environ.get("QUANTUM_SCULPTING_HOME") or _default_home())
# Different on every start. Model, grid and results live only in memory; the page uses this to notice a restart and send the model back
BOOT = uuid.uuid4().hex[:12]
ATLAS_BASE = os.environ.get("ATLAS_API_BASE") or atlas.DEFAULT_BASE

app = Flask(__name__, static_folder=str(STATIC), static_url_path="/static")
app.config["MAX_CONTENT_LENGTH"] = 1024 * 1024 * 1024
app.config["SEND_FILE_MAX_AGE_DEFAULT"] = 0


class State:
    def __init__(self):
        self.lock = threading.RLock()
        self.raw_mesh = self.mesh = None
        self.name, self.file, self.up, self.model_id = None, None, "+z", 0
        self.builtin = False
        self.material = None        # maps and UV brought by an asset pack (Material Beta), see material.py
        self.material_cache = {}    # input / processed → (key, colour grid)
        self.grid = self.scale = self.transform = None
        self.grid_params, self.grid_id = None, 0
        self.processed = None
        self.proc_meta, self.proc_id = None, 0
        self.frames = None          # Evolve's territory map at the end of each turn, for the interface to play turn by turn
        self.tiles_cache = None
        self.levelset_cache = None
        self.advect_cache = None
        self.jobs = {}
        self.live = {}              # Atlas job id → the latest state from our own polling
        self.records_cache = {}     # job records in grids/, cached by file modification time
        self.account = None
        self.ticket = 0             # every heavy request takes a ticket, see begin()
        self.latest = {}            # page → its latest ticket at each level


S = State()


# ── Common ──────────────────────────────────────────────────────────────

@app.before_request
def only_local_same_origin():
    """Accept only requests from pages on this computer, so other websites cannot call this service through the browser."""
    if request.host.split(":")[0] not in ("127.0.0.1", "localhost"):
        abort(403)
    origin = request.headers.get("Origin")
    if origin and urlparse(origin).netloc != request.host:
        abort(403)


@app.after_request
def stamp_boot(resp):
    resp.headers["X-Boot"] = BOOT
    return resp


@app.errorhandler(ValueError)
def bad_request(e):
    return jsonify(error=str(e)), 400


@app.errorhandler(atlas.AtlasError)
def atlas_failed(e):
    return jsonify(error=str(e)), 502


@app.errorhandler(413)
def too_large(e):
    return jsonify(error="The file is over 1 GB. Simplify the model in Blender or MeshLab before uploading."), 413


@app.errorhandler(Exception)
def crashed(e):
    if isinstance(e, HTTPException):                   # HTTP errors such as abort()
        return jsonify(error=e.description), e.code
    traceback.print_exc()
    return jsonify(error=f"Service error: {type(e).__name__}: {e}"), 500


def body():
    return request.get_json(silent=True) or {}


def clamp(value, lo, hi, default):
    try:
        return min(max(float(value), lo), hi)
    except (TypeError, ValueError):
        return default


def binary(payload, meta):
    resp = Response(payload, mimetype="application/octet-stream")
    resp.headers["X-Meta"] = json.dumps(meta)          # ensure_ascii, so it is safe in a response header
    resp.headers["Cache-Control"] = "no-store"
    return resp


def mesh_bytes(mesh):
    v = np.ascontiguousarray(mesh.vertices, dtype="<f4")
    f = np.ascontiguousarray(mesh.faces, dtype="<u4")
    return struct.pack("<II", len(v), len(f)) + v.tobytes() + f.tobytes()


# ── Heavy work: done outside the state lock, one at a time, stopped half-way when a newer request supersedes it ──
# S.lock is held only for the instant of reading or writing state. Voxelising, emulating and surfacing can take long; holding it meanwhile
# would block a page reload or a change of model on this lock, and the whole app would look dead.

WORK = threading.Lock()
MESH, PROCESS, VOXEL, MODEL = range(4)      # later means further upstream: when upstream changes, whatever downstream is computing is void


class Superseded(Exception):
    """Nobody wants the result of this computation any more: the same page sent a newer request, or the model or grid it was based on has changed."""


@app.errorhandler(Superseded)
def superseded(e):
    return jsonify(error="Superseded by a newer request.", superseded=True), 409


def begin(stage):
    """Register a request and return a check function: it raises Superseded once the same page sends a request at the same level or upstream."""
    with S.lock:
        S.ticket += 1
        ticket = S.ticket
        latest = S.latest.setdefault(request.headers.get("X-Client", ""), [0, 0, 0, 0])
        latest[stage] = ticket

    def check():
        if max(latest[stage:]) > ticket:
            raise Superseded()
    return check


@contextmanager
def heavy(stage):
    """Queue one heavy computation. If it has been superseded by the time its turn comes it gives up; every step of the computation asks again."""
    check = begin(stage)
    with WORK:
        check()
        levelset.checkpoint = check
        try:
            yield check
        finally:
            levelset.checkpoint = levelset.keep_going


# ── API key (kept only in the user folder on this computer, not in OneDrive, and never sent back to the page) ──

def _config_file():
    return HOME / "config.json"


def load_key():
    try:
        saved = json.loads(_config_file().read_text(encoding="utf-8")).get("moth_api_key", "")
    except (OSError, ValueError):
        saved = ""
    if saved.strip():
        return saved.strip(), "saved"
    env = os.environ.get("MOTH_API_KEY", "").strip()
    return (env, "env") if env else ("", None)


shaders.configure(load_key, lambda: ATLAS_BASE, lambda: GRIDS)
app.register_blueprint(shaders.bp)


def key_status():
    key, source = load_key()
    return {"set": bool(key), "source": source, "hint": key[-4:] if len(key) >= 12 else "",
            "base": ATLAS_BASE, "official": ATLAS_BASE == atlas.DEFAULT_BASE}


@app.get("/api/key")
def get_key():
    return jsonify(key_status())


@app.post("/api/key")
def set_key():
    key = str(body().get("key", "")).strip()
    if not key:
        raise ValueError("Paste an API key first.")
    if any(ch.isspace() for ch in key):
        raise ValueError("The API key should not contain spaces or line breaks.")
    HOME.mkdir(parents=True, exist_ok=True)
    _config_file().write_text(json.dumps({"moth_api_key": key}), encoding="utf-8")
    return jsonify(key_status())


@app.delete("/api/key")
def clear_key():
    _config_file().unlink(missing_ok=True)
    return jsonify(key_status())


DEFAULT_COMPOSITION = ROOT / "web" / "src" / "hud" / "defaultComposition.json"


@app.post("/api/default-composition")
def publish_default():
    """Write the composition on screen into the code as the Default everyone shares (web/src/hud/defaultComposition.json), raising rev by one.
    Once it is committed and pushed to main, anyone who pulls and opens the interface gets this new Default automatically."""
    c = body()
    if not isinstance(c.get("compose"), dict) or not isinstance(c.get("pos"), dict):
        raise ValueError("That is not a composition (it has no compose or pos).")
    try:
        rev = int(json.loads(DEFAULT_COMPOSITION.read_text(encoding="utf-8")).get("rev", 0))
    except (OSError, ValueError):
        rev = 0
    c.update(id="default", name="Default", rev=rev + 1)
    DEFAULT_COMPOSITION.write_text(json.dumps(c, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return jsonify(rev=rev + 1, file=str(DEFAULT_COMPOSITION.relative_to(ROOT)).replace("\\", "/"))


@app.post("/api/key/test")
def test_key():
    key, _ = load_key()
    atlas.Atlas(key, ATLAS_BASE).me()
    return jsonify(ok=True)


def atlas_bits():
    """How many numbers one Atlas job may hold (as a power of 2). Remembered per service address."""
    try:
        return int(json.loads((HOME / "limits.json").read_text(encoding="utf-8"))[ATLAS_BASE])
    except (OSError, ValueError, KeyError, TypeError):
        return DEFAULT_BITS


def remember_bits(bits):
    try:
        data = json.loads((HOME / "limits.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        data = {}
    data[ATLAS_BASE] = int(bits)
    HOME.mkdir(parents=True, exist_ok=True)
    (HOME / "limits.json").write_text(json.dumps(data), encoding="utf-8")


# ── Step 1: model ────────────────────────────────────────────────────────

def set_model(mesh, name, file, up="+z", builtin=False, material=None):
    """file is the model's file name in input/: after a restart the page reopens the model by it.

    builtin is the test cup made in the program. It differs from the one read back from test_cup.stl by floating-point error, a few cells
    of the voxel grid differ, and the Atlas cache no longer matches, so on restore a new one is made instead of reading the file.
    """
    with S.lock:
        S.raw_mesh, S.name, S.file, S.up, S.builtin = mesh, name, file, up, builtin
        S.material, S.material_cache = material, {}
        S.mesh = pipeline.orient(mesh, up)
        S.model_id += 1
        S.grid_id += 1          # the old grid is gone: results other pages are still computing from it will be found void when they finish
        S.grid = S.processed = S.proc_meta = S.frames = None


def model_info():
    if S.mesh is None:
        return None
    return {"name": S.name, "file": S.file, "builtin": S.builtin, "up": S.up, "model_id": S.model_id,
            "material": material_info(), **pipeline.mesh_stats(S.mesh)}


def material_info():
    """Which maps were recognised in the asset pack and which are in use. None when there are no maps."""
    m = S.material
    if not m or not m["maps"]:
        return None
    ready = m["face_uv"] is not None and "base" in m["maps"]
    return {"ready": ready,
            "maps": [{"kind": k, "label": assets.MAP_LABELS[k], "used": ready and k in material.USED}
                     for k in assets.MAP_LABELS if k in m["maps"]]}


@app.post("/api/model/test-cup")
def use_test_cup():
    begin(MODEL)
    cup = pipeline.make_test_cup()
    INPUT.mkdir(exist_ok=True)
    cup.export(INPUT / "test_cup.stl")
    set_model(cup, "test_cup", "test_cup.stl", builtin=True)
    return jsonify(model_info())


@app.post("/api/model/upload")
def upload_model():
    begin(MODEL)
    f = request.files.get("file")
    if f is None or not f.filename:
        raise ValueError("No file was received.")
    ext = Path(f.filename).suffix.lower()
    if ext not in MODEL_TYPES:
        raise ValueError(f"{ext or 'This file type'} is not supported. Use .fbx, .glb, .gltf, .usdz, .obj, .stl, .ply, .off, or a .zip holding them.")
    stem = re.sub(r"[^\w\-]+", "_", Path(f.filename).stem).strip("_") or "model"
    INPUT.mkdir(exist_ok=True)
    dest = INPUT / f"{stem}{ext}"
    f.save(dest)
    mesh, mat, up = _load(dest, f.filename, request.form.get("up", "+z"))
    set_model(mesh, stem, dest.name, up, material=mat)
    return jsonify(model_info())


def _load(path, label, up="+z"):
    """Read a model. Returns (model, material or None, up axis). Asset packs (zip) are unpacked into input/.packs/.

    When the page has not chosen an orientation (still the default +z), the one the file states is used: FBX, glTF and USD all state it.
    """
    try:
        mesh, face_uv, maps, hint = assets.open_any(path, INPUT / ".packs")
        if len(mesh.faces) == 0:
            raise ValueError("The file has no triangles.")
    except ValueError:
        raise
    except Exception as e:
        raise ValueError(f"Cannot read {label}; the file may be damaged or not a mesh ({type(e).__name__}).") from e
    if up not in pipeline.UP_AXES:
        up = "+z"
    if up == "+z" and hint in pipeline.UP_AXES:
        up = hint
    mat = {"maps": maps, "face_uv": face_uv} if maps else None
    return mesh, mat, up


@app.get("/api/models")
def list_models():
    """Models already in input/, newest first. No need to upload again after a restart."""
    files = [f for f in INPUT.glob("*") if f.is_file() and f.suffix.lower() in MODEL_TYPES]
    files.sort(key=lambda f: f.stat().st_mtime, reverse=True)
    return jsonify([{"name": f.name, "mb": round(f.stat().st_size / 1e6, 1)} for f in files])


@app.post("/api/model/open")
def open_model():
    begin(MODEL)
    b = body()
    path = INPUT / Path(str(b.get("name", ""))).name       # file name only, so no path escapes input/
    if path.suffix.lower() not in MODEL_TYPES or not path.is_file():
        raise ValueError("That model is not in input/.")
    mesh, mat, up = _load(path, path.name, b.get("up", "+z"))
    set_model(mesh, path.stem, path.name, up, material=mat)
    return jsonify(model_info())


@app.post("/api/model/orient")
def orient_model():
    begin(MODEL)
    up = body().get("up", "+z")
    with S.lock:
        if S.raw_mesh is None:
            raise ValueError("No model loaded yet.")
        set_model(S.raw_mesh, S.name, S.file, up, S.builtin, material=S.material)
        return jsonify(model_info())


@app.get("/api/model/mesh")
def model_mesh():
    with S.lock:
        if S.mesh is None:
            abort(404)
        mesh, mat, model_id, cache = S.mesh, S.material, S.model_id, S.material_cache
    # with ?uv=1 and a material, the vertices are split along the UV seams and each carries its UV, so the page can draw the real map
    if request.args.get("uv") and mat and mat["face_uv"] is not None and "base" in mat["maps"]:
        hit = cache.get("textured")
        if hit is None or hit[0] != model_id:
            hit = cache["textured"] = (model_id, textured_mesh_bytes(mesh, mat["face_uv"]))
        return binary(hit[1], {"model_id": model_id, "uv": True})
    return binary(mesh_bytes(mesh), {"model_id": model_id})


def textured_mesh_bytes(mesh, face_uv):
    """The model with one vertex per (vertex, UV) pair: count of vertices, count of faces, positions, UVs, faces."""
    corner = np.asarray(mesh.faces, dtype=np.int64).reshape(-1)
    uv = np.ascontiguousarray(np.asarray(face_uv, dtype="<f4").reshape(-1, 2))
    key = np.empty(len(corner), dtype=[("v", "<i8"), ("uv", "V8")])
    key["v"] = corner
    key["uv"] = uv.view("V8").reshape(-1)
    _, first, inverse = np.unique(key, return_index=True, return_inverse=True)
    v = np.ascontiguousarray(np.asarray(mesh.vertices)[corner[first]], dtype="<f4")
    f = np.ascontiguousarray(inverse.reshape(-1, 3), dtype="<u4")
    return struct.pack("<II", len(v), len(f)) + v.tobytes() + np.ascontiguousarray(uv[first]).tobytes() + f.tobytes()


@app.get("/api/material/texture")
def material_texture():
    """The base colour map as a JPEG, shrunk to 2048 on its longer side, for drawing the original model."""
    import io
    with S.lock:
        mat, model_id, cache = S.material, S.model_id, S.material_cache
    if not mat or mat["face_uv"] is None or "base" not in mat["maps"]:
        abort(404)
    hit = cache.get("texture")
    if hit is None or hit[0] != model_id:
        from PIL import Image          # imported here: Pillow is not needed when there are no maps
        Image.MAX_IMAGE_PIXELS = None
        with Image.open(mat["maps"]["base"]) as im:
            im = im.convert("RGB")
            im.thumbnail((2048, 2048))
            out = io.BytesIO()
            im.save(out, "JPEG", quality=88)
        hit = cache["texture"] = (model_id, out.getvalue())
    resp = Response(hit[1], mimetype="image/jpeg")
    resp.headers["Cache-Control"] = "no-store"
    return resp


# ── Step 2: voxelise ─────────────────────────────────────────────────────

def grid_info():
    if S.grid is None:
        return None
    n = S.grid.shape[0]
    return {"grid_id": S.grid_id, "n": n, "solid": int(round(float(S.grid.sum()))), "total": int(S.grid.size),
            "transform": S.transform.tolist(), "voxel_size": pipeline.sig(1.0 / S.scale),
            "tiles": grid_tiles(), "box": solid_box(S.grid), "nations_max_cells": NATIONS_MAX_CELLS, **S.grid_params}


def grid_tiles():
    """How many Atlas jobs each of the two tilings needs. The caller must already hold S.lock."""
    key = (S.grid_id, atlas_bits())
    if S.tiles_cache is None or S.tiles_cache[0] != key:
        n = S.grid.shape[0]
        S.tiles_cache = (key, {m: tiling.summary(S.grid, tiling.tile_shape(n, m, key[1]))
                               for m in tiling.MODES})
    return S.tiles_cache[1]


@app.post("/api/voxelize")
def voxelize():
    b = body()
    n = int(b.get("n", 32))
    if n not in GRID_SIZES:
        raise ValueError(f"Grid size must be one of {GRID_SIZES}.")
    pad = int(clamp(b.get("pad", 2), 0, n // 2 - 2, 2))
    fill = {True: "holes", False: "none"}.get(b.get("fill", "holes"), b.get("fill", "holes"))
    if fill not in pipeline.FILL_MODES:
        raise ValueError(f"Fill must be one of {pipeline.FILL_MODES}.")
    values = "coverage" if b.get("values") == "coverage" else "binary"
    with S.lock:
        if S.mesh is None:
            raise ValueError("Choose a model first.")
        mesh, model_id = S.mesh, S.model_id
    with heavy(VOXEL):
        cached = None
        if values == "coverage":
            # the VDB way: mesh → signed distance field → coverage of each cell. The 0.5 isosurface is the true surface
            scale, transform = pipeline.placement(mesh, n=n, pad=pad)
            refine = max(1, min(4, MAX_FINE // n))
            cached = (refine, levelset.from_mesh(mesh, transform, n, refine, fill=fill))
            grid = levelset.coverage(cached[1])
        else:
            grid, scale, transform = pipeline.mesh_to_grid(mesh, n=n, pad=pad, fill=fill)
        if grid.sum() == 0:
            raise ValueError("Voxelising produced no solid cells; the model may be empty.")
        with S.lock:
            if S.model_id != model_id:
                raise Superseded()                   # the model changed during the computation
            S.grid, S.scale, S.transform = grid, scale, transform
            S.grid_params = {"pad": pad, "fill": fill, "values": values}
            S.grid_id += 1
            S.processed = S.proc_meta = S.frames = None
            if cached:                                   # no need to recompute when Push Surface later uses the same refine factor
                S.levelset_cache = ((S.model_id, S.grid_id, cached[0]), cached[1])
            return jsonify(grid_info())


@app.get("/api/grid/<which>")
def get_grid(which):
    with S.lock:
        arr = {"input": S.grid, "processed": S.processed}.get(which)
        if arr is None:
            abort(404)
        meta = {"n": int(arr.shape[0]), "grid_id": S.grid_id}
        if which == "processed":
            meta["proc"] = S.proc_meta       # data and its description are sent together, so the two cannot disagree in the interface
        if request.args.get("compact"):
            return binary(*compact(arr, meta))
        return binary(np.ascontiguousarray(arr, dtype="<f4").tobytes(), meta)


# ── Material (Beta) ───────────────────────────────────────────────────────

def material_colours(which, check=None, preview_n=None):
    """Colour grid, (n,n,n,3) sRGB uint8: input is the original model's, processed has changed along with the processed result.

    Baking the maps and blurring the colour are each computed once, and again only when the model, grid or result changes. None when there is no material.
    Before voxelising (preview_n) a grid is placed temporarily the way the interface places the model, so the model has colour as soon as it opens.
    """
    with S.lock:
        mat, mesh, transform, grid = S.material, S.mesh, S.transform, S.grid
        ids, meta, cache = (S.model_id, S.grid_id, S.proc_id), S.proc_meta, S.material_cache
        if not mat or mat["face_uv"] is None or "base" not in mat["maps"]:
            return None
        if which == "processed" and S.processed is None:
            return None
    if grid is None:
        if which != "input" or not preview_n:
            return None
        n = int(clamp(preview_n, 8, 256, 64))
        hit = cache.get("preview")
        if hit is None or hit[0] != (ids[0], n):
            _, placed = pipeline.placement(mesh, n=n, pad=2)
            hit = cache["preview"] = ((ids[0], n), material.fill(*material.bake(mesh, mat["face_uv"], mat["maps"], placed, n)))
        return hit[1]
    n = grid.shape[0]
    baked = cache.get("baked")
    if baked is None or baked[0] != ids[:2]:
        baked = cache["baked"] = (ids[:2], material.bake(mesh, mat["face_uv"], mat["maps"], transform, n))
    key = ids if which == "processed" else ids[:2]
    hit = cache.get(which)
    if hit is None or hit[0] != key:
        premult, weight = baked[1]
        if which == "processed":
            shape = tuple((meta.get("tiles") or {}).get("shape") or grid.shape)
            premult, weight = material.carry(premult, weight, meta["mode"], meta["params"], shape, check)
        hit = cache[which] = (key, material.fill(premult, weight))
    return hit[1]


@app.get("/api/material/<which>")
def get_material(which):
    if which not in ("input", "processed"):
        abort(404)
    colours = material_colours(which, preview_n=request.args.get("n"))
    if colours is None:
        abort(404)
    with S.lock:
        meta = {"n": int(colours.shape[0]), "grid_id": S.grid_id, "proc_id": S.proc_id}
    return binary(np.ascontiguousarray(colours).tobytes(), meta)


def compact(arr, meta):
    """Send only the box that holds something, each number packed into one byte. A whole 256³ is 64 MB; this is usually under 2 MB."""
    active = arr > 0.5 / 255
    box = []
    for axis in range(3):
        hit = np.flatnonzero(active.any(axis=tuple(a for a in range(3) if a != axis)))
        box.append((int(hit[0]), int(hit[-1]) + 1) if hit.size else (0, 0))
    crop = arr[tuple(slice(a, b) for a, b in box)]
    data = np.rint(np.clip(crop, 0.0, 1.0) * 255).astype(np.uint8)
    return np.ascontiguousarray(data).tobytes(), {**meta, "box": box}


# ── Step 3: quantum processing ───────────────────────────────────────────

def read_process_request(b):
    mode = b.get("mode", "emulator")
    if mode not in MODES:
        raise ValueError(f"Unknown mode {mode}")
    run = re.sub(r"[^\w\-]+", "_", str(b.get("run") or "run1")).strip("_")[:40] or "run1"
    tile_mode = b.get("tiling") if b.get("tiling") in tiling.MODES else "cube"
    if mode == "gaussian":
        return mode, run, {"sigma": clamp(b.get("sigma"), 0.2, 6.0, 1.0)}, tile_mode
    if mode == "nations":
        params = {"k": int(clamp(b.get("k"), 2, nations.MAX_ALIVE, 12)),
                  "turns": int(clamp(b.get("turns"), 1, 300, 60)),
                  "reach": clamp(b.get("spread"), 0.0, 10.0, 4.0),              # as a percentage of the grid's side
                  "grooves": bool(b.get("grooves"))}
        if b.get("source") == "qrng":                # random numbers come from Atlas's quantum random number engine, see qrng.py
            params.update(source="qrng", device="qpu" if b.get("device") == "qpu" else "emu")
        return mode, run, params, tile_mode
    if mode == "subdivide":
        params = {"k": int(clamp(b.get("sub_k"), 2, subdivide.MAX_REGIONS, 6)),
                  "generations": int(clamp(b.get("generations"), 1, subdivide.MAX_GENERATIONS, 4)),
                  "cells": int(clamp(b.get("cells"), 2, 16, 6)),
                  "amount": clamp(b.get("amount"), 0.0, 1.0, 0.35),
                  "interp": clamp(b.get("interp"), 0.0, 1.0, 0.5),
                  "decay": clamp(b.get("decay"), 0.2, 1.0, 0.7),
                  "entangle": clamp(b.get("entangle"), 0.0, 1.0, 0.5),
                  "blend": clamp(b.get("blend"), 0.0, 1.0, 0.4)}
        if b.get("source") == "qrng":
            params.update(source="qrng", device="qpu" if b.get("device") == "qpu" else "emu")
        return mode, run, params, tile_mode
    style = str(b.get("style") or "x")
    if not re.fullmatch(r"[xy]{1,4}", style):
        raise ValueError("Style may only contain x and y (up to 4 letters).")
    axes = sorted({int(a) for a in (b.get("axes") if b.get("axes") is not None else [0, 1, 2])})
    if not axes or any(a not in (0, 1, 2) for a in axes):
        raise ValueError("Choose at least one blur axis (X, Y or Z).")
    shots = b.get("shots")
    shots = int(clamp(shots, 1, 10_000_000, 0)) if shots not in (None, "", 0) else None
    return mode, run, {
        "strength": clamp(b.get("strength"), 0.0, 1.0, 0.5),
        "style": style,
        "reach": clamp(b.get("reach"), 0.0, 1.0, 0.0),
        "axes": None if axes == [0, 1, 2] else axes,
        "shots": shots or None,
    }, tile_mode


def apply_processed(raw, meta):
    """The caller must already hold S.lock."""
    S.processed = pipeline.normalize(raw, float(S.grid.sum()))
    S.frames = None
    S.proc_id += 1
    S.proc_meta = {**meta, "proc_id": S.proc_id, "grid_id": S.grid_id,
                   "min": round(float(raw.min()), 5), "max": round(float(raw.max()), 5)}
    return S.proc_meta


# ── Cache of processed results ─────────────────────────────────────────────
# The same grid, parameters and experiment name always give the same result (the seed is the experiment name): once computed it is saved in grids/
# and read back when wanted again. Gauss, Emulate and Evolve are all cached (Atlas has its own cache per tile). Results for the example shapes at default
# settings ship with the website (web/public/cache/); when not found in the browser, they are fetched from the website by name, once.
SHIPPED = Path(os.environ.get("QS_SHIPPED_DIR") or ROOT / "web" / "public" / "cache")
SHIPPED_URL = os.environ.get("QS_SHIPPED_URL")


def _result_name(grid, mode, params, run, extra=None):
    """Cache file name: grid (rounded to thousandths, so floating-point tails on different machines still match), mode, parameters, experiment name."""
    h = hashlib.sha256()
    h.update(str(grid.shape).encode())
    h.update(np.round(np.asarray(grid, dtype=np.float64), 3).astype(np.float32).tobytes())
    h.update(json.dumps({"mode": mode, "params": params, "run": run, "extra": extra}, sort_keys=True, default=str).encode())
    return f"result_{h.hexdigest()[:20]}.npz"


def _load_result(name):
    """The cached result (what np.load returns), or None when there is none."""
    for folder in (GRIDS, SHIPPED):
        path = folder / name
        if path.exists():
            try:
                return np.load(path, allow_pickle=False)
            except Exception:  # noqa: BLE001  a broken file counts as none
                pass
    if SHIPPED_URL:
        try:
            import requests
            r = requests.get(f"{SHIPPED_URL.rstrip('/')}/{name}", timeout=15)
            if r.status_code == 200 and r.content[:2] == b"PK":
                GRIDS.mkdir(exist_ok=True)
                (GRIDS / name).write_bytes(r.content)
                return np.load(GRIDS / name, allow_pickle=False)
        except Exception:  # noqa: BLE001  when it cannot be fetched, compute as usual
            pass
    return None


def _save_result(name, **arrays):
    try:
        GRIDS.mkdir(exist_ok=True)
        with open(GRIDS / name, "wb") as f:
            np.savez_compressed(f, **arrays)
    except OSError:
        pass


def _evolved_from(saved):
    """Restore an Evolve history from a cache file (same shape as the result of _evolve)."""
    info = json.loads(str(saved["info"]))
    frames = saved["frames"]
    return SimpleNamespace(final=saved["final"], dry=info.get("dry"),
                           frames={**info["frames"], "data": [np.ascontiguousarray(f) for f in frames]},
                           nations=info.get("nations"), subdiv=info.get("subdiv"))


@app.post("/api/process")
def process():
    b = body()
    mode, run, params, tile_mode = read_process_request(b)
    with S.lock:
        if S.grid is None:
            raise ValueError("Voxelise first.")
        grid, grid_id = S.grid, S.grid_id
    meta = {"mode": mode, "run": run, "params": params, "cached": False, "job_id": None, "tiles": None}

    if mode in ("nations", "subdivide"):
        if params.get("source") == "qrng":
            return evolve_with_atlas(b, grid, grid_id, run, params, meta)
        return evolve(grid, grid_id, run, params, meta)

    if mode != "atlas":
        name = _result_name(grid, mode, params, run, tiling.tile_shape(grid.shape[0], tile_mode, atlas_bits()) if mode == "emulator" else None)
        saved = _load_result(name)
        if saved is not None and "raw" in saved:
            with S.lock:
                if S.grid_id != grid_id:
                    raise Superseded()
                meta.update(cached=True, seconds=0)
                if mode == "emulator":
                    meta["tiles"] = {"mode": tile_mode, **grid_tiles()[tile_mode]}
                return jsonify(status="done", meta=apply_processed(saved["raw"].astype(np.float64), meta))
        with heavy(PROCESS) as check:
            t0 = time.time()
            if mode == "gaussian":
                raw = emulator.mock_blur(grid, **params)
            else:
                # the same tiling as Atlas, so the preview corresponds to what a real submission returns
                shape = tiling.tile_shape(grid.shape[0], tile_mode, atlas_bits())
                seed = int(hashlib.sha256(run.encode()).hexdigest()[:8], 16)
                raw = emulator.quantum_blur_tiled(grid, shape, seed=seed, check=check, **params)
            meta["seconds"] = round(time.time() - t0, 3)
            _save_result(name, raw=np.asarray(raw, dtype=np.float32))
            with S.lock:
                if S.grid_id != grid_id:
                    raise Superseded()               # the grid changed during the computation
                if mode == "emulator":
                    meta["tiles"] = {"mode": tile_mode, **grid_tiles()[tile_mode]}
                return jsonify(status="done", meta=apply_processed(raw, meta))

    with S.lock:
        if S.grid is None:
            raise ValueError("Voxelise first.")
        grid, grid_id = S.grid, S.grid_id
        shape = tiling.tile_shape(grid.shape[0], tile_mode, atlas_bits())
        key, _ = load_key()
        if not key:
            raise ValueError("No Atlas API key set. Use Set API key under Quantum, or Atlas at the top right.")
        busy = running_job()
        if busy:      # two submissions at once would each submit the tiles not yet submitted
            abort(409, f"{busy['run']} is still running on Atlas. Wait for it to finish before submitting.")
        # every tile is already cached: stitch them together without asking Atlas
        every = list(tiling.split(grid, shape))
        todo = [t for t in every if t.data.any()]
        found = [_load_cached(_tile_stem(t, params, run)) for t in todo]
        if all(arr is not None for arr, _ in found):
            raw = np.zeros(grid.shape, dtype=np.float64)
            for tile, (arr, _) in zip(todo, found):
                tiling.place(raw, tile, arr)
            records = [record for _, record in found]
            meta.update(cached=True, job_id=records[0].get("job_id") if len(todo) == 1 else None,
                        seconds=round(sum(r.get("seconds") or 0 for r in records), 1),
                        tiles={"mode": tile_mode, "shape": list(shape), "jobs": len(todo),
                               "cached": len(todo)})
            return jsonify(status="done", meta=apply_processed(raw, meta))
        if b.get("cached_only"):      # only asking whether a result already exists (for restoring after a restart); nothing is submitted when there is none
            return jsonify(status="missing")

        job = new_job(run, params, tile_mode, tiles_total=len(todo), tile_shape=list(shape),
                      layers=_layers(grid.shape[0], shape, every))
        S.jobs[job["id"]] = job
        threading.Thread(target=_run_atlas_job, daemon=True,
                         args=(job, grid, grid_id, params, meta, key, tile_mode)).start()
        return jsonify(_job_view(job))


def new_job(run, params, tile_mode, **more):
    """This app's record of one submission to Atlas. kind: "blur" hands the grid to blur-core, "qrng" fetches random numbers for Evolve."""
    return {"id": uuid.uuid4().hex[:12], "kind": "blur", "status": "running", "atlas_status": "submitting",
            "started": time.time(), "finished": None, "error": None, "meta": None,
            "stale": False, "note": None, "tiles_total": 1, "tiles_done": 0,
            "tiles_cached": 0, "tile_shape": [], "version": 0, "partial": None,
            "cancel": False, "lock": threading.Lock(), "run": run, "params": params,
            "tiling": tile_mode, "layers": None, "done": set(), "pool": None, **more}


def _check_nations(grid, params):
    """Whether this grid can evolve. Checked before asking Atlas for random numbers, so no credits are wasted."""
    solid = int((grid >= 0.5).sum())
    if solid == 0:
        raise ValueError("The voxel grid has no solid cells.")
    if "generations" in params:
        return
    cells = int(np.prod([b - a for a, b in nations_box(grid >= 0.5, params["reach"])]))
    if cells > NATIONS_MAX_CELLS:
        raise ValueError(f"Evolve is too heavy here: its world is {cells / 1e6:.1f} million cells and the limit is "
                         f"{NATIONS_MAX_CELLS / 1e6:.0f} million. Choose a smaller grid size or a lower spread.")
    if solid < params["k"]:
        raise ValueError("There are fewer solid voxels than nations. Use fewer nations or a larger grid.")


def _subdivide(grid, params, check, seed=0, dice=None):
    """Quantum subdivision (see subdivide.py). The result has the shape of _evolve's: the final voxels, the region map of each generation, and the record."""
    n = grid.shape[0]
    result = subdivide.run(grid, k=params["k"], generations=params["generations"], cells=params["cells"],
                           amount=params["amount"], interp=params["interp"], decay=params["decay"],
                           entangle=params["entangle"], blend=params["blend"], seed=seed, dice=dice, check=check)
    result = subdivide.fit(result, n)
    dry = 0 if dice is not None and dice.stretched else None
    final = subdivide.to_grid(result.verts, result.faces, n, fine=2 if n <= 128 else 1)
    data = []
    for verts, faces, owner in result.stages:
        check()
        data.append(np.ascontiguousarray(subdivide.owners(verts, faces, owner, n)))
    data[-1] = np.where(final >= 0.5, np.maximum(data[-1], 1), 0).astype(np.uint8)       # the last map matches the shape of the result
    whole = grid >= 0.5
    after = final >= 0.5
    for record, frame in zip(result.history, data):
        record["size"] = np.bincount(frame.ravel(), minlength=result.k + 1)[1:result.k + 1].tolist()
    return SimpleNamespace(
        final=final, dry=dry, nations=None,
        frames={"n": n, "k": result.k, "box": [(0, n)] * 3, "history": result.history, "total": result.k,
                "parent": [None] * result.k, "shape": [n, n, n], "data": data},
        subdiv={"k": result.k, "generations": len(result.stages) - 1, "turns": len(result.stages) - 1,
                "cage_faces": int(len(result.stages[0][1])), "faces": int(len(result.faces)),
                "grown": int((after & ~whole).sum()), "carved": int((whole & ~after).sum()),
                "start": int(whole.sum()), "end": int(after.sum())})


def _history_of(mode):
    return _subdivide if mode == "subdivide" else _evolve


def nations_margin(n, reach_pct):
    """Room left around the model in Evolve's world, in cells: the reach of growth plus an eighth of the grid to flee into."""
    return int(np.ceil(reach_pct / 100.0 * n)) + n // 8


def nations_box(whole, reach_pct):
    """Evolve's world: a box around the solid cells with room to grow and to flee. The sides of the box are the end of the world."""
    n = whole.shape[0]
    margin = nations_margin(n, reach_pct)
    box = []
    for axis in range(3):
        hit = np.flatnonzero(whole.any(axis=tuple(a for a in range(3) if a != axis)))
        box.append((max(int(hit[0]) - margin, 0), min(int(hit[-1]) + margin + 1, n)))
    return box


def solid_box(grid):
    """The box that holds every solid cell, [[x0, x1], [y0, y1], [z0, z1]]; None when nothing is solid."""
    whole = grid >= 0.5
    if not whole.any():
        return None
    box = []
    for axis in range(3):
        hit = np.flatnonzero(whole.any(axis=tuple(a for a in range(3) if a != axis)))
        box.append([int(hit[0]), int(hit[-1]) + 1])
    return box


def _evolve(grid, params, check, seed=0, dice=None):
    """Compute a whole history (see nations.py). dice is the source of random numbers (qrng.Pool); the seed is used when none is given.
    The result is the final form, not normalised: here a voxel is only there or not, and the total changes anyway (what grew, what was wiped out)."""
    n = grid.shape[0]
    whole = grid >= 0.5
    reach = params["reach"] / 100.0 * n
    box = nations_box(whole, params["reach"])
    crop = tuple(slice(a, b) for a, b in box)
    solid = whole[crop]
    world = nations.found(solid, params["k"], seed, dice=dice)
    size = np.bincount(world.owner[world.owner >= 0], minlength=world.total)
    shared, _ = nations.borders(world.owner, world.total)
    founding = {"turn": 0, "size": size.tolist(), "action": [None] * world.total, "attacks": [], "events": [],
                "ties": [[i, j, round(t, 2)] for (i, j), t in sorted(world.ties.items())],
                "borders": [[i, j] for i in range(world.total) for j in range(i + 1, world.total) if shared[i, j]],
                "home": np.round(world.home[:world.total], 1).tolist(), "exiled": []}
    frames = [world.owner.copy()]
    dry = None
    for _ in range(params["turns"]):
        check()
        nations.step(world, seed=seed, reach=reach, dice=dice)
        frames.append(world.owner.copy())
        if dice is not None and dry is None and dice.stretched:
            dry = world.turn                         # the pool of random bytes ran out during this turn
        if not (world.owner >= 0).any():
            break                                    # every nation has died out; the history ends here
    if params["grooves"]:
        frames[-1] = nations.grooves(frames[-1])
    final = np.zeros(grid.shape, dtype=bool)
    final[crop] = frames[-1] >= 0
    count = lambda kind: sum(1 for r in world.history for e in r["events"] if e["type"] == kind)   # noqa: E731
    sizes = np.bincount(frames[-1][frames[-1] >= 0], minlength=world.total)
    return SimpleNamespace(
        final=final.astype(np.float32), dry=dry,
        frames={"n": n, "k": params["k"], "box": box, "history": [founding] + world.history,
                "total": world.total, "parent": world.parent, "shape": list(solid.shape),
                "data": [np.ascontiguousarray((f + 1).astype(np.uint8)) for f in frames]},
        nations={"k": params["k"], "turns": len(frames) - 1, "total": world.total,
                 "alive": int((sizes > 0).sum()),
                 "wars": count("war"), "annexed": count("annex"), "died": count("death"),
                 "split": count("split"), "exiled": count("exile"),
                 "grown": int((final & ~whole).sum()), "carved": int((whole & ~final).sum()),
                 "start": int(whole.sum()), "end": int(final.sum())})


def apply_evolved(result, meta):
    """The caller must already hold S.lock."""
    S.processed = result.final
    S.proc_id += 1
    S.frames = {"proc_id": S.proc_id, **result.frames}
    S.proc_meta = {**meta, "proc_id": S.proc_id, "grid_id": S.grid_id, "min": 0.0, "max": 1.0}
    if result.nations is not None:
        S.proc_meta["nations"] = result.nations
    if getattr(result, "subdiv", None) is not None:
        S.proc_meta["subdiv"] = result.subdiv
    return S.proc_meta


def evolve(grid, grid_id, run, params, meta):
    """Evolve: divide the voxels into nations and change territory turn by turn. Random numbers are local, and the seed is the experiment name."""
    _check_nations(grid, params)
    name = _result_name(grid, meta["mode"], params, run)
    saved = _load_result(name)
    if saved is not None and "frames" in saved:
        with S.lock:
            if S.grid_id != grid_id:
                raise Superseded()
            return jsonify(status="done", meta=apply_evolved(_evolved_from(saved), {**meta, "cached": True, "seconds": 0}))
    with heavy(PROCESS) as check:
        t0 = time.time()
        seed = int(hashlib.sha256(run.encode()).hexdigest()[:8], 16)
        result = _history_of(meta["mode"])(grid, params, check, seed=seed)
        info = {"dry": result.dry, "nations": result.nations, "subdiv": getattr(result, "subdiv", None), "frames": {k: v for k, v in result.frames.items() if k != "data"}}
        _save_result(name, final=result.final, frames=np.stack(result.frames["data"]), info=np.array(json.dumps(info, default=lambda o: o.tolist() if hasattr(o, "tolist") else str(o))))
        with S.lock:
            if S.grid_id != grid_id:
                raise Superseded()
            return jsonify(status="done", meta=apply_evolved(
                result, {**meta, "seconds": round(time.time() - t0, 2)}))


# ── Evolve's random numbers from Atlas ───────────────────────────────────────
# Run on Atlas submits one comet-qrng-v1 job and fetches a pool of random bytes; all the randomness of the history is drawn from it.
# The job id and the fetched bytes are both saved in grids/: if interrupted, the next run keeps waiting for the same job; once fetched, changing settings or the grid,
# or restarting the service, all recompute from this pool without submitting. Only another Run on Atlas spends credits again.

def _qrng_stem(job_id):
    return GRIDS / f"atlas_qrng_{re.sub(r'[^0-9A-Za-z_-]+', '_', str(job_id))[:80]}"


def _save_qrng(record):
    GRIDS.mkdir(exist_ok=True)
    _qrng_stem(record["job_id"]).with_suffix(".json").write_text(json.dumps(record, indent=1), encoding="utf-8")


def _pending_qrng(device):
    """A job that was submitted but whose result never arrived (the service restarted, or the wait timed out). Keep waiting for it instead of spending credits again."""
    waiting = [r for r in local_records().values()
               if r.get("engine") == qrng.ENGINE and not r.get("finished") and not r.get("failed")
               and r.get("base") == ATLAS_BASE and r.get("device") == device]
    return max(waiting, key=lambda r: str(r.get("submitted_at") or ""), default=None)


def _qrng_meta(record, pool, result, reused):
    # the summary is recomputed each time from the saved details: summaries saved earlier were read after the engine's description, which does not match real responses
    detail = record.get("detail")
    summary = qrng.summarise(len(pool.data), detail) if isinstance(detail, dict) else record.get("summary") or {}
    return {**summary, "engine": qrng.ENGINE,
            "used": min(pool.used, len(pool.data)), "stretched": pool.stretched,
            "dry_turn": result.dry, "reused": reused}


def evolve_with_atlas(b, grid, grid_id, run, params, meta):
    _check_nations(grid, params)
    again = str(b.get("qrng_job") or "")
    if again:
        # this pool of bytes is already on this computer: recompute from it without asking Atlas
        record = _read_record(_qrng_stem(again))
        if not record.get("finished") or not record.get("hex"):
            abort(404, "Those random bytes are no longer on this computer. Run on Atlas to ask for new ones.")
        params = {**params, "device": record.get("device") or params["device"]}
        with heavy(PROCESS) as check:
            t0 = time.time()
            pool = qrng.Pool(bytes.fromhex(record["hex"]))
            result = _history_of(meta["mode"])(grid, params, check, dice=pool)
            with S.lock:
                if S.grid_id != grid_id:
                    raise Superseded()
                return jsonify(status="done", meta=apply_evolved(result, {
                    **meta, "params": params, "job_id": record["job_id"],
                    "seconds": round(time.time() - t0, 2), "qrng": _qrng_meta(record, pool, result, True)}))
    if b.get("cached_only"):
        return jsonify(status="missing")
    key, _ = load_key()
    if not key:
        raise ValueError("No Atlas API key set. Use Set API key under Quantum, or Atlas at the top right.")
    with S.lock:
        busy = running_job()
        if busy:
            abort(409, f"{busy['run']} is still running on Atlas. Wait for it to finish before starting.")
        job = new_job(run, params, None, kind="qrng")
        S.jobs[job["id"]] = job
    threading.Thread(target=_run_qrng_job, daemon=True, args=(job, grid, grid_id, params, meta, key)).start()
    return jsonify(_job_view(job))


def _run_qrng_job(job, grid, grid_id, params, meta, key):
    try:
        client = atlas.Atlas(key, ATLAS_BASE)
        record = _pending_qrng(params["device"])
        resumed = record is not None
        if resumed:
            job["note"] = "Picked up the job that was still waiting from last time; nothing new was submitted."
        else:
            request_params, mode = qrng.request(params["device"], qrng.need(params.get("turns", 60)))
            accepted = client.submit(request_params, engine=qrng.ENGINE, mode=mode)
            record = {"engine": qrng.ENGINE, "job_id": accepted["job_id"],
                      "submitted_at": accepted.get("submitted_at"), "run": meta["run"],
                      "device": params["device"], "base": ATLAS_BASE, "request": request_params}
            _save_qrng(record)
            S.live[record["job_id"]] = {"status": str(accepted.get("status") or "queued").lower()}
        job_id = record["job_id"]

        def give_up():
            _save_qrng({**record, "failed": True})        # kept as a record; it will not be waited for again

        started = time.time()
        while True:
            try:
                status = client.status(job_id)
            except atlas.AtlasError as e:
                if resumed and e.status == 404:
                    give_up()
                    raise atlas.AtlasError(f"The saved job can no longer be found; run on Atlas again to resubmit ({e}).") from e
                raise
            resumed = False
            state = str(status.get("status", "")).lower()
            job["atlas_status"] = state
            S.live[job_id] = {"status": state, "progress": status.get("progress")}
            if state in atlas.DONE:
                break
            if state in atlas.FAILED:
                give_up()
                err = status.get("error")
                detail = err.get("message") if isinstance(err, dict) else err
                raise atlas.AtlasError(f"Atlas job {state}: {detail or 'no reason given'}")
            if time.time() - started > ATLAS_TIMEOUT:
                raise atlas.AtlasError(
                    f"Still {state} after {ATLAS_TIMEOUT // 60} minutes. The job id is saved; run on Atlas again to keep waiting without resubmitting.")
            time.sleep(ATLAS_POLL)

        try:
            answer = client.result(job_id)
        except atlas.AtlasError as e:
            if e.status == 404:
                give_up()
            raise                                         # if it is only unreachable the job is kept, and the next run fetches it
        try:
            data, summary, detail = qrng.parse(answer)
        except atlas.AtlasError:
            give_up()
            raise
        record.update(finished=True, seconds=round(time.time() - started, 1), hex=data.hex(),
                      summary=summary, detail=detail)
        _save_qrng(record)
        job["pool"] = job_id
        job["atlas_status"] = "evolving"

        def check():
            if S.grid_id != grid_id:
                raise Superseded()

        with WORK:
            check()
            pool = qrng.Pool(data)
            result = _history_of(meta["mode"])(grid, params, check, dice=pool)
        with S.lock:
            check()
            job["meta"] = apply_evolved(result, {
                **meta, "job_id": job_id, "seconds": round(time.time() - job["started"], 1),
                "qrng": _qrng_meta(record, pool, result, False)})
        job["status"] = "done"
    except Superseded:
        job["stale"] = True               # the grid changed while waiting. The bytes are saved, and the interface recomputes with them on the new grid
        job["status"] = "done"
    except Exception as e:
        if not isinstance(e, (atlas.AtlasError, ValueError)):
            traceback.print_exc()
        job["error"] = str(e) if isinstance(e, (atlas.AtlasError, ValueError)) else f"{type(e).__name__}: {e}"
        job["status"] = "failed"
    finally:
        job["finished"] = time.time()


@app.get("/api/nations/frame/<int:turn>")
def nations_frame(turn):
    """The territory map at the end of turn turn (number 0 is the one at founding)."""
    with S.lock:
        frames = S.frames
        if frames is None or not 0 <= turn < len(frames["data"]):
            abort(404)
        return binary(frames["data"][turn].tobytes(), {
            "n": frames["n"], "k": frames["k"], "box": frames["box"], "turn": turn,
            "turns": len(frames["data"]) - 1, "proc_id": frames["proc_id"]})


@app.get("/api/nations/history")
def nations_history():
    """The whole history: what each nation was asked each turn, the probabilities before measurement, the answers, the actions, ties, borders and events."""
    with S.lock:
        frames = S.frames
        if frames is None:
            abort(404)
        return jsonify(proc_id=frames["proc_id"], k=frames["k"], total=frames["total"], parent=frames["parent"],
                       shape=frames["shape"], turns=frames["history"])


def _read_record(stem):
    try:
        return json.loads(stem.with_suffix(".json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return {}


def _tile_stem(tile, params, run):
    """Cache file name of one tile. The address is part of it: results from a test service are never taken for the real service's."""
    digest = hashlib.sha256(
        tile.data.tobytes() + json.dumps([params, run, ATLAS_BASE], sort_keys=True).encode())
    return GRIDS / f"atlas_{digest.hexdigest()[:16]}"


def _load_cached(stem):
    record = _read_record(stem)
    if record.get("finished") and stem.with_suffix(".npy").exists():
        return np.load(stem.with_suffix(".npy")), record
    return None, record


def _run_atlas_job(job, grid, grid_id, params, meta, key, tile_mode):
    """Hand the grid to Atlas tile by tile and stitch the results. On hitting the size limit, halve the tiles and start again."""
    try:
        GRIDS.mkdir(exist_ok=True)
        client = atlas.Atlas(key, ATLAS_BASE)
        bits = atlas_bits()
        while True:
            shape = tiling.tile_shape(grid.shape[0], tile_mode, bits)
            every = list(tiling.split(grid, shape))
            todo = [t for t in every if t.data.any()]
            raw = np.zeros(grid.shape, dtype=np.float64)
            with job["lock"]:
                job.update(tiles_total=len(todo), tiles_done=0, tiles_cached=0,
                           tile_shape=list(shape), partial=grid.copy(),   # tiles not yet computed are shown as they were
                           layers=_layers(grid.shape[0], shape, every), done=set())
                job["version"] += 1
            try:
                first_id = _run_tiles(client, job, todo, raw, params, meta["run"])
                break
            except atlas.PayloadTooLarge:
                size_bits = int(np.log2(np.prod(shape)))
                if size_bits <= MIN_BITS:
                    raise
                bits = size_bits - 1
                remember_bits(bits)
                job["note"] = "Tiles of this size were over the Atlas limit; resubmitted at half the size."

        meta.update(seconds=round(time.time() - job["started"], 1),
                    job_id=first_id if len(todo) == 1 else None,
                    cached=job["tiles_cached"] == len(todo),
                    tiles={"mode": tile_mode, "shape": list(shape), "jobs": len(todo),
                           "cached": job["tiles_cached"]})
        with S.lock:
            if S.grid_id == grid_id:
                job["meta"] = apply_processed(raw, meta)
            else:
                job["stale"] = True       # the voxel grid changed while waiting: the result is cached but not applied
        job["status"] = "done"
    except Exception as e:
        if not isinstance(e, (atlas.AtlasError, ValueError)):
            traceback.print_exc()
        job["error"] = str(e) if isinstance(e, (atlas.AtlasError, ValueError)) else f"{type(e).__name__}: {e}"
        job["status"] = "failed"
    finally:
        job["finished"] = time.time()
        job["partial"] = None


def _run_tiles(client, job, todo, raw, params, run):
    # tiles with identical content (common in symmetric models) form one group and are submitted once
    groups = {}
    for tile in todo:
        groups.setdefault(_tile_stem(tile, params, run), []).append(tile)
    groups = list(groups.values())

    def one(group):
        if tiling.is_untouched(group[0], params):
            result, cached, atlas_job_id = group[0].data, True, None     # the engine would not change it, so it is not submitted
        else:
            result, cached, atlas_job_id = _atlas_tile(client, job, group[0], params, run)
        with job["lock"]:
            for tile in group:
                tiling.place(raw, tile, result)
                job["partial"][tile.slices] = np.clip(raw[tile.slices], 0.0, 1.0)
                job["done"].add(tile.index)
            job["tiles_done"] += len(group)
            job["tiles_cached"] += len(group) if cached else len(group) - 1
            job["version"] += 1
        return atlas_job_id

    first_id = one(groups[0])   # the first tile runs alone: if it is over the size limit, only one job is wasted
    if len(groups) > 1:
        with ThreadPoolExecutor(max_workers=ATLAS_PARALLEL) as pool:
            futures = [pool.submit(one, group) for group in groups[1:]]
            try:
                for future in as_completed(futures):
                    future.result()
            except Exception:
                job["cancel"] = True          # stop the tiles still waiting; submitted job ids are kept and waited for next time
                for future in futures:
                    future.cancel()
                raise
    return first_id


def _atlas_tile(client, job, tile, params, run):
    """One tile: read the cache, or submit → poll → fetch the result. Returns (result, whether it came from the cache, Atlas job id).

    The job id is written to disk first; if interrupted, the next run with the same settings keeps waiting instead of submitting again.
    """
    stem = _tile_stem(tile, params, run)
    record_file = stem.with_suffix(".json")
    cached, record = _load_cached(stem)
    if cached is not None:
        return cached, True, record.get("job_id")

    resumed = bool(record.get("job_id"))
    if not resumed:
        if job["cancel"]:
            raise atlas.AtlasError("Stopped.")
        accepted = client.submit(atlas.build_params(tile.data, **params))
        record = {"engine": atlas.ENGINE, "job_id": accepted["job_id"],
                  "submitted_at": accepted.get("submitted_at"), "params": params, "run": run,
                  "shape": list(tile.data.shape), "tile": list(tile.index)}
        record_file.write_text(json.dumps(record, indent=1), encoding="utf-8")
        S.live[record["job_id"]] = {"status": str(accepted.get("status") or "queued").lower()}
    job_id = record["job_id"]

    started = time.time()
    while True:
        if job["cancel"]:
            raise atlas.AtlasError("Another tile failed; stopped waiting.")
        try:
            status = client.status(job_id)
        except atlas.AtlasError as e:
            if resumed and e.status == 404:   # a job id saved earlier can no longer be found: move the record aside and resubmit next time
                record_file.replace(stem.with_suffix(".failed.json"))
                raise atlas.AtlasError(f"A saved job can no longer be found; run again to resubmit ({e}).") from e
            raise
        resumed = False
        state = str(status.get("status", "")).lower()
        job["atlas_status"] = state
        S.live[job_id] = {"status": state, "progress": status.get("progress")}
        if state in atlas.DONE:
            break
        if state in atlas.FAILED:
            record_file.replace(stem.with_suffix(".failed.json"))   # kept as a record, but resubmitted next time
            err = status.get("error")
            detail = err.get("message") if isinstance(err, dict) else err
            if atlas.is_payload_error(detail):
                raise atlas.PayloadTooLarge(
                    f"The data is over Atlas's ~2 MB per-job limit even at the smallest tiles ({detail}).")
            raise atlas.AtlasError(f"Atlas job {state}: {detail or 'no reason given'}")
        if time.time() - started > ATLAS_TIMEOUT:
            raise atlas.AtlasError(
                f"Still {state} after {ATLAS_TIMEOUT // 60} minutes. The job id is saved; run again with the same settings to keep waiting.")
        time.sleep(ATLAS_POLL)

    result = atlas.extract_grid(client.result(job_id), tile.data.shape)
    np.save(stem.with_suffix(".npy"), result)
    record.update(finished=True, seconds=round(time.time() - started, 1))
    record_file.write_text(json.dumps(record, indent=1), encoding="utf-8")
    return result, False, job_id


def _layers(n, shape, tiles):
    """When the grid is not cut horizontally and is only divided into layers vertically: layers per tile, number of tiles, and which tiles are empty. None for any other tiling."""
    if shape[0] != n or shape[1] != n or shape[2] == n:
        return None
    return {"thickness": shape[2], "count": n // shape[2],
            "empty": {t.index[2] for t in tiles if not t.data.any()}}


def _frontier(job):
    """When computing layer by layer upwards, how many layers from the bottom are done without a gap (the scan plane in the interface stops here)."""
    layers = job["layers"]
    if not layers:
        return None
    done = {index[2] for index in job["done"]}
    k = 0
    while k < layers["count"] and (k in layers["empty"] or k in done):
        k += 1
    return k * layers["thickness"]


def running_job():
    return next((job for job in S.jobs.values() if job["status"] == "running"), None)


def _job_view(job):
    return {"job_id": job["id"], "kind": job["kind"], "pool": job["pool"],
            "status": job["status"], "atlas_status": job["atlas_status"],
            "run": job["run"], "params": job["params"], "tiling": job["tiling"],
            "elapsed": round((job["finished"] or time.time()) - job["started"], 1),
            "error": job["error"], "meta": job["meta"], "stale": job["stale"], "note": job["note"],
            "tiles_total": job["tiles_total"], "tiles_done": job["tiles_done"],
            "tiles_cached": job["tiles_cached"], "tile_shape": job["tile_shape"],
            "version": job["version"], "frontier": _frontier(job)}


@app.get("/api/process/<job_id>/preview")
def job_preview(job_id):
    """What it looks like half-way: finished tiles show their result, unfinished ones show as they were."""
    job = S.jobs.get(job_id)
    if job is None:
        abort(404)
    with job["lock"]:
        partial = job["partial"]
        if partial is None:
            abort(404)
        return binary(*compact(partial, {"n": int(partial.shape[0]), "version": job["version"],
                                         "frontier": _frontier(job)}))


@app.get("/api/process/<job_id>")
def job_status(job_id):
    job = S.jobs.get(job_id)
    if job is None:
        abort(404)
    return jsonify(_job_view(job))


# ── The account's Atlas jobs ──────────────────────────────────────────────

JOB_ID = re.compile(r"[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}")


def local_records():
    """Jobs this app submitted: Atlas job id → record in grids/. Unchanged files are not re-read, so polling does not read hundreds of files each time."""
    fresh = {}
    try:
        entries = [e for e in os.scandir(GRIDS) if e.name.startswith("atlas_") and e.name.endswith(".json")]
    except OSError:
        entries = []
    for entry in entries:
        stamp = entry.stat().st_mtime_ns
        hit = S.records_cache.get(entry.name)
        if hit is None or hit[0] != stamp:
            try:
                record = json.loads(Path(entry.path).read_text(encoding="utf-8"))
            except (OSError, ValueError):
                record = {}
            hit = (stamp, record if isinstance(record, dict) else {})
        fresh[entry.name] = hit
    S.records_cache = fresh
    return {record["job_id"]: record for _, record in fresh.values() if record.get("job_id")}


def account_id(client, key):
    """The id of the account this key belongs to, to tell our own jobs from others in the organisation. When it cannot be found, no distinction is made."""
    tag = hashlib.sha256(f"{key} {ATLAS_BASE}".encode()).hexdigest()
    if S.account is None or S.account[0] != tag:
        try:
            S.account = (tag, client.me().get("id"))
        except atlas.AtlasError:
            return None
    return S.account[1]


def job_row(item, records, me):
    job_id = str(item.get("job_id") or "")
    status, progress = str(item.get("status") or "").lower(), None
    live = S.live.get(job_id)
    if live and status not in atlas.DONE | atlas.FAILED:
        # the state in the list is the last one the server recorded and lags a little; jobs we are polling ourselves use the polled state
        status, progress = live["status"], live.get("progress")
    record = records.get(job_id)
    return {
        "job_id": job_id, "engine": item.get("engine_id"), "status": status,
        "created_at": item.get("created_at"), "updated_at": item.get("updated_at"),
        "mine": None if me is None else item.get("owner") == me,
        "progress": progress.get("detail") if isinstance(progress, dict) else None,
        "local": None if record is None else {
            k: record.get(k) for k in ("run", "tile", "shape", "params", "seconds")},
    }


def atlas_client():
    key, _ = load_key()
    if not key:
        raise ValueError("No Atlas API key set.")
    return atlas.Atlas(key, ATLAS_BASE), key


@app.get("/api/atlas/jobs")
def atlas_jobs():
    """The account's Atlas jobs, newest first. Those this app submitted carry the experiment name and tile position."""
    client, key = atlas_client()
    limit = int(clamp(request.args.get("limit"), 1, 200, 50))
    page = client.jobs(limit=limit, cursor=request.args.get("cursor") or None)
    records, me = local_records(), account_id(client, key)
    return jsonify(jobs=[job_row(item, records, me) for item in page.get("jobs") or []],
                   next_cursor=page.get("next_cursor") or None)


@app.get("/api/atlas/jobs/<job_id>")
def atlas_job_detail(job_id):
    """A job's present state and reason for failure. The result is not forwarded: a finished job carries the whole array."""
    if not JOB_ID.fullmatch(job_id):
        abort(404)
    status = atlas_client()[0].status(job_id)
    error, progress = status.get("error"), status.get("progress")
    return jsonify(
        job_id=job_id, status=str(status.get("status") or "").lower(),
        error=(error.get("message") if isinstance(error, dict) else error) or None,
        progress=progress.get("detail") if isinstance(progress, dict) else None,
        warnings=[str(w) for w in status.get("warnings") or []])


# ── Steps 4 and 5: back to a model, print check, export ──────────────────────

def snapshot():
    """The present model, grid and processed result. These arrays are only ever replaced whole, never changed in place, so a reference can be used outside the lock."""
    with S.lock:
        if S.processed is None:
            raise ValueError("Run the quantum step first.")
        return SimpleNamespace(
            mesh=S.mesh, grid=S.grid, processed=S.processed, scale=S.scale, transform=S.transform,
            grid_params=S.grid_params, meta=S.proc_meta, name=S.name, up=S.up,
            model_id=S.model_id, grid_id=S.grid_id, proc_id=S.proc_id)


def base_levelset(now, refine):
    """The original model's level set (VDB from Polygons). Computed once per model, grid and refine factor."""
    key = (now.model_id, now.grid_id, refine)
    hit = S.levelset_cache
    if hit is None or hit[0] != key:
        hit = (key, levelset.from_mesh(now.mesh, now.transform, now.grid.shape[0], refine,
                                       fill=now.grid_params["fill"]))
        S.levelset_cache = hit
    return hit[1]


def build_mesh(b, now, check):
    """Returns (model in grid coordinates, model in millimetres, report). now is snapshot(); check asks between stages whether to go on.

    By default the quantum result is thresholded directly. With refine, voxel smoothing, thicken or shrink, closing, or Push Surface,
    the level-set path is taken instead: model (or the isosurface of the quantum result) → signed distance field → operations on voxels → surface.
    """
    n = now.grid.shape[0]
    level = clamp(b.get("level"), 0.01, 0.99, 0.5)
    keep = "all" if b.get("keep") == "all" else "largest"
    smooth = int(clamp(b.get("smooth"), 0, 50, 0))
    height = clamp(b.get("height"), 5.0, 1000.0, 90.0)
    method = "advect" if b.get("method") == "advect" else "threshold"
    refine = int(clamp(b.get("refine"), 1, 8, 1))
    if refine not in (1, 2, 4, 8) or n * refine > MAX_FINE:
        raise ValueError(f"The refined grid cannot exceed {MAX_FINE}³.")
    amount = clamp(b.get("amount"), 0.0, 16.0, 0.0)
    field = b.get("field") if b.get("field") in levelset.FIELDS else "threshold"
    vfilter = b.get("vfilter") if b.get("vfilter") in levelset.FILTERS else "none"
    vwidth = clamp(b.get("vwidth"), 0.0, 6.0, 1.0)
    grow = clamp(b.get("grow"), -8.0, 8.0, 0.0)
    close = clamp(b.get("close"), 0.0, 8.0, 0.0)

    voxel_ops = vfilter != "none" or grow != 0 or close > 0
    skipped = []
    if method == "threshold" and refine == 1 and not voxel_ops:
        mesh, total = pipeline.grid_to_mesh(now.processed, level=level, keep=keep, smooth=smooth)
    else:
        if method == "advect":
            # advection is the slowest; it is not recomputed when only the later voxel operations change
            key = (now.model_id, now.grid_id, now.proc_id, refine, amount, field,
                   level if field == "threshold" else None)
            hit = S.advect_cache
            if hit is None or hit[0] != key:
                hit = (key, levelset.advect(base_levelset(now, refine), now.processed, now.grid,
                                            amount, field, level))
                S.advect_cache = hit
            shape = hit[1]
        else:
            shape = levelset.from_density(now.processed, level, refine)
        check()
        shape = levelset.fit(shape, abs(grow) + close + vwidth + 4)
        # voxel operations can erase walls that are too thin: whichever step makes the surface vanish is skipped, and the report says so
        for name, op in (("smooth", lambda x: levelset.smooth(x, vfilter, vwidth)),
                         ("close", lambda x: levelset.close(x, close)),
                         ("grow", lambda x: levelset.offset(x, grow))):
            out = op(shape)
            if out.sdf.min() < 0 < out.sdf.max():
                shape = out
            else:
                skipped.append(name)
        check()
        mesh, total = pipeline.finish_mesh(levelset.to_mesh(shape), keep=keep, smooth=smooth)

    check()
    printed, report = pipeline.prepare_for_print(mesh, now.scale, height)
    report.update(total_parts=total, level=level, keep=keep, smooth=smooth, height=height,
                  method=method, refine=refine, amount=amount, field=field, vfilter=vfilter,
                  vwidth=vwidth, grow=grow, close=close, proc_id=now.proc_id, skipped=skipped,
                  fine_voxel_mm=round(report["voxel_mm"] / refine, 3))
    return mesh, printed, report


@app.post("/api/mesh")
def mesh_preview():
    b = body()
    snapshot()                                   # say at once when there is no processed result yet, without queueing
    with heavy(MESH) as check:
        mesh, _, report = build_mesh(b, snapshot(), check)
    return binary(mesh_bytes(mesh), report)


EXPORT_FORMATS = ("stl", "obj", "ply", "glb")


@app.post("/api/export")
def export():
    b = body()
    snapshot()
    with heavy(MESH) as check:
        now = snapshot()
        shaped, printed, report = build_mesh(b, now, check)
        meta = now.meta
        n = now.grid.shape[0]
        name = f"{meta['run']}_{meta['mode']}_n{n}_L{int(round(report['level'] * 100)):03d}"
        if report["method"] == "advect":
            name += f"_adv{report['amount']:g}"
        if report["refine"] > 1:
            name += f"_x{report['refine']}"
        OUTPUT.mkdir(exist_ok=True)
        # formats: any of stl, obj, ply, glb (stl alone by default). material: carry the colour where the format holds it.
        formats = [f for f in dict.fromkeys(b.get("formats") or ["stl"]) if f in EXPORT_FORMATS] or ["stl"]
        with_material = b.get("material", True) is not False
        # Material (Beta): vertex colours taken from the colour grid processed along with the form
        colours = material_colours("processed", check) if with_material else None
        tinted = None
        if colours is not None and len(shaped.vertices) == len(printed.vertices):
            tinted = printed.copy()
            rgb = material.at_points(colours, shaped.vertices)
            tinted.visual.vertex_colors = np.concatenate([rgb, np.full((len(rgb), 1), 255, np.uint8)], axis=1)
        files = []
        for f in formats:
            (tinted if tinted is not None and f != "stl" else printed).export(OUTPUT / f"{name}.{f}")
            files.append(f"{name}.{f}")
        # a .json of the same name records every setting used, for reproducing the piece and describing the process when submitting it
        if b.get("sidecar", True) is not False:
            sidecar = {"model": now.name, "up": now.up, "grid": {"n": n, **now.grid_params},
                       "process": {k: meta.get(k) for k in
                                   ("mode", "run", "params", "tiles", "job_id", "min", "max", "nations", "subdiv", "qrng")
                                   if meta.get(k) is not None or k in ("tiles", "job_id")},
                       "mesh": report, "exported_at": time.strftime("%Y-%m-%d %H:%M:%S")}
            (OUTPUT / f"{name}.json").write_text(
                json.dumps(sidecar, indent=1, ensure_ascii=False), encoding="utf-8")
            files.append(f"{name}.json")
        painted = None
        # with the default request (stl alone), a coloured .glb is saved beside it as before
        if tinted is not None and "formats" not in b:
            tinted.export(OUTPUT / f"{name}.glb")
            painted = f"{name}.glb"
            files.append(painted)
        elif tinted is not None:
            painted = next((x for x in files if x.rsplit(".", 1)[1] in ("glb", "ply", "obj")), None)
        return jsonify(file=files[0], files=files, folder="output", report=report, painted=painted)


@app.get("/api/download/<path:name>")
def download(name):
    return send_from_directory(OUTPUT, name, as_attachment=True)


# ── Pages ───────────────────────────────────────────────────────────────

@app.get("/api/state")
def state():
    with S.lock:
        busy = running_job()
        return jsonify(model=model_info(), grid=grid_info(), processed=S.proc_meta, key=key_status(),
                       job=_job_view(busy) if busy else None)


@app.get("/")
def index():
    # the Quantum Designer interface (web/, built into static/studio/); without a build, the original interface
    if (STATIC / "studio" / "index.html").exists():
        return send_from_directory(STATIC / "studio", "index.html")
    return send_from_directory(STATIC, "index.html")


@app.get("/classic")
def classic():
    """The original interface, for comparison."""
    return send_from_directory(STATIC, "index.html")


@app.get("/studio/")
@app.get("/studio/<path:name>")
def studio(name="index.html"):
    if not (STATIC / "studio" / "index.html").exists():
        abort(404, "Build the interface first: cd web && pnpm install && pnpm build")
    path = STATIC / "studio" / name
    return send_from_directory(STATIC / "studio", name if path.is_file() else "index.html")


@app.get("/fonts/<path:name>")
def studio_fonts(name):
    """Fonts of the new interface. Its stylesheet says /fonts/...: the dev server serves them straight from web/public/fonts/,
    after a build the files are in static/studio/fonts/ and are reached through here. The fonts are licensed and not in the repository;
    without them this is a 404 and the interface falls back to the system monospace font. TWK Everett, the long-reading face of the new interface, is the same set of files as the original interface's,
    so what the build lacks is looked for in the original interface's static/fonts/."""
    for folder in (STATIC / "studio" / "fonts", STATIC / "fonts"):
        if (folder / name).is_file():
            return send_from_directory(folder, name)
    abort(404)


def main():
    global HOME, ATLAS_BASE, INPUT, GRIDS, OUTPUT
    p = argparse.ArgumentParser(description="Quantum Designer")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--open", action="store_true", help="open the browser after starting")
    p.add_argument("--home", help="folder that holds the API key (default ~/.quantum-sculpting)")
    p.add_argument("--data", help="folder that holds input/, grids/ and output/ (default: the project folder)")
    p.add_argument("--atlas-base", help="Atlas API address (points at a local fake service in tests)")
    args = p.parse_args()
    if args.home:
        HOME = Path(args.home)
    if args.data:
        INPUT, GRIDS, OUTPUT = (Path(args.data) / d for d in ("input", "grids", "output"))
    if args.atlas_base:
        ATLAS_BASE = args.atlas_base

    for d in (INPUT, GRIDS, OUTPUT):
        d.mkdir(parents=True, exist_ok=True)
    url = f"http://127.0.0.1:{args.port}"
    print(f"Quantum Designer is running at {url}  (Ctrl+C to stop)", flush=True)
    if args.open:
        threading.Timer(1.0, webbrowser.open, args=(url,)).start()
    app.run(host="127.0.0.1", port=args.port, threaded=True, debug=False)


if __name__ == "__main__":
    main()

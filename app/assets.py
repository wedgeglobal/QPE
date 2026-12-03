"""Asset packs: a zip (the kind Quixel / Fab downloads) holding one model and a set of texture maps.

Three things happen here:
1. Unpack the zip, find the model file and the maps, and tell from each file name what the map is (BaseColor, AO, Normal …).
2. Read binary FBX. trimesh does not read FBX and most Fab packs are FBX, so it is read here: geometry and UV only,
      enough for voxelising and sampling colour. Only struct and zlib are used, so it also runs in Pyodide in the browser.
3. Hand the model back with the UV of the three corners of every triangle (face_uv), which Material (Beta) samples colour with.
"""
import re
import struct
import zipfile
import zlib
from pathlib import Path

import numpy as np
import trimesh

MESH_TYPES = (".glb", ".gltf", ".obj", ".fbx", ".ply", ".stl", ".off")     # picked in this order: formats that carry UV come first
IMAGE_TYPES = {".jpg", ".jpeg", ".png", ".webp", ".tga", ".bmp", ".tif", ".tiff"}

# kind of map → words that appear in the file name (lower case, compared word by word)
MAP_WORDS = {
    "base": ("basecolor", "base_color", "albedo", "diffuse", "color", "col", "diff"),
    "ao": ("ao", "ambientocclusion", "occlusion"),
    "normal": ("normal", "nrm", "nor", "normalgl", "normaldx"),
    "bump": ("bump",),
    "displacement": ("displacement", "disp", "height"),
    "roughness": ("roughness", "rough"),
    "gloss": ("gloss", "glossiness"),
    "specular": ("specular", "spec"),
    "cavity": ("cavity",),
    "metalness": ("metalness", "metallic", "metal"),
    "opacity": ("opacity", "alpha", "mask"),
}
MAP_LABELS = {
    "base": "Base Color", "ao": "Ambient Occlusion", "normal": "Normal", "bump": "Bump",
    "displacement": "Displacement", "roughness": "Roughness", "gloss": "Gloss", "specular": "Specular",
    "cavity": "Cavity", "metalness": "Metalness", "opacity": "Opacity",
}
MAX_UNPACKED = 2 * 1024 ** 3          # no more than 2 GB unpacked, against zip bombs
MAX_FILES = 400


def map_kind(filename):
    """Tell the kind of map from the file name: the last recognised word wins (…_2K_BaseColor.jpg → base). None when nothing is recognised."""
    words = [w for w in re.split(r"[^a-z0-9]+", Path(filename).stem.lower()) if w]
    for word in reversed(words):
        for kind, names in MAP_WORDS.items():
            if word in names:
                return kind
    return None


def unpack(zip_path, dest):
    """Unpack an asset pack. Returns (model file, {kind: map file}). Only the last part of each name is used, so no path escapes dest."""
    dest = Path(dest)
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        infos = [i for i in z.infolist() if not i.is_dir() and "__MACOSX" not in i.filename
                 and not Path(i.filename).name.startswith(".")]
        if len(infos) > MAX_FILES or sum(i.file_size for i in infos) > MAX_UNPACKED:
            raise ValueError("This zip is too large.")
        keep = [i for i in infos if Path(i.filename).suffix.lower() in IMAGE_TYPES
                or Path(i.filename).suffix.lower() in MESH_TYPES or Path(i.filename).suffix.lower() == ".bin"]
        for info in keep:
            name = re.sub(r"[^\w.\-]+", "_", Path(info.filename).name)
            with z.open(info) as src, open(dest / name, "wb") as out:
                while chunk := src.read(1 << 20):
                    out.write(chunk)
    return scan(dest)


def scan(folder):
    """The model and maps in a folder. With several models, the largest one in a format that carries UV is picked (LOD0)."""
    files = [f for f in Path(folder).iterdir() if f.is_file()]
    meshes = [f for f in files if f.suffix.lower() in MESH_TYPES]
    if not meshes:
        raise ValueError("No model found in the zip (.fbx, .glb, .gltf, .obj, .ply, .stl).")
    meshes.sort(key=lambda f: (MESH_TYPES.index(f.suffix.lower()), -f.stat().st_size))
    maps = {}
    for f in sorted(files, key=lambda f: -f.stat().st_size):
        if f.suffix.lower() in IMAGE_TYPES:
            kind = map_kind(f.name)
            if kind and kind not in maps:
                maps[kind] = f
    return meshes[0], maps


def load(path):
    """Read one model. Returns (trimesh, face_uv or None). face_uv has shape (faces, 3, 2)."""
    path = Path(path)
    if path.suffix.lower() == ".fbx":
        return load_fbx(path)
    mesh = trimesh.load(path, force="mesh", process=False)
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise ValueError("The file has no triangles.")
    uv = getattr(mesh.visual, "uv", None)
    face_uv = None
    if uv is not None and len(uv) == len(mesh.vertices):
        face_uv = np.asarray(uv, dtype=np.float32)[mesh.faces]
    return trimesh.Trimesh(mesh.vertices, mesh.faces, process=False), face_uv


# ── Binary FBX ───────────────────────────────────────────────────────────

FBX_MAGIC = b"Kaydara FBX Binary  \x00"
_SCALAR = {b"Y": "<h", b"C": "<?", b"I": "<i", b"F": "<f", b"D": "<d", b"L": "<q"}
_ARRAY = {b"f": "<f4", b"d": "<f8", b"l": "<i8", b"i": "<i4", b"b": "|b1"}


class _Node:
    __slots__ = ("name", "props", "children")

    def __init__(self, name, props, children):
        self.name, self.props, self.children = name, props, children

    def all(self, name):
        return [c for c in self.children if c.name == name]

    def first(self, name):
        for c in self.children:
            if c.name == name:
                return c
        return None


def _read_node(data, pos, wide):
    """Read one record. Returns (node or None, position of the next record). An all-zero record ends a group of child nodes."""
    if wide:
        end, count, _plen = struct.unpack_from("<QQQ", data, pos)
        pos += 24
    else:
        end, count, _plen = struct.unpack_from("<III", data, pos)
        pos += 12
    name_len = data[pos]
    pos += 1
    if end == 0:
        return None, pos
    name = data[pos:pos + name_len].decode("ascii", "replace")
    pos += name_len
    props = []
    for _ in range(count):
        kind = data[pos:pos + 1]
        pos += 1
        if kind in _SCALAR:
            fmt = _SCALAR[kind]
            props.append(struct.unpack_from(fmt, data, pos)[0])
            pos += struct.calcsize(fmt)
        elif kind in _ARRAY:
            length, encoding, size = struct.unpack_from("<III", data, pos)
            pos += 12
            raw = data[pos:pos + size]
            pos += size
            if encoding == 1:
                raw = zlib.decompress(raw)
            props.append(np.frombuffer(raw, dtype=_ARRAY[kind], count=length))
        elif kind in (b"S", b"R"):
            length = struct.unpack_from("<I", data, pos)[0]
            pos += 4
            raw = bytes(data[pos:pos + length])
            pos += length
            props.append(raw.decode("utf-8", "replace") if kind == b"S" else raw)
        else:
            raise ValueError("The FBX holds a data type this reader does not know.")
    children = []
    while pos < end:
        child, pos = _read_node(data, pos, wide)
        if child is not None:
            children.append(child)
    return _Node(name, props, children), end


def parse_fbx(data):
    """Binary FBX → the root of a tree of nodes."""
    if data[:len(FBX_MAGIC)] != FBX_MAGIC:
        raise ValueError("Only binary FBX is supported. Convert a text FBX to .glb or .obj first.")
    version = struct.unpack_from("<I", data, 23)[0]
    wide = version >= 7500
    pos, top = 27, []
    null = 25 if wide else 13
    while pos + null <= len(data):
        node, pos = _read_node(data, pos, wide)
        if node is None:
            break
        top.append(node)
    return _Node("", [version], top)


def _triangulate(poly_index):
    """PolygonVertexIndex → (vertex indices of the triangles, position of each corner in the original array). Polygons are split as fans."""
    idx = np.asarray(poly_index, dtype=np.int64)
    ends = idx < 0
    verts = np.where(ends, ~idx, idx)
    stops = np.flatnonzero(ends)
    starts = np.concatenate([[0], stops[:-1] + 1])
    sizes = stops - starts + 1
    if np.all(sizes == 3):
        corners = np.arange(len(starts) * 3).reshape(-1, 3) if starts[0] == 0 and len(idx) == 3 * len(starts) \
            else starts[:, None] + np.arange(3)
        return verts[corners], corners
    corners = []
    for s, k in zip(starts, sizes):
        for j in range(1, k - 1):
            corners.append((s, s + j, s + j + 1))
    corners = np.asarray(corners, dtype=np.int64).reshape(-1, 3)
    return verts[corners], corners


def _layer(geom, layer, values, index, stride, corners, faces, poly_of_corner):
    """Read one LayerElement (UV and the like), expanded per corner of every triangle to (faces, 3, stride)."""
    node = geom.first(layer)
    if node is None or node.first(values) is None:
        return None
    data = np.asarray(node.first(values).props[0], dtype=np.float64).reshape(-1, stride)
    mapping = (node.first("MappingInformationType").props[0] if node.first("MappingInformationType") else "")
    ref = (node.first("ReferenceInformationType").props[0] if node.first("ReferenceInformationType") else "Direct")
    lookup = np.asarray(node.first(index).props[0], dtype=np.int64) if "Index" in ref and node.first(index) else None
    if mapping == "ByPolygonVertex":
        at = corners
    elif mapping in ("ByVertice", "ByVertex", "ByControlPoint"):
        at = faces
    elif mapping == "ByPolygon":
        at = poly_of_corner[corners]
    else:
        return None
    if lookup is not None:
        at = lookup[np.clip(at, 0, len(lookup) - 1)]
    return data[np.clip(at, 0, len(data) - 1)].astype(np.float32)


def load_fbx(path):
    """Read every Geometry in an FBX and merge them into one mesh. Returns (trimesh, face_uv or None).

    Bones, animation and materials are not read, and the translation and rotation on Model nodes are not applied: static scans in asset packs do not need them.
    """
    root = parse_fbx(Path(path).read_bytes())
    objects = root.first("Objects")
    geoms = [g for g in (objects.all("Geometry") if objects else []) if g.first("Vertices") and g.first("PolygonVertexIndex")]
    if not geoms:
        raise ValueError("The FBX has no mesh.")
    all_v, all_f, all_uv, offset, has_uv = [], [], [], 0, True
    for g in geoms:
        v = np.asarray(g.first("Vertices").props[0], dtype=np.float64).reshape(-1, 3)
        poly = np.asarray(g.first("PolygonVertexIndex").props[0], dtype=np.int64)
        faces, corners = _triangulate(poly)
        poly_of_corner = np.concatenate([[0], np.cumsum(poly < 0)[:-1]])
        uv = _layer(g, "LayerElementUV", "UV", "UVIndex", 2, corners, faces, poly_of_corner)
        has_uv = has_uv and uv is not None
        all_v.append(v)
        all_f.append(faces + offset)
        all_uv.append(uv)
        offset += len(v)
    mesh = trimesh.Trimesh(np.concatenate(all_v), np.concatenate(all_f), process=False)
    face_uv = np.concatenate(all_uv) if has_uv else None
    return mesh, face_uv


def fbx_up_axis(path):
    """The up axis written in the FBX GlobalSettings: '+y', '+z' …; None when it cannot be read."""
    try:
        root = parse_fbx(Path(path).read_bytes())
        props = root.first("GlobalSettings").first("Properties70")
        found = {p.props[0]: p.props[4] for p in props.all("P") if p.props and p.props[0] in ("UpAxis", "UpAxisSign")}
        return ("+" if found.get("UpAxisSign", 1) >= 0 else "-") + "xyz"[int(found["UpAxis"])]
    except Exception:
        return None


def fbx_unit_mm(path):
    """Millimetres per unit of an FBX: its GlobalSettings give UnitScaleFactor in centimetres (1 when it is not written)."""
    try:
        root = parse_fbx(Path(path).read_bytes())
        props = root.first("GlobalSettings").first("Properties70")
        found = [p.props[4] for p in props.all("P") if p.props and p.props[0] == "UnitScaleFactor"]
        factor = float(found[0]) if found else 1.0
        return 10.0 * factor if factor > 0 else 10.0
    except Exception:
        return 10.0


def in_mm(mesh, factor):
    """The model with its coordinates in millimetres, which is what the rest of the app reads them as."""
    if factor != 1.0:
        mesh.apply_scale(factor)
    return mesh


# ── USD / USDZ ───────────────────────────────────────────────────────────

def _fan(counts, indices):
    """Polygons (corners per face + vertex index of each corner) → (triangles, position of each corner in the original array)."""
    counts = np.asarray(counts, dtype=np.int64)
    starts = np.concatenate([[0], np.cumsum(counts)[:-1]])
    corners = []
    for k in np.unique(counts):
        if k < 3:
            continue
        s = starts[counts == k]
        for j in range(1, k - 1):
            corners.append(np.stack([s, s + j, s + j + 1], axis=1))
    corners = np.concatenate(corners) if corners else np.zeros((0, 3), dtype=np.int64)
    return np.asarray(indices, dtype=np.int64)[corners], corners


def load_usd(path):
    """Read every Mesh in a .usdz / .usd / .usdc / .usda. Needs usd-core (pip install usd-core)."""
    try:
        from pxr import Usd, UsdGeom
    except ImportError as e:
        raise ValueError("Reading USDZ needs usd-core: run pip install usd-core in the project's .venv. "
                         "Or download FBX, GLB or glTF from Fab instead.") from e
    stage = Usd.Stage.Open(str(path))
    if stage is None:
        raise ValueError("Cannot open this USD file.")
    all_v, all_f, all_uv, offset, has_uv = [], [], [], 0, True
    for prim in stage.Traverse():
        if not prim.IsA(UsdGeom.Mesh):
            continue
        geo = UsdGeom.Mesh(prim)
        points = geo.GetPointsAttr().Get()
        counts, indices = geo.GetFaceVertexCountsAttr().Get(), geo.GetFaceVertexIndicesAttr().Get()
        if not points or not counts or not indices:
            continue
        v = np.asarray(points, dtype=np.float64)
        world = np.asarray(UsdGeom.Xformable(prim).ComputeLocalToWorldTransform(Usd.TimeCode.Default()))
        v = v @ world[:3, :3] + world[3, :3]                 # USD matrices are written for row vectors
        faces, corners = _fan(counts, indices)
        uv = None
        st = UsdGeom.PrimvarsAPI(prim).GetPrimvar("st")
        if st and st.HasValue():
            data = np.asarray(st.Get(), dtype=np.float32).reshape(-1, 2)
            lookup = np.asarray(st.GetIndices(), dtype=np.int64) if st.IsIndexed() else None
            at = corners if st.GetInterpolation() == UsdGeom.Tokens.faceVarying else faces
            if lookup is not None and len(lookup):
                at = lookup[np.clip(at, 0, len(lookup) - 1)]
            uv = data[np.clip(at, 0, len(data) - 1)]
        has_uv = has_uv and uv is not None
        all_v.append(v)
        all_f.append(faces + offset)
        all_uv.append(uv)
        offset += len(v)
    if not all_v:
        raise ValueError("The USD file has no mesh.")
    mesh = trimesh.Trimesh(np.concatenate(all_v), np.concatenate(all_f), process=False)
    up = "+z" if UsdGeom.GetStageUpAxis(stage) == UsdGeom.Tokens.z else "+y"
    return mesh, (np.concatenate(all_uv) if has_uv else None), up


# ── One entry point ───────────────────────────────────────────────────────

def _embedded_base(mesh, folder):
    """The base colour map embedded in a GLB: saved as a file and used like a map from an asset pack."""
    mat = getattr(getattr(mesh, "visual", None), "material", None)
    image = getattr(mat, "baseColorTexture", None) or getattr(mat, "image", None)
    if image is None:
        return {}
    folder.mkdir(parents=True, exist_ok=True)
    out = folder / "embedded_BaseColor.png"
    image.convert("RGB").save(out)
    return {"base": out}


def _unzip_images(zip_path, dest):
    dest.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(zip_path) as z:
        for info in z.infolist():
            if not info.is_dir() and Path(info.filename).suffix.lower() in IMAGE_TYPES and info.file_size < MAX_UNPACKED:
                (dest / re.sub(r"[^\w.\-]+", "_", Path(info.filename).name)).write_bytes(z.read(info))
    return {kind: f for f in sorted(dest.iterdir(), key=lambda f: -f.stat().st_size)
            if f.suffix.lower() in IMAGE_TYPES and (kind := map_kind(f.name))}


def open_any(path, cache):
    """Open any supported file. Returns (model, face_uv or None, {kind: map file}, the up axis the file itself states or None).

    cache is the folder for unpacked files (one subfolder per asset pack).
    """
    path, ext = Path(path), Path(path).suffix.lower()
    folder = Path(cache) / path.stem
    if ext == ".zip":
        marker = folder / ".unpacked"
        if not marker.exists() or marker.stat().st_mtime < path.stat().st_mtime:
            unpack(path, folder)
            marker.write_text("ok")
        inner, maps = scan(folder)
        mesh, face_uv, more, up = open_any(inner, folder)
        return mesh, face_uv, {**more, **maps}, up
    if ext == ".fbx":
        mesh, face_uv = load_fbx(path)
        return in_mm(mesh, fbx_unit_mm(path)), face_uv, {}, fbx_up_axis(path)
    if ext in (".usdz", ".usd", ".usdc", ".usda"):
        mesh, face_uv, up = load_usd(path)
        maps = _unzip_images(path, folder) if ext == ".usdz" else {}
        return mesh, face_uv, maps, up
    if ext in (".glb", ".gltf"):
        try:
            loaded = trimesh.load(path, force="mesh", process=False)
        except Exception as e:
            if ext == ".gltf":
                raise ValueError("This .gltf also needs the .bin and maps beside it. Zip the whole folder and open the zip.") from e
            raise
        if not isinstance(loaded, trimesh.Trimesh) or len(loaded.faces) == 0:
            raise ValueError("The file has no triangles.")
        uv = getattr(loaded.visual, "uv", None)
        face_uv = np.asarray(uv, dtype=np.float32)[loaded.faces] if uv is not None and len(uv) == len(loaded.vertices) else None
        maps = _embedded_base(loaded, folder) if face_uv is not None else {}
        # glTF is in metres by its specification
        return in_mm(trimesh.Trimesh(loaded.vertices, loaded.faces, process=False), 1000.0), face_uv, maps, "+y"
    mesh, face_uv = load(path)
    return mesh, face_uv, {}, None

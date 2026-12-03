"""Material (Beta): the colour of the texture maps is processed along with the form.

The colour goes into the voxel grid too:
1. bake: scatter points over the model's surface; each point looks up its colour in the base colour map by UV (times AO) and drops into its cell,
      which gives a colour field and a weight field (how many points fell in each cell).
2. carry: when the form is blurred, the same blur is applied to colour × weight and to weight, and the two are divided. Colour then spreads
      the way the form spreads instead of being diluted by black empty cells. Evolve and subdivide do not blur; the colour is only carried onto the new surface.
3. fill: a cell with no colour takes the nearest coloured cell, so a newly grown surface has a colour to take.

Normal, bump and roughness maps are recognised but not used yet.
Colour is computed in linear space and converted back to 8-bit sRGB for the interface.
"""
import numpy as np
from scipy import ndimage

import emulator

USED = ("base", "ao")            # the maps actually used so far
TEXTURE_SIDE = 1024              # maps are shrunk to this before sampling: cells are far coarser than pixels, so more is no use
SAMPLES_PER_CELL = 24            # average number of points scattered per surface cell


def open_image(path, side=TEXTURE_SIDE):
    """Read a map, shrink it, and return float32 in 0..1 with shape (height, width, 3)."""
    from PIL import Image          # imported here: Pillow is not needed when there are no maps
    Image.MAX_IMAGE_PIXELS = None
    with Image.open(path) as im:
        im = im.convert("RGB")
        if max(im.size) > side:
            im.thumbnail((side, side))
        return np.asarray(im, dtype=np.float32) / 255.0


def to_linear(srgb):
    srgb = np.clip(srgb, 0.0, 1.0)
    return np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4)


def to_srgb(linear):
    linear = np.clip(linear, 0.0, 1.0)
    return np.where(linear <= 0.0031308, linear * 12.92, 1.055 * linear ** (1 / 2.4) - 0.055)


def texel(image, uv):
    """Colour by UV (nearest pixel). The UV origin is bottom-left; anything outside 0..1 tiles."""
    h, w = image.shape[:2]
    u = np.mod(uv[:, 0], 1.0)
    v = np.mod(uv[:, 1], 1.0)
    col = np.minimum((u * w).astype(np.int64), w - 1)
    row = np.minimum(((1.0 - v) * h).astype(np.int64), h - 1)
    return image[row, col]


def surface_points(mesh, face_uv, count, seed=0):
    """Scatter points evenly by area over the surface. Returns (points, the UV of each point)."""
    rng = np.random.default_rng(seed)
    tri = np.asarray(mesh.vertices, dtype=np.float64)[np.asarray(mesh.faces)]
    area = 0.5 * np.linalg.norm(np.cross(tri[:, 1] - tri[:, 0], tri[:, 2] - tri[:, 0]), axis=1)
    total = area.sum()
    if total <= 0:
        raise ValueError("The model has no surface area.")
    face = rng.choice(len(tri), size=int(count), p=area / total)
    a, b = rng.random(int(count)), rng.random(int(count))
    flip = a + b > 1
    a[flip], b[flip] = 1 - a[flip], 1 - b[flip]
    w = np.stack([1 - a - b, a, b], axis=1)
    points = np.einsum("nk,nkd->nd", w, tri[face])
    uv = np.einsum("nk,nkd->nd", w, np.asarray(face_uv, dtype=np.float64)[face])
    return points, uv


def bake(mesh, face_uv, maps, transform, n, seed=0):
    """Bake the maps into the grid. Returns (premult, weight): premult is (n,n,n,3) linear colour × weight,
    weight is (n,n,n). mesh is the model after it has been turned upright; transform moves it into grid coordinates."""
    base = to_linear(open_image(maps["base"]))
    ao = open_image(maps["ao"])[..., :1] if maps.get("ao") else None
    scale = float(np.linalg.norm(np.asarray(transform)[:3, 0]))
    cells = max(1.0, float(mesh.area) * scale * scale)          # roughly how many cells the surface covers
    count = int(np.clip(cells * SAMPLES_PER_CELL, 20_000, 3_000_000))
    points, uv = surface_points(mesh, face_uv, count, seed)
    colour = texel(base, uv)
    if ao is not None:
        colour = colour * texel(ao, uv)
    t = np.asarray(transform, dtype=np.float64)
    at = np.clip(np.rint(points @ t[:3, :3].T + t[:3, 3]).astype(np.int64), 0, n - 1)
    flat = (at[:, 0] * n + at[:, 1]) * n + at[:, 2]
    weight = np.bincount(flat, minlength=n ** 3).astype(np.float32)
    premult = np.stack([np.bincount(flat, weights=colour[:, c], minlength=n ** 3) for c in range(3)], axis=-1)
    weight /= max(1.0, float(weight.max()))                      # 0..1, the same order of magnitude as the form's values
    premult = (premult / max(1.0, float(np.bincount(flat).max()))).astype(np.float32)
    return premult.reshape(n, n, n, 3), weight.reshape(n, n, n)


def carry(premult, weight, mode, params, shape=None, check=None):
    """Process the colour the way the form was processed. Atlas mode uses the local emulation, so colour costs no extra credits."""
    if mode == "gaussian":
        op = lambda g: emulator.mock_blur(g, **params)
    elif mode in ("emulator", "atlas"):
        local = {**params, "shots": None}                        # no shot sampling for colour, to keep it free of noise
        op = lambda g: emulator.quantum_blur_tiled(g, shape or g.shape, check=check, **local) if g.any() else g
    else:
        return premult, weight                                   # evolve, subdivide: the colour stays put and the new surface samples it
    out = np.stack([op(premult[..., c]) for c in range(3)], axis=-1)
    return out.astype(np.float32), np.asarray(op(weight), dtype=np.float32)


def fill(premult, weight, floor=1e-4):
    """Divide to get the colour; cells with too little weight take the nearest coloured cell. Returns (n,n,n,3) sRGB uint8."""
    solid = weight > max(floor, float(weight.max()) * 0.03)
    if not solid.any():
        return np.full(premult.shape, 128, dtype=np.uint8)
    colour = np.zeros_like(premult)
    colour[solid] = premult[solid] / weight[solid][:, None]
    near = ndimage.distance_transform_edt(~solid, return_distances=False, return_indices=True)
    colour = colour[tuple(near)]
    return np.rint(to_srgb(colour) * 255).astype(np.uint8)


def at_points(colours, points):
    """Points in grid coordinates → colour (nearest cell). Used when exporting a model with vertex colours."""
    n = colours.shape[0]
    at = np.clip(np.rint(np.asarray(points)).astype(np.int64), 0, n - 1)
    return colours[at[:, 0], at[:, 1], at[:, 2]]

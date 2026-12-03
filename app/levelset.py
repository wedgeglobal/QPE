"""VDB-style level-set tools: mesh → signed distance field → smooth / dilate, erode / advect → mesh.

Houdini's VDB workflow is VDB from Polygons → operate on voxels → Convert VDB. It is efficient mainly for two reasons:
values are stored and computed only near the surface (sparse), and what is stored is the signed distance to the surface (SDF) rather than 0/1.
In a distance field the surface is located to below a voxel, and smoothing, offsetting and advection all become simple operations on a scalar field.

OpenVDB itself is not used here; the same operations are done with numpy/scipy, and only inside the active bounding box:
outside the box everything is background, which takes no memory and no computation.

Convention: sdf < 0 is inside the object, in voxels of the fine grid. Fine grid = quantum grid × refine:
the quantum computation can be done on a very coarse grid (one job) while the geometric detail stays in the fine level set.
"""
from dataclasses import dataclass, replace

import numpy as np
import trimesh
from scipy import ndimage
from scipy.spatial import cKDTree
from skimage import measure

import pipeline

SAMPLES_PER_VOXEL = 12        # surface sample points per square voxel: dense enough for the distances in the narrow band to be accurate
BAND = 3                      # voxels on each side of the surface that use exact distance; further out an approximation is used
REACH = 4                     # when moving the surface step by step, compute only this many cells on each side; further out only the sign is kept
FIELDS = ("difference", "threshold", "gradient")
FILTERS = ("none", "gaussian", "mean", "median", "curvature")


def keep_going():
    pass


# Called once per step of a loop. The service replaces it with a function that raises once nobody wants the result, so work can stop half-way
checkpoint = keep_going


@dataclass
class LevelSet:
    sdf: np.ndarray       # signed distance inside the active bounding box
    origin: tuple         # where the box starts in the fine grid
    n: int                # side length of the quantum grid
    refine: int           # each fine cell is 1/refine of a quantum cell

    def with_sdf(self, sdf):
        return replace(self, sdf=np.asarray(sdf, dtype=np.float32))


# ── Basic operations ─────────────────────────────────────────────────────

def _mask_sdf(inside):
    """Signed distance from an inside/outside mask, accurate to half a voxel."""
    d_out = ndimage.distance_transform_edt(~inside)
    d_in = ndimage.distance_transform_edt(inside)
    return np.where(inside, 0.5 - d_in, d_out - 0.5).astype(np.float32)


def _slope(sdf):
    """|∇sdf|, taking on each axis the steeper of the forward and backward differences.

    With central differences, the two sides cancel to 0 in the middle of thin walls and at sharp corners, and each correction would make thin places thicker.
    """
    total = np.zeros(sdf.shape, dtype=np.float32)
    for axis in range(3):
        step = np.abs(np.diff(sdf, axis=axis))
        pad = [(0, 0)] * 3
        pad[axis] = (0, 1)
        forward = np.pad(step, pad)
        pad[axis] = (1, 0)
        backward = np.pad(step, pad)
        steep = np.maximum(forward, backward)
        total += steep * steep
    return np.sqrt(total)


def _gradient_at(sdf, index):
    """The gradient of sdf at these voxels (central differences, one-sided at the box border). Only these points are computed."""
    parts = []
    for axis in range(3):
        lo, hi = list(index), list(index)
        lo[axis] = np.maximum(index[axis] - 1, 0)
        hi[axis] = np.minimum(index[axis] + 1, sdf.shape[axis] - 1)
        parts.append((sdf[tuple(hi)] - sdf[tuple(lo)]) / np.maximum(hi[axis] - lo[axis], 1))
    return np.stack(parts, axis=1)


def _crossings(sdf):
    """The points where the surface crosses grid edges (sub-voxel positions), and the unit normal at each."""
    points, normals = [], []
    for axis in range(3):
        field = np.moveaxis(sdf, axis, 0)
        low, high = field[:-1], field[1:]
        where = np.nonzero((low < 0) != (high < 0))            # dimension 0 is the axis direction
        a, b = np.abs(low[where]), np.abs(high[where])
        t = (a / (a + b + 1e-12)).astype(np.float32)
        lower = [None] * 3
        lower[axis] = where[0]
        for other, values in zip([x for x in range(3) if x != axis], where[1:]):
            lower[other] = values
        upper = list(lower)
        upper[axis] = where[0] + 1
        point = np.stack(lower, axis=1).astype(np.float32)
        point[:, axis] += t
        points.append(point)
        normals.append((1 - t)[:, None] * _gradient_at(sdf, lower) + t[:, None] * _gradient_at(sdf, upper))
    points = np.concatenate(points).astype(np.float32)
    normals = np.concatenate(normals).astype(np.float32)
    normals /= np.maximum(np.linalg.norm(normals, axis=1, keepdims=True), 1e-9)
    return points, normals


def rebuild(sdf):
    """Rebuild as a distance field (renormalize in VDB): operations leave it no longer a distance, with a gradient that is no longer 1.

    In the narrow band near the surface: find the points where the surface crosses grid edges; each voxel's value is its distance to the tangent plane at the nearest such point.
    This is exact for a plane and uses only the position of the surface, so rebuilding a field that is already a distance changes almost nothing, and the input need not be a distance to begin with.
    Outside the narrow band the distance to the nearest voxel on the other side stands in; it only has to be monotonic, not accurate.
    """
    checkpoint()
    sdf = np.asarray(sdf, dtype=np.float32)
    inside = sdf < 0
    if not inside.any() or inside.all():
        return sdf
    far = _mask_sdf(inside)
    band = np.abs(far) <= BAND
    points, normals = _crossings(sdf)
    centers = np.argwhere(band)
    _, nearest = cKDTree(points).query(centers, workers=-1)
    plane = np.abs(np.einsum("ij,ij->i", centers - points[nearest], normals[nearest]))
    # tangent-plane distance comes out too small where the surface bends; do not let it fall far below the distance to the opposite voxel minus half a cell
    plane = np.maximum(plane, np.abs(far[tuple(centers.T)]) - 0.5)
    out = far.copy()
    out[tuple(centers.T)] = np.where(inside[tuple(centers.T)], -plane, plane)
    return out


def _tidy(sdf):
    """Fast rebuild for moving the surface step by step: only distances within REACH cells of the surface are recomputed, with no whole-box distance transform.

    Voxels in this ring take the distance to the tangent plane at the nearest point where the surface crosses a grid edge, as in rebuild; further ones keep only
    their sign (fixed at ±REACH). So the surface must not leave the ring between two rebuilds, and after all the steps rebuild has to fill in the far field.
    On a large grid the two whole-box distance transforms in rebuild are the slowest part, and a few dozen steps would mean a few dozen of them.
    """
    checkpoint()
    sdf = np.asarray(sdf, dtype=np.float32)
    inside = sdf < 0
    if not inside.any() or inside.all():
        return sdf
    points, normals = _crossings(sdf)
    size = 2 * REACH + 1
    near = ndimage.maximum_filter(inside, size=size) != ndimage.minimum_filter(inside, size=size)
    centers = np.argwhere(near)
    distance, nearest = cKDTree(points).query(centers, workers=-1)
    plane = np.abs(np.einsum("ij,ij->i", centers - points[nearest], normals[nearest]))
    # tangent-plane distance comes out too small where the surface bends; do not let it fall far below the straight-line distance to that crossing point
    plane = np.minimum(np.maximum(plane, distance - 1.0), REACH).astype(np.float32)
    at = tuple(centers.T)
    out = np.where(inside, -float(REACH), float(REACH)).astype(np.float32)
    out[at] = np.where(inside[at], -plane, plane)
    return out


def _window(sdf, origin, size, margin=REACH + 4):
    """Swap the box for the one that just encloses the surface with margin cells all round. Returns (the field in the new box, the new origin).

    While the surface is moved the box follows it, so each step computes only around it, instead of reserving from the start everywhere it could ever reach.
    Whatever is added outside the old box counts as outside: before the call the surface is still clear of the old box's sides, or that side is already the edge of the whole grid.
    """
    lo, hi = _box(sdf < 0, 10 ** 9, margin=0)
    lo = [max(a + o - margin, 0) for a, o in zip(lo, origin)]
    hi = [min(b + o + margin, size) for b, o in zip(hi, origin)]
    out = np.full([b - a for a, b in zip(lo, hi)], float(REACH), dtype=np.float32)
    source, target = [], []
    for a, b, o, s in zip(lo, hi, origin, sdf.shape):
        start, stop = max(a, o), min(b, o + s)
        source.append(slice(start - o, stop - o))
        target.append(slice(start - a, stop - a))
    out[tuple(target)] = sdf[tuple(source)]
    return out, tuple(lo)


def _crowded(sdf, origin, size):
    """Whether the surface is about to touch a side of the box (a side that is already the edge of the whole grid does not count), or the box is far larger than needed."""
    lo, hi = _box(sdf < 0, 10 ** 9, margin=0)
    for a, b, o, s in zip(lo, hi, origin, sdf.shape):
        before, after = a, s - b
        if (before < REACH + 2 and o > 0) or (after < REACH + 2 and o + s < size):
            return True
        if before > 3 * REACH + 8 or after > 3 * REACH + 8:
            return True
    return False


def _box(mask_any_axes, size, margin):
    """The extent of mask on the three axes, with margin added outwards, clipped to the grid."""
    lo, hi = [], []
    for axis in range(3):
        other = tuple(a for a in range(3) if a != axis)
        hit = np.flatnonzero(mask_any_axes.any(axis=other))
        lo.append(max(int(hit[0]) - margin, 0))
        hi.append(min(int(hit[-1]) + margin + 1, size))
    return tuple(lo), tuple(hi)


def upsample(coarse, refine, origin, shape):
    """Trilinearly interpolate a field on the quantum grid into a box of the fine grid.

    The centre of fine cell j corresponds to quantum-grid coordinate (j + 0.5) / refine - 0.5.
    """
    coarse = np.asarray(coarse, dtype=np.float32)
    if refine == 1:
        return coarse[tuple(slice(o, o + s) for o, s in zip(origin, shape))]
    # enlarge only the part the box covers (plus one ring), not the whole grid
    c0 = [max(o // refine - 1, 0) for o in origin]
    c1 = [min(-(-(o + s) // refine) + 1, coarse.shape[a]) for a, (o, s) in enumerate(zip(origin, shape))]
    block = coarse[tuple(slice(a, b) for a, b in zip(c0, c1))]
    fine = ndimage.zoom(block, refine, order=1, mode="nearest", grid_mode=True)
    start = [o - c * refine for o, c in zip(origin, c0)]
    return fine[tuple(slice(s, s + n) for s, n in zip(start, shape))]


def fit(ls, reach):
    """Make the box cover exactly where the surface could reach (within reach voxels of the present surface).

    The excess is cropped to save time; where it falls short it is extended, so the surface is not cut flat when it grows to the side of the box. It never exceeds the whole fine grid.
    """
    inside = ls.sdf < 0
    if not inside.any():
        return ls
    size = ls.n * ls.refine
    margin = int(np.ceil(reach)) + 2
    lo, hi = _box(inside, 10 ** 9, margin=0)
    lo = [max(a + o - margin, 0) for a, o in zip(lo, ls.origin)]            # converted to positions in the fine grid
    hi = [min(b + o + margin, size) for b, o in zip(hi, ls.origin)]
    before = [max(o - a, 0) for a, o in zip(lo, ls.origin)]
    after = [max(b - (o + s), 0) for b, o, s in zip(hi, ls.origin, ls.sdf.shape)]
    sdf, origin = ls.sdf, list(ls.origin)
    if any(before) or any(after):
        sdf = rebuild(np.pad(sdf, list(zip(before, after)), mode="edge"))    # recompute the distance in what was added
        origin = [o - b for o, b in zip(origin, before)]
    box = tuple(slice(a - o, b - o) for a, b, o in zip(lo, hi, origin))
    return replace(ls, sdf=np.ascontiguousarray(sdf[box]), origin=tuple(lo))


# ── Mesh → level set (VDB from Polygons) ─────────────────────────────────────

def from_mesh(mesh, transform, n, refine=1, fill="holes"):
    """Compute signed distance in the narrow band near the surface. transform takes model coordinates to quantum-grid coordinates.

    Method: scatter points densely enough on the surface → the voxels they fall in are the shell → fill to get inside and outside →
    a voxel's distance to the nearest sample point in the narrow band is the unsigned distance, and the sign comes from inside/outside.
    The number of sample points depends only on the surface area, not on the shape of the triangles, so a model with very few faces is fast too.
    """
    size = n * refine
    scale = float(transform[0, 0]) * refine                 # fine-grid voxels per model unit
    count = int(np.clip(mesh.area * scale * scale * SAMPLES_PER_VOXEL, 50_000, 6_000_000))
    points, face_index = trimesh.sample.sample_surface(mesh, count, seed=0)
    normals = np.asarray(mesh.face_normals)[face_index]
    points = np.asarray(points) @ transform[:3, :3].T + transform[:3, 3]
    points = (points + 0.5) * refine - 0.5                  # quantum-grid coordinates → fine-grid indices

    margin = 3 * refine + 4          # room for the surface to grow outwards
    lo = np.clip(np.floor(points.min(axis=0)).astype(int) - margin, 0, size)
    hi = np.clip(np.ceil(points.max(axis=0)).astype(int) + margin + 1, 0, size)
    shape = tuple(int(v) for v in hi - lo)

    touched = np.zeros(shape, dtype=bool)
    cell = np.clip(np.rint(points).astype(int) - lo, 0, np.array(shape) - 1)
    touched[cell[:, 0], cell[:, 1], cell[:, 2]] = True
    band = ndimage.distance_transform_edt(~touched) <= BAND + 1
    checkpoint()
    centers = np.argwhere(band)
    distance, nearest = cKDTree(points).query(centers + lo, workers=-1)
    distance = distance.astype(np.float32)

    # Shell = voxels whose centre is less than one cell from the surface. Using only the cells a sample point fell in would leak: a cell the surface merely clips at a corner
    # may get no point at all, and the fill would pour in from outside through such pinholes. The centre of a cell the surface passes through is at most 0.87 cells from it,
    # so taking the shell by distance is always closed.
    checkpoint()
    shell = np.zeros(shape, dtype=bool)
    shell[tuple(centers.T)] = distance <= 1.0
    if fill == "holes":
        inside = ndimage.binary_fill_holes(shell)
    elif fill == "capped":
        inside = pipeline.fill_capped(shell)
    else:
        inside = shell

    sdf = _mask_sdf(inside)
    at = tuple(centers.T)
    if fill == "none":
        # shell only: treat it as a sheet with thickness
        sdf[at] = distance - 0.75
        sdf[~band] = np.maximum(sdf[~band], BAND - 0.75)
        return LevelSet(sdf, tuple(int(v) for v in lo), n, refine)

    # a shell voxel's centre can lie on either side of the surface: check which side of the nearest face's normal it is on
    side = np.einsum("ij,ij->i", centers + lo - points[nearest], normals[nearest]) >= 0
    sure_out = ~inside[at]
    if sure_out.any() and side[sure_out].mean() < 0.5:
        side = ~side                                        # the model's normals all point inwards
    agree = side[sure_out].mean() if sure_out.any() else 1.0
    on_shell = shell[at]
    outside = np.where(on_shell, side, sure_out) if agree > 0.8 else sure_out
    # the base added by capping has no sample points; there (inside only) the mask distance is used; elsewhere the exact distance to the sample points
    capped = np.minimum(distance, np.abs(sdf[at]) + 0.5)
    sdf[at] = np.where(outside, distance, -capped)
    return LevelSet(sdf, tuple(int(v) for v in lo), n, refine)


def coverage(ls):
    """Level set → coverage on the quantum grid (SDF → fog in VDB): how much of each cell lies inside the object.

    0/1 voxelising counts every cell the surface touches as solid, fattening the whole model by more than half a cell; the 0.5 isosurface of the coverage is the true surface.
    """
    size = ls.n * ls.refine
    fine = np.zeros((size,) * 3, dtype=np.float32)
    box = tuple(slice(o, o + s) for o, s in zip(ls.origin, ls.sdf.shape))
    fine[box] = np.clip(0.5 - ls.sdf, 0.0, 1.0)             # fine cells the surface passes through take 0–1 by distance
    k = ls.refine
    return fine.reshape(ls.n, k, ls.n, k, ls.n, k).mean(axis=(1, 3, 5))


def fatness(ls, occupancy):
    """How much fatter on average the occupancy on the quantum grid is than the level set's true surface (in quantum-grid cells).

    Volume difference divided by surface area. About 0 for coverage input, about 0.6–0.7 for 0/1 input.
    """
    volume = float((ls.sdf < 0).sum()) / ls.refine ** 3
    area = float((np.abs(ls.sdf) < 0.5).sum()) / ls.refine ** 2
    return (float(np.asarray(occupancy).sum()) - volume) / max(area, 1.0)


# ── Density → level set (Convert VDB: fog → SDF) ─────────────────────────────

def from_density(density, level, refine=1):
    """The density after the quantum step, turned into a level set by taking the isosurface at the level."""
    density = np.asarray(density, dtype=np.float32)
    n = density.shape[0]
    solid = density >= level
    if not solid.any():
        raise ValueError(f"No cells at or above level {level:.2f}. Lower the level.")
    lo, hi = _box(solid, n, margin=2)
    origin = tuple(v * refine for v in lo)
    shape = tuple((b - a) * refine for a, b in zip(lo, hi))
    field = level - upsample(density, refine, origin, shape)   # negative inside
    return LevelSet(rebuild(field), origin, n, refine)


# ── Advection (VDB Advect) ────────────────────────────────────────────────

def advect(ls, density, occupancy, amount, field="threshold", level=0.5):
    """Move the surface along a field derived from the quantum result. amount is in quantum-grid cells.

    threshold:  normal speed = quantum result - level. The surface is drawn from both sides towards the level's isosurface, which is stable
                            (this is what Houdini's VDB Morph SDF does). The larger the amount, the closer to simply taking the threshold, and the less of the original model's detail remains.
    difference: normal speed = quantum result - original occupancy. With no quantum effect the speed is 0 everywhere. It is unstable:
                            a surface slightly outside keeps being pushed out, one slightly inside keeps shrinking in, and a large amount breaks it apart.
    gradient:   velocity = gradient of the quantum result, a vector velocity field (what VDB Advect is really for).
                            At the surface the gradient points into the solid, so the whole form draws inwards, more where the density edge is steeper.

    Both scalar fields are computed on the quantum grid, and a 0/1 quantum input is more than half a cell fatter than the true surface.
    So the surface is first moved out to where it lines up with the input, pushed, and then moved back; otherwise most of what is pushed is that offset.
    """
    if field not in FIELDS:
        raise ValueError(f"Unknown field {field}")
    total = float(amount) * ls.refine                        # fine-grid voxels
    if total <= 0:
        return ls
    size = ls.n * ls.refine
    density = np.asarray(density, dtype=np.float32)

    if field == "gradient":
        # vector field: semi-Lagrangian, each voxel looks back along the velocity for its earlier value
        grads = np.gradient(ndimage.gaussian_filter(density, 0.7))
        peak = max(float(np.sqrt(sum(g * g for g in grads)).max()), 1e-9)
        grads = [g / peak for g in grads]
        steps = max(1, int(np.ceil(total)))                  # the speed is at most 1, so each step moves at most one voxel
        dt = total / steps
        sdf, origin = _window(ls.sdf, ls.origin, size)
        pull = None
        for step in range(steps):
            checkpoint()
            if pull is None:                                 # the box changed: where each voxel in this box looks back to
                grid = np.meshgrid(*[np.arange(s, dtype=np.float32) for s in sdf.shape], indexing="ij")
                pull = [g - upsample(v, ls.refine, origin, sdf.shape) * dt for g, v in zip(grid, grads)]
                del grid
            sdf = ndimage.map_coordinates(sdf, pull, order=1, mode="nearest")
            if step % 2 == 1 or step == steps - 1:
                sdf = _tidy(sdf)
                if _crowded(sdf, origin, size):
                    (sdf, origin), pull = _window(sdf, origin, size), None
        return replace(ls, sdf=rebuild(sdf), origin=origin)

    # scalar speed: the level-set equation ∂φ/∂t + F|∇φ| = 0
    source = density - (np.asarray(occupancy, dtype=np.float32) if field == "difference" else level)
    fastest = float(np.abs(source).max())
    if fastest < 1e-6:
        return ls                                           # no quantum effect: left as it is
    shift = fatness(ls, occupancy) * ls.refine              # how much fatter the input is than the true surface
    sdf, origin = _window(ls.sdf.astype(np.float32) - shift, ls.origin, size)
    steps = max(1, int(np.ceil(total * fastest / 0.75)))    # each step moves less than one voxel at most
    dt = total / steps
    speed = anchor = trend = None
    tidied = 0
    for step in range(steps):
        checkpoint()
        if speed is None:
            speed = upsample(source, ls.refine, origin, sdf.shape)
        sdf = sdf - dt * speed * np.minimum(_slope(sdf), 2.0)
        if step % 2 == 1 or step == steps - 1:               # rebuilding the distance field is the slowest part, so it is done every other step
            sdf = _tidy(sdf)
            if _crowded(sdf, origin, size):
                (sdf, origin), speed, anchor, trend = _window(sdf, origin, size), None, None, None
            elif anchor is None:
                anchor, tidied = sdf, 0
            else:
                tidied += 1
                if tidied == 4:
                    # Stop once the surface reaches the isosurface it is heading for, without running the remaining steps. It approaches ever more slowly:
                    # every few steps measure how far it moved in that time and estimate the rest from the rate of slowing; under a quarter of a cell counts as arrived
                    near = np.abs(sdf) < 1.0
                    moved = float(np.percentile(np.abs(sdf - anchor)[near], 99)) if near.any() else 0.0
                    slowing = trend is not None and moved < trend
                    if moved < 0.02 or (slowing and moved * moved / (trend - moved) < 0.25):
                        break
                    anchor, trend, tidied = sdf, moved, 0
    sdf = _shift(sdf, shift)
    return replace(ls, sdf=rebuild(sdf), origin=origin)


# ── Smoothing (VDB Smooth SDF) and reshaping (VDB Reshape SDF) ───────────────

def _shift(sdf, distance):
    """Move the surface distance cells along its normal (positive is inwards). At most two cells at a time before a rebuild, so it always stays within the ring that is computed accurately.

    The incoming field only needs to be accurate within REACH cells of the surface; so is the outgoing one (the far field needs rebuild).
    """
    steps = int(np.ceil(abs(distance) / (REACH - 2.0)))
    for _ in range(steps):
        sdf = _tidy(sdf + float(distance) / steps)
    return sdf


def smooth(ls, kind="gaussian", width=1.0):
    """Smooth the surface on voxels. width is in fine-grid voxels.

    gaussian / mean / median filter the distance field directly; curvature is mean-curvature flow:
    small steps of Gaussian diffusion alternate with rebuilding the distance field, so sharp places recede fast and flat ones hardly move.
    """
    if kind not in FILTERS:
        raise ValueError(f"Unknown smoothing {kind}")
    if kind == "none" or width <= 0:
        return ls
    sdf = ls.sdf
    if kind == "gaussian":
        sdf = ndimage.gaussian_filter(sdf, float(width))
    elif kind == "mean":
        sdf = ndimage.uniform_filter(sdf, size=2 * max(1, int(round(width))) + 1)
    elif kind == "median":
        for _ in range(max(1, int(round(width)))):
            checkpoint()
            sdf = ndimage.median_filter(sdf, size=3)
    else:
        for _ in range(int(np.clip(round(2 * width * width), 1, 12))):
            sdf = _tidy(ndimage.gaussian_filter(sdf, 0.7))
    return ls.with_sdf(rebuild(sdf))


def offset(ls, distance):
    """Positive thickens the whole form (dilate), negative shrinks it (erode). In fine-grid voxels."""
    if distance == 0:
        return ls
    return ls.with_sdf(rebuild(_shift(ls.sdf, -float(distance))))


def close(ls, radius):
    """Closing: thicken, then shrink by the same amount. Gaps and small holes narrower than radius are filled; the rest hardly changes."""
    return ls if radius <= 0 else offset(offset(ls, radius), -radius)


def open_(ls, radius):
    """Opening: shrink, then thicken. Spikes and threads thinner than radius are removed."""
    return ls if radius <= 0 else offset(offset(ls, -radius), radius)


# ── Level set → mesh (Convert VDB) ──────────────────────────────────────────

def to_mesh(ls):
    """Take the surface where the distance is 0, with vertices converted back to quantum-grid coordinates."""
    sdf = ls.sdf
    if not (sdf.min() < 0 < sdf.max()):
        raise ValueError("The surface vanished: the shape shrank away or filled the whole box. Reduce the push or shrink amount.")
    padded = np.pad(sdf, 1, mode="constant", constant_values=float(max(sdf.max(), 1.0)))
    verts, faces, _, _ = measure.marching_cubes(padded, level=0.0, gradient_direction="descent")
    verts = (verts - 1 + np.array(ls.origin) + 0.5) / ls.refine - 0.5
    return trimesh.Trimesh(vertices=verts, faces=faces, process=False)

"""Model ⇄ voxel grid: every step of the Quantum Designer pipeline except the quantum one.

Coordinates: grid[x, y, z], with the cup's mouth towards +Z. Grid coordinates mean voxel index space:
the centre of voxel (i, j, k) is the point (i, j, k), and every preview is drawn in this space.
"""
import numpy as np
import trimesh
from scipy import ndimage
from skimage import measure

# turn the model's stated axis to +Z (the direction of the cup's mouth)
UP_AXES = {
    "+z": None,
    "-z": ([1, 0, 0], np.pi),
    "+y": ([1, 0, 0], np.pi / 2),
    "-y": ([1, 0, 0], -np.pi / 2),
    "+x": ([0, 1, 0], -np.pi / 2),
    "-x": ([0, 1, 0], np.pi / 2),
}


def make_test_cup(radius=40.0, height=90.0, wall=4.0, bottom=5.0):
    """Make a simple cylindrical cup, in millimetres."""
    outer = trimesh.creation.cylinder(radius=radius, height=height, sections=96)
    # the inner cylinder is moved up, so the mouth is open and the base has thickness
    inner = trimesh.creation.cylinder(radius=radius - wall, height=height, sections=96)
    inner.apply_translation([0, 0, bottom])
    cup = outer.difference(inner)          # boolean operation, needs manifold3d
    cup.apply_translation(-cup.bounds[0])  # move the model to the origin
    return cup


def load_mesh(path):
    """Read .obj / .stl / .ply / .glb and the like; several objects are merged into one."""
    mesh = trimesh.load(path, force="mesh")
    if not isinstance(mesh, trimesh.Trimesh) or len(mesh.faces) == 0:
        raise ValueError("The file has no triangles. Export it as a mesh (.stl, .obj, .ply or .glb).")
    return mesh


def orient(mesh, up="+z"):
    """Return a copy with the mouth towards +Z. up is the axis that points up in the original model."""
    if up not in UP_AXES:
        raise ValueError(f"Unsupported up axis {up}")
    out = mesh.copy()
    rot = UP_AXES[up]
    if rot is not None:
        axis, angle = rot
        out.apply_transform(trimesh.transformations.rotation_matrix(angle, axis))
    return out


def sig(value, digits=3):
    """Keep a few significant digits: the model may be in millimetres (80) or in metres (0.08)."""
    return float(f"{float(value):.{digits}g}")


def mesh_stats(mesh):
    extents = [float(v) for v in mesh.extents]
    longest = int(np.argmax(extents))
    return {
        "faces": int(len(mesh.faces)),
        "vertices": int(len(mesh.vertices)),
        "extents": [sig(v) for v in extents],
        "watertight": bool(mesh.is_watertight),
        # a model clearly lying on its side (longest direction is not Z): the interface points out the orientation
        "lying": "XY"[longest] if longest != 2 and extents[longest] > 1.3 * extents[2] else None,
    }


def qubits_for(shape):
    """Quantum Blur Core encodes each axis as ceil(log2(length)) qubits."""
    return int(sum(int(np.ceil(np.log2(s))) if s > 1 else 0 for s in shape))


FILL_MODES = ("holes", "capped", "none")


def fill_capped(shell):
    """Fill a model that is open at the bottom: put a plate on the lowest layer to close the opening, fill, then take the plate away.

    Scanned statues and ornaments are usually hollow underneath; a plain fill fills nothing and voxelising leaves only a thin shell.
    """
    work = np.pad(shell.astype(bool), 1)                 # one empty cell all round, so the outside is connected
    z0 = int(np.argmax(work.any(axis=(0, 1))))           # the lowest layer with anything in it
    plate = ndimage.binary_fill_holes(work.any(axis=2))  # the model's projection on the horizontal plane
    capped = work.copy()
    capped[:, :, z0] |= plate
    filled = ndimage.binary_fill_holes(capped)
    # the plate keeps only the part directly under what was really filled, which is the model's true base
    filled[:, :, z0] = work[:, :, z0] | (filled[:, :, z0 + 1] & plate)
    if filled.sum() > 1.3 * work.sum():
        return filled[1:-1, 1:-1, 1:-1]

    # Nothing was filled: the rim of the opening is ragged (common where a scan was cut off), leaving gaps between plate and shell.
    # Use a test that does not rely on flooding: a cell with shell in front and behind, left and right, and overhead counts as inside.
    # The inside of a cup has no shell overhead, so it stays empty.
    def bracketed(axis):
        before = np.maximum.accumulate(work, axis=axis)
        after = np.flip(np.maximum.accumulate(np.flip(work, axis), axis=axis), axis)
        return before & after

    roofed = np.flip(np.maximum.accumulate(np.flip(work, 2), axis=2), 2)
    inside = bracketed(0) & bracketed(1) & roofed
    inside[:, :, :z0] = False
    return (inside | ndimage.binary_fill_holes(work))[1:-1, 1:-1, 1:-1]


def mesh_to_grid(mesh, n=32, pad=2, fill="holes"):
    """Turn a mesh into an n×n×n array of 0/1.

    pad: empty cells left all round, room for the quantum blur to spread outwards.
    fill: "holes" fills the closed interior; "capped" closes the bottom first and then fills (scans open underneath); "none" keeps only the shell.
    Returns (grid, scale, transform):
        scale is voxels per millimetre, used at the end to scale the model back to millimetres;
        transform is a 4×4 matrix from the original model's coordinates to grid coordinates (for overlaying previews).
    """
    usable = n - 2 * pad
    if usable < 4:
        raise ValueError(f"Padding {pad} is too large for a {n}³ grid.")
    mesh = mesh.copy()
    lo = mesh.bounds[0].copy()
    mesh.apply_translation(-lo)
    scale = (usable - 1) / float(mesh.extents.max())   # the longest side exactly fills the usable space
    mesh.apply_scale(scale)

    fill = {True: "holes", False: "none"}.get(fill, fill)
    if fill not in FILL_MODES:
        raise ValueError(f"Unknown fill {fill}")
    vox = mesh.voxelized(pitch=1.0)
    m = np.asarray(vox.matrix, dtype=bool)
    if fill == "holes":
        m = ndimage.binary_fill_holes(m)               # fill the closed interior
    elif fill == "capped":
        m = fill_capped(m)
    m = m.astype(np.float32)
    origin = np.asarray(vox.translation, dtype=np.float64)  # centre of the voxel at index 0

    grid = np.zeros((n, n, n), dtype=np.float32)
    sx, sy, sz = (min(s, usable) for s in m.shape)
    ox = pad + (usable - sx) // 2                      # centred in x and y
    oy = pad + (usable - sy) // 2
    oz = pad                                           # z starts from the bottom
    grid[ox:ox + sx, oy:oy + sy, oz:oz + sz] = m[:sx, :sy, :sz]

    transform = np.eye(4)
    transform[:3, :3] *= scale
    transform[:3, 3] = -lo * scale - origin + np.array([ox, oy, oz])
    return grid, scale, transform


def placement(mesh, n=32, pad=2):
    """Without voxelising, work out how the model sits in the grid: the longest side fills the usable space, x and y centred, z on the floor.

    Returns (scale, transform), meaning the same as in mesh_to_grid.
    """
    usable = n - 2 * pad
    if usable < 4:
        raise ValueError(f"Padding {pad} is too large for a {n}³ grid.")
    extents = np.asarray(mesh.extents, dtype=np.float64)
    scale = (usable - 1) / float(extents.max())
    spare = (usable - 1) - extents * scale
    offset = np.array([pad + spare[0] / 2, pad + spare[1] / 2, pad])
    transform = np.eye(4)
    transform[:3, :3] *= scale
    transform[:3, 3] = -np.asarray(mesh.bounds[0]) * scale + offset
    return scale, transform


def normalize(grid, total):
    """Convert to density relative to the original solid: an original solid cell is 1, an empty cell is 0.

    total is the sum of the input grid. The quantum blur keeps the total, so however the engine scales what it returns,
    scaling the total back to total puts it on the same ruler. A few hot spots from interference exceed 1 and are clipped to 1;
    scaling by the maximum instead would let those hot spots push everything down, and one level would mean different things under different settings.
    """
    grid = np.asarray(grid, dtype=np.float64)
    current = float(grid.sum())
    if not np.isfinite(current) or current <= 0:
        raise ValueError("The result is all zeros; processing probably failed.")
    out = np.clip(grid * (float(total) / current), 0.0, 1.0)
    if float(out.max() - out.min()) < 1e-9:
        raise ValueError("The result is constant; processing probably failed.")
    return out.astype(np.float32)


def grid_to_mesh(grid, level=0.5, keep="largest", min_faces=200, smooth=0):
    """Threshold + marching cubes: turn the array back into a mesh (still in grid coordinates).

    keep: "largest" keeps only the largest piece; "all" keeps every piece that is not too small
    smooth: number of Taubin smoothing passes; 0 keeps the blocky look
    Returns (mesh, total number of pieces).
    """
    lo, hi = float(grid.min()), float(grid.max())
    if not (lo < level < hi):
        raise ValueError(f"Level {level:.2f} is outside the data range [{lo:.2f}, {hi:.2f}]. Lower the level or raise the strength.")

    # look for the surface only inside the box that holds something: most of a large grid is empty
    solid = grid >= level
    box = []
    for axis in range(3):
        hit = np.flatnonzero(solid.any(axis=tuple(a for a in range(3) if a != axis)))
        box.append(slice(max(int(hit[0]) - 1, 0), int(hit[-1]) + 2))
    padded = np.pad(grid[tuple(box)], 1, mode="constant", constant_values=0)  # zero-pad the border so the surface is closed
    verts, faces, _, _ = measure.marching_cubes(padded, level=level)
    verts += np.array([b.start for b in box]) - 1
    # coincident vertices are not merged: where two sheets touch at one point, merging would hang four faces on one edge and it would be judged not watertight
    mesh = trimesh.Trimesh(vertices=verts, faces=faces, process=False)
    return finish_mesh(mesh, keep=keep, min_faces=min_faces, smooth=smooth)


def finish_mesh(mesh, keep="largest", min_faces=200, smooth=0):
    """Pick pieces and smooth the mesh. Both the threshold surface and the level-set surface go through here. Returns (mesh, total number of pieces)."""
    parts = mesh.split(only_watertight=False)
    total = max(len(parts), 1)
    kept = 1
    if len(parts) > 1:
        largest = max(parts, key=lambda p: len(p.faces))
        if keep == "largest":
            mesh = largest
        else:
            big = [p for p in parts if len(p.faces) >= min_faces]
            mesh = trimesh.util.concatenate(big) if big else largest
            kept = max(len(big), 1)

    if smooth > 0:
        trimesh.smoothing.filter_taubin(mesh, iterations=int(smooth))
    mesh.fix_normals()
    mesh.metadata["parts"] = kept          # kept for the print check, to save counting again on a large model
    return mesh, total


def prepare_for_print(mesh, scale, target_height=90.0):
    """Grid coordinates → millimetres, scaled to the target height, with a repair attempt and a check report."""
    out = mesh.copy()
    out.apply_scale(1.0 / scale)                        # voxel units → original millimetres
    out.apply_scale(target_height / float(out.extents[2]))
    out.apply_translation(-out.bounds[0])

    if not out.is_watertight:
        trimesh.repair.fill_holes(out)
        trimesh.repair.fix_normals(out)

    report = {
        "extents": [round(float(v), 1) for v in out.extents],
        "watertight": bool(out.is_watertight),
        "faces": int(len(out.faces)),
        "parts": int(mesh.metadata.get("parts") or len(out.split(only_watertight=False))),
        # the edge of one voxel at print size, used to estimate the thinnest wall
        "voxel_mm": round(float(target_height / mesh.extents[2]), 2),
    }
    if report["watertight"]:
        report["volume_cm3"] = round(float(abs(out.volume)) / 1000.0, 1)
    return out, report

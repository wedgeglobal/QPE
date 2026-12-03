"""Quantum subdivision: Hansmeyer's parametric Catmull-Clark subdivision, with weights decided by quantum measurement.

Source: three essays by Michael Hansmeyer from 2010 (Design by Subdivision, Subdivision Beyond Smoothness,
From Mesh to Ornament). Standard Catmull-Clark only averages, so the form gets rounder with every step. Hansmeyer added parameters to the weighting rules
(the topological rules stay the same):

    face point    F  = centre of the face + n_f · w_f                         (eq. 1)
    edge point    E  = ((F1 + F2)(1 + w1) + (A + B)(1 − w1)) / 4 + n_e · w_e   (eq. 2)
    vertex        P' = (F̄(1 + w2) + 2Ē(1 − w2/2) + (n − 3)P) / n + n_p · w_p   (eq. 3)

w_f, w_e and w_p push the new points out along the normal; w1 and w2 change the interpolation. With every weight at 0 it is standard Catmull-Clark.
The weights can differ from one generation to the next (non-stationary) and from place to place on the mesh (non-uniform); one way to do the latter
is to put a few weight-group points in space and blend them on each face by its distance to each point (his eq. 8).

Here the weight groups are replaced by qubits. The control mesh (a coarse blocky shell taken from the voxel grid) is divided into k regions; each region
is one qubit, and the X, Y and Z components of its Bloch vector stand for the face, edge and vertex families of weights. Each generation:

    1. Prepare the quantum state from each region's leaning, with entanglement between neighbouring regions (the same circuit nations.py uses).
    2. Each region is asked one thing (face, edge or vertex; only one at a time), and all regions are measured together.
    3. The family that was asked collapses to +1 or −1 (pushed out or pressed in, sharpened or flattened); the two families not asked stay at their
          expectation values from before the measurement, continuous and milder. The more a region is entangled with others, the shorter its own Bloch vector and the closer
          its unasked weights are to 0; neighbouring entangled regions give correlated answers, so a whole patch swells or sinks together.
    4. Subdivide once. Child faces inherit their parent's region, so a region's history stacks up generation by generation on its own patch of surface.

At the end the subdivided mesh is filled back into voxels, and the Mesh step that follows works as it does for any other mode.

Random numbers are as in nations.py: seeded pseudo-random numbers (the seed is the experiment name), or a pool of random bytes given from outside (qrng.Pool).
Only numpy and scipy are used, so it also runs in the browser (Pyodide).
"""
from types import SimpleNamespace

import numpy as np
from scipy import ndimage

import nations

ASK = ("face", "edge", "vertex")               # the three questions, matching X, Y and Z of the Bloch vector
MAX_REGIONS = 12
MAX_GENERATIONS = 6
MAX_FACES = 400_000                            # subdivide until this many faces


# ── Control mesh ─────────────────────────────────────────────────────────

def cage(grid, cells=6):
    """Take a coarse blocky shell from the voxel grid: all quads, every face pointing outwards.

    cells: how many blocks the model's longest side is divided into. Returns (vertices (nV, 3) in voxel coordinates; faces (nF, 4))."""
    solid = np.asarray(grid) >= 0.5
    if not solid.any():
        raise ValueError("The voxel grid has no solid cells.")
    lo, hi = [], []
    for axis in range(3):
        hit = np.flatnonzero(solid.any(axis=tuple(a for a in range(3) if a != axis)))
        lo.append(int(hit[0]))
        hi.append(int(hit[-1]) + 1)
    size = max(1, int(np.ceil(max(h - l for l, h in zip(lo, hi)) / float(cells))))
    crop = np.asarray(grid, dtype=np.float32)[lo[0]:hi[0], lo[1]:hi[1], lo[2]:hi[2]]
    pad = [(0, (-s) % size) for s in crop.shape]
    crop = np.pad(crop, pad)
    shape = [s // size for s in crop.shape]
    coarse = crop.reshape(shape[0], size, shape[1], size, shape[2], size).mean(axis=(1, 3, 5))
    block = coarse >= 0.35
    if not block.any():
        block = coarse >= coarse.max() * 0.5
    # keep only the largest piece, so crumbs do not each become a shell
    labels, count = ndimage.label(block)
    if count > 1:
        block = labels == (np.argmax(np.bincount(labels.ravel())[1:]) + 1)

    b = np.pad(block, 1)
    quads = []
    # the exposed faces in each direction. The order of the four corners makes the normal point outwards (see Newell's formula)
    corners = {
        (0, 1): [(1, 0, 0), (1, 1, 0), (1, 1, 1), (1, 0, 1)], (0, -1): [(0, 0, 0), (0, 0, 1), (0, 1, 1), (0, 1, 0)],
        (1, 1): [(0, 1, 0), (0, 1, 1), (1, 1, 1), (1, 1, 0)], (1, -1): [(0, 0, 0), (1, 0, 0), (1, 0, 1), (0, 0, 1)],
        (2, 1): [(0, 0, 1), (1, 0, 1), (1, 1, 1), (0, 1, 1)], (2, -1): [(0, 0, 0), (0, 1, 0), (1, 1, 0), (1, 0, 0)],
    }
    for (axis, step), offs in corners.items():
        exposed = b & ~np.roll(b, -step, axis=axis)
        cells_at = np.argwhere(exposed) - 1                       # remove the pad
        if len(cells_at):
            quads.append(np.stack([cells_at + np.array(o) for o in offs], axis=1))
    quads = np.concatenate(quads)                                 # (nF, 4, 3) lattice coordinates
    dims = np.array(shape) + 1
    flat = (quads[..., 0] * dims[1] + quads[..., 1]) * dims[2] + quads[..., 2]
    used, faces = np.unique(flat, return_inverse=True)
    faces = faces.reshape(-1, 4)
    lattice = np.stack([used // (dims[1] * dims[2]), (used // dims[2]) % dims[1], used % dims[2]], axis=1)
    # voxel i occupies [i − 0.5, i + 0.5]
    verts = lattice.astype(np.float64) * size + np.array(lo) - 0.5
    return verts, faces


# ── One subdivision ──────────────────────────────────────────────────────

def _unit(v):
    length = np.linalg.norm(v, axis=-1, keepdims=True)
    return v / np.maximum(length, 1e-12)


def _edges(faces, n_verts):
    """Edge table. Returns (the index of each edge of each face (nF, 4), the two ends of each edge (nE, 2))."""
    a, b = faces, np.roll(faces, -1, axis=1)
    key = np.minimum(a, b).astype(np.int64) * n_verts + np.maximum(a, b)
    used, index = np.unique(key, return_inverse=True)
    return index.reshape(faces.shape), np.stack([used // n_verts, used % n_verts], axis=1)


def _scatter(index, values, size):
    out = np.zeros((size,) + values.shape[1:], dtype=np.float64)
    np.add.at(out, index, values)
    return out


def subdivide_once(verts, faces, w):
    """One weighted Catmull-Clark step. w: one set of weights per face, a dict of (nF,) arrays:
    face, edge, vertex (how far to push out along the normal, in local size) and w1, w2 (interpolation).
    Returns (new vertices, new faces (4·nF, 4)); new faces follow the order of their parents, and the four children of parent f are 4f … 4f+3."""
    n_v, n_f = len(verts), len(faces)
    corners = verts[faces]                                        # (nF, 4, 3)
    centre = corners.mean(axis=1)
    nxt = np.roll(corners, -1, axis=1)
    normal = _unit(np.cross(corners, nxt).sum(axis=1))            # Newell
    extent = np.linalg.norm(corners - centre[:, None], axis=2).mean(axis=1)
    face_pt = centre + normal * (w["face"] * extent)[:, None]     # eq. 1

    edge_of, ends = _edges(faces, n_v)
    n_e = len(ends)
    flat = edge_of.ravel()
    per_face = lambda x: np.repeat(x, 4, axis=0)                  # noqa: E731
    count = np.bincount(flat, minlength=n_e).astype(np.float64)
    f_mean = _scatter(flat, per_face(face_pt), n_e) / count[:, None]
    e_normal = _unit(_scatter(flat, per_face(normal), n_e))
    e_w1 = _scatter(flat, per_face(w["w1"]), n_e) / count
    e_we = _scatter(flat, per_face(w["edge"]), n_e) / count
    a, b = verts[ends[:, 0]], verts[ends[:, 1]]
    mid = (a + b) / 2
    inner = count >= 2
    edge_pt = np.where(inner[:, None],
                       (2 * f_mean * (1 + e_w1)[:, None] + (a + b) * (1 - e_w1)[:, None]) / 4, mid)     # eq. 2
    edge_pt = edge_pt + e_normal * (e_we * np.linalg.norm(a - b, axis=1) * 0.5)[:, None]

    vflat = faces.ravel()
    n = np.bincount(vflat, minlength=n_v).astype(np.float64)
    n = np.maximum(n, 1)
    f_avg = _scatter(vflat, per_face(face_pt), n_v) / n[:, None]
    v_normal = _unit(_scatter(vflat, per_face(normal), n_v))
    v_w2 = _scatter(vflat, per_face(w["w2"]), n_v) / n
    v_wp = _scatter(vflat, per_face(w["vertex"]), n_v) / n
    e_count = np.maximum(np.bincount(ends.ravel(), minlength=n_v), 1).astype(np.float64)
    e_avg = _scatter(ends.ravel(), np.repeat(mid, 2, axis=0), n_v) / e_count[:, None]
    e_len = _scatter(ends.ravel(), np.repeat(np.linalg.norm(a - b, axis=1), 2), n_v) / e_count
    moved = (f_avg * (1 + v_w2)[:, None] + e_avg * (2 * (1 - v_w2 / 2))[:, None] + verts * (n - 3)[:, None]) / n[:, None]   # eq. 3
    # on an open edge (rare, since the control mesh is closed): the vertex stays where it is
    rim = np.zeros(n_v, dtype=bool)
    rim[ends[~inner].ravel()] = True
    vert_pt = np.where(rim[:, None], verts, moved) + v_normal * (v_wp * e_len)[:, None]

    new_verts = np.concatenate([vert_pt, face_pt, edge_pt])
    f_index = n_v + np.arange(n_f)
    e_index = n_v + n_f + edge_of
    new_faces = np.stack([faces, e_index, np.repeat(f_index[:, None], 4, axis=1), np.roll(e_index, 1, axis=1)], axis=2)
    return new_verts, new_faces.reshape(-1, 4)


# ── Regions and the quantum part ─────────────────────────────────────────

def regions(centres, k, rng):
    """Divide the control mesh's faces into k regions (k-means, starting points drawn from rng). Returns (the region of each face, the centre of each region)."""
    k = min(k, len(centres))
    picks = []
    while len(picks) < k:
        i = int(rng.choice(len(centres)))
        if i not in picks:
            picks.append(i)
    home = centres[picks].astype(np.float64)
    for _ in range(12):
        owner = np.argmin(((centres[:, None] - home[None]) ** 2).sum(axis=2), axis=1)
        for r in range(k):
            if (owner == r).any():
                home[r] = centres[owner == r].mean(axis=0)
    owner = np.argmin(((centres[:, None] - home[None]) ** 2).sum(axis=2), axis=1)
    return owner, home


def neighbours(faces, owner, n_verts):
    """Which regions touch (share an edge)."""
    edge_of, _ = _edges(faces, n_verts)
    order = np.argsort(edge_of.ravel(), kind="stable")
    e, r = edge_of.ravel()[order], np.repeat(owner, 4)[order]
    same = e[1:] == e[:-1]
    pairs = {(int(min(x, y)), int(max(x, y))) for x, y in zip(r[:-1][same], r[1:][same]) if x != y}
    return sorted(pairs)


def influence(centres, home, blend):
    """How much each region influences each face (Hansmeyer's eq. 8: weights by distance, normalised). blend 0 gives sharp borders, 1 mixes everything."""
    d2 = ((centres[:, None] - home[None]) ** 2).sum(axis=2)
    if blend <= 0.01:
        c = np.zeros_like(d2)
        c[np.arange(len(d2)), np.argmin(d2, axis=1)] = 1.0
        return c
    power = 1.0 + 7.0 * (1.0 - blend) ** 2                        # the larger the exponent, the closer to hearing only the nearest one
    c = 1.0 / np.maximum(d2, 1e-9) ** power
    return c / c.sum(axis=1, keepdims=True)


def run(grid, k=6, generations=4, cells=6, amount=0.35, interp=0.5, decay=0.7, entangle=0.5, blend=0.4,
        seed=0, dice=None, check=None):
    """Run a whole subdivision. Returns SimpleNamespace(verts, faces, owner, history, stages):
        verts, faces, owner  the last generation's mesh (voxel coordinates) and the region each face mainly belongs to
        history              a record of each generation: what each region was asked, the probabilities before measurement, the answers, and the resulting weights
        stages               (verts, faces, owner) for each generation; number 0 is the control mesh
    """
    rng = dice if dice is not None else np.random.default_rng(seed)
    verts, faces = cage(grid, cells)
    centres = verts[faces].mean(axis=1)
    owner, home = regions(centres, int(k), rng)
    k = len(home)
    borders = neighbours(faces, owner, len(verts))
    ties = {pair: float(entangle) for pair in borders} if entangle > 0 else {}
    # each region's initial leaning: a random direction on the sphere
    start = rng.uniform(-1.0, 1.0, (k, 3))
    wants = _unit(np.where(np.abs(start).sum(axis=1, keepdims=True) < 1e-6, [0.0, 0.0, 1.0], start))
    size = lambda own: np.bincount(own, minlength=k).tolist()     # noqa: E731
    history = [{"turn": 0, "size": size(owner), "action": [None] * k, "attacks": [], "events": [], "exiled": [],
                "ties": [[i, j, round(float(entangle), 2)] for i, j in borders], "borders": [list(p) for p in borders],
                "home": np.round(home, 1).tolist()}]
    stages = [(verts, faces, owner)]
    generations = int(min(generations, MAX_GENERATIONS))
    for g in range(generations):
        if len(faces) * 4 > MAX_FACES:
            break
        if check:
            check()
        psi = nations.prepare(wants, ties)
        b = nations.bloch(psi, k)
        questions = [int(rng.choice(3, p=(b[r] ** 2 + 0.15) / (b[r] ** 2 + 0.15).sum())) for r in range(k)]
        said = nations.measure(psi, k, questions, rng)
        collapsed = b.copy()
        for r in range(k):
            collapsed[r, questions[r]] = 1.0 if said[r] else -1.0
        # pressing in is a little gentler than pushing out, so thin places are not pressed through
        push = np.where(collapsed > 0, collapsed, collapsed * 0.6)
        scale = float(amount) * float(decay) ** g
        sets = {"face": scale * push[:, 0], "edge": scale * push[:, 1], "vertex": scale * push[:, 2],
                "w1": float(interp) * collapsed[:, 1], "w2": float(interp) * collapsed[:, 2]}
        centres = verts[faces].mean(axis=1)
        c = influence(centres, home, float(blend))
        verts, faces = subdivide_once(verts, faces, {name: c @ values for name, values in sets.items()})
        owner = np.repeat(owner, 4)
        stages.append((verts, faces, owner))
        history.append({
            "turn": g + 1, "size": size(owner),
            "asked": [ASK[q] for q in questions],
            "odds": [round(float((1 + b[r, questions[r]]) / 2), 3) for r in range(k)],
            "said": [bool(s) for s in said],
            "action": [None] * k,
            "certainty": [round(float(np.linalg.norm(b[r])), 3) for r in range(k)],
            "weights": [{name: round(float(values[r]), 3) for name, values in sets.items()} for r in range(k)],
            "attacks": [], "events": [], "exiled": [],
            "ties": history[0]["ties"], "borders": history[0]["borders"], "home": history[0]["home"],
        })
        # the leaning for the next generation: it remembers what was just measured, and is for now less inclined to what was just asked
        for r in range(k):
            pull = np.zeros(3)
            pull[questions[r]] = 1.0 if said[r] else -1.0
            want = 0.5 * wants[r] + 0.5 * pull
            want[questions[r]] *= 0.5
            want += rng.uniform(-0.35, 0.35, (3,))
            wants[r] = _unit(want)
    return SimpleNamespace(verts=verts, faces=faces, owner=owner, history=history, stages=stages, k=k)


# ── Back to voxels ───────────────────────────────────────────────────────

def _samples(verts, faces, spacing):
    """Scatter points on every quad, no more than spacing apart. Returns (points (m, 3), the face each point belongs to)."""
    q = verts[faces]
    longest = np.maximum(np.linalg.norm(q[:, 0] - q[:, 2], axis=1), np.linalg.norm(q[:, 1] - q[:, 3], axis=1))
    steps = np.clip(np.ceil(longest / spacing).astype(int) + 1, 2, 48)
    points, which = [], []
    for m in np.unique(steps):
        pick = np.flatnonzero(steps == m)
        t = np.linspace(0.0, 1.0, int(m))
        u, v = np.meshgrid(t, t, indexing="ij")
        u, v = u.ravel()[None, :, None], v.ravel()[None, :, None]
        p = q[pick]
        pts = (p[:, None, 0] * (1 - u) * (1 - v) + p[:, None, 1] * u * (1 - v) + p[:, None, 2] * u * v + p[:, None, 3] * (1 - u) * v)
        points.append(pts.reshape(-1, 3))
        which.append(np.repeat(pick, int(m) * int(m)))
    return np.concatenate(points), np.concatenate(which)


def fit(result, n, margin=1.0):
    """If the extruded form reaches outside the n³ grid, shrink every generation towards the centre by one ratio, leaving a margin of margin cells."""
    centre = (n - 1) / 2.0
    reach = float(np.abs(result.verts - centre).max())
    limit = centre - margin
    if reach <= limit or reach <= 0:
        return result
    scale = limit / reach
    result.stages = [(centre + (v - centre) * scale, f, o) for v, f, o in result.stages]
    result.verts = result.stages[-1][0]
    return result


def to_grid(verts, faces, n, fine=1):
    """Fill the mesh into n³ voxels, each holding its coverage (0..1). fine: how many parts each cell is split into for counting.
    A self-intersecting surface is fine: the cells the surface passes through are marked first, then the closed interior is filled."""
    m = n * fine
    points, _ = _samples(verts, faces, 0.5 / fine)
    index = np.floor((points + 0.5) * fine).astype(np.int64)
    index = np.clip(index, 0, m - 1)   # surface reaching outside the grid is pressed back onto the border, so the shell does not leak
    shell = np.zeros((m, m, m), dtype=bool)
    shell[index[:, 0], index[:, 1], index[:, 2]] = True
    solid = ndimage.binary_fill_holes(shell)
    if fine == 1:
        return solid.astype(np.float32)
    return solid.reshape(n, fine, n, fine, n, fine).mean(axis=(1, 3, 5)).astype(np.float32)


def owners(verts, faces, owner, n):
    """Region map on n³: which region each solid cell belongs to (region number + 1; empty is 0). Decided by the nearest surface."""
    points, which = _samples(verts, faces, 0.5)
    index = np.rint(points).astype(np.int64)
    index = np.clip(index, 0, n - 1)
    label = np.zeros((n, n, n), dtype=np.uint8)
    label[index[:, 0], index[:, 1], index[:, 2]] = owner[which] + 1
    solid = ndimage.binary_fill_holes(label > 0)
    nearest = ndimage.distance_transform_edt(label == 0, return_distances=False, return_indices=True)
    filled = label[nearest[0], nearest[1], nearest[2]]
    return np.where(solid, filled, 0).astype(np.uint8)

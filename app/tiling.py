"""Cut a large grid into tiles small enough for one Atlas job.

The result of one Atlas job cannot exceed about 2 MB: 32³ (33 thousand numbers) is fine, 64³ (260 thousand) fails.
So a large grid is cut into tiles, each submitted on its own, and the results are put back together.

Why tiling does not change the character of the effect: Quantum Blur Core lays each axis onto qubits in Gray code;
the low qubits only move values over short distances, the high ones span long distances, and (at reach=0) the higher the bit the less it turns.
Cutting an axis into tiles of length 2^b keeps only the lowest b qubits, so what is dropped is the few that turn the least.
Gray code is reflected: odd-numbered tiles run backwards along the full axis, so each is flipped before it is submitted and flipped back afterwards.
The stitched result is then identical to computing the whole grid without turning the high bits (verified in tests).
"""
import hashlib
from dataclasses import dataclass

import numpy as np

MODES = ("cube", "layers")


def tile_shape(n, mode="cube", budget_bits=15):
    """Tile length on each axis (all powers of two), so that one tile holds at most 2**budget_bits cells.

    cube: the three directions are as equal as possible and each keeps as many qubits as it can, closest to computing the whole grid.
    layers: the horizontal directions are covered as fully as possible and the vertical one takes only a few layers, computed layer by layer the way a 3D printer works;
                    the cost is that the vertical blur only happens within those layers.
    """
    if mode not in MODES:
        raise ValueError(f"Unknown tiling {mode}")
    nb = int(np.log2(n))
    if 3 * nb <= budget_bits:
        return (n, n, n)
    if mode == "layers":
        bx = min(nb, (budget_bits + 1) // 2)
        by = min(nb, budget_bits - bx)
        bz = min(nb, budget_bits - bx - by)
    else:
        base, extra = divmod(budget_bits, 3)
        bz = min(nb, base + (1 if extra >= 1 else 0))     # spare bits go to the vertical direction first
        by = min(nb, base + (1 if extra >= 2 else 0))
        bx = min(nb, base)
    return (2 ** bx, 2 ** by, 2 ** bz)


@dataclass
class Tile:
    index: tuple       # which tile (i, j, k)
    slices: tuple      # where it sits in the whole grid
    flips: tuple       # axes to flip before submitting (odd-numbered tiles)
    data: np.ndarray   # the data, already flipped and stored contiguously


def split(grid, shape):
    """Cut into tiles of the given shape. Empty tiles are returned too; the caller decides whether to skip them."""
    counts = [grid.shape[a] // shape[a] for a in range(3)]
    for i in range(counts[0]):
        for j in range(counts[1]):
            for k in range(counts[2]):
                index = (i, j, k)
                slices = tuple(slice(index[a] * shape[a], (index[a] + 1) * shape[a]) for a in range(3))
                flips = tuple(a for a in range(3) if index[a] % 2)
                data = np.ascontiguousarray(np.flip(grid[slices], flips) if flips else grid[slices])
                yield Tile(index, slices, flips, data)


def place(out, tile, result):
    """Put one tile's result back.

    The engine scales each job's output by its own maximum, so tiles cannot be compared with one another;
    the blur keeps the total, so scaling this tile back to the total of its input puts every tile on the same ruler.
    """
    result = np.asarray(result, dtype=np.float64)
    total = float(result.sum())
    if not np.isfinite(total) or total <= 0:
        raise ValueError("One tile came back all zeros; processing probably failed.")
    result = result * (float(tile.data.sum()) / total)
    out[tile.slices] = np.flip(result, tile.flips) if tile.flips else result


def summary(grid, shape):
    """What tiling this grid by shape looks like, for the interface. jobs is the number of tiles actually computed: empty ones are not counted, and identical ones are counted once."""
    distinct = {hashlib.sha1(t.data.tobytes()).digest() for t in split(grid, shape) if t.data.any()}
    total = int(np.prod([grid.shape[a] // shape[a] for a in range(3)]))
    return {"shape": list(shape), "jobs": len(distinct), "total": total}


def is_untouched(tile, params):
    """This tile would come back from the engine unchanged, so it need not be submitted.

    When a whole tile holds one non-zero value, it encodes to the uniform superposition with every qubit in |+>, an eigenstate of Rx:
    any rotation only adds a global phase, and the readout equals the input. This no longer holds with Ry gates or a finite number of shots.
    """
    data = tile.data
    return (set(params.get("style") or "x") == {"x"} and not params.get("shots")
            and float(data.min()) == float(data.max()) > 0)

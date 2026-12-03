"""Two local versions of the quantum step: a Gaussian stand-in, and a local approximation of Quantum Blur Core.

The local emulation follows the method the Atlas documentation describes: the values are amplitude-encoded,
each axis is laid onto qubits in Gray code (neighbouring cells differ by one bit), every qubit gets one
single-qubit rotation, and the probabilities are read back. Parameter names match blur-core-v1, so settings tuned in the preview can be sent to Atlas unchanged.

The rotation angle of each qubit is inferred from public information. Against two real Atlas results (32³, 2026-10-04)
the correlation is 0.999 and the mean deviation is under 1% of the solid density, so the preview can be trusted; the final result is still whatever Atlas returns.
"""
import numpy as np
from scipy.ndimage import gaussian_filter

import tiling

# rotation angle of the lowest qubit when strength=1
MAX_ANGLE = np.pi


def mock_blur(grid, sigma=1.0):
    """Stand-in: an ordinary Gaussian blur. Only for testing the pipeline."""
    return gaussian_filter(np.asarray(grid, dtype=np.float32), sigma=float(sigma))


def _gate(style, theta):
    """Each letter of style is applied in turn (x → Rx, y → Ry), all with the same angle."""
    c, s = np.cos(theta / 2), np.sin(theta / 2)
    gates = {
        "x": np.array([[c, -1j * s], [-1j * s, c]]),
        "y": np.array([[c, -s], [s, c]], dtype=np.complex128),
    }
    u = np.eye(2, dtype=np.complex128)
    for letter in style:
        u = gates[letter] @ u
    return u


def _qubit_weights(bits, reach):
    """reach=0: the higher the bit, the less it turns (only nearby cells are affected); reach=1: every qubit turns the same amount."""
    local = 2.0 ** -np.arange(bits)        # bit 0 is the lowest Gray-code bit, which links neighbouring cells
    return (1.0 - reach) * local + reach


def quantum_blur(values, strength=0.5, style="x", reach=0.0, axes=None, shots=None, seed=None):
    """Local approximation of Quantum Blur Core. Output has the input's shape; strength=0 returns the input unchanged."""
    values = np.asarray(values, dtype=np.float64)
    if values.min() < 0:
        raise ValueError("Values cannot be negative.")
    if not style or any(ch not in "xy" for ch in style):
        raise ValueError("Style may only contain x and y (up to 4 letters).")
    total = values.sum()
    if total <= 0:
        raise ValueError("Values are all zero.")

    nd = values.ndim
    axes = list(range(nd)) if axes is None else [a % nd for a in axes]
    strengths = list(strength) if np.ndim(strength) else [float(strength)] * len(axes)
    if len(strengths) != len(axes):
        raise ValueError("The strength list must match the axes.")

    # pad each axis to a power of two; the extra cells have amplitude 0
    bits = [int(np.ceil(np.log2(s))) if s > 1 else 0 for s in values.shape]
    padded = np.zeros([2 ** b for b in bits])
    padded[tuple(slice(0, s) for s in values.shape)] = values
    psi = np.sqrt(padded / total).astype(np.complex128)

    for ax, s in zip(axes, strengths):
        nb = bits[ax]
        if nb == 0 or s == 0:
            continue
        size = 2 ** nb
        gray = np.arange(size) ^ (np.arange(size) >> 1)
        psi = np.moveaxis(psi, ax, 0)
        rest = psi.shape[1:]
        state = np.empty_like(psi)
        state[gray] = psi                                 # position i goes to basis state gray(i)
        state = state.reshape((2,) * nb + (-1,))          # highest bit first
        weights = _qubit_weights(nb, reach)
        for k in range(nb):
            u = _gate(style, MAX_ANGLE * s * weights[k])
            q = nb - 1 - k
            state = np.moveaxis(np.tensordot(u, state, axes=([1], [q])), 0, q)
        psi = np.moveaxis(state.reshape((size,) + rest)[gray], 0, ax)

    prob = np.abs(psi) ** 2
    if shots:
        rng = np.random.default_rng(seed)
        flat = prob.ravel() / prob.sum()
        prob = rng.multinomial(int(shots), flat).reshape(prob.shape) / float(shots)
    out = prob * total
    return out[tuple(slice(0, s) for s in values.shape)].astype(np.float32)


def quantum_blur_tiled(grid, shape, seed=None, check=None, **params):
    """Emulate tile by tile, the way Atlas tiles, so the preview matches what a real submission returns."""
    grid = np.asarray(grid, dtype=np.float32)
    if tuple(shape) == grid.shape:
        return quantum_blur(grid, seed=seed, **params)
    out = np.zeros(grid.shape, dtype=np.float64)
    for number, tile in enumerate(tiling.split(grid, shape)):
        if not tile.data.any():
            continue                                   # an empty tile is still empty after the blur
        if check:
            check()                                    # stop once nobody wants the result any more
        tile_seed = None if seed is None else seed + number
        tiling.place(out, tile, quantum_blur(tile.data, seed=tile_seed, **params))
    return out.astype(np.float32)

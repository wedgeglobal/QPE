"""Divide the voxels into a few nations and let them evolve turn by turn.

The idea comes from Moth's Motte model (Wootton, A quantum procedure for map generation): each nation is one qubit;
its own three quantities (X, Y and Z of the Bloch vector) are its leanings to attack, defend and explore, and the entanglement between two neighbours is their relationship.
Voxels are territory.

Before it is measured, each nation is in a superposition of doing and not doing: only the probability is known, not the outcome. Each turn:

    1. Prepare a quantum state from what each nation wants and how strong its ties to its neighbours are (each qubit is turned to the wanted direction,
          and a ZZ entangling gate goes between each pair of neighbours, turning more the closer the tie).
    2. Ask each nation one thing (attack, defend or explore; what it wants most is asked most often), and measure all nations together.
          Only one thing can be asked at a time, a limit set by quantum mechanics. Two closely tied nations agree to be asked the same thing; each alone looks like a coin toss,
          yet they often act together or hold back together.
    3. What was asked and whether the answer was yes or no decides what the nation does this turn, and each action leaves its own trace on the form:

              asked attack    yes → attack: take the layer of the other nation that touches its own. A defending nation cannot be moved by one attacker, only by two in the same turn;
                                                  attacking each other wipes out both fronts and opens a crack. A nation with too little left is annexed whole.
                                       no  → flee: break contact with the least friendly neighbour and move the whole nation one cell outwards. Enough fleeing leaves the continent and makes an island.
              asked defend    yes → fortify: build a layer on the outer surface near the border.
                                       no  → split: it cannot hold itself together, and the far half becomes a new nation (only a nation that has grown can split).
              asked explore   yes → grow: fill the gaps inside its own borders and grow outwards, away from the centre of the body.
                                       no  → wither: the surface voxels that reach furthest fall off. A nation that withers to nothing has died out by itself.

          The less decided a nation is (the more entangled with others, the shorter its own Bloch vector), the closer its chance of answering no is to a half:
          ties buy acting together, at the cost of retreating, splitting and withering more easily.
    4. What each nation wants and how they relate change with it: losing territory raises the wish to attack, gaining it the wish to defend, and what was just asked is wanted less for a while;
          fighting weakens a tie. Each nation tends only one tie per turn (the closest neighbour it has not fought); when two nations choose each other
          the tie grows fast, and a tie nobody tends slowly fades.

Why only one tie is tended: entanglement is exclusive. It was measured: if the ties to all neighbours tighten together, the accord within each pair is washed out by the other
ties, and the nations' actions become unrelated coin tosses. Only with a few exclusive ties do allies really act together.

The quantum part is a real circuit simulation (state vector); each turn only living nations take qubits, and it can run unchanged on a real device.
In the simulation, seeded pseudo-random numbers stand in for the randomness of measurement, so the same seed gives the same history. A pool of random bytes given from outside
can be used instead (dice, see qrng.Pool): how the nations are founded, what each turn asks and what is measured are all taken from that pool in order.
"""
from dataclasses import dataclass, field

import numpy as np
from scipy import ndimage
from scipy.cluster.vq import kmeans2

MAX_ALIVE = 16                                 # limit on nations alive at once (one qubit each)
MAX_TOTAL = 24                                 # limit on nations that ever appear in a whole history
ALLIED = 0.5                                   # at this tie strength two nations count as allies and agree on what to do
ASK = ("attack", "defend", "explore")          # the three questions, matching X, Y and Z of the Bloch vector
YES = ("attack", "fortify", "grow")            # what a yes to each question does
NO = ("flee", "split", "wither")               # what a no does
# rotate the direction being asked onto Z before measuring: H for X, H·S† for Y, nothing for Z
_H = np.array([[1, 1], [1, -1]], dtype=np.complex128) / np.sqrt(2)
_BASIS = (_H, _H @ np.array([[1, 0], [0, -1j]], dtype=np.complex128), np.eye(2, dtype=np.complex128))
_SHIFTS = [(axis, step) for axis in range(3) for step in (1, -1)]


# ── The quantum part ─────────────────────────────────────────────────────

def prepare(directions, ties):
    """Prepare this turn's quantum state. directions: the Bloch direction each nation wants (k×3, normalised here);
    ties: {(i, j): 0..1}, the tie strength between neighbours; 1 is the most entangling ZZ gate (a turn of π/2)."""
    directions = np.asarray(directions, dtype=np.float64).reshape(-1, 3)
    k = len(directions)
    if k > 20:
        raise ValueError("At most 20 nations can be simulated at once.")
    psi = np.ones(1, dtype=np.complex128)
    for x, y, z in directions:
        norm = np.sqrt(x * x + y * y + z * z)
        if norm < 1e-12:
            x, y, z, norm = 0.0, 0.0, 1.0, 1.0
        theta, phi = np.arccos(np.clip(z / norm, -1, 1)), np.arctan2(y, x)
        psi = np.kron(psi, np.array([np.cos(theta / 2), np.exp(1j * phi) * np.sin(theta / 2)]))
    if ties:
        index = np.arange(2 ** k)
        sign = [1 - 2 * ((index >> (k - 1 - q)) & 1) for q in range(k)]     # the Z value of qubit q
        angle = np.zeros(2 ** k)
        for (i, j), strength in ties.items():
            angle -= (np.pi / 4) * float(strength) * sign[i] * sign[j]      # exp(-i θ/2 ZZ), θ = strength·π/2
        psi = psi * np.exp(1j * angle)
    return psi


def bloch(psi, k):
    """The actual Bloch vector of each qubit (k×3). The more it is entangled with other qubits, the shorter it is."""
    out = np.zeros((k, 3))
    for q in range(k):
        part = psi.reshape(2 ** q, 2, -1)
        rho = np.einsum("aib,ajb->ij", part, part.conj())
        out[q] = 2 * rho[0, 1].real, -2 * rho[0, 1].imag, (rho[0, 0] - rho[1, 1]).real
    return out


def measure(psi, k, questions, rng):
    """Measure every qubit once, together, along the direction given in questions (0, 1, 2 = X, Y, Z). Returns k True/False values."""
    state = psi.reshape([2] * k)
    for q, axis in enumerate(questions):
        if axis != 2:
            state = np.moveaxis(np.tensordot(_BASIS[axis], state, axes=([1], [q])), 0, q)
    prob = np.abs(state.ravel()) ** 2
    outcome = int(np.searchsorted(np.cumsum(prob), rng.random() * prob.sum()))
    outcome = min(outcome, 2 ** k - 1)
    return [((outcome >> (k - 1 - q)) & 1) == 0 for q in range(k)]


def agreement(psi, k, i, j, questions):
    """How much the answers of i and j agree along the directions asked this turn (-1..1), minus what their own leanings explain.
    Positive: they act together or hold back together; 0: unrelated."""
    state = psi.reshape([2] * k)
    for q in (i, j):
        if questions[q] != 2:
            state = np.moveaxis(np.tensordot(_BASIS[questions[q]], state, axes=([1], [q])), 0, q)
    prob = np.abs(state) ** 2
    pair = prob.sum(axis=tuple(q for q in range(k) if q not in (i, j)))
    if i > j:
        pair = pair.T
    zi, zj = pair[0].sum() - pair[1].sum(), pair[:, 0].sum() - pair[:, 1].sum()
    return float(pair[0, 0] + pair[1, 1] - pair[0, 1] - pair[1, 0] - zi * zj)


# ── Territory ───────────────────────────────────────────────────────────

def partition(solid, k, seed=0):
    """Divide the solid voxels into k blocks by position (k-means). Returns the block of each voxel; empty is -1."""
    points = np.argwhere(solid)
    if len(points) < k:
        raise ValueError("There are fewer solid voxels than nations. Use fewer nations or a larger grid.")
    np.random.seed(seed % (2 ** 32))                    # kmeans2 initialises from the global random state
    _, label = kmeans2(points.astype(np.float64), k, minit="++", seed=seed % (2 ** 32))
    for missing in sorted(set(range(k)) - set(label.tolist())):   # now and then a class comes out empty: split off half of the largest one
        big = np.flatnonzero(label == np.bincount(label, minlength=k).argmax())
        label[big[: len(big) // 2]] = missing
    owner = np.full(solid.shape, -1, dtype=np.int8)
    owner[tuple(points.T)] = label
    return owner


def _neighbour(owner, axis, step):
    """Who owns the neighbouring cell of each voxel in one direction; outside the grid counts as -2."""
    out = np.full(owner.shape, -2, dtype=owner.dtype)
    src = [slice(None)] * 3
    dst = [slice(None)] * 3
    src[axis] = slice(1, None) if step == 1 else slice(None, -1)
    dst[axis] = slice(None, -1) if step == 1 else slice(1, None)
    out[tuple(dst)] = owner[tuple(src)]
    return out


def borders(owner, k):
    """Adjacency: shared[i, j] is the number of faces where nations i and j touch; exposed[i] is the number of faces of i that are exposed (next to empty cells)."""
    shared = np.zeros((k, k), dtype=np.int64)
    exposed = np.zeros(k, dtype=np.int64)
    own = owner >= 0
    for axis, step in _SHIFTS:
        other = _neighbour(owner, axis, step)
        touch = own & (other >= 0) & (other != owner)
        np.add.at(shared, (owner[touch], other[touch]), 1)
        np.add.at(exposed, owner[own & (other == -1)], 1)
    return shared, exposed


@dataclass
class World:
    owner: np.ndarray                 # the nation each voxel belongs to; -1 is empty
    total: int                        # how many nations have appeared so far (numbered 0..total-1; a dead nation's number is not reused)
    want: np.ndarray                  # MAX_TOTAL×3: each nation's wish to attack, defend and explore
    ties: dict                        # {(i, j)}: tie strength between neighbours, 0..1
    away: np.ndarray                  # how far each cell is from the original form (voxels)
    centre: np.ndarray                # the centre of the whole form
    home: np.ndarray                  # MAX_TOTAL×3: each nation's present centre
    unit: float                       # average voxels per nation at founding; the various thresholds are set from it
    parent: list = field(default_factory=list)      # which nation each one split off from; None for those there from the founding
    exiled: set = field(default_factory=set)        # nations that have left the continent
    turn: int = 0
    history: list = field(default_factory=list)


def found(solid, k, seed=0, dice=None):
    """Founding: divide into blocks, then set each block's initial character from where it sits on the body.
    Many exposed faces → wants to explore; many faces surrounded by neighbours → wants to defend; small territory → wants to attack.
    dice: the source of random numbers; the seed is used when none is given."""
    solid = np.asarray(solid) > 0.5
    if not 2 <= k <= MAX_ALIVE:
        raise ValueError(f"The number of nations must be between 2 and {MAX_ALIVE}.")
    owner = partition(solid, k, seed if dice is None else dice.integers(2 ** 31))
    shared, exposed = borders(owner, k)
    size = np.bincount(owner[owner >= 0], minlength=k).astype(np.float64)
    faces = shared.sum(axis=1) + exposed + 1e-9
    rng = dice if dice is not None else np.random.default_rng(seed)
    want = np.ones((MAX_TOTAL, 3))
    want[:k] = np.clip(np.stack([size.mean() / (size + 1e-9), 2.0 * shared.sum(axis=1) / faces,
                                 2.0 * exposed / faces], axis=1), 0.3, 3.0) * rng.uniform(0.8, 1.25, size=(k, 3))
    home = np.full((MAX_TOTAL, 3), np.nan)
    home[:k] = np.array(ndimage.center_of_mass(solid, owner + 1, np.arange(1, k + 1)))
    ties = {(i, j): 0.15 for i in range(k) for j in range(i + 1, k) if shared[i, j] > 0}
    return World(owner, k, want, ties, ndimage.distance_transform_edt(~solid),
                 np.array(ndimage.center_of_mass(solid)), home, float(size.mean()), [None] * k)


def step(world, seed=0, reach=6.0, memory=0.8, dice=None):
    """Evolve one turn, changing world in place, and return the record of this turn.
    reach: how far what grows may get from the original surface (voxels); memory: the inertia of changes in character;
    dice: the source of random numbers; the seed and the turn number are used when none is given."""
    owner = world.owner
    rng = dice if dice is not None else np.random.default_rng([seed % (2 ** 32), world.turn])
    shared, exposed = borders(owner, MAX_TOTAL)
    size = np.bincount(owner[owner >= 0], minlength=MAX_TOTAL)
    alive = [i for i in range(world.total) if size[i] > 0]
    slot = {i: q for q, i in enumerate(alive)}              # nation → the qubit it takes this turn
    kq = len(alive)
    ties = {pair: t for pair, t in world.ties.items()
            if pair[0] in slot and pair[1] in slot and shared[pair] > 0}
    events = []

    # 1. Quantum: prepare. Before measurement each nation is a superposition of doing and not doing, with only a probability
    psi = prepare(world.want[alive], {(slot[i], slot[j]): t for (i, j), t in ties.items()})
    real = bloch(psi, kq)
    asked = {i: int(rng.choice(3, p=world.want[i] / world.want[i].sum())) for i in alive}
    allied = set()
    for (i, j), tie in sorted(ties.items(), key=lambda item: -item[1]):
        # closely tied nations agree and are asked the same thing this turn (each nation agrees only with its closest ally)
        if tie >= ALLIED and i not in allied and j not in allied:
            both = world.want[i] + world.want[j]
            asked[i] = asked[j] = int(rng.choice(3, p=both / both.sum()))
            allied.update((i, j))
    odds = {i: float(np.clip((1 + real[slot[i], asked[i]]) / 2, 0, 1)) for i in alive}
    # 2. Measure together: at this moment the superposition becomes a definite yes or no
    answers = measure(psi, kq, [asked[i] for i in alive], rng) if kq else []
    said = {i: bool(answers[slot[i]]) for i in alive}
    action = {i: (YES if said[i] else NO)[asked[i]] for i in alive}

    # 3. Change the territory. First note who is on each of the six sides of every voxel, then change in order
    new = owner.copy()
    around = [_neighbour(owner, axis, step_) for axis, step_ in _SHIFTS]
    beside = lambda who: np.any([other == who for other in around], axis=0)      # noqa: E731  cells next to who

    def weakest(i):
        """The least friendly neighbour of i: the weakest tie, and among equals the longest border."""
        rivals = [j for j in alive if j != i and shared[i, j] > 0]
        if not rivals:
            return None
        return min(rivals, key=lambda j: (ties.get((min(i, j), max(i, j)), 0.0), -shared[i, j]))

    # attack
    target = {i: weakest(i) for i in alive if action[i] == "attack"}
    target = {i: j for i, j in target.items() if j is not None}
    pressure = np.bincount(np.array(list(target.values()), dtype=np.int64), minlength=MAX_TOTAL)   # how many nations attack it at once
    fought, wars, broken, taken = set(), [], [], {}
    for i, j in target.items():
        fought.add((min(i, j), max(i, j)))
        front = (owner == j) & beside(i)                  # the layer of j that touches i
        if target.get(j) == i:
            new[front] = -1                               # attacking each other: both fronts are wiped out and a crack opens
            if i < j:
                wars.append([i, j])
                events.append({"type": "war", "who": i, "whom": j})
        elif action[j] != "fortify" or pressure[j] >= 2:
            new[front] = i                                # not defending, or attacked by two or more nations at once
            taken.setdefault(j, []).append(i)
            if action[j] == "fortify" and j not in broken:
                broken.append(j)
                events.append({"type": "breach", "who": [a for a, b in target.items() if b == j], "whom": j})
    for j, attackers in taken.items():                    # a nation with too little left is annexed whole
        left = int((new == j).sum())
        if 0 < left < max(6.0, 0.3 * world.unit):
            winner = max(attackers, key=lambda a: shared[a, j])
            new[new == j] = winner
            events.append({"type": "annex", "who": winner, "whom": j})
    # a nation that has lost all its territory this turn no longer acts: otherwise the grow it was going to do would grow it back beside its old land
    fallen = {j for j in taken if not (new == j).any()}

    empty = (owner == -1) & (world.away <= reach)
    grid = np.stack(np.meshgrid(*[np.arange(s) for s in owner.shape], indexing="ij"), axis=-1)
    for i in alive:
        if i in fallen:
            continue
        if action[i] == "fortify":
            # fortify: build a layer on the outer surface near the border (no further than half of reach from the original surface)
            foreign = ndimage.binary_dilation((owner >= 0) & (owner != i), iterations=2)
            zone = (owner == i) & foreign
            wall = empty & (world.away <= reach / 2) & np.any(
                [_neighbour(zone.astype(np.int8), axis, step_) == 1 for axis, step_ in _SHIFTS], axis=0)
            new[wall & (new == -1)] = i
        elif action[i] == "grow":
            # grow: fill the gaps inside its borders (places emptied inside the original body), and grow away from the centre of the body,
            # only within a cone, so what sticks out is a horn rather than the whole thing getting fatter
            near = (owner == -1) & beside(i)
            out = world.home[i] - world.centre
            out = out / max(np.linalg.norm(out), 1e-9)
            offset = grid - world.home[i]
            cone = (offset @ out) >= 0.75 * np.linalg.norm(offset, axis=-1)       # within about 41°
            new[near & ((world.away == 0) | (cone & (world.away <= reach))) & (new == -1)] = i
        elif action[i] == "wither":
            # wither: of the exposed voxels, those further from the nation's centre than half of its voxels fall off
            mine = owner == i
            far = np.linalg.norm(grid - world.home[i], axis=-1)
            skin = mine & np.any([other == -1 for other in around], axis=0) & (far >= np.median(far[mine]))
            new[skin & (new == i)] = -1

    # split: the far half becomes independent
    for i in alive:
        if action[i] != "split" or i in fallen:
            continue
        points = np.argwhere(new == i)
        living = len(np.unique(new[new >= 0]))
        parts = None
        # only a nation grown well beyond the average size at founding can split: empires split, small nations do not
        if len(points) >= 1.3 * world.unit and world.total < MAX_TOTAL and living < MAX_ALIVE:
            np.random.seed(int(rng.integers(2 ** 31)))
            _, label = kmeans2(points.astype(np.float64), 2, minit="++", seed=int(rng.integers(2 ** 31)))
            parts = [points[label == 0], points[label == 1]]
            if min(len(parts[0]), len(parts[1])) < 0.3 * world.unit:
                parts = None
        if parts is None:
            action[i] = "waver"                           # wants to split but cannot: too small, or the world is already full of nations
            continue
        leaving = max(parts, key=lambda part: np.linalg.norm(part.mean(axis=0) - world.home[i]))
        staying = parts[0] if leaving is parts[1] else parts[1]
        child = world.total
        world.total += 1
        world.parent.append(i)
        new[tuple(leaving.T)] = child
        world.home[child], world.home[i] = leaving.mean(axis=0), staying.mean(axis=0)
        world.want[child] = world.want[i] * [1.5, 1.0, 1.0]       # the newly independent one is a little more aggressive
        events.append({"type": "split", "who": i, "whom": child})

    # flee: break away from the least friendly neighbour and move the whole nation one cell outwards
    for i in alive:
        if action[i] != "flee" or i in fallen:
            continue
        threat = weakest(i)
        if threat is not None:
            new[(owner == i) & beside(threat) & (new == i)] = -1
        mine = new == i
        if not mine.any():
            continue
        out = world.home[i] - world.centre
        move = np.rint(out / max(np.abs(out).max(), 1e-9)).astype(int)        # one cell along the main direction; a diagonal move is fine
        landed = np.argwhere(mine) + move
        if move.any() and (landed >= 0).all() and (landed < np.array(owner.shape)).all():
            new[mine] = -1
            free = new[tuple(landed.T)] == -1                             # voxels that run into another nation are lost
            new[tuple(landed[free].T)] = i
            world.home[i] = world.home[i] + move
    world.owner = new

    # 4. Take stock: who died out and who left the continent; character and ties change with it
    after = np.bincount(new[new >= 0], minlength=MAX_TOTAL)
    new_shared, _ = borders(new, MAX_TOTAL)
    annexed = {e["whom"] for e in events if e["type"] == "annex"}
    for i in alive:
        if after[i] == 0 and i not in annexed:
            cause = ("conquered" if i in taken else "withered" if action[i] == "wither"
                     else "war" if any(i in pair for pair in wars) else "fled" if action[i] == "flee" else "gone")
            events.append({"type": "death", "who": i, "cause": cause, "by": taken.get(i)})
        elif after[i] > 0 and action[i] == "flee" and new_shared[i].sum() == 0 and i not in world.exiled:
            world.exiled.add(i)
            events.append({"type": "exile", "who": i})
    change = (after - size) / np.maximum(size, 1)
    want = world.want.copy()
    for i in alive:
        want[i, asked[i]] *= 0.6 if said[i] else 0.85         # what was just asked is wanted less for a while
    lost = np.array([after[i] < size[i] and i in taken for i in range(MAX_TOTAL)])
    want[:, 0] += 3.0 * np.maximum(-change, 0) * lost + 0.6 * lost    # territory taken: wants to attack more
    want[:, 1] += 3.0 * np.clip(change, 0, 1)                         # territory gained: wants to hold it more
    world.want = np.clip(memory * want + (1 - memory) * 1.0, 0.1, 6.0)

    favourite = {}
    for i in alive:                                           # the one tie each nation tends this turn
        friends = [j for j in alive if j != i and (min(i, j), max(i, j)) in ties
                   and (min(i, j), max(i, j)) not in fought]
        if friends:
            favourite[i] = max(friends, key=lambda j: (ties[(min(i, j), max(i, j))], shared[i, j]))
    for pair in list(world.ties):
        i, j = pair
        before = world.ties[pair]
        if after[i] == 0 or after[j] == 0:
            del world.ties[pair]
            continue
        if pair in fought:
            world.ties[pair] = max(before - 0.35, 0.0)
        elif pair in ties:
            chosen = (favourite.get(i) == j) + (favourite.get(j) == i)
            if chosen == 2:
                world.ties[pair] = before + 0.3 * (1.0 - before)      # chose each other: tightens fast
            elif chosen == 1:
                world.ties[pair] = before + 0.03 * (1.0 - before)     # one-sided: grows a little, slowly
            else:
                world.ties[pair] = before * 0.85                      # nobody tends it: fades
        elif new_shared[pair] == 0:
            world.ties[pair] = before * 0.7                           # no longer neighbours
        if before < ALLIED <= world.ties[pair]:
            events.append({"type": "ally", "who": i, "whom": j})
        elif world.ties[pair] < ALLIED <= before:
            events.append({"type": "rift", "who": i, "whom": j})
    for i in range(world.total):                              # newly touching neighbours start with no tie
        for j in range(i + 1, world.total):
            if new_shared[i, j] > 0 and (i, j) not in world.ties:
                world.ties[(i, j)] = 0.0

    listed = lambda values: [values.get(i) for i in range(world.total)]      # noqa: E731  as a list in order of nation number
    record = {
        "turn": world.turn + 1,
        "size": after[:world.total].tolist(),
        "asked": listed({i: ASK[a] for i, a in asked.items()}),
        "odds": listed({i: round(p, 3) for i, p in odds.items()}),           # probability of a yes before measurement
        "said": listed(said),
        "action": listed(action),
        "certainty": listed({i: round(float(np.linalg.norm(real[slot[i]])), 3) for i in alive}),
        "attacks": [[i, j] for i, j in target.items()],
        "ties": [[i, j, round(t, 2)] for (i, j), t in sorted(world.ties.items())
                 if t >= 0.05 and after[i] > 0 and after[j] > 0],
        "borders": [[i, j] for i in range(world.total) for j in range(i + 1, world.total) if new_shared[i, j] > 0],
        "home": [None if after[i] == 0 else np.round(np.argwhere(new == i).mean(axis=0), 1).tolist()
                 for i in range(world.total)],
        "exiled": sorted(world.exiled),
        "events": events,
        "wars": wars,
        "broken": broken,
    }
    world.turn += 1
    world.history.append(record)
    return record


def run(solid, k=12, turns=30, seed=0, reach=6.0, dice=None):
    """Evolve from a voxel grid for turns turns, stopping early if every nation has died out.
    Returns (world, the territory map at the end of each turn); number 0 is the one at founding."""
    world = found(solid, k, seed, dice=dice)
    frames = [world.owner.copy()]
    for _ in range(turns):
        step(world, seed=seed, reach=reach, dice=dice)
        frames.append(world.owner.copy())
        if not (world.owner >= 0).any():
            break
    return world, frames


def grooves(owner):
    """Carve a groove one cell wide along the borders between nations (removing the border layer on the side with the lower number), so the borders show even in a single-colour print."""
    cut = np.zeros(owner.shape, dtype=bool)
    for axis, step_ in _SHIFTS:
        other = _neighbour(owner, axis, step_)
        cut |= (owner >= 0) & (other >= 0) & (other > owner)
    out = owner.copy()
    out[cut] = -1
    return out

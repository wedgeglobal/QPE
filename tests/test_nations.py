"""Checks for Evolve: whether the quantum part has the properties quantum should have, and whether the territory rules are as stated.

Run:  python -m unittest discover -s tests -v
"""
import sys
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import nations   # noqa: E402


def ball(n=24, radius=8):
    grid = np.indices((n, n, n)) - (n - 1) / 2
    return (grid ** 2).sum(axis=0) <= radius ** 2


class QuantumTest(unittest.TestCase):
    def test_without_ties_every_nation_keeps_the_character_it_wants(self):
        want = [[1, 0, 0], [0, 2, 0], [0, 0, 3], [1, 1, 1]]
        got = nations.bloch(nations.prepare(want, {}), 4)
        np.testing.assert_allclose(got[:3], np.eye(3), atol=1e-9)
        np.testing.assert_allclose(got[3], np.ones(3) / np.sqrt(3), atol=1e-9)     # the three cannot all be at full
        np.testing.assert_allclose(np.linalg.norm(got, axis=1), 1.0, atol=1e-9)

    def test_the_tighter_two_nations_are_tied_the_less_each_knows_its_own_mind(self):
        lengths = []
        for tie in (0.0, 0.5, 1.0):
            psi = nations.prepare([[1, 0, 0], [1, 0, 0]], {(0, 1): tie})
            lengths.append(np.linalg.norm(nations.bloch(psi, 2), axis=1)[0])
        self.assertAlmostEqual(lengths[0], 1.0)
        self.assertAlmostEqual(lengths[1], np.cos(np.pi / 4), places=6)
        self.assertAlmostEqual(lengths[2], 0.0, places=6)

    def test_fully_tied_nations_answer_like_coins_but_always_together(self):
        psi = nations.prepare([[1, 0, 0], [1, 0, 0]], {(0, 1): 1.0})
        self.assertAlmostEqual(nations.agreement(psi, 2, 0, 1, [0, 0]), 1.0, places=6)
        rng = np.random.default_rng(3)
        answers = [nations.measure(psi, 2, [0, 0], rng) for _ in range(600)]
        self.assertAlmostEqual(np.mean([a for a, _ in answers]), 0.5, delta=0.08)   # one alone: a coin toss
        self.assertTrue(all(a == b for a, b in answers))                            # together: always the same
        # two nations with no tie give unrelated answers
        free = nations.prepare([[1, 0, 1], [1, 0, 1]], {})
        self.assertAlmostEqual(nations.agreement(free, 2, 0, 1, [0, 0]), 0.0, places=6)

    def test_a_neighbour_turns_and_shrinks_what_a_nation_wants(self):
        """The effect of the ZZ gate has a closed form: (x + iy) times (cos θ + i z_j sin θ) for each neighbour, with z unchanged. Compare it with the simulation."""
        want = np.array([[1.0, 0.4, 0.3], [0.2, 1.0, 0.8], [0.5, 0.5, 1.0]])
        ties = {(0, 1): 0.6, (0, 2): 0.3, (1, 2): 0.9}
        unit = want / np.linalg.norm(want, axis=1, keepdims=True)
        got = nations.bloch(nations.prepare(want, ties), 3)
        for i in range(3):
            xy = unit[i, 0] + 1j * unit[i, 1]
            for (a, b), tie in ties.items():
                if i in (a, b):
                    theta = tie * np.pi / 2
                    xy *= np.cos(theta) + 1j * unit[b if i == a else a, 2] * np.sin(theta)
            np.testing.assert_allclose(got[i], [xy.real, xy.imag, unit[i, 2]], atol=1e-9)

    def test_a_nation_asked_about_what_it_surely_wants_always_acts(self):
        psi = nations.prepare([[1, 0, 0], [0, 1, 0], [0, 0, 1]], {})
        rng = np.random.default_rng(0)
        for _ in range(20):
            self.assertEqual(nations.measure(psi, 3, [0, 1, 2], rng), [True, True, True])

    def test_too_many_nations_is_refused(self):
        with self.assertRaises(ValueError):
            nations.prepare(np.ones((21, 3)), {})


def world_of(owner, want, ties=None, unit=100.0):
    """Set up a world by hand: owner holds each nation's territory, want is each nation's wish to attack, defend and explore."""
    owner = np.asarray(owner, dtype=np.int8)
    k = len(want)
    wants = np.ones((nations.MAX_TOTAL, 3))
    wants[:k] = want
    home = np.full((nations.MAX_TOTAL, 3), np.nan)
    for i in range(k):
        home[i] = np.argwhere(owner == i).mean(axis=0)
    return nations.World(owner.copy(), k, wants, dict(ties or {}), np.zeros(owner.shape),
                         np.argwhere(owner >= 0).mean(axis=0), home, unit, [None] * k)


def until(make, wanted, seeds=300):
    """Measurement outcomes are random: try seed after seed until the nations do exactly wanted this turn. Returns (world, record)."""
    for seed in range(seeds):
        world = make()
        record = nations.step(world, seed=seed, reach=0.0)
        if record["action"] == wanted:
            return world, record
    raise AssertionError(f"Tried {seeds} seeds without getting {wanted}")


ATTACK, DEFEND, EXPLORE = [9.0, 0.01, 0.01], [0.01, 9.0, 0.01], [0.01, 0.01, 9.0]


class TerritoryTest(unittest.TestCase):
    def test_founding_gives_every_voxel_to_one_of_the_nations(self):
        solid = ball()
        world = nations.found(solid, 6, seed=1)
        np.testing.assert_array_equal(world.owner >= 0, solid)
        self.assertEqual(sorted(set(world.owner[solid].tolist())), list(range(6)))
        self.assertEqual((world.total, world.parent), (6, [None] * 6))
        shared, exposed = nations.borders(world.owner, 6)
        np.testing.assert_array_equal(shared, shared.T)
        self.assertTrue((exposed > 0).all(), "every block on a sphere has exposed faces")
        self.assertEqual(set(world.ties), {(i, j) for i in range(6) for j in range(i + 1, 6) if shared[i, j]})
        with self.assertRaises(ValueError):
            nations.found(solid, nations.MAX_ALIVE + 1)

    def test_the_same_seed_gives_the_same_history(self):
        a, frames_a = nations.run(ball(), k=6, turns=12, seed=5)
        b, frames_b = nations.run(ball(), k=6, turns=12, seed=5)
        self.assertEqual(a.history, b.history)
        np.testing.assert_array_equal(frames_a[-1], frames_b[-1])
        # the history of the first turns does not depend on how many turns are run in all: to stop at a turn, set the number of turns to it
        short, frames_s = nations.run(ball(), k=6, turns=5, seed=5)
        self.assertEqual(short.history, a.history[:5])
        np.testing.assert_array_equal(frames_s[-1], frames_a[5])
        _, frames_c = nations.run(ball(), k=6, turns=12, seed=6)
        self.assertFalse(np.array_equal(frames_a[-1], frames_c[-1]))

    def test_every_turn_is_a_question_a_probability_and_an_answer(self):
        world, frames = nations.run(ball(), k=6, turns=40, seed=4, reach=3.0)
        gone = set()
        for record, frame in zip(world.history, frames[1:]):
            total = len(record["size"])
            self.assertEqual(record["size"], np.bincount(frame[frame >= 0], minlength=total).tolist())
            self.assertLessEqual(sum(s > 0 for s in record["size"]), nations.MAX_ALIVE)
            for i in range(total):
                if record["action"][i] is None:
                    continue                               # already gone when this turn began, or only became independent this turn
                self.assertIn(record["asked"][i], nations.ASK)
                self.assertTrue(0.0 <= record["odds"][i] <= 1.0)
                self.assertTrue(0.0 <= record["certainty"][i] <= 1.0 + 1e-6)
                axis = nations.ASK.index(record["asked"][i])
                expected = (nations.YES if record["said"][i] else nations.NO)[axis]
                self.assertIn(record["action"][i], (expected, "waver") if expected == "split" else (expected,))
            for i, j in record["attacks"]:
                self.assertEqual(record["action"][i], "attack")
                self.assertNotEqual(i, j)
            self.assertFalse(gone & {i for i, s in enumerate(record["size"]) if s > 0}, "a dead nation does not come back")
            gone |= {i for i, s in enumerate(record["size"]) if s == 0}
        self.assertLessEqual(world.total, nations.MAX_TOTAL)
        self.assertEqual(len(world.parent), world.total)
        kinds = {e["type"] for record in world.history for e in record["events"]}
        self.assertIn("ally", kinds, "an alliance should have formed within forty turns")
        did = {a for record in world.history for a in record["action"] if a}
        self.assertTrue({"attack", "fortify", "grow", "flee", "wither"} <= did, did)

    def test_mutual_attack_opens_a_crack(self):
        owner = np.full((6, 6, 6), -1)
        owner[:3], owner[3:] = 0, 1
        world, record = until(lambda: world_of(owner, [ATTACK, ATTACK], {(0, 1): 0.0}), ["attack", "attack"])
        self.assertEqual(record["wars"], [[0, 1]])
        self.assertIn({"type": "war", "who": 0, "whom": 1}, record["events"])
        self.assertTrue((world.owner[2:4] == -1).all(), "both fronts are gone")
        self.assertTrue((world.owner[:2] == 0).all() and (world.owner[4:] == 1).all())
        self.assertLess(world.ties[(0, 1)], 0.01)

    def test_a_defence_holds_against_one_attacker_and_breaks_against_two(self):
        owner = np.full((9, 4, 4), -1)
        owner[:3], owner[3:6], owner[6:] = 0, 1, 2          # 1 sits between 0 and 2
        ties = {(0, 1): 0.0, (1, 2): 0.0}
        world, record = until(lambda: world_of(owner, [ATTACK, DEFEND, EXPLORE], ties, unit=20.0),
                              ["attack", "fortify", "grow"])
        self.assertEqual(int((world.owner == 1).sum()), 48, "against one attacker alone the defence holds")
        self.assertEqual(record["broken"], [])
        world, record = until(lambda: world_of(owner, [ATTACK, DEFEND, ATTACK], ties, unit=20.0),
                              ["attack", "fortify", "attack"])
        self.assertEqual(int((world.owner == 1).sum()), 16, "two nations attacking in the same turn take both fronts")
        self.assertEqual(record["broken"], [1])
        self.assertIn({"type": "breach", "who": [0, 2], "whom": 1}, record["events"])

    def test_a_nation_with_too_little_left_is_annexed_whole(self):
        owner = np.full((9, 4, 4), -1)
        owner[:6], owner[6:8] = 0, 1                         # 1 has only two layers, with one empty layer beside it
        world, record = until(lambda: world_of(owner, [ATTACK, EXPLORE], {(0, 1): 0.0}, unit=64.0),
                              ["attack", "grow"])
        self.assertIn({"type": "annex", "who": 0, "whom": 1}, record["events"])
        self.assertEqual(record["size"], [128, 0], "in the turn it is annexed, the grow it meant to do does not grow it back")
        self.assertFalse(any(e["type"] == "death" for e in record["events"]), "an annexed nation gets no separate death entry")
        self.assertEqual(world.ties, {})

    def test_two_tied_nations_that_both_answer_no_flee_apart(self):
        owner = np.full((12, 4, 4), -1)
        owner[4:6], owner[6:8] = 0, 1
        # at full tie each of the two looks like a coin toss, yet they are always the same: both attack or both flee
        seen = set()
        for seed in range(40):
            world = world_of(owner, [ATTACK, ATTACK], {(0, 1): 1.0})
            seen.add(tuple(nations.step(world, seed=seed, reach=0.0)["action"]))
        self.assertEqual(seen, {("attack", "attack"), ("flee", "flee")})
        world, record = until(lambda: world_of(owner, [ATTACK, ATTACK], {(0, 1): 1.0}), ["flee", "flee"])
        left, right = np.argwhere(world.owner == 0)[:, 0], np.argwhere(world.owner == 1)[:, 0]
        self.assertLess(left.max(), 4, "0 retreated outwards")
        self.assertGreater(right.min(), 7, "1 retreated the other way")
        self.assertEqual({e["type"] for e in record["events"]}, {"exile"}, "both nations left the continent")
        self.assertEqual(record["exiled"], [0, 1])

    def test_a_nation_that_answers_no_to_exploring_withers(self):
        owner = np.full((9, 9, 9), -1)
        owner[2:7, 2:7, 2:7] = 0
        world, record = until(lambda: world_of(owner, [[1.0, 0.01, 0.2]]), ["wither"])
        self.assertLess(record["size"][0], 125)
        self.assertEqual(int(world.owner[4, 4, 4]), 0, "the inside is still there")
        self.assertEqual(int(world.owner[2, 2, 2]), -1, "the corner that reaches furthest falls off first")
        # a very small nation is gone after withering once
        tiny = np.full((5, 5, 5), -1)
        tiny[2, 2, 2] = 0
        world, record = until(lambda: world_of(tiny, [[1.0, 0.01, 0.2]]), ["wither"])
        self.assertEqual(record["size"], [0])
        self.assertIn({"type": "death", "who": 0, "cause": "withered", "by": None}, record["events"])

    def test_an_overgrown_nation_that_answers_no_to_defending_splits(self):
        owner = np.full((12, 6, 6), -1)
        owner[1:11, 1:5, 1:5] = 0                            # 160 cells, twice the size a nation should have
        world, record = until(lambda: world_of(owner, [[1.0, 0.25, 0.01]], unit=80.0), ["split", None])
        self.assertEqual((world.total, world.parent), (2, [None, 0]))
        self.assertIn({"type": "split", "who": 0, "whom": 1}, record["events"])
        self.assertEqual(sum(record["size"]), 160)
        self.assertGreaterEqual(min(record["size"]), 24)
        # one that is not large enough cannot split
        world, record = until(lambda: world_of(owner, [[1.0, 0.25, 0.01]], unit=200.0), ["waver"])
        self.assertEqual(world.total, 1)

    def test_a_nation_cultivates_one_close_tie_and_the_rest_fade(self):
        world, _ = nations.run(ball(), k=6, turns=30, seed=3, reach=0.0)
        close = [pair for pair, tie in world.ties.items() if tie >= nations.ALLIED]
        self.assertGreater(len(close), 0, "allies should have formed within thirty turns")
        partners = np.bincount(np.array(close).ravel())
        self.assertLessEqual(int(partners.max()), 2, "a nation has few firm allies")
        self.assertLess(len(close), len(world.ties), "not close to every neighbour")

    def test_grooves_separate_the_nations(self):
        owner = np.full((6, 6, 6), -1, dtype=np.int8)
        owner[:3], owner[3:] = 0, 1
        cut = nations.grooves(owner)
        self.assertTrue((cut[2] == -1).all() and (cut[3] == 1).all() and (cut[:2] == 0).all())
        shared, _ = nations.borders(cut, 2)
        self.assertEqual(shared.sum(), 0)


if __name__ == "__main__":
    unittest.main()

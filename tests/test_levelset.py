"""Checks for the VDB-style level-set operations, on shapes such as a sphere whose correct answer is known.

Run:  python -m unittest discover -s tests -v
"""
import sys
import unittest
from pathlib import Path

import numpy as np
import trimesh

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))

import emulator   # noqa: E402
import levelset   # noqa: E402
import pipeline   # noqa: E402

RADIUS = 30.0


def radius_of(mesh, transform):
    """For a model in grid coordinates, the mean distance from its vertices to the sphere's centre and its spread, converted back to model units."""
    scale = float(transform[0, 0])
    r = np.linalg.norm(mesh.vertices - transform[:3, 3], axis=1) / scale
    return float(r.mean()), float(r.std())


class LevelSetTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.sphere = trimesh.creation.icosphere(subdivisions=5, radius=RADIUS)
        cls.grid, cls.scale, cls.t = pipeline.mesh_to_grid(cls.sphere, n=32)
        cls.voxel = 1.0 / cls.scale                    # model units per quantum-grid cell
        cls.ls = levelset.from_mesh(cls.sphere, cls.t, 32, refine=2)

    def test_surface_is_placed_to_a_fraction_of_a_voxel(self):
        for refine in (1, 2, 4):
            ls = levelset.from_mesh(self.sphere, self.t, 32, refine)
            mesh = levelset.to_mesh(ls)
            mean, spread = radius_of(mesh, self.t)
            self.assertAlmostEqual(mean, RADIUS, delta=0.1 * self.voxel, msg=f"refine {refine}")
            self.assertLess(spread, 0.1 * self.voxel)
            self.assertTrue(mesh.is_watertight)
            self.assertGreater(mesh.volume, 0, "normals should point outwards")
        # at the same resolution, surfacing 0/1 voxels is far worse
        binary, _ = pipeline.grid_to_mesh(self.grid, level=0.5)
        mean, spread = radius_of(binary, self.t)
        self.assertGreater(abs(mean - RADIUS) + spread, 0.4 * self.voxel)

    def test_thin_walled_model_keeps_its_volume_at_every_refinement(self):
        """The cup wall is just over one cell thick. Pinholes left by surface sampling once made the fill fail and lost half the volume."""
        cup = pipeline.make_test_cup()
        scale, t = pipeline.placement(cup, 32, pad=2)
        exact = cup.volume * scale ** 3
        for refine in (2, 4, 8):
            ls = levelset.from_mesh(cup, t, 32, refine)
            inside = float((ls.sdf < 0).sum()) / refine ** 3
            self.assertAlmostEqual(inside, exact, delta=0.04 * exact, msg=f"refine {refine}")
            self.assertAlmostEqual(float(levelset.coverage(ls).sum()), exact, delta=0.03 * exact,
                                   msg=f"refine {refine}")
            mesh = levelset.to_mesh(ls)
            self.assertTrue(mesh.is_watertight)
            self.assertEqual(len(mesh.split(only_watertight=False)), 1, f"refine {refine}: the cup should be one whole piece")

    def test_only_the_active_box_is_stored(self):
        ls = levelset.from_mesh(trimesh.creation.icosphere(subdivisions=4, radius=10.0),
                                np.diag([0.5, 0.5, 0.5, 1.0]) + np.array([[0, 0, 0, 16]] * 3 + [[0] * 4]), 32, 4)
        self.assertLess(ls.sdf.size, 0.2 * 128 ** 3)
        self.assertTrue(all(o > 0 for o in ls.origin))

    def test_fit_trims_spare_room_and_adds_room_to_grow(self):
        tight = levelset.fit(self.ls, 2)
        self.assertLess(tight.sdf.size, self.ls.sdf.size)
        mean, _ = radius_of(levelset.to_mesh(tight), self.t)
        self.assertAlmostEqual(mean, RADIUS, delta=0.1 * self.voxel)
        # the box leaves only 2 cells of room but must thicken by 6: without extending, the sphere would be cut flat by the box
        grown = levelset.to_mesh(levelset.offset(levelset.fit(tight, 8), 6.0))
        mean, spread = radius_of(grown, self.t)
        self.assertAlmostEqual(mean, RADIUS + 6 * self.voxel / 2, delta=0.3 * self.voxel)
        self.assertLess(spread, 0.2 * self.voxel)
        roomy = levelset.fit(tight, 500)
        self.assertEqual(roomy.sdf.shape, (64, 64, 64), "never beyond the whole fine grid")

    def test_rebuilding_again_and_again_does_not_roughen_the_surface(self):
        sdf = self.ls.sdf
        for _ in range(12):
            sdf = levelset.rebuild(sdf)
        mean, spread = radius_of(levelset.to_mesh(self.ls.with_sdf(sdf)), self.t)
        self.assertAlmostEqual(mean, RADIUS, delta=0.05 * self.voxel)
        self.assertLess(spread, 0.05 * self.voxel)

    def test_distance_is_accurate_across_the_band(self):
        idx = np.argwhere(np.abs(self.ls.sdf) < 3)
        pos = (idx + np.array(self.ls.origin) + 0.5) / 2 - 0.5
        exact = (np.linalg.norm(pos - self.t[:3, 3], axis=1) - RADIUS * self.scale) * 2
        error = self.ls.sdf[tuple(idx.T)] - exact
        for side in ((exact > 1) & (exact < 2), (exact < -1) & (exact > -2)):
            self.assertLess(abs(float(error[side].mean())), 0.08, "it should also be accurate more than one cell from the surface in the narrow band")

    def test_coverage_has_the_true_volume_and_binary_voxels_are_fat(self):
        scale, t = pipeline.placement(self.sphere, 32, pad=2)
        ls = levelset.from_mesh(self.sphere, t, 32, 4)
        cover = levelset.coverage(ls)
        exact = 4 / 3 * np.pi * (RADIUS * scale) ** 3
        self.assertEqual(cover.shape, (32, 32, 32))
        self.assertTrue(0 <= cover.min() and cover.max() <= 1)
        self.assertAlmostEqual(float(cover.sum()), exact, delta=0.01 * exact)
        self.assertGreater(float(self.grid.sum()), 1.1 * exact, "0/1 voxelising is clearly too fat")
        self.assertAlmostEqual(levelset.fatness(ls, cover), 0.0, delta=0.05)
        self.assertGreater(levelset.fatness(self.ls, self.grid), 0.4)
        mean, spread = radius_of(pipeline.grid_to_mesh(cover, level=0.5)[0], t)
        self.assertAlmostEqual(mean, RADIUS, delta=0.1 / scale)

    def test_a_symmetric_blur_barely_moves_the_surface(self):
        """An ordinary blur is symmetric on both sides, so the surface should not be pushed away. A 0/1 input is too fat, and without alignment all that is pushed is that offset."""
        scale, t = pipeline.placement(self.sphere, 32, pad=2)
        ls = levelset.from_mesh(self.sphere, t, 32, 4)
        for label, grid, base, tr in (("coverage", levelset.coverage(ls), ls, t),
                                      ("binary", self.grid, levelset.from_mesh(self.sphere, self.t, 32, 4), self.t)):
            blurred = pipeline.normalize(emulator.mock_blur(grid, sigma=1.0), grid.sum())
            for amount in (1.0, 3.0):
                mesh = levelset.to_mesh(levelset.advect(base, blurred, grid, amount, "threshold"))
                mean, spread = radius_of(mesh, tr)
                self.assertAlmostEqual(mean, RADIUS, delta=0.2 / float(tr[0, 0]), msg=f"{label} amount {amount}")
                self.assertLess(spread, 0.08 / float(tr[0, 0]), f"{label} amount {amount}")

    def test_rebuild_restores_a_distance_field_without_moving_the_surface(self):
        distorted = self.ls.with_sdf(self.ls.sdf * 3.0)
        fixed = levelset.rebuild(distorted.sdf)
        near = np.abs(fixed) < 2
        slopes = np.linalg.norm(np.gradient(fixed), axis=0)[near]
        self.assertAlmostEqual(float(np.median(slopes)), 1.0, delta=0.1)
        mean, _ = radius_of(levelset.to_mesh(self.ls.with_sdf(fixed)), self.t)
        self.assertAlmostEqual(mean, RADIUS, delta=0.1 * self.voxel)

    def test_the_quick_tidy_matches_the_full_rebuild_near_the_surface(self):
        """The narrow-band rebuild used when moving the surface step by step: as accurate as the full rebuild near the surface, only the sign far away."""
        distorted = self.ls.sdf * 3.0
        quick, full = levelset._tidy(distorted), levelset.rebuild(distorted)
        near = np.abs(full) < 2.5
        self.assertLess(float(np.abs(quick - full)[near].mean()), 0.03)
        self.assertLess(float(np.abs(quick - full)[near].max()), 0.3)
        np.testing.assert_array_equal(quick < 0, full < 0)
        self.assertEqual(float(np.abs(quick).max()), float(levelset.REACH))
        mean, spread = radius_of(levelset.to_mesh(self.ls.with_sdf(quick)), self.t)
        self.assertAlmostEqual(mean, RADIUS, delta=0.1 * self.voxel)
        self.assertLess(spread, 0.1 * self.voxel)

    def test_advection_follows_the_surface_far_beyond_its_first_box_and_stops_when_it_arrives(self):
        """A small sphere is drawn to a much larger sphere. The box must follow the surface; once there, the remaining steps are not run."""
        small = trimesh.creation.icosphere(subdivisions=4, radius=RADIUS * 0.3)
        start = levelset.from_mesh(small, self.t, 32, 2)
        self.assertLess(max(start.sdf.shape), 44, "at first the box only encloses the small sphere")
        occupancy, _, _ = self._grid_of(small)
        target, _, _ = self._grid_of(self.sphere)
        tidies = []
        original = levelset._tidy
        levelset._tidy = lambda sdf: (tidies.append(1), original(sdf))[1]
        try:
            arrived = levelset.advect(start, target, occupancy, 24.0, "threshold")
            used = len(tidies)
            del tidies[:]
            late = levelset.advect(start, target, occupancy, 150.0, "threshold")
        finally:
            levelset._tidy = original
        for moved in (arrived, late):
            mean, spread = radius_of(levelset.to_mesh(moved), self.t)
            self.assertAlmostEqual(mean, RADIUS, delta=0.5 * self.voxel)
            self.assertLess(spread, 0.3 * self.voxel)
        self.assertGreater(min(arrived.sdf.shape), 56, "the box grew along")
        self.assertLess(len(tidies), used + 6, "six times the amount should not take many more steps")

    def test_offset_moves_the_surface_by_that_many_fine_voxels(self):
        fine = self.voxel / 2
        for distance in (2.0, -3.0):
            mean, spread = radius_of(levelset.to_mesh(levelset.offset(self.ls, distance)), self.t)
            self.assertAlmostEqual(mean, RADIUS + distance * fine, delta=0.2 * fine, msg=f"offset {distance}")
            self.assertLess(spread, 0.2 * fine)

    def test_open_and_close_leave_a_sphere_alone(self):
        fine = self.voxel / 2
        for op in (levelset.close, levelset.open_):
            mean, _ = radius_of(levelset.to_mesh(op(self.ls, 2.0)), self.t)
            self.assertAlmostEqual(mean, RADIUS, delta=0.25 * fine)

    def test_close_fills_a_narrow_gap(self):
        sdf = np.full((40, 40, 40), 5.0, dtype=np.float32)
        x = np.arange(40, dtype=np.float32)[:, None, None]
        slab = np.maximum(np.abs(x - 12) - 4, 0) - 0.5            # two slabs, 3 cells apart
        other = np.maximum(np.abs(x - 24) - 4, 0) - 0.5
        ls = levelset.LevelSet(levelset.rebuild(np.minimum(slab, other) + 0 * sdf), (0, 0, 0), 40, 1)
        self.assertGreater(ls.sdf[18, 20, 20], 0, "the gap is empty at first")
        self.assertLess(levelset.close(ls, 3.0).sdf[18, 20, 20], 0, "after closing the gap is filled")
        self.assertGreater(levelset.close(ls, 3.0).sdf[2, 20, 20], 0, "the outside is not filled")

    def test_smoothing_rounds_corners_and_keeps_flat_faces(self):
        box = trimesh.creation.box(extents=[40, 40, 40])
        _, _, t = pipeline.mesh_to_grid(box, n=32)
        ls = levelset.from_mesh(box, t, 32, 2)
        before = levelset.to_mesh(ls)
        for kind in ("gaussian", "mean", "median", "curvature"):
            after = levelset.to_mesh(levelset.smooth(ls, kind, 2.0))
            self.assertTrue(after.is_watertight, kind)
            self.assertLess(after.volume, before.volume, f"{kind}: corners are rounded, so the volume should shrink")
            self.assertGreater(after.volume, 0.85 * before.volume, f"{kind}: but not by too much")
            self.assertAlmostEqual(after.extents[0], before.extents[0], delta=1.0, msg=f"{kind}: flat faces hardly move")
        self.assertIs(levelset.smooth(ls, "none", 2.0), ls)

    def test_upsample_matches_the_fine_grid_positions(self):
        ramp = np.broadcast_to(np.arange(8, dtype=np.float32)[:, None, None], (8, 8, 8)).copy()
        fine = levelset.upsample(ramp, 4, (8, 8, 8), (12, 12, 12))
        want = (np.arange(8, 20) + 0.5) / 4 - 0.5            # the centre of fine cell j in quantum-grid coordinates
        np.testing.assert_allclose(fine[:, 3, 5], want, atol=1e-5)
        np.testing.assert_array_equal(levelset.upsample(ramp, 1, (2, 0, 0), (3, 8, 8))[:, 0, 0], [2, 3, 4])

    def test_no_quantum_effect_means_no_movement(self):
        for field in ("difference",):
            self.assertIs(levelset.advect(self.ls, self.grid, self.grid, 4.0, field), self.ls)
        self.assertIs(levelset.advect(self.ls, self.grid * 0.5, self.grid, 0.0), self.ls)

    def test_difference_field_grows_where_density_was_added(self):
        grown = np.clip(self.grid + np.roll(self.grid, 2, axis=0), 0, 1)     # the quantum result has one extra layer on the +x side
        moved = levelset.to_mesh(levelset.advect(self.ls, grown, self.grid, 3.0, "difference"))
        before = levelset.to_mesh(self.ls)
        self.assertGreater(moved.bounds[1][0], before.bounds[1][0] + 0.5, "the +x side should grow outwards")
        self.assertAlmostEqual(moved.bounds[0][0], before.bounds[0][0], delta=0.3, msg="the -x side should not move")

    def test_threshold_field_pulls_the_surface_toward_the_quantum_iso_surface(self):
        small = trimesh.creation.icosphere(subdivisions=4, radius=RADIUS * 0.6)
        target = pipeline.mesh_to_grid(small, n=32)[0] * 0          # placeholder
        target, _, _ = self._grid_of(small)
        r = [radius_of(levelset.to_mesh(levelset.advect(self.ls, target, self.grid, a, "threshold")), self.t)[0]
             for a in (0.0, 2.0, 6.0)]
        self.assertGreater(r[0], r[1])
        self.assertGreater(r[1], r[2])
        self.assertGreater(r[2], RADIUS * 0.6 - self.voxel, "it does not shrink past the level's surface")

    def _grid_of(self, mesh):
        """Voxelise another model at the same grid position as self.grid."""
        ls = levelset.from_mesh(mesh, self.t, 32, 1)
        full = np.zeros((32, 32, 32), dtype=np.float32)
        box = tuple(slice(o, o + s) for o, s in zip(ls.origin, ls.sdf.shape))
        full[box] = np.clip(0.5 - ls.sdf, 0, 1)
        return full, None, None

    def test_gradient_field_is_a_vector_advection(self):
        quantum = pipeline.normalize(emulator.quantum_blur(self.grid, strength=0.3), self.grid.sum())
        moved = levelset.advect(self.ls, quantum, self.grid, 1.0, "gradient")
        self.assertEqual(moved.sdf.shape, self.ls.sdf.shape)
        self.assertFalse(np.allclose(moved.sdf, self.ls.sdf, atol=0.1))

    def test_density_iso_surface(self):
        quantum = pipeline.normalize(emulator.mock_blur(self.grid, sigma=1.0), self.grid.sum())
        for refine in (1, 4):
            mesh = levelset.to_mesh(levelset.from_density(quantum, 0.5, refine))
            mean, _ = radius_of(mesh, self.t)
            self.assertAlmostEqual(mean, RADIUS, delta=0.7 * self.voxel)
            self.assertTrue(mesh.is_watertight)
        with self.assertRaises(ValueError):
            levelset.from_density(quantum, 1.01, 1)

    def test_open_bottom_model_is_solid_when_capped(self):
        dome = trimesh.creation.icosphere(subdivisions=4, radius=RADIUS)
        dome.update_faces(dome.triangles_center[:, 2] > -18)
        dome.remove_unreferenced_vertices()
        _, _, t = pipeline.mesh_to_grid(dome, n=32)
        capped = levelset.to_mesh(levelset.from_mesh(dome, t, 32, 2, fill="capped"))
        shell = levelset.to_mesh(levelset.from_mesh(dome, t, 32, 2, fill="none"))
        self.assertTrue(capped.is_watertight)
        self.assertGreater(capped.volume, 3 * shell.volume, "capped and filled, the volume should be much larger")

    def test_vanished_surface_and_bad_options_are_errors(self):
        with self.assertRaises(ValueError):
            levelset.to_mesh(levelset.offset(self.ls, -200.0))
        with self.assertRaises(ValueError):
            levelset.advect(self.ls, self.grid, self.grid, 1.0, "sideways")
        with self.assertRaises(ValueError):
            levelset.smooth(self.ls, "sharpen", 1.0)


if __name__ == "__main__":
    unittest.main()

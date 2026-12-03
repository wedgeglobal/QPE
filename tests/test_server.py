"""Walk through every endpoint the interface calls; the Atlas path runs against a local fake service.

Every file is written to a temporary folder, never touching the project's input/, grids/, output/ or the real API key.
"""
import io
import json
import os
import struct
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import emulator                              # noqa: E402
import pipeline                              # noqa: E402
import qrng                                  # noqa: E402
import server                                # noqa: E402
import tiling                                # noqa: E402
from fake_atlas import TEST_KEY, FakeAtlas   # noqa: E402


def parse_mesh(data):
    nv, nf = struct.unpack_from("<II", data, 0)
    assert len(data) == 8 + nv * 12 + nf * 12
    verts = np.frombuffer(data, dtype="<f4", count=nv * 3, offset=8).reshape(-1, 3)
    faces = np.frombuffer(data, dtype="<u4", count=nf * 3, offset=8 + nv * 12).reshape(-1, 3)
    return verts, faces


class ServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        root = Path(cls.tmp.name)
        server.HOME = root / "home"
        server.INPUT, server.GRIDS, server.OUTPUT = root / "input", root / "grids", root / "output"
        for d in (server.INPUT, server.GRIDS, server.OUTPUT):
            d.mkdir()
        os.environ.pop("MOTH_API_KEY", None)
        cls.fake = FakeAtlas().start()
        server.ATLAS_BASE = cls.fake.base
        server.ATLAS_POLL = 0.02
        server.atlas.RETRY_SCALE = 0.005
        cls.c = server.app.test_client()

    @classmethod
    def tearDownClass(cls):
        cls.fake.stop()
        cls.tmp.cleanup()

    def setUp(self):
        server.S = server.State()
        self.fake.bare_result = self.fake.fail_jobs = False
        self.fake.max_values, self.fake.throttle, self.fake.polls_needed = None, 0, 3
        self.fake.stale_list = False
        self.fake.qrng_bytes, self.fake.gate_qpu = None, False
        for old in server.GRIDS.glob("atlas_qrng_*.json"):        # random bytes and unfinished jobs left by the previous test
            old.unlink()
        (server.HOME / "limits.json").unlink(missing_ok=True)
        self.c.delete("/api/key")

    def post(self, path, data=None, expect=200):
        r = self.c.post(path, json=data or {})
        if r.status_code != expect:
            self.fail(f"{path} → {r.status_code} (expected {expect}): {r.get_data()[:300].decode('utf-8', 'replace')}")
        return r

    @staticmethod
    def unpack(response):
        """Restore the compact format (the box that holds something, one byte per number) to the whole block, as the interface does."""
        meta = json.loads(response.headers["X-Meta"])
        full = np.zeros((meta["n"],) * 3, dtype=np.float32)
        box = tuple(slice(a, b) for a, b in meta["box"])
        full[box] = np.frombuffer(response.data, dtype=np.uint8).reshape(full[box].shape) / 255.0
        return full

    def ready(self, n=32):
        self.post("/api/model/test-cup")
        return self.post("/api/voxelize", {"n": n}).get_json()

    def wait_for_job(self, job_id):
        for _ in range(400):
            job = self.c.get(f"/api/process/{job_id}").get_json()
            if job["status"] != "running":
                return job
            time.sleep(0.02)
        self.fail("The Atlas job never finished")

    # ── Local pipeline ──

    def test_full_local_flow(self):
        model = self.post("/api/model/test-cup").get_json()
        self.assertTrue(model["watertight"])
        self.assertEqual(model["name"], "test_cup")
        self.assertTrue((server.INPUT / "test_cup.stl").exists())

        r = self.c.get("/api/model/mesh")
        verts, faces = parse_mesh(r.data)
        self.assertEqual(len(faces), model["faces"])

        grid = self.post("/api/voxelize", {"n": 32, "pad": 2, "fill": True}).get_json()
        self.assertEqual((grid["n"], grid["total"]), (32, 32 ** 3))
        self.assertEqual(grid["tiles"]["cube"], {"shape": [32, 32, 32], "jobs": 1, "total": 1})
        self.assertGreater(grid["solid"], 500)
        # after transform the original model should land exactly within the range of the solid cells
        t = np.array(grid["transform"])
        placed = (np.c_[verts, np.ones(len(verts))] @ t.T)[:, :3]
        self.assertGreaterEqual(placed.min(), 1.4)
        self.assertLessEqual(placed.max(), 29.6)

        r = self.c.get("/api/grid/input")
        raw = np.frombuffer(r.data, dtype="<f4")
        self.assertEqual(raw.size, 32 ** 3)
        self.assertEqual(int(raw.sum()), grid["solid"])

        done = self.post("/api/process", {"mode": "emulator", "strength": 0.3, "run": "r 1"}).get_json()
        self.assertEqual(done["status"], "done")
        self.assertEqual(done["meta"]["run"], "r_1")
        r = self.c.get("/api/grid/processed")
        meta = json.loads(r.headers["X-Meta"])
        self.assertEqual(meta["proc"]["mode"], "emulator")
        processed = np.frombuffer(r.data, dtype="<f4")
        self.assertLess(float(processed.min()), 1e-3)
        self.assertAlmostEqual(float(processed.max()), 1.0)

        r = self.post("/api/mesh", {"level": 0.4, "smooth": 5, "keep": "largest", "height": 120})
        report = json.loads(r.headers["X-Meta"])
        verts, faces = parse_mesh(r.data)
        self.assertEqual(report["faces"], len(faces))
        self.assertTrue(report["watertight"])
        self.assertAlmostEqual(report["extents"][2], 120, delta=0.2)
        self.assertTrue(-1 <= verts.min() and verts.max() <= 32, "the preview model should be in grid coordinates")

        out = self.post("/api/export", {"level": 0.4, "smooth": 5, "height": 120}).get_json()
        self.assertEqual(out["file"], "r_1_emulator_n32_L040.stl")
        exported = pipeline.load_mesh(server.OUTPUT / out["file"])
        self.assertAlmostEqual(float(exported.extents[2]), 120, delta=0.2)
        sidecar = json.loads((server.OUTPUT / "r_1_emulator_n32_L040.json").read_text(encoding="utf-8"))
        self.assertEqual(sidecar["process"]["params"]["strength"], 0.3)
        # formats can be chosen, and the settings file left out
        some = self.post("/api/export", {"level": 0.4, "smooth": 5, "height": 120, "formats": ["obj", "glb", "bogus"], "sidecar": False}).get_json()
        self.assertEqual(some["files"], ["r_1_emulator_n32_L040.obj", "r_1_emulator_n32_L040.glb"])
        self.assertAlmostEqual(float(pipeline.load_mesh(server.OUTPUT / some["files"][1]).extents[2]), 120, delta=0.2)
        r = self.c.get(f"/api/download/{out['file']}")
        self.assertEqual(r.status_code, 200)
        r.close()

        state = self.c.get("/api/state").get_json()
        self.assertEqual(state["grid"]["n"], 32)
        self.assertEqual(state["processed"]["mode"], "emulator")

    def test_every_grid_size_and_mode(self):
        self.post("/api/model/test-cup")
        for n in (16, 32, 64, 128):
            tiles = self.post("/api/voxelize", {"n": n}).get_json()["tiles"]
            self.assertEqual(tiles["cube"]["jobs"] > 1, n > 32)
            for body in ({"mode": "gaussian", "sigma": 1.0},
                         {"mode": "emulator", "strength": 0.5, "reach": 0.2, "style": "xy", "axes": [0, 2]},
                         {"mode": "emulator", "strength": 0.3, "tiling": "layers"},
                         {"mode": "emulator", "strength": 0.4, "shots": 200000}):
                self.post("/api/process", body)
                report = json.loads(self.post("/api/mesh", {"level": 0.5}).headers["X-Meta"])
                self.assertGreater(report["faces"], 0, f"n={n} {body}")

    def test_voxelize_clears_the_processed_result(self):
        self.ready()
        self.post("/api/process", {"mode": "gaussian"})
        self.post("/api/voxelize", {"n": 16})
        self.assertEqual(self.c.get("/api/grid/processed").status_code, 404)
        self.post("/api/mesh", {"level": 0.5}, expect=400)

    def test_upload_and_orient(self):
        stl = pipeline.make_test_cup().export(file_type="stl")
        r = self.c.post("/api/model/upload", data={"file": (io.BytesIO(stl), "été tasse.stl"), "up": "+z"})
        self.assertEqual(r.status_code, 200, r.get_data(as_text=True))
        self.assertEqual(r.get_json()["name"], "été_tasse")
        self.assertAlmostEqual(r.get_json()["extents"][2], 90, delta=0.5)
        turned = self.post("/api/model/orient", {"up": "+y"}).get_json()
        self.assertAlmostEqual(turned["extents"][1], 90, delta=0.5)
        self.assertEqual(turned["up"], "+y")

    def test_models_already_in_input_can_be_reopened(self):
        self.post("/api/model/test-cup")
        names = [m["name"] for m in self.c.get("/api/models").get_json()]
        self.assertIn("test_cup.stl", names)
        opened = self.post("/api/model/open", {"name": "test_cup.stl", "up": "+y"}).get_json()
        self.assertEqual((opened["name"], opened["up"]), ("test_cup", "+y"))
        self.assertAlmostEqual(opened["extents"][1], 90, delta=0.5)
        self.post("/api/model/open", {"name": "../app/server.py"}, expect=400)
        self.post("/api/model/open", {"name": "missing.stl"}, expect=400)

    def test_fill_modes(self):
        self.post("/api/model/test-cup")
        for fill in ("holes", "capped", "none", True, False):
            self.post("/api/voxelize", {"n": 16, "fill": fill})
        self.assertEqual(self.post("/api/voxelize", {"n": 16, "fill": "capped"}).get_json()["fill"], "capped")
        self.post("/api/voxelize", {"n": 16, "fill": "solid"}, expect=400)

    def test_compact_grid_is_the_same_data_in_far_fewer_bytes(self):
        self.ready(64)
        plain = self.c.get("/api/grid/input")
        small = self.c.get("/api/grid/input?compact=1")
        grid = np.frombuffer(plain.data, dtype="<f4").reshape(64, 64, 64)
        np.testing.assert_array_equal(self.unpack(small), grid)
        self.assertLess(len(small.data), len(plain.data) / 4)
        self.post("/api/process", {"mode": "emulator", "strength": 0.3})
        processed = np.frombuffer(self.c.get("/api/grid/processed").data, dtype="<f4").reshape(64, 64, 64)
        r = self.c.get("/api/grid/processed?compact=1")
        np.testing.assert_allclose(self.unpack(r), processed, atol=1 / 255)
        self.assertEqual(json.loads(r.headers["X-Meta"])["proc"]["mode"], "emulator")

    def test_coverage_voxelisation(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.post("/api/model/test-cup")
        binary = self.post("/api/voxelize", {"n": 32, "values": "binary"}).get_json()
        info = self.post("/api/voxelize", {"n": 32, "values": "coverage"}).get_json()
        self.assertEqual((binary["values"], info["values"]), ("binary", "coverage"))
        self.assertLess(info["solid"], 0.8 * binary["solid"], "a thin-walled cup gets much fatter under 0/1 voxelising")
        grid = np.frombuffer(self.c.get("/api/grid/input").data, dtype="<f4")
        self.assertTrue(((grid > 0.05) & (grid < 0.95)).any(), "there should be cells that are neither 0 nor 1")
        np.testing.assert_allclose(self.unpack(self.c.get("/api/grid/input?compact=1")).ravel(), grid, atol=1 / 255)

        self.post("/api/process", {"mode": "emulator", "strength": 0.3})
        plain = json.loads(self.post("/api/mesh", {"level": 0.5}).headers["X-Meta"])
        # the cup wall is just over one cell thick and mostly falls below 0.5 after the blur; use a lower level and a smaller push
        moved = json.loads(self.post("/api/mesh", {"method": "advect", "refine": 4, "amount": 0.5,
                                                   "level": 0.3}).headers["X-Meta"])
        self.assertEqual(moved["field"], "threshold")
        gone = self.post("/api/mesh", {"method": "advect", "refine": 4, "amount": 0.5, "grow": -8}, expect=400)
        self.assertIn("surface vanished", gone.get_json()["error"])
        self.assertGreater(moved["faces"], plain["faces"])

        # fractions can be handed to Atlas too
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "cover"}).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        sent = np.array(list(self.fake.jobs.values())[-1]["params"]["values"])
        self.assertTrue(((sent > 0.05) & (sent < 0.95)).any())
        self.assertEqual(self.c.get("/api/state").get_json()["grid"]["values"], "coverage")

    def test_level_set_route_to_a_mesh(self):
        self.ready(32)
        self.post("/api/process", {"mode": "emulator", "strength": 0.3})
        plain = json.loads(self.post("/api/mesh", {"level": 0.5}).headers["X-Meta"])
        self.assertEqual((plain["method"], plain["refine"]), ("threshold", 1))

        # with no push amount, Push Surface gives the original model itself, only finer
        r = self.post("/api/mesh", {"method": "advect", "refine": 4, "amount": 0})
        still = json.loads(r.headers["X-Meta"])
        verts, faces = parse_mesh(r.data)
        self.assertTrue(still["watertight"])
        self.assertEqual((still["method"], still["refine"], still["fine_voxel_mm"] < still["voxel_mm"]),
                         ("advect", 4, True))
        self.assertTrue(-1 <= verts.min() and verts.max() <= 32, "the preview model should be in quantum-grid coordinates")
        self.assertAlmostEqual(still["extents"][0] / still["extents"][2], 80 / 90, delta=0.03)
        self.assertGreater(len(faces), 4 * plain["faces"])

        moved = json.loads(self.post("/api/mesh", {"method": "advect", "refine": 4, "amount": 3,
                                                   "field": "difference"}).headers["X-Meta"])
        self.assertNotEqual(moved["faces"], still["faces"])
        for body in ({"refine": 2}, {"vfilter": "gaussian", "vwidth": 1.5}, {"grow": 1.0}, {"close": 1.5},
                     {"method": "advect", "refine": 2, "amount": 2, "field": "threshold", "vfilter": "curvature"},
                     {"method": "advect", "refine": 2, "amount": 1, "field": "gradient", "grow": 1, "close": 1}):
            report = json.loads(self.post("/api/mesh", {"level": 0.4, **body}).headers["X-Meta"])
            self.assertGreater(report["faces"], 0, body)

        thick = json.loads(self.post("/api/mesh", {"grow": 2.0}).headers["X-Meta"])
        self.assertGreater(thick["volume_cm3"], plain["volume_cm3"])

        out = self.post("/api/export", {"method": "advect", "refine": 4, "amount": 2.5, "level": 0.5}).get_json()
        self.assertEqual(out["file"], "run1_emulator_n32_L050_adv2.5_x4.stl")
        sidecar = json.loads((server.OUTPUT / "run1_emulator_n32_L050_adv2.5_x4.json").read_text(encoding="utf-8"))
        self.assertEqual((sidecar["mesh"]["method"], sidecar["mesh"]["amount"]), ("advect", 2.5))

        self.post("/api/mesh", {"refine": 3}, expect=400)
        self.post("/api/mesh", {"grow": -8.0}, expect=400)
        self.post("/api/voxelize", {"n": 64})
        self.post("/api/process", {"mode": "gaussian"})
        self.post("/api/mesh", {"refine": 8}, expect=400)          # 64 × 8 is over 256

    def test_helpful_errors(self):
        self.assertIn("model", self.post("/api/voxelize", expect=400).get_json()["error"])
        self.post("/api/process", {"mode": "emulator"}, expect=400)
        self.post("/api/model/orient", {"up": "+y"}, expect=400)
        self.post("/api/model/test-cup")
        self.post("/api/voxelize", {"n": 48}, expect=400)
        self.post("/api/voxelize", {"n": 32})
        self.post("/api/process", {"mode": "emulator", "axes": []}, expect=400)
        self.post("/api/process", {"mode": "emulator", "style": "xz"}, expect=400)
        self.post("/api/process", {"mode": "nope"}, expect=400)
        self.post("/api/mesh", {"level": 0.5}, expect=400)
        r = self.c.post("/api/model/upload", data={"file": (io.BytesIO(b"hello"), "notes.txt")})
        self.assertEqual(r.status_code, 400)
        r = self.c.post("/api/model/upload", data={"file": (io.BytesIO(b"not a mesh"), "broken.stl")})
        self.assertEqual(r.status_code, 400)
        self.assertEqual(self.c.get("/api/process/nope").status_code, 404)

    def test_requests_from_other_sites_are_refused(self):
        r = self.c.post("/api/model/test-cup", headers={"Origin": "http://evil.example"})
        self.assertEqual(r.status_code, 403)
        r = self.c.get("/api/state", headers={"Host": "evil.example"})
        self.assertEqual(r.status_code, 403)

    # ── API key ──

    def test_key_is_stored_outside_the_project_and_never_echoed(self):
        self.assertFalse(self.c.get("/api/key").get_json()["set"])
        self.post("/api/key", {"key": ""}, expect=400)
        self.post("/api/key", {"key": "has space"}, expect=400)
        r = self.post("/api/key", {"key": f"  {TEST_KEY}\n"})
        status = r.get_json()
        self.assertEqual((status["set"], status["source"], status["hint"]), (True, "saved", TEST_KEY[-4:]))
        self.assertNotIn(TEST_KEY, r.get_data(as_text=True))
        self.assertNotIn(TEST_KEY, self.c.get("/api/state").get_data(as_text=True))
        self.assertTrue((server.HOME / "config.json").exists())
        self.assertTrue(self.post("/api/key/test").get_json()["ok"])
        self.assertFalse(self.c.delete("/api/key").get_json()["set"])
        self.post("/api/key/test", expect=502)

    def test_key_from_environment(self):
        os.environ["MOTH_API_KEY"] = TEST_KEY
        try:
            self.assertEqual(self.c.get("/api/key").get_json()["source"], "env")
            self.assertTrue(self.post("/api/key/test").get_json()["ok"])
        finally:
            del os.environ["MOTH_API_KEY"]

    def test_wrong_key_is_reported(self):
        self.post("/api/key", {"key": "moth_wrong_key_0000"})
        self.assertIn("401", self.post("/api/key/test", expect=502).get_json()["error"])
        self.ready(16)
        job = self.post("/api/process", {"mode": "atlas", "run": "wrongkey"}).get_json()
        job = self.wait_for_job(job["job_id"])
        self.assertEqual(job["status"], "failed")
        self.assertIn("401", job["error"])

    # ── Atlas ──

    def test_atlas_needs_a_key(self):
        self.ready(16)
        self.assertIn("API key", self.post("/api/process", {"mode": "atlas"}, expect=400).get_json()["error"])

    def test_atlas_flow_and_cache(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(32)
        before = self.fake.submits
        body = {"mode": "atlas", "strength": 0.35, "reach": 0.1, "axes": [0, 1], "run": "q1"}
        job = self.post("/api/process", body).get_json()
        self.assertEqual(job["status"], "running")
        job = self.wait_for_job(job["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertFalse(job["stale"])
        self.assertEqual(job["meta"]["mode"], "atlas")
        self.assertTrue(job["meta"]["job_id"])

        sent = list(self.fake.jobs.values())[-1]["params"]
        self.assertEqual(np.array(sent["values"]).shape, (32, 32, 32))
        self.assertEqual((sent["strength"], sent["reach"], sent["style"], sent["axes"]), (0.35, 0.1, "x", [0, 1]))
        self.assertNotIn("shots", sent)

        report = json.loads(self.post("/api/mesh", {"level": 0.4}).headers["X-Meta"])
        self.assertGreater(report["faces"], 0)
        out = self.post("/api/export", {"level": 0.4}).get_json()
        self.assertEqual(out["file"], "q1_atlas_n32_L040.stl")

        # the same settings again: read from the cache, nothing submitted
        again = self.post("/api/process", body).get_json()
        self.assertEqual(again["status"], "done")
        self.assertTrue(again["meta"]["cached"])
        self.assertEqual(self.fake.submits, before + 1)

        # another experiment name: submitted again
        job = self.post("/api/process", {**body, "run": "q2"}).get_json()
        self.assertEqual(self.wait_for_job(job["job_id"])["status"], "done")
        self.assertEqual(self.fake.submits, before + 2)

    def test_large_grid_is_sent_to_atlas_in_tiles(self):
        self.post("/api/key", {"key": TEST_KEY})
        info = self.ready(64)
        self.assertEqual(info["tiles"]["cube"], {"shape": [32, 32, 64], "jobs": 4, "total": 4})
        before = self.fake.submits
        body = {"mode": "atlas", "strength": 0.3, "style": "xy", "run": "tiled"}
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual((job["tiles_total"], job["tiles_done"], job["tiles_cached"]), (4, 4, 0))
        self.assertEqual(self.fake.submits, before + 4)
        self.assertEqual(job["meta"]["tiles"], {"mode": "cube", "shape": [32, 32, 64], "jobs": 4, "cached": 0})
        for sent in list(self.fake.jobs.values())[-4:]:
            self.assertEqual(np.array(sent["params"]["values"]).shape, (32, 32, 64))

        # the stitched result should match the local emulation tiled the same way (the fake service uses the local emulation)
        got = np.frombuffer(self.c.get("/api/grid/processed").data, dtype="<f4").reshape(64, 64, 64)
        grid = np.frombuffer(self.c.get("/api/grid/input").data, dtype="<f4").reshape(64, 64, 64)
        want = pipeline.normalize(
            emulator.quantum_blur_tiled(grid, (32, 32, 64), strength=0.3, style="xy"), grid.sum())
        np.testing.assert_allclose(got, want, atol=2e-3)
        self.post("/api/process", {"mode": "emulator", "strength": 0.3, "style": "xy"})
        local = np.frombuffer(self.c.get("/api/grid/processed").data, dtype="<f4").reshape(64, 64, 64)
        np.testing.assert_allclose(local, want, atol=1e-6)

        # once more: all four tiles come from the cache
        again = self.post("/api/process", body).get_json()
        self.assertEqual((again["status"], again["meta"]["cached"]), ("done", True))
        self.assertEqual(self.fake.submits, before + 4)

        self.assertIsNone(job["frontier"], "cubic tiles are not computed layer by layer")

        # switch to layer tiling: 4 new jobs again, each 64×64×16. The layer reached is reported, and only rises
        running = self.post("/api/process", {**body, "tiling": "layers"}).get_json()
        seen = [running["frontier"]]
        for _ in range(400):
            job = self.c.get(f"/api/process/{running['job_id']}").get_json()
            seen.append(job["frontier"])
            preview = self.c.get(f"/api/process/{running['job_id']}/preview")
            if preview.status_code == 200:
                seen.append(json.loads(preview.headers["X-Meta"])["frontier"])
            if job["status"] != "running":
                break
            time.sleep(0.01)
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(job["meta"]["tiles"]["shape"], [64, 64, 16])
        self.assertEqual(self.fake.submits, before + 8)
        self.assertEqual(seen, sorted(seen))
        self.assertTrue(set(seen) <= {0, 16, 32, 48, 64}, seen)
        self.assertEqual((seen[0], seen[-1]), (0, 64))

    def test_identical_and_uniform_tiles_are_not_submitted_twice(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(64)
        rng = np.random.default_rng(7)
        block = (rng.random((32, 32, 64)) > 0.5).astype(np.float32)
        mirrored = np.zeros((64, 64, 64), dtype=np.float32)
        mirrored[:32, :32] = block
        mirrored[32:, :32] = block[::-1]
        mirrored[:32, 32:] = block[:, ::-1]
        mirrored[32:, 32:] = block[::-1, ::-1]
        with server.S.lock:
            server.S.grid, server.S.grid_id = mirrored, server.S.grid_id + 1
        before = self.fake.submits
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "mirror"}).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual((job["tiles_total"], job["tiles_done"], job["tiles_cached"]), (4, 4, 3))
        self.assertEqual(self.fake.submits, before + 1, "the four tiles are identical after mirroring, so only one should be submitted")
        got = np.frombuffer(self.c.get("/api/grid/processed").data, dtype="<f4").reshape(64, 64, 64)
        want = pipeline.normalize(emulator.quantum_blur_tiled(mirrored, (32, 32, 64), strength=0.5), mirrored.sum())
        np.testing.assert_allclose(got, want, atol=2e-3)

        solid = np.zeros((64, 64, 64), dtype=np.float32)
        solid[:32, :32] = 1                               # one solid block, the rest empty
        with server.S.lock:
            server.S.grid, server.S.grid_id = solid, server.S.grid_id + 1
        before = self.fake.submits
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "solid"}).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(self.fake.submits, before, "Rx does not change a uniform solid tile, so nothing is submitted")
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "solid", "style": "xy"})
                                .get_json()["job_id"])
        self.assertEqual(self.fake.submits, before + 1, "a gate with Ry changes it, so it is submitted")

    def test_tiles_are_halved_when_atlas_rejects_their_size(self):
        self.fake.max_values = 40_000          # like the real service: a result of 65 thousand numbers cannot be delivered
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(64)
        before = self.fake.submits
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "limit"}).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(job["tile_shape"], [32, 32, 32])
        self.assertEqual(job["tiles_total"], 8)
        self.assertIn("half the size", job["note"])
        self.assertEqual(self.fake.submits, before + 1 + 8, "only the one probing job should be wasted")
        self.assertEqual(server.atlas_bits(), 15, "the limit should be remembered")
        with server.S.lock:
            self.assertEqual(server.grid_tiles()["cube"]["shape"], [32, 32, 32])

    def test_a_failed_tile_stops_the_run_and_finished_tiles_are_kept(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(64)
        body = {"mode": "atlas", "run": "partial"}
        original = server.atlas.Atlas.result
        calls = {"n": 0}

        def flaky(client, job_id):
            calls["n"] += 1
            if calls["n"] == 3:
                raise server.atlas.AtlasError("simulated network drop")
            return original(client, job_id)

        server.atlas.Atlas.result = flaky
        try:
            job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        finally:
            server.atlas.Atlas.result = original
        self.assertEqual(job["status"], "failed")
        self.assertIn("simulated network drop", job["error"])
        before = self.fake.submits
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertGreaterEqual(job["tiles_cached"], 2, "tiles finished earlier should come straight from the cache")
        self.assertEqual(self.fake.submits, before, "jobs already submitted should not be submitted again")

    def test_partial_result_can_be_previewed_while_tiles_are_running(self):
        self.fake.polls_needed = 12
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(64)
        job_id = self.post("/api/process", {"mode": "atlas", "run": "preview"}).get_json()["job_id"]
        seen = None
        for _ in range(400):
            r = self.c.get(f"/api/process/{job_id}/preview")
            if r.status_code == 200:
                seen = self.unpack(r)
                break
            time.sleep(0.01)
        self.assertIsNotNone(seen, "a partial result should be available while running")
        self.assertEqual(seen.shape, (64, 64, 64))
        self.assertEqual(self.wait_for_job(job_id)["status"], "done")
        self.assertEqual(self.c.get(f"/api/process/{job_id}/preview").status_code, 404)

    def test_rate_limited_submissions_are_retried(self):
        self.fake.throttle = 2
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "busy"}).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])

    def test_atlas_result_as_bare_list(self):
        self.fake.bare_result = True
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        job = self.post("/api/process", {"mode": "atlas", "run": "bare"}).get_json()
        self.assertEqual(self.wait_for_job(job["job_id"])["status"], "done")

    def test_atlas_failed_job_can_be_resubmitted(self):
        self.fake.fail_jobs = True
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        body = {"mode": "atlas", "run": "willfail"}
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "failed")
        self.assertIn("simulated failure", job["error"])
        self.fake.fail_jobs = False
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "done")

    def test_atlas_result_for_an_old_grid_is_not_applied(self):
        self.fake.polls_needed = 100           # the job must finish after the voxelising below
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        job = self.post("/api/process", {"mode": "atlas", "run": "stale"}).get_json()
        self.post("/api/voxelize", {"n": 32})          # the grid changed while waiting for the result
        job = self.wait_for_job(job["job_id"])
        self.assertEqual(job["status"], "done")
        self.assertTrue(job["stale"])
        self.assertEqual(self.c.get("/api/grid/processed").status_code, 404)

    def test_atlas_rejection_is_explained(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        original = server.atlas.build_params
        server.atlas.build_params = lambda grid, **kw: {**original(grid, **kw), "max_qubits": 4}
        try:
            job = self.wait_for_job(self.post("/api/process", {"mode": "atlas", "run": "big"}).get_json()["job_id"])
        finally:
            server.atlas.build_params = original
        self.assertEqual(job["status"], "failed")
        self.assertIn("too_many_qubits", job["error"])

    # ── The account's jobs ──

    def test_job_list_needs_a_key(self):
        self.assertIn("API key", self.c.get("/api/atlas/jobs").get_json()["error"])
        self.assertEqual(self.c.get("/api/atlas/jobs").status_code, 400)

    def test_job_list_marks_the_jobs_this_app_submitted(self):
        self.fake.jobs.clear()
        elsewhere = self.fake.add_job("qrc-image-v1", "completed", age=7200)
        colleague = self.fake.add_job("blur-core-v1", "failed", age=9000, owner="someone-else")
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(64)
        body = {"mode": "atlas", "strength": 0.3, "style": "xy", "run": "listed"}
        self.assertEqual(self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])["status"], "done")

        r = self.c.get("/api/atlas/jobs")
        self.assertNotIn(TEST_KEY, r.get_data(as_text=True))
        page = r.get_json()
        self.assertIsNone(page["next_cursor"])
        jobs = page["jobs"]
        self.assertEqual([j["job_id"] for j in jobs[4:]], [elsewhere, colleague], "newest first")
        mine = jobs[:4]
        self.assertEqual({j["status"] for j in mine}, {"completed"})
        self.assertEqual({j["engine"] for j in mine}, {"blur-core-v1"})
        self.assertEqual({j["local"]["run"] for j in mine}, {"listed"})
        self.assertEqual(sorted(tuple(j["local"]["tile"]) for j in mine), [(0, 0, 0), (0, 1, 0), (1, 0, 0), (1, 1, 0)])
        self.assertEqual(mine[0]["local"]["shape"], [32, 32, 64])
        self.assertEqual(mine[0]["local"]["params"]["style"], "xy")
        self.assertTrue(all(j["mine"] for j in mine))
        self.assertTrue(mine[0]["created_at"].endswith("Z"))

        other = {j["job_id"]: j for j in jobs[4:]}
        self.assertIsNone(other[elsewhere]["local"], "a job submitted elsewhere has no local record")
        self.assertEqual((other[elsewhere]["engine"], other[elsewhere]["mine"]), ("qrc-image-v1", True))
        self.assertEqual((other[colleague]["status"], other[colleague]["mine"]), ("failed", False))

    def test_job_list_is_paged(self):
        self.fake.jobs.clear()
        ids = [self.fake.add_job(age=100 * (i + 1)) for i in range(5)]
        self.post("/api/key", {"key": TEST_KEY})
        first = self.c.get("/api/atlas/jobs?limit=2").get_json()
        self.assertEqual([j["job_id"] for j in first["jobs"]], ids[:2])
        self.assertTrue(first["next_cursor"])
        rest = self.c.get(f"/api/atlas/jobs?limit=200&cursor={first['next_cursor']}").get_json()
        self.assertEqual([j["job_id"] for j in rest["jobs"]], ids[2:])
        self.assertIsNone(rest["next_cursor"])

    def test_job_list_uses_the_status_this_app_polled_when_the_list_lags(self):
        self.fake.jobs.clear()
        self.fake.stale_list = True            # the list keeps saying queued
        self.fake.polls_needed = 40
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        job_id = self.post("/api/process", {"mode": "atlas", "run": "live"}).get_json()["job_id"]
        seen = set()
        for _ in range(400):
            rows = self.c.get("/api/atlas/jobs").get_json()["jobs"]
            if rows:
                seen.add((rows[0]["status"], rows[0]["progress"]))
            if ("running", "Simulating the circuit") in seen:
                break
            time.sleep(0.01)
        self.assertIn(("running", "Simulating the circuit"), seen, "while running, the polled state and progress should show")
        self.assertEqual(self.wait_for_job(job_id)["status"], "done")
        self.assertEqual(self.c.get("/api/atlas/jobs").get_json()["jobs"][0]["status"], "completed")

    def test_job_detail_gives_the_reason_a_job_failed(self):
        self.fake.jobs.clear()
        failed = self.fake.add_job(status="failed", error="[TMPRL1103] payload too large")
        self.post("/api/key", {"key": TEST_KEY})
        detail = self.c.get(f"/api/atlas/jobs/{failed}").get_json()
        self.assertEqual((detail["status"], detail["error"]), ("failed", "[TMPRL1103] payload too large"))
        self.assertEqual(self.c.get("/api/atlas/jobs/not-a-job-id").status_code, 404)
        self.assertEqual(self.c.get("/api/atlas/jobs/..%2Fme").status_code, 404)
        missing = self.c.get("/api/atlas/jobs/00000000-0000-0000-0000-000000000000")
        self.assertEqual(missing.status_code, 502)
        self.assertIn("404", missing.get_json()["error"])

    def test_a_running_atlas_job_can_be_found_again_and_blocks_a_second_one(self):
        self.fake.polls_needed = 40
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        self.assertIsNone(self.c.get("/api/state").get_json()["job"])
        body = {"mode": "atlas", "strength": 0.4, "run": "first"}
        job = self.post("/api/process", body).get_json()
        self.assertEqual((job["run"], job["params"]["strength"], job["tiling"]), ("first", 0.4, "cube"))
        # this is how the page reconnects after a reload
        self.assertEqual(self.c.get("/api/state").get_json()["job"]["job_id"], job["job_id"])
        before = self.fake.submits
        refused = self.post("/api/process", {**body, "run": "second"}, expect=409).get_json()
        self.assertIn("first", refused["error"])
        self.assertEqual(self.fake.submits, before)
        self.assertEqual(self.wait_for_job(job["job_id"])["status"], "done")
        self.assertIsNone(self.c.get("/api/state").get_json()["job"])
        second = self.post("/api/process", {**body, "run": "second"}).get_json()
        self.assertEqual(self.wait_for_job(second["job_id"])["status"], "done")

    # ── Asset packs and material ──

    def test_asset_pack_brings_its_maps_and_colour_follows_the_transform(self):
        """The model and maps in a zip are taken apart and recognised; the base colour is baked into the cells and is still that colour after processing."""
        import zipfile
        import trimesh
        from PIL import Image
        box = trimesh.creation.box((20, 20, 20))
        lines = [f"v {x} {y} {z}" for x, y, z in box.vertices] + ["vt 0.5 0.5"]
        lines += ["f " + " ".join(f"{i + 1}/1" for i in face) for face in box.faces]
        png = io.BytesIO()
        Image.new("RGB", (4, 4), (200, 40, 40)).save(png, "PNG")
        pack = io.BytesIO()
        with zipfile.ZipFile(pack, "w") as z:
            z.writestr("pack/Crate_LOD0.obj", "\n".join(lines))
            z.writestr("pack/Crate_2K_BaseColor.png", png.getvalue())
            z.writestr("pack/Crate_2K_Normal.png", png.getvalue())
        pack.seek(0)
        r = self.c.post("/api/model/upload", data={"file": (pack, "Crate pack.zip")}, content_type="multipart/form-data")
        self.assertEqual(r.status_code, 200, r.get_data()[:200])
        info = r.get_json()
        self.assertEqual(info["faces"], 12)
        self.assertTrue(info["material"]["ready"])
        self.assertEqual({m["kind"]: m["used"] for m in info["material"]["maps"]}, {"base": True, "normal": False})
        # colour is there to see before voxelising
        early = self.c.get("/api/material/input?n=32")
        self.assertEqual((early.status_code, len(early.data)), (200, 32 ** 3 * 3))
        self.post("/api/voxelize", {"n": 32})
        self.assertEqual(self.c.get("/api/material/processed").status_code, 404)
        self.post("/api/process", {"mode": "emulator", "strength": 0.4})
        after = np.frombuffer(self.c.get("/api/material/processed").data, np.uint8).reshape(32, 32, 32, 3)
        self.assertTrue(np.all(np.abs(after.reshape(-1, 3).astype(int) - (200, 40, 40)) <= 3), "a one-colour model is still that colour after the blur")
        # a plain model has no material
        self.post("/api/model/test-cup")
        self.assertIsNone(self.c.get("/api/state").get_json()["model"]["material"])

    # ── Evolve ──

    def test_subdivide_mode_refines_the_model_generation_by_generation(self):
        self.ready(32)
        body = {"mode": "subdivide", "sub_k": 4, "generations": 3, "cells": 5, "run": "ornament"}
        answer = self.post("/api/process", body).get_json()
        self.assertEqual(answer["status"], "done")
        meta = answer["meta"]
        self.assertEqual((meta["mode"], meta["params"]["k"], meta["params"]["generations"]), ("subdivide", 4, 3))
        told = meta["subdiv"]
        self.assertEqual(told["generations"], 3)
        self.assertEqual(told["faces"], told["cage_faces"] * 4 ** 3)
        self.assertGreater(told["end"], 0)
        saga = self.c.get("/api/nations/history").get_json()
        self.assertEqual(len(saga["turns"]), 4)
        for record in saga["turns"][1:]:
            self.assertEqual(len(record["asked"]), saga["k"])
            self.assertTrue(set(record["asked"]) <= {"face", "edge", "vertex"})
            self.assertEqual(len(record["weights"]), saga["k"])
        last = np.frombuffer(self.c.get("/api/nations/frame/3").data, dtype=np.uint8)
        self.assertEqual(int((last > 0).sum()), told["end"])
        self.assertEqual(self.c.get("/api/nations/frame/4").status_code, 404)
        # the same experiment name gives the same result (read from the cache); another name is another measurement
        again = self.post("/api/process", body).get_json()["meta"]
        self.assertTrue(again["cached"])
        self.assertEqual(again["subdiv"], told)
        other = self.post("/api/process", {**body, "run": "another"}).get_json()["meta"]["subdiv"]
        self.assertNotEqual(other["end"], told["end"])
        # the Mesh step afterwards works as usual
        self.post("/api/mesh", {"level": 0.5})

    def test_nations_mode_evolves_the_model_and_keeps_every_turn(self):
        self.ready(32)
        body = {"mode": "nations", "k": 5, "turns": 8, "spread": 6, "run": "history"}
        r = self.post("/api/process", body).get_json()
        self.assertEqual(r["status"], "done")
        meta = r["meta"]
        self.assertEqual((meta["mode"], meta["params"]["k"], meta["params"]["turns"]), ("nations", 5, 8))
        told = meta["nations"]
        self.assertEqual((told["k"], told["turns"]), (5, 8))
        self.assertEqual(told["end"], told["start"] + told["grown"] - told["carved"])

        final = np.frombuffer(self.c.get("/api/grid/processed").data, dtype="<f4").reshape(32, 32, 32)
        self.assertEqual(set(np.unique(final).tolist()) - {0.0, 1.0}, set(), "the result is only there or not there")
        self.assertEqual(int(final.sum()), told["end"])

        # the whole history: entry 0 is the founding, then one per turn
        saga = self.c.get("/api/nations/history").get_json()
        self.assertEqual((saga["k"], saga["total"], len(saga["turns"])), (5, told["total"], 9))
        self.assertEqual([t["turn"] for t in saga["turns"]], list(range(9)))
        founding = saga["turns"][0]
        self.assertEqual((sum(founding["size"]), founding["events"], founding["attacks"]), (told["start"], [], []))
        self.assertTrue(all(len(h) == 3 for h in founding["home"]))
        last = saga["turns"][-1]
        self.assertEqual(sum(last["size"]), told["end"])
        self.assertEqual(sum(1 for s in last["size"] if s > 0), told["alive"])
        for kind in ("annex", "death", "split", "exile", "war"):
            count = sum(1 for t in saga["turns"] for e in t["events"] if e["type"] == kind)
            self.assertEqual(count, told[{"annex": "annexed", "death": "died", "exile": "exiled",
                                           "war": "wars"}.get(kind, kind)], kind)

        # the territory map of every turn can be fetched, and the last one is the result
        first = self.c.get("/api/nations/frame/0")
        info = json.loads(first.headers["X-Meta"])
        self.assertEqual((info["turn"], info["turns"], info["k"]), (0, 8, 5))
        shape = tuple(b - a for a, b in info["box"])
        self.assertEqual(list(shape), saga["shape"])
        owners = np.frombuffer(first.data, dtype=np.uint8).reshape(shape)
        self.assertEqual(sorted(set(owners.ravel().tolist()) - {0}), [1, 2, 3, 4, 5])
        self.assertEqual(int((owners > 0).sum()), told["start"])
        box = tuple(slice(a, b) for a, b in info["box"])
        ending = np.frombuffer(self.c.get("/api/nations/frame/8").data, dtype=np.uint8).reshape(shape)
        np.testing.assert_array_equal(ending > 0, final[box] > 0)
        self.assertEqual(int(final.sum()), int((final[box] > 0).sum()), "nothing outside the box")
        self.assertEqual(self.c.get("/api/nations/frame/9").status_code, 404)

        # the result can be surfaced and exported as usual; the same experiment name gives the same history, another name another
        report = json.loads(self.post("/api/mesh", {"level": 0.5}).headers["X-Meta"])
        self.assertGreater(report["faces"], 0)
        self.assertEqual(self.post("/api/export", {"level": 0.5}).get_json()["file"], "history_nations_n32_L050.stl")
        again = self.post("/api/process", body).get_json()["meta"]["nations"]
        self.assertEqual(again, told)
        other = self.post("/api/process", {**body, "run": "another"}).get_json()["meta"]["nations"]
        self.assertNotEqual(other, told)

        # with another kind of processing this history is gone
        self.post("/api/process", {"mode": "gaussian"})
        self.assertEqual(self.c.get("/api/nations/frame/0").status_code, 404)
        self.assertEqual(self.c.get("/api/nations/history").status_code, 404)

    def test_nations_mode_grooves_and_limits(self):
        self.ready(32)
        body = {"mode": "nations", "k": 4, "turns": 3, "spread": 0, "run": "g"}
        plain = self.post("/api/process", body).get_json()
        cut = self.post("/api/process", {**body, "grooves": True}).get_json()
        self.assertLess(cut["meta"]["nations"]["end"], plain["meta"]["nations"]["end"], "with grooves carved there should be fewer voxels")
        self.assertEqual(self.post("/api/process", {**body, "turns": 9999}).get_json()["meta"]["params"]["turns"], 300)
        self.assertEqual(self.post("/api/process", {**body, "k": 99}).get_json()["meta"]["params"]["k"], 16)
        with server.S.lock:
            server.S.grid = np.ones((256, 256, 256), dtype=np.float32)       # the model fills a fine grid: too many cells to evolve
            server.S.grid_id += 1
        self.assertIn("too heavy", self.post("/api/process", {"mode": "nations"}, expect=400).get_json()["error"])
        with server.S.lock:
            small = np.zeros((256, 256, 256), dtype=np.float32)              # a small model in the same fine grid evolves
            small[100:140, 100:140, 2:40] = 1
            server.S.grid = small
            server.S.grid_id += 1
        self.assertEqual(self.post("/api/process", {"mode": "nations", "k": 4, "turns": 1, "run": "fine"}).get_json()["meta"]["mode"], "nations")

    # ── Evolve's random numbers from Atlas ──

    QRNG = {"mode": "nations", "k": 5, "turns": 8, "spread": 6, "run": "dice", "source": "qrng"}

    def history(self):
        return self.c.get("/api/nations/history").get_json()["turns"]

    def test_nations_can_take_their_randomness_from_atlas(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(32)
        before = self.fake.submits
        job = self.post("/api/process", self.QRNG).get_json()
        self.assertEqual((job["status"], job["kind"]), ("running", "qrng"))
        self.assertEqual((job["tile_shape"], job["tiles_total"]), ([], 1), "the interface computes with the tile shape, so it cannot be null")
        self.assertEqual(self.c.get("/api/state").get_json()["job"]["kind"], "qrng")      # this is how the page reconnects after a reload
        job = self.wait_for_job(job["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        meta = job["meta"]
        self.assertEqual((meta["mode"], meta["params"]["source"], meta["params"]["device"]), ("nations", "qrng", "emu"))
        self.assertEqual(job["pool"], meta["job_id"])

        # what is submitted is the quantum random number engine, with the byte count estimated from the number of turns
        sent = self.fake.jobs[meta["job_id"]]
        self.assertEqual((sent["engine_id"], sent["qrng"]["mode"]), ("comet-qrng-v1", "emu"))
        self.assertEqual(sent["params"]["output_bytes"], qrng.need(8))
        self.assertLessEqual(sent["params"]["num_qubits"] + (8 if sent["params"]["bell_witness"] else 0), 20)

        # the result states plainly where these random numbers came from: the emulator, for comparison only
        told = meta["qrng"]
        self.assertEqual((told["bytes"], told["accounted"], told["grade"], told["device"], told["backend"]),
                         (qrng.need(8), False, "simulator-baseline", "emu", "aer"))
        self.assertIsNone(told["bell"], "no Bell test on the emulator")
        self.assertGreater(told["used"], 8 * 16)
        self.assertEqual((told["stretched"], told["dry_turn"], told["reused"]), (0, None, False))
        first = self.history()
        self.assertEqual(len(first), 9)
        final = self.c.get("/api/grid/processed").data
        self.assertEqual(int(np.frombuffer(final, dtype="<f4").sum()), meta["nations"]["end"])

        # computing again after fetching: the same pool of bytes gives the same history with nothing submitted; changed settings submit nothing either
        again = self.post("/api/process", {**self.QRNG, "qrng_job": job["pool"]}).get_json()
        self.assertEqual((again["status"], again["meta"]["job_id"]), ("done", meta["job_id"]))
        self.assertTrue(again["meta"]["qrng"]["reused"])
        self.assertEqual(self.history(), first)
        self.assertEqual(self.c.get("/api/grid/processed").data, final)
        longer = self.post("/api/process", {**self.QRNG, "turns": 12, "qrng_job": job["pool"]}).get_json()
        self.assertEqual(longer["meta"]["nations"]["turns"], 12)
        self.assertEqual(self.history()[:9], first, "running more turns leaves the earlier history unchanged")
        self.assertEqual(self.fake.submits, before + 1)

        # the origin is recorded on export
        out = self.post("/api/export", {"level": 0.5}).get_json()
        sidecar = json.loads((server.OUTPUT / out["file"]).with_suffix(".json").read_text(encoding="utf-8"))
        self.assertEqual(sidecar["process"]["qrng"]["grade"], "simulator-baseline")
        self.assertEqual(sidecar["process"]["job_id"], meta["job_id"])

        # the job list recognises it as submitted by this app
        rows = self.c.get("/api/atlas/jobs").get_json()["jobs"]
        mine = next(r for r in rows if r["job_id"] == meta["job_id"])
        self.assertEqual((mine["engine"], mine["local"]["run"]), ("comet-qrng-v1", "dice"))

        # start once more: another pool of bytes, another history
        second = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        self.assertEqual(second["status"], "done", second["error"])
        self.assertEqual(self.fake.submits, before + 2)
        self.assertNotEqual(second["meta"]["job_id"], meta["job_id"])
        self.assertNotEqual(self.history(), first)

    def test_a_pool_that_runs_out_is_stretched_and_the_result_says_from_which_turn(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(32)
        self.fake.qrng_bytes = 60
        job = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        told = job["meta"]["qrng"]
        self.assertEqual((told["bytes"], told["used"]), (60, 60))
        self.assertGreater(told["stretched"], 0)
        self.assertIn(told["dry_turn"], (1, 2, 3))
        self.assertEqual(job["meta"]["nations"]["turns"], 8, "it plays to the end even when the bytes run short")

    def test_the_real_chip_and_what_happens_when_the_account_may_not_use_it(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        before = self.fake.submits
        body = {**self.QRNG, "device": "qpu"}
        self.fake.gate_qpu = True                    # refused: the reason is stated, no job is created, no credits are spent
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "failed")
        self.assertIn("run_quantum", job["error"])
        self.assertEqual(self.fake.submits, before)
        self.assertIsNone(job["pool"])

        self.fake.gate_qpu = False
        job = self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        sent = self.fake.jobs[job["meta"]["job_id"]]
        self.assertEqual(sent["qrng"]["mode"], "qpu")
        self.assertNotIn("mode", sent["params"], "the switch for a real chip is at the top level and must not also be in params")
        told = job["meta"]["qrng"]
        self.assertEqual((told["accounted"], told["grade"], told["device"], told["backend"]),
                         (True, "hardware-accounted", "qpu", "ibm_fake"))
        self.assertEqual((told["h_bit"], told["healthy"], told["qpu_seconds"]), (0.66, True, 5.0))
        self.assertEqual((told["bell"]["s"], told["bell"]["violates"]), (2.61, True))

        # summaries saved earlier were read after the engine's description and are all empty: on recomputing they are read from the saved details
        stem = server._qrng_stem(job["pool"])
        record = server._read_record(stem)
        record["summary"] = {"bytes": told["bytes"], "certified": None, "grade": None}
        stem.with_suffix(".json").write_text(json.dumps(record), encoding="utf-8")
        again = self.post("/api/process", {**body, "qrng_job": job["pool"]}).get_json()["meta"]["qrng"]
        self.assertEqual((again["grade"], again["backend"], again["reused"]), ("hardware-accounted", "ibm_fake", True))

    def test_an_interrupted_wait_is_picked_up_again_without_paying_twice(self):
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(16)
        before = self.fake.submits
        self.fake.polls_needed = 10 ** 6
        patience, server.ATLAS_TIMEOUT = server.ATLAS_TIMEOUT, 0.1
        try:
            job = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        finally:
            server.ATLAS_TIMEOUT = patience
        self.assertEqual(job["status"], "failed")
        self.assertIn("keep waiting", job["error"])
        self.assertEqual(self.fake.submits, before + 1)
        waiting = next(j for j, v in self.fake.jobs.items() if v["engine_id"] == "comet-qrng-v1"
                       and v["status"] != "completed")

        self.fake.polls_needed = 1
        job = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertIn("nothing new was submitted", job["note"])
        self.assertEqual(job["meta"]["job_id"], waiting)
        self.assertEqual(self.fake.submits, before + 1)

        # a job that failed on Atlas is not waited for again: starting once more is a new submission
        self.fake.fail_jobs = True
        job = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        self.assertEqual(job["status"], "failed")
        self.assertIn("simulated failure", job["error"])
        self.fake.fail_jobs = False
        job = self.wait_for_job(self.post("/api/process", self.QRNG).get_json()["job_id"])
        self.assertEqual(job["status"], "done", job["error"])
        self.assertEqual(self.fake.submits, before + 3)

    def test_nothing_is_submitted_for_randomness_that_could_not_be_used(self):
        self.ready(16)
        before = self.fake.submits
        self.assertIn("API key", self.post("/api/process", self.QRNG, expect=400).get_json()["error"])
        self.post("/api/key", {"key": TEST_KEY})
        # it said to recompute from this pool, and the pool is gone: report an error rather than quietly fetch a new one
        missing = self.post("/api/process", {**self.QRNG, "qrng_job": "0" * 8 + "-0000-0000-0000-" + "0" * 12},
                            expect=404).get_json()
        self.assertIn("Run on Atlas", missing["error"])
        self.assertEqual(self.post("/api/process", {**self.QRNG, "cached_only": True}).get_json()["status"], "missing")
        with server.S.lock:
            server.S.grid = np.zeros((16, 16, 16), dtype=np.float32)
            server.S.grid_id += 1
        self.assertIn("no solid", self.post("/api/process", self.QRNG, expect=400).get_json()["error"])
        self.assertEqual(self.fake.submits, before)

    def test_bytes_that_arrive_after_the_grid_changed_are_kept_for_the_new_grid(self):
        self.fake.polls_needed = 40
        self.post("/api/key", {"key": TEST_KEY})
        self.ready(32)
        before = self.fake.submits
        job = self.post("/api/process", self.QRNG).get_json()
        self.post("/api/voxelize", {"n": 16})
        job = self.wait_for_job(job["job_id"])
        self.assertEqual((job["status"], job["stale"]), ("done", True))
        self.assertIsNone(self.c.get("/api/state").get_json()["processed"])
        self.assertTrue(job["pool"])
        done = self.post("/api/process", {**self.QRNG, "qrng_job": job["pool"]}).get_json()
        self.assertEqual((done["status"], done["meta"]["job_id"]), ("done", job["pool"]))
        self.assertEqual(self.fake.submits, before + 1)

    # ── When it takes long ──

    def test_a_long_computation_does_not_freeze_the_page_and_stops_when_superseded(self):
        self.ready(16)
        self.post("/api/process", {"mode": "emulator"})
        original = server.pipeline.grid_to_mesh
        started, release, calls = threading.Event(), threading.Event(), []

        def slow(*args, **kwargs):
            calls.append(1)
            if len(calls) in (1, 3):                    # these two take long, and ask at every small step whether to go on
                started.set()
                while not release.is_set():
                    server.levelset.checkpoint()
                    time.sleep(0.005)
            return original(*args, **kwargs)

        def mesh(page, level, out):
            out.append(server.app.test_client().post(
                "/api/mesh", json={"level": level}, headers={"X-Client": page}))

        server.pipeline.grid_to_mesh = slow
        try:
            first = []
            worker = threading.Thread(target=mesh, args=("page-a", 0.5, first))
            worker.start()
            self.assertTrue(started.wait(5))
            t0 = time.time()                            # while it is computing, the endpoints a page reload needs still answer at once
            self.assertEqual(self.c.get("/api/state").status_code, 200)
            self.assertEqual(self.c.get("/api/grid/processed").status_code, 200)
            self.assertEqual(self.c.get("/api/models").status_code, 200)
            self.assertLess(time.time() - t0, 1.0)

            # the same page sends another one (the slider moved again): the old one stops, the new one finishes
            second = []
            mesh("page-a", 0.4, second)
            worker.join(5)
            self.assertEqual(second[0].status_code, 200)
            self.assertEqual(json.loads(second[0].headers["X-Meta"])["level"], 0.4)
            self.assertEqual(first[0].status_code, 409)
            self.assertTrue(first[0].get_json()["superseded"])

            # a request from another page does not push it out, it only queues behind
            started.clear()
            third, fourth = [], []
            worker = threading.Thread(target=mesh, args=("page-a", 0.5, third))
            worker.start()
            self.assertTrue(started.wait(5))
            other = threading.Thread(target=mesh, args=("page-b", 0.5, fourth))
            other.start()
            time.sleep(0.15)
            self.assertEqual(fourth, [], "the other page's request should be queued")
            release.set()
            worker.join(5)
            other.join(5)
            self.assertEqual((third[0].status_code, fourth[0].status_code), (200, 200))
        finally:
            release.set()
            server.pipeline.grid_to_mesh = original

    def test_changing_the_model_stops_what_was_being_computed_for_the_old_one(self):
        self.ready(16)
        self.post("/api/process", {"mode": "emulator"})
        original = server.pipeline.grid_to_mesh
        started = threading.Event()

        def slow(*args, **kwargs):
            started.set()
            for _ in range(2000):
                server.levelset.checkpoint()
                time.sleep(0.005)
            return original(*args, **kwargs)

        out = []
        server.pipeline.grid_to_mesh = slow
        try:
            worker = threading.Thread(target=lambda: out.append(server.app.test_client().post(
                "/api/mesh", json={"level": 0.5}, headers={"X-Client": "page-a"})))
            worker.start()
            self.assertTrue(started.wait(5))
            t0 = time.time()
            r = self.c.post("/api/model/test-cup", headers={"X-Client": "page-a"})
            self.assertEqual(r.status_code, 200)
            worker.join(5)
            self.assertLess(time.time() - t0, 2.0, "changing the model does not wait for the old computation")
            self.assertEqual(out[0].status_code, 409)
        finally:
            server.pipeline.grid_to_mesh = original

    # ── After a service restart ──

    def test_a_new_model_from_another_page_invalidates_work_on_the_old_grid(self):
        """Two pages share one service: one page changes the model, and the result the other page is computing from the old grid must not be applied.
        Changing the model used not to count as a changed grid, so that computation ran into the cleared grid when it finished and the program failed."""
        self.ready(16)
        with server.S.lock:
            grid, grid_id = server.S.grid, server.S.grid_id
        self.post("/api/model/test-cup")                 # the other page changed the model
        with server.S.lock:
            self.assertIsNone(server.S.grid)
            self.assertNotEqual(server.S.grid_id, grid_id)
        with server.app.test_request_context("/api/process", method="POST"):
            with self.assertRaises(server.Superseded):   # the computation from the old grid is stopped here
                server.evolve(grid, grid_id, "late", {"k": 3, "turns": 1, "reach": 2.0, "grooves": False},
                              {"mode": "nations", "run": "late", "params": {}})
        self.assertIsNone(self.c.get("/api/state").get_json()["processed"])

    def test_the_built_interface_and_its_fonts_are_served_when_they_exist(self):
        """The new interface is built into static/studio/: with it, the home page is the new one and the original is at /classic; without it, the home page is still the original."""
        real = server.STATIC
        with tempfile.TemporaryDirectory() as tmp:
            static = Path(tmp)
            (static / "index.html").write_text("classic", encoding="utf-8")
            server.STATIC = static
            try:
                self.assertEqual(self.c.get("/").data, b"classic")
                self.assertEqual(self.c.get("/studio/").status_code, 404)
                self.assertEqual(self.c.get("/fonts/Mono-Regular.woff2").status_code, 404)
                (static / "studio" / "fonts").mkdir(parents=True)
                (static / "studio" / "index.html").write_text("studio", encoding="utf-8")
                (static / "studio" / "fonts" / "Mono-Regular.woff2").write_bytes(b"wOF2")
                with self.c.get("/") as r:
                    self.assertEqual(r.data, b"studio")
                with self.c.get("/classic") as r:
                    self.assertEqual(r.data, b"classic")
                with self.c.get("/fonts/Mono-Regular.woff2") as r:
                    self.assertEqual((r.status_code, r.data), (200, b"wOF2"))
                self.assertEqual(self.c.get("/fonts/../index.html").status_code, 404, "only files in the fonts folder are served")
                # a font the build lacks may come from the original interface's fonts/ (both interfaces share TWK Everett)
                (static / "fonts").mkdir()
                (static / "fonts" / "Sans-Regular.otf").write_bytes(b"OTTO")
                with self.c.get("/fonts/Sans-Regular.otf") as r:
                    self.assertEqual((r.status_code, r.data), (200, b"OTTO"))
                self.assertEqual(self.c.get("/fonts/Missing.otf").status_code, 404)
            finally:
                server.STATIC = real

    def test_every_response_says_which_start_of_the_service_it_came_from(self):
        boots = {self.c.get(path).headers.get("X-Boot") for path in ("/", "/api/state", "/api/grid/input")}
        self.assertEqual(boots, {server.BOOT})
        cup = self.post("/api/model/test-cup").get_json()
        self.assertEqual((cup["file"], cup["builtin"]), ("test_cup.stl", True))
        self.assertTrue(self.post("/api/model/orient", {"up": "+y"}).get_json()["builtin"])
        data = {"file": (io.BytesIO((server.INPUT / "test_cup.stl").read_bytes()), "my cup.stl"), "up": "+y"}
        r = self.c.post("/api/model/upload", data=data, content_type="multipart/form-data")
        self.assertEqual((r.get_json()["file"], r.get_json()["builtin"]), ("my_cup.stl", False))
        self.assertEqual(self.post("/api/model/orient", {"up": "+z"}).get_json()["file"], "my_cup.stl")

    def test_a_reopened_model_gives_exactly_the_same_grid(self):
        """The Atlas cache is looked up by grid content, so a model reopened after a restart must voxelise to exactly the same grid."""
        self.post("/api/model/test-cup")
        data = {"file": (io.BytesIO((server.INPUT / "test_cup.stl").read_bytes()), "scan.stl")}
        model = self.c.post("/api/model/upload", data=data, content_type="multipart/form-data").get_json()
        for values in ("coverage", "binary"):
            self.post("/api/voxelize", {"n": 64, "values": values})
            before = self.c.get("/api/grid/input").data
            server.S = server.State()
            self.post("/api/model/open", {"name": model["file"], "up": model["up"]})
            self.post("/api/voxelize", {"n": 64, "values": values})
            self.assertEqual(self.c.get("/api/grid/input").data, before, values)

    def test_after_a_restart_the_model_and_the_cached_atlas_result_can_be_put_back(self):
        self.post("/api/key", {"key": TEST_KEY})
        model = self.post("/api/model/test-cup").get_json()
        self.post("/api/voxelize", {"n": 64, "values": "coverage"})
        body = {"mode": "atlas", "strength": 0.3, "run": "kept"}
        self.assertEqual(self.wait_for_job(self.post("/api/process", body).get_json()["job_id"])["status"], "done")
        before = self.c.get("/api/grid/processed").data
        submits = self.fake.submits

        server.S = server.State()                       # restart: nothing is left in memory
        self.assertIn("quantum step", self.post("/api/mesh", {"level": 0.5}, expect=400).get_json()["error"])
        self.assertIn("Voxelise", self.post("/api/process", {"mode": "emulator"}, expect=400).get_json()["error"])

        # what the page does: send the model back (the built-in cup is made anew), voxelise with the original settings, then read the cache
        self.assertTrue(model["builtin"])
        self.post("/api/model/test-cup")
        self.post("/api/voxelize", {"n": 64, "values": "coverage"})
        missing = self.post("/api/process", {**body, "run": "never-submitted", "cached_only": True}).get_json()
        self.assertEqual(missing, {"status": "missing"})
        self.assertIsNone(self.c.get("/api/state").get_json()["job"])
        back = self.post("/api/process", {**body, "cached_only": True}).get_json()
        self.assertEqual((back["status"], back["meta"]["cached"]), ("done", True))
        self.assertEqual(self.c.get("/api/grid/processed").data, before, "what is read back should be identical to before the restart")
        self.assertEqual(self.fake.submits, submits, "restoring should submit nothing to Atlas")


if __name__ == "__main__":
    unittest.main()

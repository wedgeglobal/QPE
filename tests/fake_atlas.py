"""A local fake Atlas service.

Without an API key, it lets the whole submit → poll → fetch result path be walked: endpoint paths,
authentication and the format of error bodies all follow https://api.mothquantum.com/openapi.json ,
and results are computed with the local emulator. It accepts only the test key below.

The response structure of comet-qrng-v1 (quantum random numbers) follows what was seen on the real service on 2026-10-05 (compared with its OpenAPI description
it has entropy_report and lacks certificate); the numbers are made up.
"""
import os
import sys
import threading
import time
import uuid
from pathlib import Path

import numpy as np
from flask import Flask, jsonify, request
from werkzeug.serving import make_server

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "app"))
import emulator  # noqa: E402

TEST_KEY = "moth_test_key_for_local_fake_only"
ACCOUNT = "fake-account"
TOO_LARGE = "[TMPRL1103] Attempted to upload payloads with size that exceeded the error limit."


def problem(status, title, detail):
    resp = jsonify(title=title, detail=detail, status=status)
    resp.status_code = status
    resp.mimetype = "application/problem+json"
    return resp


def stamp(seconds):
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))


class FakeAtlas:
    def __init__(self, port=0):
        self.bare_result = False      # True: the result is a bare nested list; False: {"output": [...]}
        self.fail_jobs = False        # True: jobs go to failed
        self.polls_needed = 3         # which status query the job finishes on
        self.max_values = None        # a result with more numbers than this fails, imitating the real service's limit of about 2 MB
        self.throttle = 0             # this many of the next submissions return 429
        self.stale_list = False       # True: the state in the job list stays at queued, imitating a list that lags the live state
        self.qrng_bytes = None        # comet-qrng gives at most this many bytes, imitating too little extractable entropy; None: as many as asked
        self.gate_qpu = False         # True: the account may not run on a real chip, and mode=qpu is refused
        self.submits = 0
        self.jobs = {}
        self.app = self._build()
        self.server = make_server("127.0.0.1", port, self.app, threaded=True)
        self.base = f"http://127.0.0.1:{self.server.server_port}/api/v1"

    def start(self):
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        return self

    def stop(self):
        self.server.shutdown()

    def add_job(self, engine_id="blur-core-v1", status="completed", age=3600, owner=ACCOUNT, error=None):
        """Add a job this app did not submit (run on the Atlas website, say), submitted age seconds ago."""
        job_id = str(uuid.uuid4())
        created = time.time() - age
        self.jobs[job_id] = {"params": None, "values": None, "polls": 0, "engine_id": engine_id,
                             "owner": owner, "status": status, "error": error,
                             "created": created, "updated": created + 6}
        return job_id

    def _build(self):
        app = Flask("fake_atlas")

        @app.before_request
        def auth():
            if request.headers.get("Authorization") != f"Bearer {TEST_KEY}":
                return problem(401, "Unauthorized", "Invalid credentials or inactive account.")

        @app.get("/api/v1/me")
        def me():
            return jsonify(id=ACCOUNT)

        @app.post("/api/v1/engines/blur-core-v1/process")
        def submit():
            params = (request.get_json(silent=True) or {}).get("params") or {}
            try:
                values = np.asarray(params["values"], dtype=np.float64)
            except (KeyError, ValueError, TypeError):
                return problem(422, "invalid_values", "`values` was not a rectangular nested list.")
            if values.min() < 0:
                return problem(422, "invalid_values", "`values` has a negative value.")
            qubits = sum(int(np.ceil(np.log2(s))) for s in values.shape if s > 1)
            if qubits > params.get("max_qubits", 20):
                return problem(422, "too_many_qubits",
                               "The shape of `values` requires more qubits than `max_qubits` allows.")
            if self.throttle > 0:
                self.throttle -= 1
                return problem(429, "Too Many Requests", "slow down")
            self.submits += 1
            job_id = str(uuid.uuid4())
            now = time.time()
            self.jobs[job_id] = {"params": params, "values": values, "polls": 0,
                                 "engine_id": "blur-core-v1", "owner": ACCOUNT, "status": "queued",
                                 "error": None, "created": now, "updated": now}
            resp = jsonify(job_id=job_id, status="queued", submitted_at=stamp(now))
            resp.status_code = 202
            return resp

        @app.post("/api/v1/engines/comet-qrng-v1/process")
        def submit_qrng():
            body = request.get_json(silent=True) or {}
            params = body.get("params") or {}
            if body.get("mode") and "mode" in params:
                return problem(422, "Unprocessable Entity", "Set mode at the top level or in params, never both.")
            mode = body.get("mode") or params.get("mode", "emu")
            if mode == "qpu" and self.gate_qpu:
                return problem(403, "Forbidden", "mode=qpu requires the run_quantum feature.")
            qubits, shots = params.get("num_qubits", 12), params.get("shots", 4096)
            want = params.get("output_bytes", 32)
            witness = 8 if params.get("bell_witness", True) else 0
            if (mode not in ("emu", "qpu") or not 1 <= qubits <= 256 or not 0 < shots <= 10000
                    or not 1 <= want <= 1_000_000 or (mode == "emu" and qubits + witness > 20)):
                return problem(422, "invalid_params", "One or more params fields failed validation.")
            self.submits += 1
            job_id = str(uuid.uuid4())
            now = time.time()
            given = os.urandom(want if self.qrng_bytes is None else min(want, self.qrng_bytes))
            self.jobs[job_id] = {"params": params, "values": None, "qrng": {"mode": mode, "bytes": given},
                                 "polls": 0, "engine_id": "comet-qrng-v1", "owner": ACCOUNT,
                                 "status": "queued", "error": None, "created": now, "updated": now}
            resp = jsonify(job_id=job_id, status="queued", submitted_at=stamp(now))
            resp.status_code = 202
            return resp

        @app.get("/api/v1/jobs")
        def list_jobs():
            """Newest first; cursor is the index the next page starts from."""
            limit = min(max(request.args.get("limit", 50, type=int), 1), 200)
            start = request.args.get("cursor", 0, type=int)
            order = sorted(self.jobs.items(), key=lambda kv: kv[1]["created"], reverse=True)
            page = [{"job_id": job_id, "engine_id": job["engine_id"], "owner": job["owner"],
                     "status": "queued" if self.stale_list and job["params"] is not None else job["status"],
                     "gated_features": [], "created_at": stamp(job["created"]),
                     "updated_at": stamp(job["updated"])}
                    for job_id, job in order[start:start + limit]]
            body = {"jobs": page, "count": len(page)}
            if start + limit < len(order):
                body["next_cursor"] = str(start + limit)
            return jsonify(body)

        @app.get("/api/v1/jobs/<job_id>/status")
        def status(job_id):
            job = self.jobs.get(job_id)
            if job is None:
                return problem(404, "Not Found", "no such job")
            if job["params"] is None:                 # put in by add_job(): its state is fixed
                body = {"job_id": job_id, "engine_id": job["engine_id"], "status": job["status"],
                        "submitted_at": stamp(job["created"]), "updated_at": stamp(job["updated"])}
                if job["error"]:
                    body["error"] = {"type": "internal_error", "retryable": True, "message": job["error"]}
                return jsonify(body)
            job["polls"] += 1
            job["updated"] = time.time()
            body = {"job_id": job_id, "engine_id": job["engine_id"],
                    "submitted_at": stamp(job["created"]), "updated_at": stamp(job["updated"])}
            if job["polls"] < self.polls_needed:
                body["status"] = "queued" if job["polls"] == 1 else "running"
                # what the real service calls the step of a running job has not been seen; the names here are made up
                body["progress"] = {"step": "simulate", "detail": "Simulating the circuit"}
            elif self.max_values and job["values"] is not None and job["values"].size > self.max_values:
                body["status"] = "failed"       # the real service does this: it accepts the job and fails only when delivering the result
                body["error"] = {"type": "ApplicationError", "retryable": False, "message": TOO_LARGE}
            elif self.fail_jobs:
                body["status"] = "failed"
                body["error"] = {"type": "engine_error", "message": "simulated failure", "retryable": False}
            elif "qrng" in job:
                body["status"] = "completed"
                body["progress"] = {"step": "format", "detail": f"Extracted {len(job['qrng']['bytes'])} bytes"}
            else:
                body["status"] = "completed"
                qubits = int(np.log2(job["values"].size))
                body["progress"] = {"step": "done", "detail": f"Recovered {qubits}-qubit grid from measurement"}
            job["status"] = body["status"]
            job["error"] = (body.get("error") or {}).get("message")
            return jsonify(body)

        @app.get("/api/v1/jobs/<job_id>/result")
        def result(job_id):
            job = self.jobs.get(job_id)
            if job is not None and "qrng" in job:
                return jsonify(result={"output": self._qrng_output(job)}, outputs=None)
            if job is None or job["values"] is None:
                return problem(404, "Not Found", "no such job")
            p = job["params"]
            out = emulator.quantum_blur(job["values"], strength=p.get("strength", 0.5),
                                        style=p.get("style", "x"), reach=p.get("reach", 0.0),
                                        axes=p.get("axes"), shots=p.get("shots"), seed=0)
            nested = np.round(out.astype(np.float64), 6).tolist()
            return jsonify(result=nested if self.bare_result else {"output": nested}, outputs=None)

        return app

    @staticmethod
    def _qrng_output(job):
        data, real = job["qrng"]["bytes"], job["qrng"]["mode"] == "qpu"
        witness = job["params"].get("bell_witness", True)
        h_bit = 0.66 if real else 0.93
        return {
            "random": {"hex": data.hex(), "bytes": len(data), "bits": 8 * len(data),
                       "requested_bytes": job["params"].get("output_bytes", 32), "derived": {}},
            "entropy_report": {"grade": "hardware-accounted" if real else "simulator-baseline",
                               "entropy_accounted": real, "h_bit": h_bit, "health_passed": True,
                               "output_bits": 8 * len(data), "epsilon_log2": 64,
                               "statements": ["made up by the fake service"],
                               "witness_violates_classical": True if real and witness else None},
            "entropy": {"readout": "counts", "h_bit": h_bit},
            "extractor": {"kind": "toeplitz", "output_bits": 8 * len(data), "public_seed": "toeplitz-v1"},
            "provenance": {"mode": job["qrng"]["mode"], "backend": "ibm_fake" if real else "aer",
                           "provider_job_id": "fake-provider-job", "qpu_seconds": 5 if real else None,
                           "circuit_hash": "0" * 64},
            "bell_witness": ({"enabled": True, "kind": "chsh_fidelity_witness", "S": 2.61 if real else 2.83,
                              "sigma_S": 0.012, "violates_classical_3sigma": True}
                             if witness else {"enabled": False}),
            "raw": {"counts_sha256": "0" * 64},
        }

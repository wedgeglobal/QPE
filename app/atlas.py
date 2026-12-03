"""Client for Moth Atlas. Mainly for Quantum Blur Core (blur-core-v1); when Evolve asks for random numbers
it submits comet-qrng-v1 (see qrng.py) through the same submit → poll → fetch result path.

The interface is taken from the official OpenAPI document https://api.mothquantum.com/openapi.json :
  POST /engines/blur-core-v1/process  {"params": {...}} → 202 {"job_id", "status", "submitted_at"}
  GET  /jobs/{job_id}/status          → {"status", "error", ...}
  GET  /jobs/{job_id}/result          → {"result": ...}
    GET  /jobs?limit=&cursor=           → {"jobs": [...], "next_cursor"}, the account's jobs, newest first
    GET  /me                            → the current account (used to check the key)
Authentication: Authorization: Bearer <moth_ API key>
"""
import time

import numpy as np
import requests

DEFAULT_BASE = "https://api.mothquantum.com/api/v1"
ENGINE = "blur-core-v1"

# Cloudflare in front of the API rejects some default user agents, so this one says honestly what it is
USER_AGENT = "quantum-sculpting-prototype/0.1 (python-requests)"

RETRY_SCALE = 1.0       # lowered in tests so they do not really wait

DONE = {"completed", "succeeded", "success"}
FAILED = {"failed", "cancelled", "canceled"}

_HINTS = {
    401: "The API key is invalid or the account is not active.",
    403: "This account may not use the engine this way.",
    429: "Too many requests; wait a moment and try again.",
    503: "Atlas is temporarily unavailable; try again later.",
}


class AtlasError(RuntimeError):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status          # HTTP status code; None when it is not an HTTP error


class PayloadTooLarge(AtlasError):
    """The job's data is over Atlas's limit of about 2 MB per job (error code TMPRL1103)."""


def is_payload_error(detail):
    text = str(detail or "").lower()
    return "tmprl1103" in text or ("payload" in text and "size" in text)


class Atlas:
    def __init__(self, key, base=None):
        key = (key or "").strip()
        if not key:
            raise AtlasError("No Atlas API key set.")
        self.base = (base or DEFAULT_BASE).rstrip("/")
        self._headers = {
            "Authorization": f"Bearer {key}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }

    def _request(self, method, path, body=None, timeout=120, params=None):
        for attempt in range(6):
            try:
                r = requests.request(method, self.base + path, json=body, params=params,
                                     headers=self._headers, timeout=timeout)
            except requests.RequestException as e:
                raise AtlasError(f"Cannot reach Atlas ({type(e).__name__}). Check the network and try again.") from e
            if r.status_code != 429 or attempt == 5:
                break
            # tiling submits many jobs in a row; when rate-limited, wait as the server asks (or double the wait each time)
            wait = r.headers.get("Retry-After", "")
            time.sleep(min(float(wait) if wait.isdigit() else 2.0 * 2 ** attempt, 60.0) * RETRY_SCALE)
        if r.status_code >= 400:
            raise AtlasError(_describe_error(r), status=r.status_code)
        try:
            return r.json()
        except ValueError as e:
            raise AtlasError(f"Atlas did not return JSON (HTTP {r.status_code}).") from e

    def me(self):
        return self._request("GET", "/me")

    def submit(self, params, engine=ENGINE, mode=None):
        """mode is a switch reserved by the platform (e.g. "qpu": run on a real chip); it goes at the top level and must not also be written into params."""
        body = {"params": params, **({"mode": mode} if mode else {})}
        return self._request("POST", f"/engines/{engine}/process", body)

    def status(self, job_id):
        return self._request("GET", f"/jobs/{job_id}/status")

    def result(self, job_id):
        return self._request("GET", f"/jobs/{job_id}/result", timeout=300)

    def jobs(self, limit=50, cursor=None):
        """The account's jobs, newest first. The state is the last one the server recorded, and may lag slightly behind status()."""
        params = {"limit": int(limit), **({"cursor": cursor} if cursor else {})}
        return self._request("GET", "/jobs", params=params, timeout=30)


def _describe_error(r):
    """The error body is application/problem+json: {"title", "detail", ...}."""
    title = detail = ""
    try:
        body = r.json()
        title, detail = str(body.get("title") or ""), str(body.get("detail") or "")
    except ValueError:
        detail = r.text[:300]
    hint = _HINTS.get(r.status_code, "")
    extra = ": ".join(p for p in (title, detail) if p)
    return f"Atlas returned HTTP {r.status_code}. {hint} {extra}".strip()


def build_params(grid, strength=0.5, style="x", reach=0.0, axes=None, shots=None):
    """Arrange a 3D array and its parameters as the params of blur-core-v1."""
    grid = np.asarray(grid)
    if np.array_equal(grid, grid.astype(np.int64)):
        values = grid.astype(np.int64).tolist()         # a 0/1 grid is sent as integers, which makes the request body much smaller
    else:
        values = np.round(grid.astype(np.float64), 5).tolist()
    params = {"values": values, "strength": float(strength), "style": style, "reach": float(reach)}
    if axes is not None:
        params["axes"] = [int(a) for a in axes]
    if shots:
        params["shots"] = int(shots)
    return params


def extract_grid(body, shape):
    """Take the array with the input's shape out of the /result response.

    The documentation says the result is a nested list with the input's shape; what is observed is {"output": [...]}. Both are accepted.
    """
    result = body.get("result") if isinstance(body, dict) else body
    if isinstance(result, dict):
        for name in ("output", "values", "result", "data"):
            if isinstance(result.get(name), list):
                result = result[name]
                break
        else:
            lists = [v for v in result.values() if isinstance(v, list)]
            if len(lists) != 1:
                raise AtlasError(f"Unexpected Atlas result; fields: {sorted(result)}")
            result = lists[0]
    if not isinstance(result, list):
        raise AtlasError("The Atlas result has no array.")
    try:
        arr = np.asarray(result, dtype=np.float32)
    except (ValueError, TypeError) as e:
        raise AtlasError("Atlas returned an irregular array.") from e
    if arr.size != int(np.prod(shape)):
        raise AtlasError(f"Atlas returned {arr.size} values; {int(np.prod(shape))} were sent.")
    return arr.reshape(shape)

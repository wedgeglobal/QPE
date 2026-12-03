"""Evolve can also take its random numbers from Atlas's Comet Quantum RNG (comet-qrng-v1).

What the engine does (see its description in https://api.mothquantum.com/openapi.json): prepare a row of qubits in |+⟩,
measure them on the emulator (emu) or an IBM chip (qpu), estimate how much entropy the measured data holds, extract uniform random bytes from it,
and return them with a certificate that states where this batch of bytes came from.

    POST /engines/comet-qrng-v1/process  {"params": {...}}, plus a top-level "mode": "qpu" for a real chip
    The result is in result.output: random.hex is the bytes; entropy_report / provenance / bell_witness say where they came from

The two devices differ a great deal, and the interface must say so plainly:
    emu  The Atlas emulator. It gives pseudo-random numbers, which the engine itself grades "simulator-baseline"; for comparison only.
    qpu  A real IBM quantum chip, on Moth's own IBM account. The engine grades it "hardware-accounted":
              the entropy is accounted from the measured data. The attached Bell test only shows that this chip's entangling gates and readout are good enough; the engine itself states
              that it is not a device-independent certification.

Seen on the real service (2026-10-05): the emulator once; a real chip three times, landing on ibm_marrakesh, ibm_boston and ibm_fez,
each using 5 seconds of chip time and about 2 minutes from submission to result. The API overview says mode=qpu needs the run_quantum permission on the account,
but an account without it also ran (the job's gated_features was empty); a refusal is a 403 and costs no credits.

One run submits a single job (5 credits). The pool of bytes it returns is used in order: how the nations are founded, what each turn asks,
and what is measured all draw from it. When it runs out, the run continues on bytes expanded from the pool (SHAKE-256), and the turn where that began is recorded.
"""
import hashlib

import numpy as np

import atlas

ENGINE = "comet-qrng-v1"
CREDITS = 5                 # credits spent per run (credits_per_run on the engine page)
DEVICES = ("emu", "qpu")


def need(turns):
    """Roughly how many bytes turns turns of evolution need. Per turn: 2 bytes per nation decide what is asked, 6 decide what is measured,
    and now and then a nation splits and uses 8 more; estimated for 16 nations with a margin of double."""
    return 128 + 64 * int(turns)


def request(device, want):
    """The (params, mode) handed to Atlas.submit.

    How many bytes can be extracted depends on qubits × shots: the engine only gets how often each outcome occurred, not the order,
    so each shot loses about log2(shots) bits. The emulator allows at most 20 qubits for the whole circuit and the Bell test takes 8;
    with only 12 left almost nothing can be extracted, so there is no Bell test on the emulator and all 20 go to random numbers.
    Measured: the emulator with 20 qubits × 10000 shots gave 8,388 bytes; a real chip with 100 qubits gave from 8 thousand to over 60 thousand bytes,
    the difference coming from the most biased qubit (the engine estimates the entropy per bit from the worst one).
    """
    want = int(min(max(want, 32), 1_000_000))
    common = {"shots": 10000, "output_bytes": want, "include_raw_counts": False}
    if device == "qpu":
        return {"num_qubits": 100, "bell_witness": True, **common}, "qpu"
    return {"mode": "emu", "num_qubits": 20, "bell_witness": False, **common}, None


def _number(value):
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _text(value):
    return value[:80] if isinstance(value, str) and value else None


def summarise(nbytes, detail):
    """Summary for the interface. Fields are written as the real service returns them: the grade is in entropy_report; the certificate the description mentions
    is absent from real responses, and is kept only in case it appears later."""
    part = lambda name: detail[name] if isinstance(detail.get(name), dict) else {}     # noqa: E731
    report, cert, source, bell = part("entropy_report"), part("certificate"), part("provenance"), part("bell_witness")
    flag = lambda value: value if isinstance(value, bool) else None                    # noqa: E731
    accounted = flag(report.get("entropy_accounted"))
    h_bit = _number(report.get("h_bit"))
    return {
        "bytes": nbytes,
        "accounted": accounted if accounted is not None else flag(cert.get("certified")),   # whether the entropy was accounted from the measured data
        "grade": _text(report.get("grade")) or _text(cert.get("grade")),
        "h_bit": h_bit if h_bit is not None else _number(cert.get("h_bit")),   # estimated entropy in each measured bit
        "healthy": flag(report.get("health_passed")),
        "device": _text(source.get("mode")),
        "backend": _text(source.get("backend")),
        "qpu_seconds": _number(source.get("qpu_seconds")),
        "bell": None if _number(bell.get("S")) is None else {
            "s": _number(bell.get("S")), "sigma": _number(bell.get("sigma_S")),
            "violates": bell.get("violates_classical_3sigma") is True},
    }


def parse(body):
    """From the /jobs/{id}/result response, take (random bytes, summary for the interface, full details for the record).
    Apart from the bytes themselves, nothing missing counts as an error."""
    out = body.get("result") if isinstance(body, dict) else None
    if isinstance(out, dict) and isinstance(out.get("output"), dict):
        out = out["output"]
    random = out.get("random") if isinstance(out, dict) else None
    text = random.get("hex") if isinstance(random, dict) else None
    if not isinstance(text, str):
        fields = sorted(out) if isinstance(out, dict) else type(out).__name__
        raise atlas.AtlasError(f"Unexpected answer from {ENGINE}; fields: {fields}")
    try:
        data = bytes.fromhex(text)
    except ValueError as e:
        raise atlas.AtlasError(f"{ENGINE} returned the random numbers in a form this app cannot read (not hexadecimal).") from e
    if not data:
        raise atlas.AtlasError(f"{ENGINE} returned no random bytes this time: the measured data held no extractable entropy.")
    detail = {k: v for k, v in out.items() if k not in ("random", "raw")}        # raw is every measurement outcome, too large
    return data, summarise(len(data), detail), detail


class Pool:
    """A pool of random bytes handed out in order; the interface is the few numpy random methods nations uses.

    It does not stop when the pool runs out: it continues with bytes expanded from the pool (SHAKE-256), and stretched records how many were handed out that way.
    The same pool and the same order of calls give the same result, so a history can be replayed exactly.
    """

    def __init__(self, data):
        self.data = bytes(data)
        if not self.data:
            raise ValueError("The random bytes are empty.")
        self.used = 0                # bytes handed out in total
        self._more = b""

    @property
    def stretched(self):
        """How many of the bytes handed out are no longer the pool's original ones."""
        return max(self.used - len(self.data), 0)

    def take(self, n):
        start, self.used = self.used, self.used + n
        out = self.data[start:start + n]
        if len(out) < n:
            a = max(start - len(self.data), 0)
            b = self.used - len(self.data)
            if b > len(self._more):                         # SHAKE output is prefix-consistent, so ask for more when short
                self._more = hashlib.shake_256(b"quantum sculpting " + self.data).digest(max(2 * b, 4096))
            out += self._more[a:b]
        return out

    def _unit(self, n):
        """Turn n bytes into a number in [0, 1)."""
        return int.from_bytes(self.take(n), "big") / float(1 << (8 * n))

    def random(self):
        return self._unit(6)

    def choice(self, n, p=None):
        p = np.full(n, 1.0 / n) if p is None else np.asarray(p, dtype=np.float64)
        return int(min(np.searchsorted(np.cumsum(p), self._unit(2) * p.sum(), side="right"), n - 1))

    def integers(self, high):
        return int.from_bytes(self.take(4), "big") % int(high)

    def uniform(self, low, high, size):
        values = np.array([self._unit(2) for _ in range(int(np.prod(size)))]).reshape(size)
        return low + (high - low) * values

"""For manual testing: start a fake Atlas, then the app pointed at it (http://127.0.0.1:8766).

The API key and all output go to a temporary folder, touching neither the real key nor the project's input/, grids/ and output/.
Enter fake_atlas.TEST_KEY in the interface to click through the Atlas path without a real key.
"""
import sys
import tempfile
from pathlib import Path

here = Path(__file__).resolve().parent
sys.path.insert(0, str(here.parent / "app"))
sys.path.insert(0, str(here))

import server                                           # noqa: E402
from fake_atlas import TEST_KEY, TOO_LARGE, FakeAtlas   # noqa: E402

fake = FakeAtlas(port=8799).start()
fake.polls_needed = 4                        # with polling every 2 seconds, a job runs for about 6 seconds
# start the job list with a few jobs submitted elsewhere; otherwise it is empty on first opening
for minutes, engine, status in [(7, "blur-core-v1", "completed"), (26, "blur-core-v1", "completed"),
                                (95, "qrc-image-v1", "completed"), (190, "blur-core-v1", "failed"),
                                (60 * 9, "coin-toss-v1", "completed"), (60 * 30, "blur-v1", "cancelled"),
                                (60 * 80, "blur-core-v1", "completed")]:
    fake.add_job(engine, status, age=minutes * 60, error=TOO_LARGE if status == "failed" else None)
fake.add_job("blur-core-v1", "completed", age=3600 * 5, owner="someone-else-in-the-org")
for i in range(240):                         # plus a batch of old ones, so the list is long enough to need Load More
    fake.add_job(age=3600 * 100 + i * 900)
scratch = tempfile.mkdtemp(prefix="quantum-sculpting-test-")
print(f"Fake Atlas at {fake.base} | test key: {TEST_KEY} | scratch: {scratch}", flush=True)
sys.argv = [sys.argv[0], "--port", "8766", "--atlas-base", fake.base, "--home", scratch, "--data", scratch]
server.main()

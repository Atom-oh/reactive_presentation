"""The whole worker inside its real image, without a network. Runs only where the image was built:

    docker build --platform linux/arm64 -t remarp-pptx platform/pptx
    PPTX_IMAGE=remarp-pptx python3 -B -m unittest discover -s platform/pptx/tests
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

TESTS = Path(__file__).resolve().parent
IMAGE = os.environ.get("PPTX_IMAGE")
INSIDE = os.environ.get("PPTX_INSIDE") == "1"


PARENT, READABLE = "/opt/venv/bin/python-parent", "/opt/venv/bin/python"
# Lambda refused prctl(PR_SET_DUMPABLE) or prctl(PR_SET_CHILD_SUBREAPER) with EPERM; its log does not say which, and its
# filter is not documented. So refuse every option except names and reading, and what container hosts usually refuse.
PRCTL_ALLOWED = (15, 16, 3, 21, 23, 39)
HOST = [{"names": ["prctl"], "action": "SCMP_ACT_ERRNO", "errnoRet": 1, "args": [{"index": 0, "value": n, "op": "SCMP_CMP_EQ"}]}
        for n in range(1, 80) if n not in PRCTL_ALLOWED]
HOST.append({"names": ["ptrace", "process_vm_readv", "process_vm_writev", "unshare", "setns", "mount", "umount2", "pivot_root", "chroot",
                       "bpf", "perf_event_open", "userfaultfd", "keyctl", "add_key", "request_key", "io_uring_setup", "kcmp"],
             "action": "SCMP_ACT_ERRNO", "errnoRet": 1})


def refused(*names):
    return [*HOST, {"names": list(names), "action": "SCMP_ACT_ERRNO", "errnoRet": 1}]


@unittest.skipUnless(IMAGE and not INSIDE, "set PPTX_IMAGE to a built image")
class Image(unittest.TestCase):
    def inside(self, tests, python=PARENT, refuse=None, init=False):
        with tempfile.NamedTemporaryFile("w", suffix=".json") as profile:
            json.dump({"defaultAction": "SCMP_ACT_ALLOW", "syscalls": refuse}, profile)
            profile.flush()
            host = ["--security-opt", f"seccomp={profile.name}", "--security-opt", "no-new-privileges"] if refuse else []
            host += ["--init"] if init else []  # a readable process of the same user, as Lambda's init may be
            done = subprocess.run(
                ["docker", "run", "--rm", "--network", "none", "--ipc", "none", "--read-only", "--tmpfs", "/tmp:size=2g", "--user", f"{os.getuid()}:{os.getgid()}",
                 "--memory", "5120m", "--cap-drop", "ALL", *host, "-v", f"{TESTS}:/tests:ro",
                 "-e", "PPTX_INSIDE=1", "-e", "SECRET_MARKER=parent-only", "-e", "AWS_DEFAULT_REGION=ap-northeast-2",
                 "--entrypoint", python, IMAGE, "-B", "/tests/test_container.py", tests], capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stdout[-4000:] + done.stderr[-4000:])

    def test_the_worker_in_its_image(self):
        self.inside("Inside")

    def test_the_worker_where_the_host_refuses_what_lambda_may_refuse(self):
        self.inside("Inside", refuse=HOST, init=True)

    def test_nothing_is_opened_without_the_socket_filter(self):
        self.inside("NoFilter", refuse=refused("seccomp"))

    def test_nothing_is_opened_when_the_parent_can_be_read(self):
        self.inside("Readable", python=READABLE, refuse=refused("landlock_create_ruleset"))

    def test_nothing_is_opened_when_the_init_process_can_be_read(self):
        self.inside("Readable", refuse=refused("landlock_create_ruleset"), init=True)

    def test_the_worker_without_landlock_and_without_such_a_process(self):
        self.inside("Inside", refuse=refused("landlock_create_ruleset"))


class Call(unittest.TestCase):
    PREFIX = "jobs/00000000-0000-4000-8000-000000000001"
    BUILD = "00000000-0000-4000-8000-000000000002"

    def setUp(self):
        from worker import handler
        self.handler, self.store = handler, {}
        store = self.store

        class Body(bytes):
            def iter_chunks(self, size):
                return (self[i:i + size] for i in range(0, len(self), size))

        class S3:
            def put_object(self, Key, Body, ChecksumSHA256, **_):
                store[Key] = Body

            def get_object(self, Key, **_):
                return {"Body": Body(store[Key])}

        handler.boto3.client = lambda *_, **__: S3()

    def call(self, action, **more):
        access = {"accessKeyId": "a", "secretAccessKey": "b", "sessionToken": "c"}
        return self.handler.handler({"action": action, "prefix": self.PREFIX, "bucket": "b", "credentials": access, **more})

    def json(self, name):
        return json.loads(self.store[f"{self.PREFIX}/{name}"])

    def refuses(self, why):
        """A failed job with a status, the reason in the log, and the upload never read."""
        summary = self.call("convert", title="x", parts={"pptx": 1})
        self.assertIn(why, summary["failed"])
        self.assertEqual((list(self.store), self.json("status.json")["code"]), ([f"{self.PREFIX}/status.json"], "internal"))


@unittest.skipUnless(INSIDE, "runs in the container")
class NoFilter(Call):
    def test_fails_closed(self):
        self.refuses("the kernel refused the socket filter")


@unittest.skipUnless(INSIDE, "runs in the container")
class Readable(Call):
    def test_fails_closed(self):
        self.refuses("the sandbox does not hold here, code 83")


@unittest.skipUnless(INSIDE, "runs in the container")
class Inside(Call):
    def convert(self, slides, pdf=None):
        import tempfile

        import fixture
        with tempfile.TemporaryDirectory() as folder:
            raw = fixture.write(Path(folder, "x.pptx"), slides).read_bytes()
        middle = len(raw) // 2
        self.store.update({f"{self.PREFIX}/in/pptx.000": raw[:middle], f"{self.PREFIX}/in/pptx.001": raw[middle:]})
        parts = {"pptx": 2}
        if pdf:
            self.store[f"{self.PREFIX}/in/pdf.000"] = pdf
            parts["pdf"] = 1
        return self.call("convert", title="시험", parts=parts)

    def test_convert_compare_and_build(self):
        import fixture
        summary = self.convert(fixture.DEMO)
        self.assertEqual(summary.get("slides"), 4, summary)
        self.assertEqual(self.json("status.json")["state"], "ready")
        result = self.json("work/result.json")
        self.assertEqual([s["hidden"] for s in result["slides"]], [False, False, True, False])
        self.assertTrue(all(s["original"] and s["difference"] < 5 for s in result["slides"]), result["slides"])
        self.assertIn("NOTE-MARKER", self.store[f"{self.PREFIX}/work/notes.txt"].decode())

        summary = self.call("build", buildId=self.BUILD, pictures=[2], ratio=result["ratio"])
        self.assertIn("score", summary, summary)
        built = self.json(f"build/{self.BUILD}/result.json")
        self.assertTrue(built["quality"]["rendered"])
        self.assertFalse([f for f in built["quality"]["findings"] if f["severity"] == "critical"])
        files = {k: v for k, v in self.store.items() if f"/build/{self.BUILD}/files/" in k}
        self.assertEqual({k.split("/files/")[1] for k in files}, {f["path"] for f in built["files"]})
        self.assertFalse([k for k, v in files.items() if b"NOTE-MARKER" in v])

    def test_the_users_pdf_is_the_reference_only_when_it_shows_these_slides(self):
        import fixture
        import tempfile
        from worker import intake
        def pdf(slides):
            with tempfile.TemporaryDirectory() as folder:
                fixture.write(Path(folder, "in.pptx"), slides)
                intake.main({"folder": folder})
                return self.handler.office(Path(folder)).read_bytes()
        shown = [s for s in fixture.DEMO if not s.get("hidden")]
        self.convert(fixture.DEMO, pdf(shown))
        result = self.json("work/result.json")
        self.assertEqual((result["source"], [s["original"] for s in result["slides"]]), ("pdf", [True, True, False, True]))
        self.convert(fixture.DEMO, pdf(shown[:1]))
        result = self.json("work/result.json")
        self.assertEqual(result["source"], "libreoffice")
        self.assertIn("PDF", result["sourceNote"])
        # A PDF that looks right but cannot be drawn.
        draw, tried = self.handler.draw, []
        def fail_once(job, path, pages, folder, ratio):
            tried.append(path.name)
            return draw(job, path, pages, folder, ratio) and len(tried) > 1
        self.handler.draw = fail_once
        self.addCleanup(setattr, self.handler, "draw", draw)
        self.convert(fixture.DEMO, pdf(shown))
        result = self.json("work/result.json")
        self.assertEqual((tried, result["source"], [s["original"] for s in result["slides"]]),
                         (["in.pdf", "reference.pdf"], "libreoffice", [True] * 4))
        self.assertIn("PDF", result["sourceNote"])

    def test_a_refused_file_says_why(self):
        self.store[f"{self.PREFIX}/in/pptx.000"] = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"
        self.call("convert", title="x", parts={"pptx": 1})
        status = self.json("status.json")
        self.assertEqual((status["state"], status["code"]), ("failed", "encrypted"))

    def test_a_step_reaches_neither_the_network_nor_this_process(self):
        import tempfile
        from worker import jail
        jail.check()
        probe = """
import os, socket, sys
seen = []
for family in (socket.AF_INET, socket.AF_INET6):
    try:
        socket.socket(family); seen.append("socket")
    except PermissionError:
        pass
socket.socket(socket.AF_UNIX)
if any("marker" in key.lower() or key.startswith("AWS") for key in os.environ): seen.append("environment")
for name in ("environ", "mem", "maps", "fd/0"):
    try:
        open(f"/proc/{sys.argv[2]}/{name}", "rb").read(1); seen.append(name)
    except (PermissionError, OSError):
        pass
open(sys.argv[1], "w").write(repr(seen))
"""
        with tempfile.TemporaryDirectory() as folder:
            out = Path(folder, "out")
            self.assertEqual(jail.run([sys.executable, "-c", probe, str(out), str(os.getpid())], timeout=20, memory_mb=500), 0)
            self.assertEqual(out.read_text(), "[]")

    def test_time_and_memory_limits_end_a_step_and_its_children(self):
        import time
        from worker import jail
        started, before = time.monotonic(), jail.processes()
        self.assertEqual(jail.run(["/bin/sh", "-c", "(setsid sleep 60 &) ; (setsid /opt/venv/bin/python-parent -c 'import time; time.sleep(60)' &) ; sleep 60"], timeout=1, memory_mb=500), -1)
        self.assertEqual(jail.run([sys.executable, "-c", "x = b'1' * (600 << 20); import time; time.sleep(60)"],
                                  timeout=30, memory_mb=300), -1)
        self.assertLess(time.monotonic() - started, 15)
        self.assertEqual(jail.processes(), before)

    def test_a_process_that_looks_dead_is_ended_too(self):
        import time
        from worker import jail
        with tempfile.TemporaryDirectory() as folder:
            beat = Path(folder, "beat")
            program = ("import ctypes, os, sys, threading, time\n"
                       "if os.fork(): time.sleep(1); os._exit(0)\n"
                       "os.setsid()\n"
                       "def go():\n"
                       "    while True: open(sys.argv[1], 'a').write('x'); time.sleep(0.05)\n"
                       "threading.Thread(target=go).start()\n"
                       "ctypes.CDLL(None).syscall(93, 0)\n")  # exit on arm64: this thread only
            before = jail.processes()
            self.assertEqual(jail.run([jail.PYTHON, "-c", program, str(beat)], timeout=20, memory_mb=500), 0)
            size = beat.stat().st_size
            time.sleep(0.5)
            self.assertGreater(size, 5)
            self.assertEqual((beat.stat().st_size, jail.processes()), (size, before))


if __name__ == "__main__":
    sys.path[:0] = [str(TESTS), "/var/task"]
    unittest.main()

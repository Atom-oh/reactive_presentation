"""Runs the programs that read an untrusted document: no internet sockets, no credentials, bounded time and memory.

The function's network has no route to the internet and its credentials open one job only. This is the layer
inside: LibreOffice, poppler, Chromium and the converter cannot use even those.
"""
import ctypes
import json
import os
import re
import resource
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path

sys.path[:0] = [str(Path(__file__).resolve().parent.parent)]  # also runs as a script, see run()
from worker.common import HOME, MB, Refused  # noqa: E402

PR_SET_DUMPABLE, PR_SET_CHILD_SUBREAPER = 4, 36
NO_FILTER = 97
peak = [0]
PAGE = os.sysconf("SC_PAGE_SIZE")


def protect_parent():
    """Children run as the same user: keep them out of this process's memory and environment, and keep orphans."""
    libc = ctypes.CDLL(None, use_errno=True)
    for option, value in ((PR_SET_DUMPABLE, 0), (PR_SET_CHILD_SUBREAPER, 1)):
        if libc.prctl(option, value, 0, 0, 0):
            raise OSError(ctypes.get_errno(), "prctl")


def descendants():
    parents = {}
    for entry in os.listdir("/proc"):
        if entry.isdigit():
            try:
                stat = Path("/proc", entry, "stat").read_text()
            except OSError:
                continue
            parents.setdefault(int(stat.rpartition(")")[2].split()[1]), []).append(int(entry))
    found, queue = [], [os.getpid()]
    while queue:
        children = parents.get(queue.pop(), [])
        found += children
        queue += children
    return found


def memory(pids):
    total = 0
    for pid in pids:
        try:
            _, resident, shared = Path("/proc", str(pid), "statm").read_text().split()[:3]
        except OSError:
            continue
        total += (int(resident) - int(shared)) * PAGE
    return total


def peak_mb():
    return round(peak[0] / MB)


def kill_all():
    """Every process a step left behind, also one that moved to its own session."""
    for _ in range(50):
        pids = descendants()
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            return
        time.sleep(0.05)
    os._exit(1)  # something untrusted is still alive: this environment must not serve another call


def clear_temp():
    """Nothing a step left in the shared temporary folder outlives the call."""
    for path in Path(tempfile.gettempdir()).iterdir():
        shutil.rmtree(path, ignore_errors=True) if path.is_dir() and not path.is_symlink() else path.unlink(missing_ok=True)


def run(args, *, timeout, memory_mb, stdin=b"", env=None):
    """The exit code, or -1 after the time or memory limit. Output is dropped: it can quote the document."""
    # A file, not a pipe: a child that never reads could otherwise block this process past the time limit.
    # Its own home and temporary folder: no step finds configuration or files another one planted.
    with tempfile.TemporaryFile() as source, tempfile.TemporaryDirectory(prefix="home-") as home:
        source.write(stdin)
        source.seek(0)
        child = subprocess.Popen(
            [sys.executable, "-I", str(HOME / "worker/jail.py"), *args], stdin=source,
            stdout=subprocess.DEVNULL, stderr=None if os.environ.get("PPTX_DEBUG") else subprocess.DEVNULL,
            start_new_session=True, close_fds=True, cwd=HOME,
            env={"PATH": "/usr/bin:/bin", "HOME": home, "TMPDIR": home, "LANG": "C.UTF-8",
                 "PLAYWRIGHT_BROWSERS_PATH": os.environ.get("PLAYWRIGHT_BROWSERS_PATH", ""), **(env or {})})
        deadline = time.monotonic() + timeout
        try:
            while True:
                try:
                    code = child.wait(0.25)
                    if code == NO_FILTER:
                        raise RuntimeError("the kernel refused the socket filter")
                    return code
                except subprocess.TimeoutExpired:
                    used = memory(descendants())
                    peak[0] = max(peak[0], used)
                    if time.monotonic() > deadline or used > memory_mb * MB:
                        return -1
        finally:
            kill_all()


def step(name, request, *, timeout, memory_mb):
    """Runs worker/<name>.py sandboxed and returns its reply. Raises Refused with a message for the user.
    A link in place of the reply could name a file that only this process may read."""
    with tempfile.TemporaryDirectory() as folder:
        reply = Path(folder, "reply.json")
        code = run([sys.executable, "-s", "-B", "-m", f"worker.{name}", str(reply)], timeout=timeout, memory_mb=memory_mb,
                   stdin=json.dumps(request).encode(), env={"PYTHONPATH": str(HOME)})
        if code == -1:
            raise Refused("too_big", "파일이 너무 크거나 복잡해서 시간 안에 처리하지 못했습니다. 슬라이드를 나눠서 올려 주세요.")
        if reply.is_symlink() or not reply.is_file() or reply.stat().st_size > 64 * MB:
            raise RuntimeError(f"{name} stopped with code {code}")
        result = json.loads(reply.read_text(encoding="utf-8"))
    if "refused" in result:
        code = str(result["refused"]["code"])
        raise Refused(code if re.fullmatch(r"\w{1,40}", code) else "refused", str(result["refused"]["message"])[:300])
    if "failed" in result:
        # `where` in common.py. The step read the document, so anything else it may say stays out of the log.
        place = result["failed"] if re.fullmatch(r"\w{1,60} at \w{1,40}\.py:\d{1,6}", str(result["failed"])) else "unknown error"
        raise RuntimeError(f"{name}: {place}")
    return result


def lock():
    """No socket but Unix and netlink ones, and no way to look into another process."""
    import seccomp
    rules = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
    denied = seccomp.ERRNO(13)
    for family in range(64):
        if family not in (socket.AF_UNIX, socket.AF_NETLINK):
            rules.add_rule(denied, "socket", seccomp.Arg(0, seccomp.EQ, family))
    rules.add_rule(denied, "socket", seccomp.Arg(0, seccomp.GE, 64))
    # io_uring opens sockets without the socket call.
    for call in ("io_uring_setup", "ptrace", "process_vm_readv", "process_vm_writev", "pidfd_getfd"):
        rules.add_rule(denied, call)
    rules.load()


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * MB, 1024 * MB))
    try:
        lock()
    except Exception:  # noqa: BLE001 - nothing untrusted runs without the filter
        os._exit(NO_FILTER)
    os.execvp(sys.argv[1], sys.argv[1:])

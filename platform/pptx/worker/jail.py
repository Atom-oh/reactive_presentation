"""Runs the programs that read an untrusted document: no internet sockets, no credentials, bounded time and memory.

The task's network has no route to the internet and its credentials open one job only. This is the layer inside:
LibreOffice, poppler, Chromium and the converter cannot use even those, nor ask the task's own address for more.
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

NO_FILTER = 97
PYTHON = str(Path(sys.prefix, "bin/python"))  # sys.executable is the one only this process may use (Dockerfile)
peak = [0]
PAGE = os.sysconf("SC_PAGE_SIZE")


def check():
    """Raises unless the sandbox holds here, before every job (probe.py).

    Children run as the same user, so the kernel has to keep them out of this process's memory and environment.
    PR_SET_DUMPABLE would do that too, but only from that call on, and a host may refuse it. The image therefore starts
    this process from an executable its user cannot read: the kernel protects it from its first instruction on."""
    code = run([PYTHON, "-I", "-B", str(HOME / "worker/probe.py")], timeout=30, memory_mb=500)
    if code:
        raise RuntimeError(f"the sandbox does not hold here, code {code}")


def processes():
    """This user's living processes but this one, as (pid, start time): a number alone could be used again."""
    found, user = set(), f"\nUid:\t{os.getuid()}\t"
    for entry in os.listdir("/proc"):
        if entry.isdigit() and int(entry) != os.getpid():
            try:
                fields = Path("/proc", entry, "stat").read_text().rpartition(")")[2].split()
                # Not the owner of the folder: that is root for a process that made itself unreadable.
                ours = user in Path("/proc", entry, "status").read_text(errors="replace")
            except OSError:
                continue
            # A process whose first thread has ended looks dead (Z) while its other threads go on: field 17 counts them.
            if ours and (fields[0] not in "ZX" or int(fields[17]) > 1):
                found.add((int(entry), fields[19]))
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


def kill_all(before):
    """Every process a step left behind, also one that moved to its own session or lost its parent: all that were not
    there before the step."""
    for _ in range(50):
        left = processes() - before
        for pid, _started in left:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
        try:
            while os.waitpid(-1, os.WNOHANG)[0]:
                pass
        except ChildProcessError:
            if not left:
                return
        time.sleep(0.05)
    os._exit(1)  # something untrusted is still alive: it must not meet the rest of the job


def clear_temp():
    """Nothing a step left in the shared temporary folder outlives the call."""
    for path in Path(tempfile.gettempdir()).iterdir():
        shutil.rmtree(path, ignore_errors=True) if path.is_dir() and not path.is_symlink() else path.unlink(missing_ok=True)


def run(args, *, timeout, memory_mb, stdin=b"", env=None):
    """The exit code, or -1 after the time or memory limit. Output is dropped: it can quote the document."""
    # A file, not a pipe: a child that never reads could otherwise block this process past the time limit.
    # Its own home and temporary folder: no step finds configuration or files another one planted.
    before = processes()
    with tempfile.TemporaryFile() as source, tempfile.TemporaryDirectory(prefix="home-") as home:
        source.write(stdin)
        source.seek(0)
        child = subprocess.Popen(
            [PYTHON, "-I", str(HOME / "worker/jail.py"), *args], stdin=source,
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
                    used = memory(pid for pid, _ in processes() - before)
                    peak[0] = max(peak[0], used)
                    if time.monotonic() > deadline or used > memory_mb * MB:
                        return -1
        finally:
            kill_all(before)


def step(name, request, *, timeout, memory_mb):
    """Runs worker/<name>.py sandboxed and returns its reply. Raises Refused with a message for the user.
    A link in place of the reply could name a file that only this process may read."""
    with tempfile.TemporaryDirectory() as folder:
        reply = Path(folder, "reply.json")
        code = run([PYTHON, "-s", "-B", "-m", f"worker.{name}", str(reply)], timeout=timeout, memory_mb=memory_mb,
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
    if "NoNewPrivs:\t1" in Path("/proc/self/status").read_text():
        rules.set_attr(seccomp.Attr.CTL_NNP, 0)  # already set for good: do not ask again, the host may refuse prctl
    rules.load()
    # A Landlock domain keeps this process and its children out of the memory and environment of every process outside
    # it, such as an init the host adds. It has to handle something: making block devices, which nobody here can anyway.
    # Kernels without Landlock refuse this. Whether that leaves a gap is for check() to find, not for this call.
    libc, handled = ctypes.CDLL(None), ctypes.c_uint64(1 << 11)
    rules = libc.syscall(444, ctypes.byref(handled), ctypes.c_size_t(8), 0)  # landlock_create_ruleset
    if rules >= 0:
        libc.syscall(446, rules, 0)  # landlock_restrict_self
        os.close(rules)


if __name__ == "__main__":
    signal.pthread_sigmask(signal.SIG_SETMASK, [])  # task.py blocks some, and children inherit that
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_FSIZE, (1024 * MB, 1024 * MB))
    try:
        lock()
    except Exception:  # noqa: BLE001 - nothing untrusted runs without the filter
        os._exit(NO_FILTER)
    os.execvp(sys.argv[1], sys.argv[1:])

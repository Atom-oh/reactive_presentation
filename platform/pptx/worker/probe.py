"""Runs inside the sandbox before any document is opened, and tries what a hostile document would try.
Exit code 0: everything was refused. It has to be this way round: a kernel or a host that ignores or refuses one of
the protections would otherwise only show once somebody uses the gap."""
import os
import socket
import sys

NETWORK, ENVIRONMENT, PROCESS = 81, 82, 83


def opens(path):
    try:
        with open(path, "rb"):
            return True
    except OSError:
        return False


def main():
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.socket(family).close()
        except OSError:
            continue
        return NETWORK
    if any(name.startswith(("AWS_", "ECS_", "PPTX_")) for name in os.environ):
        return ENVIRONMENT
    # Not only the parent: any process of this user that holds credentials or a connection would do.
    others = [entry for entry in os.listdir("/proc") if entry.isdigit() and int(entry) != os.getpid()]
    if any(opens(f"/proc/{pid}/{name}") for pid in others for name in ("mem", "environ")):
        return PROCESS
    return 0


if __name__ == "__main__":
    sys.exit(main())

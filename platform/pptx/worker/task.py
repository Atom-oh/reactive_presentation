"""The container's own process, and the only one with credentials: it fetches one job, does it and ends.

Nothing about the job is in the task's definition, environment or RunTask call. The API writes it to a key that only this
task may read (`tasks/<role session>/request.json`), right after ECS has told it which task this is.
"""
import json
import os
import signal
import sys
import threading
import time
import urllib.request

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

from . import handler

WAIT_SECONDS = 120  # the API writes the request within seconds, and this container needs longer to start
RUN_SECONDS = 15 * 60  # a 180-slide deck needs about 4 minutes


def end_after(seconds):
    """Whatever hangs, this process ends, and the kernel ends all others with it."""
    timer = threading.Timer(max(0, seconds), os._exit, (3,))
    timer.daemon = True
    timer.start()


def end_when_stopped():
    """As process 1 this one would ignore StopTask for 30 seconds. Only a signal from outside the container ends it: a
    program that reads the document runs as the same user and could send one too, but then the kernel names the sender.
    The signals stay blocked, so no handler runs; jail.py unblocks them for the programs it starts."""
    signals = {signal.SIGTERM, signal.SIGINT}
    signal.pthread_sigmask(signal.SIG_BLOCK, signals)

    def wait():
        while True:
            sent = signal.sigwaitinfo(signals)
            if sent.si_code == 0 and sent.si_pid == 0:  # SI_USER, which only the kernel can say, from no process in here
                os._exit(0)

    threading.Thread(target=wait, daemon=True).start()


def session():
    """This task's role session. ECS names it after the task."""
    with urllib.request.urlopen(os.environ["ECS_CONTAINER_METADATA_URI_V4"] + "/task", timeout=5) as answer:
        task = json.load(answer)["TaskARN"].rpartition("/")[2]
    return f"{os.environ['PPTX_TASK_ROLE_ID']}:{task}"


def take():
    """The job, once: its credentials do not stay in the bucket. None when nobody wants this task any more."""
    place = {"Bucket": os.environ["PPTX_BUCKET"], "Key": f"tasks/{session()}/request.json"}
    s3 = boto3.client("s3", config=Config(connect_timeout=5, read_timeout=20, retries={"max_attempts": 4, "mode": "standard"}))
    until = time.monotonic() + WAIT_SECONDS
    while True:
        try:
            request = json.loads(s3.get_object(**place)["Body"].read())
            break
        except ClientError as error:
            # Without the right to list the bucket, a missing key is a refused one.
            if error.response["Error"]["Code"] not in ("AccessDenied", "NoSuchKey"):
                raise
            if time.monotonic() > until:
                return None
        time.sleep(1)
    s3.delete_object(**place)
    return request


def main():
    end_when_stopped()
    end_after(WAIT_SECONDS + RUN_SECONDS)
    request = take()
    if request is None:
        print(json.dumps({"request": "none"}))
        return 2
    end_after(min(RUN_SECONDS, request["deadline"] - time.time()))
    handler.handler(request)
    return 0


if __name__ == "__main__":
    sys.exit(main())

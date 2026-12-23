# PPTX conversion on the web

Turns an uploaded PPTX into a Remarp deck without AI, next to a picture of every original slide.

## The converter

`converter/` is a copy of the converter in [oh-my-cloud-skills](https://github.com/Atom-oh/oh-my-cloud-skills), which the Remarp Mac app runs too: the PPTX import, the pre-publish quality check and the `_fw/4.0` framework its decks load. `converter.lock.json` names the commit and the SHA-256 of every file. Only what a PPTX needs is copied: of `compile.py`'s commands, `document`, `v1`, `rebuild` and `publish-check` work here; those for Markdown sources do not.

Never edit the copy. Fix the converter in oh-my-cloud-skills, then refresh it from a clone that has the commit:

```bash
python3 platform/pptx/refresh-converter.py --from <clone of oh-my-cloud-skills> <40-character commit>
python3 platform/pptx/refresh-converter.py --check
```

The refresh follows the imports from `compile.py` and `publish_check.py` and takes the whole runtime folder, so files that a later commit adds come along.

The tests run the same check, on every pull request that touches this folder (`.github/workflows/pptx.yml`), and fail when a file was edited, added or removed by hand:

```bash
python3 -B -m unittest discover -s platform/pptx/tests
```

## The worker

`Dockerfile` and `worker/` are the image of a Fargate task: Debian with LibreOffice, poppler, Chromium and Python. Each task does one thing for one job and answers through files in the job's S3 folder (`jobs/<job>/`). `task.py` fetches the job from the one key this task may read, removes it there, and ends the task when the work is done, when ECS stops it, or after 15 minutes. How tasks start is in `api/src/pptx/run.ts`.

`convert` reads the upload (`in/pptx.000`, ... and optionally `in/pdf.000`, ...) and writes `status.json` as it goes, then `work/`:

1. `intake.py` checks the file and repacks it with its true sizes. It refuses password-protected files, macros, ActiveX, DTDs and entities, and files over the limits in `common.py`. Links that load something from outside are removed from the copy LibreOffice opens. SVG pictures may have a DOCTYPE, which drawing programs write: LibreOffice gets them parsed and written again without it, and no entity can name a file.
2. `convert.py` runs the converter. Speaker notes leave the page here: `work/notes.txt` is for the owner, and no published file has them.
3. The originals are drawn from the uploaded PDF when its pages match the slides, else from LibreOffice's PDF. Fonts are never taken out of the PPTX.
4. `browser.py` opens the converted deck with its own runtime and takes a picture of every slide.
5. `compare.py` gives every slide a difference from 0 to 100, which only decides the order on the page.

`build` replaces the slides the user chose with the original's picture and writes the files to publish, a manifest with their SHA-256 and the quality score of `publish_check.py` to `build/<build>/`. The text of such a slide stays under its picture, so search, screen readers and the PDF still have it; it has no `data-rp-id`, so nothing on it can be edited.

The check skips a page over 4 MB (`SCAN_FILE_LIMIT`), secrets included, because the Mac app runs it while someone waits. The worker raises that to the largest page it can make (32 MB) and gives the search 90 seconds; the copy itself is unchanged.

### Untrusted files

LibreOffice, poppler, Chromium and the converter each run in `jail.py`: no internet sockets, no credentials, a clean environment, their own temporary home, and a time and memory limit that ends the whole process tree. Only the Python parent talks to S3, with credentials that come with the job and open that job's folder. The task's own role, which the parent could ask for at 169.254.170.2, opens the task's own request only.

They run as the same user as that parent, so three things keep them out of it:

- The parent runs from `python-parent`, a copy of Python with mode 0111. The kernel makes a process whose user cannot read its executable unreadable for that user's other processes (`would_dump` in `fs/exec.c`), from its first instruction on. `prctl(PR_SET_DUMPABLE)` would do the same, but only from that call on, and a host may refuse it.
- A Landlock domain, where the kernel has it, does the same for every other process outside the sandbox, such as an init the host adds.
- After a step, every process of this user that was not there before it is killed, whoever its parent is by then.

All of this was tried on Fargate (platform 1.4.0, kernel 6.1, 2026-12-23) with the settings in `lib/pptx-import.ts`: user 10001 without capabilities, a read-only image, and `/tmp` as the only writable folder. From inside the sandbox the credential address, DNS, S3 and the VPC endpoints were all out of reach. Lambda cannot run this: it refuses `seccomp(2)`, so nothing would keep these programs off the network.

Before every job `probe.py` runs in the sandbox and tries to open an internet socket and the memory and environment of every other process. If anything opens, or the kernel refuses the socket filter, the job fails before its upload is read, and the log says `the sandbox does not hold here` with a code (81 network, 82 environment variables, 83 another process) or `the kernel refused the socket filter`.

Logs carry counts, times and error types, never text from the file.

### Fonts

| Package | Fonts | Licence (the package's `copyright` file) |
| --- | --- | --- |
| `fonts-noto-cjk` | Noto Sans and Serif CJK | SIL OFL 1.1 |
| `fonts-nanum` | Nanum Gothic, Myeongjo, Square and others | SIL OFL 1.1 |
| `fonts-crosextra-carlito` | Carlito, same widths as Calibri | SIL OFL 1.1 |
| `fonts-liberation` | Liberation, same widths as Arial, Times New Roman and Courier New | SIL OFL 1.1 |
| `fonts-noto-color-emoji` | Noto Color Emoji | SIL OFL 1.1 |
| `fonts-dejavu-core`, `fonts-dejavu-mono` | DejaVu | Bitstream Vera licence |
| `fonts-opensymbol` | OpenSymbol, comes with LibreOffice | MPL 2.0 |

`fonts.conf` names a free font for the commercial ones Korean decks use, such as Malgun Gothic. The fonts only affect the pictures here; a published deck uses the fonts of the viewer's computer.

### Tests

The unit tests need Python only. `tests/test_container.py` runs the worker in its real image with the task's settings and without a network, also under a seccomp profile that refuses `prctl` and other calls Fargate allows today:

```bash
docker build --platform linux/arm64 -t remarp-pptx platform/pptx
PPTX_IMAGE=remarp-pptx python3 -B -m unittest discover -s platform/pptx/tests
```

Fixtures are synthetic (`tests/fixture.py`). Never add a real deck.

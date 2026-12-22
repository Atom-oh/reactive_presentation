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

# PPTX conversion on the web

Turns an uploaded PPTX into a Remarp deck without AI, next to a picture of every original slide.

## The converter

`converter/` is a copy of the converter in [oh-my-cloud-skills](https://github.com/Atom-oh/oh-my-cloud-skills), which the Remarp Mac app runs too: the PPTX import, the pre-publish quality check and the `_fw/4.0` framework its decks load. `converter.lock.json` names the commit and the SHA-256 of every file.

Never edit the copy. Fix the converter in oh-my-cloud-skills, then refresh it from a clone that has the commit:

```bash
python3 platform/pptx/refresh-converter.py --from <clone of oh-my-cloud-skills> <40-character commit>
python3 platform/pptx/refresh-converter.py --check
```

The tests run the same check and fail when a file was edited, added or removed by hand:

```bash
python3 -B -m unittest discover -s platform/pptx/tests
```

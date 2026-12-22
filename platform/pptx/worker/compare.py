"""How different each converted slide looks, to put the ones worth checking first. A hint, not a verdict."""
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np
from PIL import Image

from .common import WIDTH, step

NEAR, COLOUR = 2, 40  # at 480 pixels wide: 8 pixels of the slide, and a clearly different colour


def load(path, size):
    with Image.open(path) as image:
        return np.asarray(image.convert("RGB").resize(size, Image.BOX), np.int16)


def missing(a, b):
    """The share of pixels in `a` with no similar colour nearby in `b`."""
    height, width, _ = a.shape
    padded = np.pad(b, ((NEAR, NEAR), (NEAR, NEAR), (0, 0)), mode="edge")
    best = np.full((height, width), 999, np.int16)
    for y in range(2 * NEAR + 1):
        for x in range(2 * NEAR + 1):
            best = np.minimum(best, np.abs(a - padded[y:y + height, x:x + width]).max(2))
    return float((best > COLOUR).mean())


def difference(original, result, size=(480, 270)):
    """0 (the same) to 100. Text that moved a few pixels does not count."""
    a, b = load(original, size), load(result, size)
    return round(50 * (missing(a, b) + missing(b, a)), 2)


def main(request):
    size = (480, max(1, round(480 / request["ratio"])))
    Image.MAX_IMAGE_PIXELS = WIDTH * WIDTH * 5

    def one(number):
        return difference(Path(request["originals"], f"{number}.jpg"), Path(request["results"], f"{number}.jpg"), size)

    with ThreadPoolExecutor(3) as pool:  # numpy and Pillow release the lock; Lambda has no /dev/shm for processes
        return {"scores": list(pool.map(one, request["numbers"]))}


if __name__ == "__main__":
    step(main)

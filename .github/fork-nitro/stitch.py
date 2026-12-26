"""Puts each screen side_by_side.py took into one labelled image: upstream left, fork right.

Usage: stitch.py <side-by-side-dir> <out-dir>
"""

import os
import sys

from PIL import Image, ImageDraw, ImageFont

source, out = sys.argv[1:3]
os.makedirs(out, exist_ok=True)
SCALE = 0.5
BAND = 64
GAP = 16
try:
    font = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 26)
except OSError:
    font = ImageFont.load_default()


def load(side, name):
    path = os.path.join(source, side, name)
    if not os.path.isfile(path):
        return None
    image = Image.open(path).convert("RGB")
    return image.resize((int(image.width * SCALE), int(image.height * SCALE)))


def screens(side):
    folder = os.path.join(source, side)
    return {n for n in os.listdir(folder) if n.endswith(".png")} if os.path.isdir(folder) else set()


for name in sorted(screens("upstream") | screens("fork")):
    left, right = load("upstream", name), load("fork", name)
    width = max(i.width for i in (left, right) if i is not None)
    height = max(i.height for i in (left, right) if i is not None)
    canvas = Image.new("RGB", (width * 2 + GAP, height + BAND), "white")
    draw = ImageDraw.Draw(canvas)
    screen = name.removesuffix(".png")
    for index, (label, image) in enumerate((("upstream", left), ("fork", right))):
        x = index * (width + GAP)
        draw.text((x + 12, 16), f"{label}: {screen}", fill="black", font=font)
        if image is None:
            draw.text((x + 12, BAND + 20), "not captured", fill="red", font=font)
        else:
            canvas.paste(image, (x, BAND))
    canvas.save(os.path.join(out, name))
    print("stitched", name)

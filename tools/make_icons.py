#!/usr/bin/env python3
"""Generate Passkey Shield icons (rounded square, key glyph, red slash)."""
from PIL import Image, ImageDraw
import os

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "src", "icons")
os.makedirs(OUT, exist_ok=True)

BLUE = (46, 95, 128, 255)      # studio brand deep blue
WHITE = (255, 255, 255, 255)
RED = (192, 57, 43, 255)


def make(size: int) -> Image.Image:
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    m = size * 0.06
    d.rounded_rectangle([m, m, size - m, size - m], radius=size * 0.2, fill=BLUE)

    lw = max(2, round(size / 14))
    # key bow (circle outline)
    cx, cy, r = size * 0.36, size * 0.44, size * 0.15
    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=WHITE, width=lw)
    # key stem
    d.line([cx + r, cy, size * 0.76, cy], fill=WHITE, width=lw)
    # key teeth
    d.line([size * 0.66, cy, size * 0.66, cy + size * 0.09], fill=WHITE, width=lw)
    d.line([size * 0.74, cy, size * 0.74, cy + size * 0.07], fill=WHITE, width=lw)
    # red slash (blocked)
    sw = max(3, round(size / 10))
    d.line([size * 0.2, size * 0.8, size * 0.8, size * 0.2], fill=RED, width=sw)
    return img


for s in (16, 32, 48, 128):
    make(s).save(os.path.join(OUT, f"icon{s}.png"))
    print(f"icon{s}.png")

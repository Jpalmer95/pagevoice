#!/usr/bin/env python3
"""Generate pagevoice extension icons (16/48/128) — speaker glyph on charcoal/blue."""
from PIL import Image, ImageDraw

BLUE = (47, 111, 235)
DARK = (28, 30, 33)
LIGHT = (232, 234, 237)


def rounded(draw, box, radius, fill):
    draw.rounded_rectangle(box, radius=radius, fill=fill)


def speaker(draw, cx, cy, s, color):
    # speaker cone (triangle-ish)
    body = [
        (cx - s * 0.55, cy - s * 0.25),
        (cx - s * 0.55, cy + s * 0.25),
        (cx - s * 0.05, cy + s * 0.45),
        (cx - s * 0.05, cy - s * 0.45),
    ]
    draw.polygon(body, fill=color)
    # waves
    w = 6
    for i in range(2):
        r = s * (0.28 + i * 0.16)
        draw.arc(
            [cx - r, cy - r, cx + r, cy + r],
            start=-55 + i * 5, end=55 - i * 5, fill=color, width=w,
        )


def make(size):
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    rounded(d, [0, 0, size - 1, size - 1], radius=int(size * 0.22), fill=DARK)
    s = size * 0.34
    speaker(d, size / 2, size / 2, s, LIGHT)
    return img


for size in (16, 48, 128):
    make(size).save(f"icon{size}.png")
    print(f"icon{size}.png written")

"""Generate the CinemaCast application icons (PNG sizes and Windows ICO)."""
from __future__ import annotations

import sys
from pathlib import Path

from PIL import Image, ImageDraw


def make_icon(size: int) -> Image.Image:
    scale = 4
    s = size * scale
    image = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    draw = ImageDraw.Draw(image)

    # Rounded square background with vertical gradient.
    for y in range(s):
        t = y / max(1, s - 1)
        r = int(13 + (8 - 13) * t)
        g = int(27 + (14 - 27) * t)
        b = int(48 + (26 - 48) * t)
        draw.line([(0, y), (s, y)], fill=(r, g, b, 255))
    mask = Image.new("L", (s, s), 0)
    ImageDraw.Draw(mask).rounded_rectangle([0, 0, s - 1, s - 1], radius=int(s * 0.24), fill=255)

    # Soft accent glow at top-left.
    glow = Image.new("RGBA", (s, s), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse([-int(s * 0.35), -int(s * 0.4), int(s * 0.7), int(s * 0.6)], fill=(85, 223, 255, 48))
    glow = glow.filter(__import__("PIL.ImageFilter", fromlist=["GaussianBlur"]).GaussianBlur(s // 9))
    image = Image.alpha_composite(image, glow)
    draw = ImageDraw.Draw(image)

    # Cyan ring.
    ring_w = max(2, int(s * 0.065))
    pad = int(s * 0.2)
    draw.ellipse([pad, pad, s - pad, s - pad], outline=(85, 223, 255, 255), width=ring_w)
    # Violet arc segment on the lower right.
    arc_pad = pad + ring_w // 2
    draw.arc([arc_pad, arc_pad, s - arc_pad, s - arc_pad], start=25, end=115, fill=(139, 124, 255, 255), width=ring_w)
    # Play triangle.
    cx, cy = s * 0.53, s * 0.5
    h = s * 0.19
    draw.polygon([(cx - h * 0.72, cy - h), (cx - h * 0.72, cy + h), (cx + h * 1.05, cy)], fill=(232, 241, 255, 255))

    image.putalpha(Image.composite(image.getchannel("A"), Image.new("L", (s, s), 0), mask))
    return image.resize((size, size), Image.LANCZOS)


def main() -> int:
    target = Path(__file__).resolve().parents[1] / "desktop" / "src-tauri" / "icons"
    target.mkdir(parents=True, exist_ok=True)
    sizes = {"32x32.png": 32, "128x128.png": 128, "128x128@2x.png": 256, "icon.png": 512}
    images = {}
    for name, size in sizes.items():
        image = make_icon(size)
        image.save(target / name)
        images[size] = image
    images[256].save(target / "icon.ico", format="ICO", sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    print(f"Icons written to {target}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

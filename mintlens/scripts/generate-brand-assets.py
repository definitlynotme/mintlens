"""Generates every MintLens brand raster (launcher icons, splash, notification icon, store art).

Usage:  python scripts/generate-brand-assets.py
Requires Pillow. All shapes are drawn 4x supersampled and downscaled for clean edges.
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
IMAGES = ROOT / "assets" / "images"
STORE = ROOT / "assets" / "store"

SS = 4  # supersampling factor

BG_TOP = (11, 18, 32)
BG_BOTTOM = (4, 7, 13)
MINT = (61, 245, 182)
CYAN = (43, 217, 245)
VIOLET = (154, 123, 255)
WHITE = (255, 255, 255)


def lerp(a: tuple[int, ...], b: tuple[int, ...], t: float) -> tuple[int, ...]:
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(len(a)))


def vertical_gradient(size: int, top: tuple[int, int, int], bottom: tuple[int, int, int]) -> Image.Image:
    img = Image.new("RGB", (1, size))
    for y in range(size):
        img.putpixel((0, y), lerp(top, bottom, y / max(1, size - 1)))
    return img.resize((size, size))


def brand_gradient(size: int) -> Image.Image:
    """Diagonal mint -> cyan -> violet sweep."""
    ramp = Image.new("RGB", (size * 2, 1))
    for x in range(size * 2):
        t = x / (size * 2 - 1)
        color = lerp(MINT, CYAN, t / 0.55) if t < 0.55 else lerp(CYAN, VIOLET, (t - 0.55) / 0.45)
        ramp.putpixel((x, 0), color)
    ramp = ramp.resize((size * 2, size * 2))
    return ramp.rotate(-45, resample=Image.BICUBIC).crop((size // 2, size // 2, size // 2 + size, size // 2 + size))


def logo_mask(size: int, scale: float = 1.0) -> Image.Image:
    """White-on-black mask of the lens mark, centred, `scale` = share of the canvas the mark spans."""
    s = size * SS
    mask = Image.new("L", (s, s), 0)
    d = ImageDraw.Draw(mask)
    span = s * scale
    cx = s / 2 - span * 0.055
    cy = s / 2 - span * 0.055
    r_outer = span * 0.36
    ring = span * 0.088
    # Lens ring
    d.ellipse((cx - r_outer, cy - r_outer, cx + r_outer, cy + r_outer), fill=255)
    r_inner = r_outer - ring
    d.ellipse((cx - r_inner, cy - r_inner, cx + r_inner, cy + r_inner), fill=0)
    # Handle
    ang = math.radians(45)
    hx0 = cx + math.cos(ang) * (r_outer + ring * 0.05)
    hy0 = cy + math.sin(ang) * (r_outer + ring * 0.05)
    hx1 = cx + math.cos(ang) * (r_outer + span * 0.2)
    hy1 = cy + math.sin(ang) * (r_outer + span * 0.2)
    d.line((hx0, hy0, hx1, hy1), fill=255, width=int(ring * 1.25))
    cap = ring * 0.625
    d.ellipse((hx1 - cap, hy1 - cap, hx1 + cap, hy1 + cap), fill=255)
    # Check mark inside the lens
    w = int(ring * 0.92)
    p1 = (cx - r_inner * 0.50, cy + r_inner * 0.02)
    p2 = (cx - r_inner * 0.12, cy + r_inner * 0.40)
    p3 = (cx + r_inner * 0.52, cy - r_inner * 0.36)
    d.line((p1, p2), fill=255, width=w)
    d.line((p2, p3), fill=255, width=w)
    for px, py in (p1, p2, p3):
        d.ellipse((px - w / 2, py - w / 2, px + w / 2, py + w / 2), fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def colored_logo(size: int, scale: float, glow: bool = True) -> Image.Image:
    mask = logo_mask(size, scale)
    fill = brand_gradient(size).convert("RGBA")
    out = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    if glow:
        halo = mask.filter(ImageFilter.GaussianBlur(size * 0.035))
        halo_layer = Image.new("RGBA", (size, size), (*MINT, 0))
        halo_layer.putalpha(halo.point(lambda v: int(v * 0.42)))
        out = Image.alpha_composite(out, halo_layer)
    fill.putalpha(mask)
    return Image.alpha_composite(out, fill)


def mono_logo(size: int, scale: float, color=WHITE) -> Image.Image:
    out = Image.new("RGBA", (size, size), (*color, 0))
    out.putalpha(logo_mask(size, scale))
    return out


def background(size: int) -> Image.Image:
    bg = vertical_gradient(size, BG_TOP, BG_BOTTOM).convert("RGBA")
    # Soft mint bloom behind the mark.
    bloom = Image.new("L", (size, size), 0)
    ImageDraw.Draw(bloom).ellipse((size * 0.18, size * 0.14, size * 0.82, size * 0.78), fill=70)
    bloom = bloom.filter(ImageFilter.GaussianBlur(size * 0.14))
    layer = Image.new("RGBA", (size, size), (*MINT, 0))
    layer.putalpha(bloom)
    return Image.alpha_composite(bg, layer)


def font(size: int, bold: bool = True) -> ImageFont.FreeTypeFont:
    for name in (("segoeuib.ttf", "arialbd.ttf") if bold else ("segoeui.ttf", "arial.ttf")):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            continue
    return ImageFont.load_default()


def save(img: Image.Image, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    img.save(path, optimize=True)
    print(f"wrote {path.relative_to(ROOT)} {img.size[0]}x{img.size[1]}")


def main() -> None:
    # Legacy / store icon: full-bleed square.
    icon = Image.alpha_composite(background(1024), colored_logo(1024, 0.92))
    save(icon.convert("RGB"), IMAGES / "icon.png")
    save(icon.convert("RGB").resize((512, 512), Image.LANCZOS), STORE / "icon-512.png")

    # Android adaptive icon: the mark must sit inside the central ~62% safe zone.
    save(background(1024).convert("RGB"), IMAGES / "android-icon-background.png")
    save(colored_logo(1024, 0.60), IMAGES / "android-icon-foreground.png")
    save(mono_logo(1024, 0.60), IMAGES / "android-icon-monochrome.png")

    # Splash + in-app mark.
    save(colored_logo(512, 0.96, glow=False), IMAGES / "splash-icon.png")
    save(colored_logo(256, 0.96, glow=False), IMAGES / "logo-mark.png")

    # Notification small icon: pure white silhouette on transparent.
    save(mono_logo(96, 0.98), IMAGES / "notification-icon.png")

    favicon = Image.alpha_composite(background(48), colored_logo(48, 0.92, glow=False))
    save(favicon.convert("RGB"), IMAGES / "favicon.png")

    # Store banner / feature graphic 1200x600.
    banner = Image.new("RGBA", (1200, 600))
    banner.paste(vertical_gradient(1200, BG_TOP, BG_BOTTOM).crop((0, 300, 1200, 900)), (0, 0))
    bloom = Image.new("L", (1200, 600), 0)
    ImageDraw.Draw(bloom).ellipse((40, 80, 520, 560), fill=90)
    bloom = bloom.filter(ImageFilter.GaussianBlur(90))
    layer = Image.new("RGBA", (1200, 600), (*MINT, 0))
    layer.putalpha(bloom)
    banner = Image.alpha_composite(banner, layer)
    mark = colored_logo(420, 0.96)
    banner.alpha_composite(mark, (70, 90))
    d = ImageDraw.Draw(banner)
    d.text((520, 170), "MintLens", font=font(112), fill=WHITE)
    d.text((524, 310), "Scan any Solana token.", font=font(44, bold=False), fill=(200, 212, 228))
    d.text((524, 366), "Know the risk in 3 seconds.", font=font(44, bold=False), fill=MINT)
    d.text((524, 470), "Data provided by CoinGecko", font=font(26, bold=False), fill=(132, 146, 166))
    save(banner.convert("RGB"), STORE / "banner-1200x600.png")


if __name__ == "__main__":
    main()

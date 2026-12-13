"""Regenerates the Solana dApp Store listing art in mintlens/assets/store/.

Usage (from the repository root):  python docs/dapp-store/generate-store-art.py
Requires Pillow. Reuses the drawing code of mintlens/scripts/generate-brand-assets.py
(imported, not changed), so the store art matches the launcher icon exactly, and writes
only the store files:

  icon-512.png           512 x 512, opaque (no transparency)
  banner-1200x600.png    1200 x 600 banner
  feature-1200x1200.png  1200 x 1200 feature graphic (optional: not in the current dApp Store
                         docs; the earlier publishing tool accepted it)
"""

from __future__ import annotations

import importlib.util
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
STORE = ROOT / "mintlens" / "assets" / "store"
BRAND_SCRIPT = ROOT / "mintlens" / "scripts" / "generate-brand-assets.py"

TAGLINE = "Scan any Solana token."
PROMISE = "Know before you ape."
CREDIT = "Data provided by CoinGecko"
TEXT_SOFT = (200, 212, 228)
TEXT_FAINT = (132, 146, 166)


def load_brand():
    spec = importlib.util.spec_from_file_location("mintlens_brand", BRAND_SCRIPT)
    if spec is None or spec.loader is None:
        raise SystemExit(f"cannot load {BRAND_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def opaque(img: Image.Image) -> Image.Image:
    """The store rejects transparent art: flatten onto the brand background colour."""
    rgb = img.convert("RGB")
    assert rgb.mode == "RGB"
    return rgb


def save(img: Image.Image, name: str, size: tuple[int, int]) -> None:
    if img.size != size:
        raise SystemExit(f"{name}: expected {size}, got {img.size}")
    STORE.mkdir(parents=True, exist_ok=True)
    path = STORE / name
    img.save(path, optimize=True)
    print(f"wrote {path.relative_to(ROOT).as_posix()} {img.size[0]}x{img.size[1]} {img.mode}")


def bloom_layer(brand, size: tuple[int, int], box: tuple[int, int, int, int], strength: int, blur: int) -> Image.Image:
    mask = Image.new("L", size, 0)
    ImageDraw.Draw(mask).ellipse(box, fill=strength)
    mask = mask.filter(ImageFilter.GaussianBlur(blur))
    layer = Image.new("RGBA", size, (*brand.MINT, 0))
    layer.putalpha(mask)
    return layer


def icon(brand) -> Image.Image:
    full = Image.alpha_composite(brand.background(1024), brand.colored_logo(1024, 0.92))
    return opaque(full).resize((512, 512), Image.LANCZOS)


def banner(brand) -> Image.Image:
    size = (1200, 600)
    img = Image.new("RGBA", size)
    img.paste(brand.vertical_gradient(1200, brand.BG_TOP, brand.BG_BOTTOM).crop((0, 300, 1200, 900)), (0, 0))
    img = Image.alpha_composite(img, bloom_layer(brand, size, (40, 80, 520, 560), 90, 90))
    img.alpha_composite(brand.colored_logo(420, 0.96), (70, 90))
    d = ImageDraw.Draw(img)
    d.text((520, 170), "MintLens", font=brand.font(112), fill=brand.WHITE)
    d.text((524, 310), TAGLINE, font=brand.font(44, bold=False), fill=TEXT_SOFT)
    d.text((524, 366), PROMISE, font=brand.font(44, bold=False), fill=brand.MINT)
    d.text((524, 470), CREDIT, font=brand.font(26, bold=False), fill=TEXT_FAINT)
    return opaque(img)


def centered(d: ImageDraw.ImageDraw, y: int, text: str, font, fill, width: int) -> None:
    left, _, right, _ = d.textbbox((0, 0), text, font=font)
    d.text(((width - (right - left)) / 2 - left, y), text, font=font, fill=fill)


def feature(brand) -> Image.Image:
    size = (1200, 1200)
    img = brand.vertical_gradient(1200, brand.BG_TOP, brand.BG_BOTTOM).convert("RGBA")
    img = Image.alpha_composite(img, bloom_layer(brand, size, (300, 140, 900, 740), 90, 120))
    img.alpha_composite(brand.colored_logo(560, 0.96), (320, 150))
    d = ImageDraw.Draw(img)
    centered(d, 735, "MintLens", brand.font(124), brand.WHITE, 1200)
    centered(d, 895, TAGLINE, brand.font(50, bold=False), TEXT_SOFT, 1200)
    centered(d, 960, PROMISE, brand.font(50, bold=False), brand.MINT, 1200)
    centered(d, 1085, CREDIT, brand.font(30, bold=False), TEXT_FAINT, 1200)
    return opaque(img)


def main() -> None:
    brand = load_brand()
    save(icon(brand), "icon-512.png", (512, 512))
    save(banner(brand), "banner-1200x600.png", (1200, 600))
    save(feature(brand), "feature-1200x1200.png", (1200, 1200))


if __name__ == "__main__":
    main()

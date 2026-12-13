"""Fits raw MintLens screenshots into 1080 x 1920 (9:16) Solana dApp Store previews.

Usage (from the repository root):

  python docs/dapp-store/frame-screenshots.py <folder with raw captures> [--out <folder>]

Name each raw capture as in docs/dapp-store/screenshots/README.md (01-xray-verdict.png, ...).
Any portrait size works (a 1080 x 2424 emulator capture, for example). Each one is scaled into
a 1080 x 1920 canvas on the brand background, under its caption, and written to
docs/dapp-store/screenshots/ (or --out) under the same name.

The dApp Store takes 4 to 8 previews, sets the orientation from the first one and requires every
other preview to have the same dimensions, with at most 3 MB per file. Every preview written here
is exactly 1080 x 1920 and is checked against the size limit.

Requires Pillow. Colours and fonts come from mintlens/scripts/generate-brand-assets.py
(imported, not changed).
"""

from __future__ import annotations

import argparse
import importlib.util
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(__file__).resolve().parents[2]
OUT = Path(__file__).resolve().parent / "screenshots"
BRAND_SCRIPT = ROOT / "mintlens" / "scripts" / "generate-brand-assets.py"

SIZE = (1080, 1920)
MAX_BYTES = 3 * 1024 * 1024

# Keep in step with the table in docs/dapp-store/screenshots/README.md.
# Captions are tuned to avoid single-word orphan lines at 64px bold on a 1080px canvas.
CAPTIONS = {
    "01-xray-verdict.png": "Know before you ape",
    "02-track-record.png": "Proven on-chain: 85% vs 0%",
    "02-why-verdict.png": "Every check, with its source",
    "03-high-risk.png": "Red flags that stop you",
    "04-exit-lookalikes.png": "Exit quote, LP lock & clones",
    "04-radar.png": "New & trending, pre-screened",
    "05-radar.png": "New & trending, pre-screened",
    "05-watchdogs.png": "Alerts when risk or price moves",
    "06-watchdogs.png": "Rug alerts when risk moves",
    "06-guarded-swap.png": "Swaps guarded by live risk",
    "07-guarded-swap.png": "Swaps guarded by live risk",
    "07-wallet-audit.png": "Audit any wallet or .skr name",
    "08-wallet-audit.png": "Audit any wallet or .skr name",
    "08-stamp.png": "Your verdict, stamped on Solana",
    "09-share-entry.png": "Share any post to get a verdict",
}

CAPTION_TOP = 110
LINE_HEIGHT = 80
CAPTION_LINES = 2
SIDE_MARGIN = 70
SHOT_TOP = CAPTION_TOP + CAPTION_LINES * LINE_HEIGHT + 50
SHOT_BOTTOM_MARGIN = 90
SHOT_MAX_WIDTH = 900
CORNER = 44
BORDER = (44, 60, 86)


def load_brand():
    spec = importlib.util.spec_from_file_location("mintlens_brand", BRAND_SCRIPT)
    if spec is None or spec.loader is None:
        raise SystemExit(f"cannot load {BRAND_SCRIPT}")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def canvas(brand) -> Image.Image:
    width, height = SIZE
    img = brand.vertical_gradient(height, brand.BG_TOP, brand.BG_BOTTOM).resize(SIZE).convert("RGBA")
    mask = Image.new("L", SIZE, 0)
    ImageDraw.Draw(mask).ellipse((-140, -260, width + 140, 520), fill=60)
    mask = mask.filter(ImageFilter.GaussianBlur(120))
    bloom = Image.new("RGBA", SIZE, (*brand.MINT, 0))
    bloom.putalpha(mask)
    return Image.alpha_composite(img, bloom)


def wrap(draw: ImageDraw.ImageDraw, text: str, font, max_width: int) -> list[str]:
    lines: list[str] = []
    for word in text.split():
        candidate = f"{lines[-1]} {word}" if lines else word
        if lines and draw.textlength(candidate, font=font) <= max_width:
            lines[-1] = candidate
        else:
            lines.append(word)
    if len(lines) > CAPTION_LINES:
        raise SystemExit(f"caption does not fit on {CAPTION_LINES} lines: {text!r}")
    return lines


def draw_caption(brand, img: Image.Image, text: str) -> None:
    draw = ImageDraw.Draw(img)
    font = brand.font(64)
    lines = wrap(draw, text, font, SIZE[0] - 2 * SIDE_MARGIN)
    top = CAPTION_TOP + (CAPTION_LINES - len(lines)) * LINE_HEIGHT // 2
    for index, line in enumerate(lines):
        left, _, right, _ = draw.textbbox((0, 0), line, font=font)
        x = (SIZE[0] - (right - left)) / 2 - left
        draw.text((x, top + index * LINE_HEIGHT), line, font=font, fill=brand.WHITE)


def rounded(shot: Image.Image) -> Image.Image:
    mask = Image.new("L", shot.size, 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, shot.size[0] - 1, shot.size[1] - 1), radius=CORNER, fill=255)
    framed = shot.convert("RGBA")
    framed.putalpha(mask)
    return framed


def place_screenshot(img: Image.Image, raw: Image.Image) -> None:
    box_height = SIZE[1] - SHOT_TOP - SHOT_BOTTOM_MARGIN
    scale = min(SHOT_MAX_WIDTH / raw.width, box_height / raw.height)
    shot = raw.convert("RGB").resize((round(raw.width * scale), round(raw.height * scale)), Image.LANCZOS)
    x = (SIZE[0] - shot.width) // 2
    y = SHOT_TOP

    shadow = Image.new("L", SIZE, 0)
    ImageDraw.Draw(shadow).rounded_rectangle((x, y + 12, x + shot.width, y + shot.height + 12), radius=CORNER, fill=150)
    shadow = shadow.filter(ImageFilter.GaussianBlur(28))
    dark = Image.new("RGBA", SIZE, (0, 0, 0, 0))
    dark.putalpha(shadow)
    img.alpha_composite(dark)

    img.alpha_composite(rounded(shot), (x, y))
    ImageDraw.Draw(img).rounded_rectangle(
        (x - 1, y - 1, x + shot.width, y + shot.height), radius=CORNER + 1, outline=BORDER, width=3
    )


def frame(brand, raw_path: Path, out_dir: Path, crop_top: int = 0, crop_bottom: int = 0) -> None:
    raw = Image.open(raw_path)
    if crop_top > 0 or crop_bottom > 0:
        bottom = raw.height - crop_bottom
        if crop_top >= bottom:
            raise SystemExit(f"{raw_path.name}: crop ({crop_top}, {crop_bottom}) exceeds height {raw.height}")
        raw = raw.crop((0, crop_top, raw.width, bottom))
    if raw.width >= raw.height:
        raise SystemExit(f"{raw_path.name}: expected a portrait capture, got {raw.width}x{raw.height}")
    img = canvas(brand)
    draw_caption(brand, img, CAPTIONS[raw_path.name])
    place_screenshot(img, raw)
    result = img.convert("RGB")
    if result.size != SIZE:
        raise SystemExit(f"{raw_path.name}: expected {SIZE}, got {result.size}")
    out_dir.mkdir(parents=True, exist_ok=True)
    target = out_dir / raw_path.name
    result.save(target, optimize=True)
    size = target.stat().st_size
    if size > MAX_BYTES:
        raise SystemExit(f"{target.name}: {size} bytes is over the 3 MB limit")
    print(f"wrote {target.name} {SIZE[0]}x{SIZE[1]} {size / 1024:.0f} KB")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("source", type=Path, help="folder with the raw captures")
    parser.add_argument("--out", type=Path, default=OUT, help="output folder (default: docs/dapp-store/screenshots)")
    parser.add_argument("--crop-top", type=int, default=0, help="pixels to trim from the top (system status bar)")
    parser.add_argument("--crop-bottom", type=int, default=0, help="pixels to trim from the bottom (gesture bar)")
    args = parser.parse_args()

    raws = sorted(path for path in args.source.glob("*.png") if path.name in CAPTIONS)
    if not raws:
        raise SystemExit(f"no captures named like {', '.join(CAPTIONS)} in {args.source}")
    brand = load_brand()
    for raw_path in raws:
        frame(brand, raw_path, args.out, crop_top=args.crop_top, crop_bottom=args.crop_bottom)
    if not 4 <= len(raws) <= 8:
        print(f"note: the listing takes 4 to 8 previews; {len(raws)} written")


if __name__ == "__main__":
    main()

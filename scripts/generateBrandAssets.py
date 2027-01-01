#!/usr/bin/env python3
"""Generates Prime's vector sources, UI logos and platform app icons.

Requires Pillow and Inkscape (for rasterising the SVG aperture mark). Run from the repo root:
    python3 scripts/generateBrandAssets.py
"""
from __future__ import annotations

import base64
import math
import shutil
import subprocess
import tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent.parent
LOGO_DIR = ROOT / "src/assets/logo"
FONT_BOLD = ROOT / "android/app/src/main/assets/fonts/PlusJakartaSans-ExtraBold.ttf"
FONT_MEDIUM = ROOT / "android/app/src/main/assets/fonts/PlusJakartaSans-SemiBold.ttf"

NAVY = (11, 16, 32)
DEEP = (19, 15, 48)
CYAN = (76, 232, 213)
VIOLET = (122, 124, 255)


def polar(r: float, angle: float, center: float = 256) -> tuple[float, float]:
    rad = math.radians(angle - 90)
    return center + r * math.cos(rad), center + r * math.sin(rad)


def blade_path(angle: float) -> str:
    ro, ri = 214, 78
    p1 = polar(ro, angle)
    p2 = polar(ro, angle + 64)
    p3 = polar(ri + 8, angle + 92)
    p4 = polar(ri, angle + 24)
    p5 = polar(ri, angle - 6)
    return (
        f"M {p1[0]:.2f} {p1[1]:.2f} A {ro} {ro} 0 0 1 {p2[0]:.2f} {p2[1]:.2f} "
        f"L {p3[0]:.2f} {p3[1]:.2f} L {p4[0]:.2f} {p4[1]:.2f} "
        f"A {ri} {ri} 0 0 0 {p5[0]:.2f} {p5[1]:.2f} Z"
    )


BLADE_COLORS = ["#4CE8D5", "#36CFE0", "#4FA8FF", "#7A7CFF", "#A36BFF", "#E66ADF"]


def aperture_svg(size: int = 512, monochrome: bool = False) -> str:
    gradient_defs = []
    paths = []
    for i in range(6):
        a = 60 * i + 8
        if monochrome:
            fill = "#FFFFFF"
        else:
            x1, y1 = polar(214, 60 * i)
            x2, y2 = polar(78, 60 * i + 70)
            gradient_defs.append(
                f'<linearGradient id="g{i}" gradientUnits="userSpaceOnUse" x1="{x1:.1f}" y1="{y1:.1f}" '
                f'x2="{x2:.1f}" y2="{y2:.1f}"><stop offset="0" stop-color="{BLADE_COLORS[i]}"/>'
                f'<stop offset="1" stop-color="{BLADE_COLORS[(i + 1) % 6]}"/></linearGradient>'
            )
            fill = f"url(#g{i})"
        paths.append(f'<path d="{blade_path(a)}" fill="{fill}"/>')
    core = "" if monochrome else (
        '<circle cx="256" cy="256" r="28" fill="#0B1020" opacity="0.92"/>'
        '<circle cx="256" cy="256" r="15" fill="url(#core)"/>'
        '<linearGradient id="core" x1="0" y1="0" x2="1" y2="1">'
        '<stop offset="0" stop-color="#7AF7E6"/><stop offset="1" stop-color="#A38BFF"/></linearGradient>'
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" width="{size}" height="{size}">'
        f"<defs>{''.join(gradient_defs)}</defs>{''.join(paths)}{core}</svg>"
    )


def logo_svg(light: bool = False) -> str:
    text_fill = "#FFFFFF" if light else "#0E0F0F"
    sub_fill = "#B8C4E6" if light else "#5A6278"
    return f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 300" width="1200" height="300">
  <defs>
    {''.join(f'<linearGradient id="b{i}" gradientUnits="userSpaceOnUse" x1="{polar(214,60*i,128)[0]:.1f}" y1="{polar(214,60*i,128)[1]:.1f}" x2="{polar(78,60*i+70,128)[0]:.1f}" y2="{polar(78,60*i+70,128)[1]:.1f}"><stop offset="0" stop-color="{BLADE_COLORS[i]}"/><stop offset="1" stop-color="{BLADE_COLORS[(i+1)%6]}"/></linearGradient>' for i in range(6))}
  </defs>
  <g transform="translate(30 45) scale(0.41015625)">
    {''.join(f'<path id="lb{i}" d="{blade_path(60*i+8)}" fill="url(#b{i})"/>' for i in range(6))}
    <circle cx="256" cy="256" r="28" fill="#0B1020" opacity="0.92"/>
  </g>
  <text x="270" y="214" font-family="'Plus Jakarta Sans', 'Inter', sans-serif" font-weight="800" font-size="210" letter-spacing="-6" fill="{text_fill}">Prime</text>
</svg>'''


def render_svg(svg: str, out: Path, width: int) -> None:
    out.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile("w", suffix=".svg", delete=False) as handle:
        handle.write(svg)
        svg_path = Path(handle.name)
    try:
        subprocess.run(
            ["inkscape", str(svg_path), "--export-type=png", f"--export-filename={out}", f"--export-width={width}",
             "--export-background-opacity=0"],
            check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
        )
    finally:
        svg_path.unlink(missing_ok=True)


def rounded_square_mask(size: int, radius: int) -> Image.Image:
    mask = Image.new("L", (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    return mask


def icon_background(size: int) -> Image.Image:
    bg = Image.new("RGBA", (size, size), NAVY + (255,))
    pixels = bg.load()
    c1 = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d1 = ImageDraw.Draw(c1)
    # Diagonal navy -> deep indigo wash with a soft cyan glow behind the aperture.
    for y in range(size):
        for x in range(0, size, max(1, size // 256)):
            pass
    # Fast vectorised gradient using Pillow linear gradient then radial glow.
    lin = Image.new("L", (size, size))
    lp = lin.load()
    for y in range(size):
        for x in range(size):
            lp[x, y] = int(255 * (x + y) / (2 * (size - 1)))
    top = Image.new("RGBA", (size, size), DEEP + (255,))
    bottom = Image.new("RGBA", (size, size), (7, 16, 31, 255))
    bg = Image.composite(bottom, top, lin)
    glow = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.ellipse(
        (size * 0.18, size * 0.10, size * 0.82, size * 0.78),
        fill=((CYAN[0], CYAN[1], CYAN[2], 58)),
    )
    glow = glow.filter(ImageFilter.GaussianBlur(size * 0.13))
    bg.alpha_composite(glow)
    # Subtle concentric aperture rings in the background.
    rings = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    rd = ImageDraw.Draw(rings)
    for radius, alpha in ((0.43, 26), (0.36, 18)):
        inset = int(size * (0.5 - radius))
        rd.ellipse((inset, inset, size - inset, size - inset), outline=(255, 255, 255, alpha), width=max(1, size // 220))
    bg.alpha_composite(rings)
    return bg


def composite_mark(bg: Image.Image, mark: Image.Image, scale: float = 0.68) -> Image.Image:
    size = bg.size[0]
    target = int(size * scale)
    resized = mark.resize((target, target), Image.LANCZOS)
    out = bg.copy()
    offset = (size - target) // 2
    out.alpha_composite(resized, (offset, offset))
    return out


def wordmark(mark: Image.Image, width: int, height: int, light: bool) -> Image.Image:
    canvas = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    mark_h = int(height * 0.92)
    mark_w = int(mark_h * mark.width / mark.height)
    m = mark.resize((mark_w, mark_h), Image.LANCZOS)
    left = int(height * 0.06)
    canvas.alpha_composite(m, (left, (height - mark_h) // 2))
    draw = ImageDraw.Draw(canvas)
    font_size = int(height * 0.80)
    font = ImageFont.truetype(str(FONT_BOLD), font_size)
    text = "Prime"
    bbox = draw.textbbox((0, 0), text, font=font, anchor="ls")
    text_x = left + mark_w + int(height * 0.16)
    baseline = (height - (bbox[3] - bbox[1])) // 2 - bbox[1]
    fill = (255, 255, 255, 255) if light else (14, 15, 15, 255)
    draw.text((text_x, baseline), text, font=font, fill=fill, anchor="ls")
    # Tight crop to content while preserving a small transparent margin.
    bbox = canvas.getbbox()
    if bbox:
        pad = max(2, int(height * 0.04))
        canvas = canvas.crop((max(0, bbox[0] - pad), max(0, bbox[1] - pad),
                              min(width, bbox[2] + pad), min(height, bbox[3] + pad)))
    return canvas


def save_app_icon(mark: Image.Image, out: Path, size: int) -> None:
    bg = icon_background(size)
    icon = composite_mark(bg, mark, 0.66)
    icon.convert("RGB").save(out, optimize=True)
    # Also save PNG with alpha (iOS masks the corners itself; keep it opaque).


def main() -> None:
    LOGO_DIR.mkdir(parents=True, exist_ok=True)
    (LOGO_DIR / "prime-aperture.svg").write_text(aperture_svg())
    (LOGO_DIR / "prime-logo.svg").write_text(logo_svg(False))
    (LOGO_DIR / "prime-logo-light.svg").write_text(logo_svg(True))

    mark_path = Path("/tmp/prime-aperture-master.png")
    render_svg(aperture_svg(), mark_path, 1024)
    mark = Image.open(mark_path).convert("RGBA")

    mono_tmp = Path("/tmp/prime-aperture-mono.png")
    render_svg(aperture_svg(monochrome=True), mono_tmp, 1024)
    mono = Image.open(mono_tmp).convert("RGBA")

    # UI wordmarks and marks. `prime-logo.png` is white so tintColor works over dark headers.
    wordmark(mark, 1200, 300, light=True).save(LOGO_DIR / "prime-logo.png", optimize=True)
    wordmark(mark, 1200, 300, light=False).save(LOGO_DIR / "prime-logo-dark.png", optimize=True)
    mark.resize((256, 256), Image.LANCZOS).save(LOGO_DIR / "prime-mark.png", optimize=True)
    mark.resize((256, 256), Image.LANCZOS).save(LOGO_DIR / "prime-mark-color.png", optimize=True)

    # Master app icon and platform icons.
    icon = composite_mark(icon_background(1024), mark, 0.66)
    icon.save(LOGO_DIR / "prime-icon.png", optimize=True)

    ios_dir = ROOT / "ios/Prime/Images.xcassets/AppIcon.appiconset"
    ios_sizes = {
        "App_store_1024_1x.png": 1024,
        "iPad_App_76_2x.png": 152,
        "iPad_Notifications_20_2x.png": 40,
        "iPad_Pro_App_83.5_2x.png": 167,
        "iPhone_App_60_2x.png": 120,
        "iPhone_App_60_3x.png": 180,
        "iPhone_Notifications_20_3x.png": 60,
        "iPhone_Settings_29_2x.png": 58,
        "iPhone_Settings_29_3x.png": 87,
        "iPhone_Spotlight_40_2x.png": 80,
        "iPhone_Spotlight_40_3x.png": 120,
    }
    for filename, px in ios_sizes.items():
        out = ios_dir / filename
        if out.parent.exists() or filename == "App_store_1024_1x.png":
            out.parent.mkdir(parents=True, exist_ok=True)
            icon.resize((px, px), Image.LANCZOS).convert("RGB").save(out, optimize=True)

    fastlane_icon = ROOT / "fastlane/metadata/android/en-US/images/icon.png"
    fastlane_icon.parent.mkdir(parents=True, exist_ok=True)
    icon.resize((512, 512), Image.LANCZOS).convert("RGB").save(fastlane_icon, optimize=True)

    android_res = ROOT / "android/app/src/main/res"
    densities = {"mdpi": 1, "hdpi": 1.5, "xhdpi": 2, "xxhdpi": 3, "xxxhdpi": 4}
    fg_master = composite_mark(Image.new("RGBA", (1024, 1024), (0, 0, 0, 0)), mark, 0.56)
    mono_master = composite_mark(Image.new("RGBA", (1024, 1024), (0, 0, 0, 0)), mono, 0.56)
    bg_master = icon_background(1024)
    legacy_master = composite_mark(icon_background(1024), mark, 0.68)
    legacy_round = legacy_master.copy()
    legacy_round.putalpha(rounded_square_mask(1024, 190))
    for density, factor in densities.items():
        folder = android_res / f"mipmap-{density}"
        if not folder.exists():
            continue
        legacy_px = int(48 * factor)
        adaptive_px = int(108 * factor)
        legacy_round.resize((legacy_px, legacy_px), Image.LANCZOS).save(folder / "ic_launcher.png", optimize=True)
        bg_master.resize((adaptive_px, adaptive_px), Image.LANCZOS).save(folder / "ic_launcher_background.png", optimize=True)
        fg_master.resize((adaptive_px, adaptive_px), Image.LANCZOS).save(folder / "ic_launcher_foreground.png", optimize=True)
        mono_master.resize((adaptive_px, adaptive_px), Image.LANCZOS).save(folder / "ic_launcher_monochrome.png", optimize=True)

    # Embed the dark wordmark for PDF/DOCX/PPTX exports.
    dark = Image.open(LOGO_DIR / "prime-logo-dark.png").convert("RGBA")
    light = Image.open(LOGO_DIR / "prime-logo.png").convert("RGBA")
    for source, target, export in (
        (dark, Path("/tmp/prime-dark-b64.txt"), "PRIME_LOGO_PNG_BASE64"),
        (light, Path("/tmp/prime-light-b64.txt"), "PRIME_LOGO_LIGHT_PNG_BASE64"),
    ):
        import io
        buf = io.BytesIO()
        source.save(buf, format="PNG", optimize=True)
        data = base64.b64encode(buf.getvalue()).decode("ascii")
        target.write_text(data)

    for old in ("anything-llm.png", "anything-llm-dark.png", "anything-llm-infinity.png",
                "anything-llm-icon.png", "mintplex-labs.png"):
        try:
            (LOGO_DIR / old).unlink()
        except FileNotFoundError:
            pass
    print("Generated Prime brand assets")


if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Draws the toolbar icons of Manual OCR (feature 025): a blank page with a folded corner matching
id_file_new plus a crisp blue badge bearing "OCR" across the lower half, at 24 and 16 pixels.
Standard library only and deterministic, reusing the PNG writer and SDF helpers of draw_ai_icons.py.

    python3 tools/resources-import/draw_ocr_icon.py            # writes the two files
    python3 tools/resources-import/draw_ocr_icon.py --check    # compares with the committed ones
"""

from __future__ import annotations

import argparse
import pathlib
import sys

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))

from draw_ai_icons import (  # noqa: E402
    FILL,
    ICONS,
    OUTLINE,
    REPO,
    SUPERSAMPLE,
    png_bytes,
    sd_polygon,
)

Point = tuple[float, float]
Colour = tuple[int, int, int]

BADGE_FILL: Colour = (37, 99, 215)
BADGE_TOP: Colour = (59, 130, 246)
BADGE_OUTLINE: Colour = (22, 54, 130)
TEXT_COLOUR: Colour = (255, 255, 255)

# Crisp 7px-tall pixel glyphs at 24px (5px each + 1px gap = 17px wide, 7px tall).
GLYPHS_24 = [
    ".###...###..####.",
    "#...#.#...#.#...#",
    "#...#.#.....#...#",
    "#...#.#.....####.",
    "#...#.#.....#..#.",
    "#...#.#...#.#...#",
    ".###...###..#...#",
]

# Crisp 5px-tall pixel glyphs at 16px (O=3px, gap=1, C=3px, gap=1, R=4px => 12px wide).
GLYPHS_16 = [
    "###.###.###.",
    "#.#.#...#..#",
    "#.#.#...###.",
    "#.#.#...#.#.",
    "###.###.#..#",
]


class OcrPageIcon:
    """A blank document page overlaid with a high-contrast OCR badge."""

    def __init__(
        self,
        size: int,
        page: list[Point],
        fold: list[Point],
        badge_rect: tuple[int, int, int, int],
        glyphs: list[str],
        glyph_origin: tuple[int, int],
        stroke: float,
    ):
        self.size = size
        self.page = page
        self.fold = fold
        self.badge_rect = badge_rect
        self.glyphs = glyphs
        self.glyph_origin = glyph_origin
        self.stroke = stroke

    def sample_page(self, x: float, y: float) -> tuple[int, int, int, int] | None:
        d_fold = sd_polygon(x, y, self.fold)
        if d_fold <= 0.0:
            return (*OUTLINE, 255) if d_fold > -self.stroke else (*FILL, 255)

        d_page = sd_polygon(x, y, self.page)
        if d_page <= 0.0:
            return (*OUTLINE, 255) if d_page > -self.stroke else (*FILL, 255)

        return None

    def render(self) -> list[list[tuple[int, int, int, int]]]:
        n = SUPERSAMPLE
        step = 1.0 / n
        bx0, by0, bx1, by1 = self.badge_rect
        gx0, gy0 = self.glyph_origin
        gh = len(self.glyphs)
        gw = len(self.glyphs[0]) if gh > 0 else 0

        rows: list[list[tuple[int, int, int, int]]] = []
        for py in range(self.size):
            row: list[tuple[int, int, int, int]] = []
            for px in range(self.size):
                # Snap the badge and "OCR" pixel glyphs directly to integer pixels so the
                # letters stay sharp at both 24px and 16px toolbar sizes.
                if bx0 <= px < bx1 and by0 <= py < by1:
                    is_corner = (px in (bx0, bx1 - 1)) and (py in (by0, by1 - 1))
                    if not is_corner:
                        if px in (bx0, bx1 - 1) or py in (by0, by1 - 1):
                            row.append((*BADGE_OUTLINE, 255))
                            continue
                        gx = px - gx0
                        gy = py - gy0
                        if 0 <= gy < gh and 0 <= gx < gw and self.glyphs[gy][gx] == "#":
                            row.append((*TEXT_COLOUR, 255))
                            continue
                        if py == by0 + 1:
                            row.append((*BADGE_TOP, 255))
                            continue
                        row.append((*BADGE_FILL, 255))
                        continue

                r = g = b = a = 0
                for sy in range(n):
                    y = py + (sy + 0.5) * step
                    for sx in range(n):
                        colour = self.sample_page(px + (sx + 0.5) * step, y)
                        if colour is None:
                            continue
                        r += colour[0]
                        g += colour[1]
                        b += colour[2]
                        a += 1
                if a == 0:
                    row.append((0, 0, 0, 0))
                else:
                    row.append(
                        (
                            round(r / a),
                            round(g / a),
                            round(b / a),
                            round(255 * a / (n * n)),
                        )
                    )
            rows.append(row)
        return rows


ICON24 = OcrPageIcon(
    24,
    page=[(3.0, 1.5), (13.5, 1.5), (18.5, 6.5), (18.5, 20.5), (3.0, 20.5)],
    fold=[(13.5, 1.5), (13.5, 6.5), (18.5, 6.5)],
    badge_rect=(1, 11, 22, 22),
    glyphs=GLYPHS_24,
    glyph_origin=(3, 13),
    stroke=1.0,
)

ICON16 = OcrPageIcon(
    16,
    page=[(1.5, 1.0), (8.5, 1.0), (12.0, 4.5), (12.0, 13.5), (1.5, 13.5)],
    fold=[(8.5, 1.0), (8.5, 4.5), (12.0, 4.5)],
    badge_rect=(0, 7, 16, 16),
    glyphs=GLYPHS_16,
    glyph_origin=(2, 9),
    stroke=0.85,
)

TARGETS = [
    (ICONS / "toolbar24" / "id_file_new_ocr.png", ICON24),
    (ICONS / "toolbar16" / "id_file_new_ocr.png", ICON16),
]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify committed PNGs match the deterministic generator output.",
    )
    args = parser.parse_args()

    drift = False
    for path, spec in TARGETS:
        data = png_bytes(spec.render())
        if args.check:
            if not path.is_file() or path.read_bytes() != data:
                print(f"mismatch: {path.relative_to(REPO)}", file=sys.stderr)
                drift = True
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            print(f"wrote {path.relative_to(REPO)} ({len(data)} bytes)")
    return 1 if drift else 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""Features 023 & 024 (SC-001, SC-002, SC-003): Corpus gate Document runs (DOCX, ODT, RTF).

    tests/corpus/docx-runs.py [round-trip|odt-round-trip|import|rtf-import|all] [LIST] [--out DIR] [--core PATH] [--limit N]

Modes:
  round-trip      Export reference-all-elements.fb2 + LIST as DOCX, check with Calibre, re-import.
  odt-round-trip  Export reference-all-elements.fb2 + LIST as ODT, check with Calibre, re-import.
  import          Import foreign DOCX files in LIST (converting up to --limit FB2s via Calibre).
  rtf-import      Import foreign RTF files in LIST (converting up to --limit FB2s via Calibre).
  all             Run round-trip (DOCX), odt-round-trip (ODT), and rtf-import in sequence.

Writes report.txt and report.json in the output directory; exits 1 on any failure. Build ui/dist first.
"""
from __future__ import annotations

import argparse
import shutil
import statistics
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from epub_gate import REPO, report, run_journey, timing  # noqa: E402


def read_list(path: Path) -> list[str]:
    return [
        line.strip()
        for line in path.read_text(encoding="utf-8").splitlines()
        if line.strip() and not line.strip().startswith("#")
    ]


def prepare_roundtrip_list(src_list: Path, out: Path) -> Path:
    items = read_list(src_list)
    ref = REPO / "tests" / "fixtures" / "books" / "reference-all-elements.fb2"
    picked: list[str] = [str(ref)] if ref.is_file() else []
    picked.extend(items)
    out.mkdir(parents=True, exist_ok=True)
    dst = out / "roundtrip-list.txt"
    dst.write_text("\n".join(picked) + "\n", encoding="utf-8")
    return dst


def prepare_foreign_list(src_list: Path, out: Path, ext: str = ".docx", limit: int = 10) -> Path:
    items = read_list(src_list)
    if items and all(Path(p).suffix.lower() == ext for p in items):
        return src_list
    if not shutil.which("ebook-convert"):
        sys.exit(
            f"docx-runs: Calibre `ebook-convert` is required to generate foreign {ext.upper()} files"
        )
    gen_dir = out / f"calibre-foreign-{ext.lstrip('.')}"
    gen_dir.mkdir(parents=True, exist_ok=True)
    generated: list[str] = []
    step = max(1, len(items) // max(1, limit))
    for idx in range(0, len(items), step):
        if len(generated) >= limit:
            break
        src = items[idx]
        dst = gen_dir / f"foreign-{len(generated):03d}{ext}"
        if not dst.is_file() or dst.stat().st_size == 0:
            res = subprocess.run(
                ["ebook-convert", src, str(dst)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.PIPE,
                timeout=120,
            )
            if res.returncode != 0 or not dst.is_file():
                continue
        generated.append(str(dst))
    dst_list = out / f"foreign-{ext.lstrip('.')}-list.txt"
    dst_list.write_text("\n".join(generated) + "\n", encoding="utf-8")
    return dst_list


def run_single_mode(mode: str, src_list: Path, out: Path, core: Path, limit: int) -> int:
    if mode in ("round-trip", "odt-round-trip"):
        run_list = prepare_roundtrip_list(src_list, out)
    elif mode == "rtf-import":
        run_list = prepare_foreign_list(src_list, out, ext=".rtf", limit=limit)
    else:
        run_list = prepare_foreign_list(src_list, out, ext=".docx", limit=limit)

    records = run_journey(mode, run_list, out, core, spec="corpus-docx")
    failed = [r for r in records if not r.get("ok")]
    export_ms = [r["exportMs"] for r in records if isinstance(r.get("exportMs"), (int, float))]
    invalid_orig = [r for r in records if r.get("invalidOriginal")]

    label = {
        "round-trip": "DOCX round-trip",
        "odt-round-trip": "ODT round-trip",
        "import": "DOCX import",
        "rtf-import": "RTF import",
    }.get(mode, mode)
    lines = [f"{label}: {len(records) - len(failed)} of {len(records)} passed ({timing(records)})"]
    if export_ms:
        lines.append(
            f"  export time: median {statistics.median(export_ms):.0f} ms, "
            f"max {max(export_ms):.0f} ms"
        )
    if invalid_orig:
        lines.append(f"  invalid original FB2 books in sample: {len(invalid_orig)}")
    lines += [f"FAIL {r['file']}: {r.get('detail', '')}" for r in failed]
    report(out, lines, {"mode": mode, "records": records})
    return 1 if failed else 0


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    ap.add_argument(
        "mode",
        nargs="?",
        default="all",
        choices=("round-trip", "odt-round-trip", "import", "rtf-import", "all"),
    )
    ap.add_argument(
        "list",
        nargs="?",
        type=Path,
        default=REPO / "tests" / "corpus" / "sample-1-50.txt",
    )
    ap.add_argument("--out", type=Path, default=None)
    ap.add_argument(
        "--core",
        type=Path,
        default=REPO / "build" / "linux-core-release" / "bin" / "mfbe-core",
    )
    ap.add_argument(
        "--limit", type=int, default=10, help="max foreign books to convert in import modes"
    )
    args = ap.parse_args()

    if args.mode == "all":
        base_out = args.out or (REPO / "tests" / "corpus" / "out")
        rc = 0
        for sub in ("round-trip", "odt-round-trip", "rtf-import"):
            sub_out = base_out / f"docx-{sub}"
            rc |= run_single_mode(sub, args.list, sub_out, args.core, args.limit)
        return rc

    out = args.out or (REPO / "tests" / "corpus" / "out" / f"docx-{args.mode}")
    return run_single_mode(args.mode, args.list, out, args.core, args.limit)


if __name__ == "__main__":
    raise SystemExit(main())

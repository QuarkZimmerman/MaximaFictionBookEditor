---
title: AI Assistant in Manual OCR Mode
summary: Diagnose OCR projects, find uncertain words, prep scans, tune rules and custom fonts, proofread text, and assemble FB2 with privacy guards.
keywords:
  - manual ocr ai
  - uncertain words
  - scan cleanup ai
  - ocr accuracy rules
  - font training ai
  - ocr privacy boundary
---

## What it is {#what-it-is}

In **Manual OCR** mode, the AI Assistant inspects project diagnostics, locates low-confidence words across pages, applies page transforms and Scan Cleanup, updates existing area metadata and templates, manages accuracy rules, guides on-demand CPU Font Training, proofreads recognized text, and prepares FB2 assembly—all without sending scan images, PDF bytes, or binary fonts off your machine.

## How to use it {#how-to-use-it}

1. Open a Manual OCR project and open the AI panel (`View -> AI Assistant` or `Ctrl+Shift+A` / `Cmd+Shift+A`) on the **Workspace** tab.
2. Ask for project status, unrecognized or stale pages, or uncertain words across pages.
3. Request page prep (rotate, auto-rotate, auto-deskew, Scan Cleanup filters, page roles) or non-geometry area updates (type, reading order, language, semantic block role such as `heading1`–`heading3`, `subtitle`, `cite`, `epigraph`, `poem`, and saved templates).
4. Ask the assistant to run layout analysis or recognition: single-page or single-area actions run immediately, while multi-page or whole-book runs display an in-chat confirmation card first.
5. Proofread recognized area text, manage project or global word lists and substitution rules, or ask to prepare and train a custom book font (unlocking `font_training` on demand).
6. When ready, ask to generate the FB2 book, review readiness warnings on **Confirm Generating FB2 Book**, and click **Approve & Run**.

## Options {#options}

- **Diagnostics & Proofreading**: Summarizes page roles, unrecognized/stale/uncertain counts, fetches uncertain words with short text snippets, and edits recognized text cleanly.
- **Page Prep & Area Metadata**: Applies rotations, deskew, Scan Cleanup, page roles, area types/order/languages, semantic roles (`set_semantic_role`, plus `inlineStyleCount` inspection), and templates without erasing recognized text.
- **Recognition & FB2 Assembly**: Single-page/area runs execute directly; multi-page recognition, global accuracy rule edits, deleting referenced fonts, CPU font training, and FB2 generation require in-chat confirmation.
- **On-Demand Font Training**: Collects/validates training lines, launches CPU training via confirmation into the visual Keep/Discard review dialog, and manages trained fonts.
- **Strict Privacy & Visual Boundary**: Scan images, PDF bytes, line crops, and `.traineddata` binaries never leave your computer. Because the AI cannot see scans, it cannot draw, move, or resize bounding boxes—draw or adjust boxes visually on the canvas.

## Tips {#tips}

- All direct Manual OCR mutations from one AI turn group into a single `Edit -> Undo` step.
- Draw areas or templates visually first, then let the assistant handle bulk cleanup, uncertain-word triage, proofreading, and substitution rules.
- Always inspect line crops visually in the Font Training review dialog before clicking Keep or Discard.

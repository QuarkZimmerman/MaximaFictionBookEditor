// Feature 025 (schema v2 page-backed Manual OCR):
// - `--inspect-pdf`: fast page count + metadata inspection without rasterization
// - `--import-ocr-pages`: PDF -> lossless PNGs (`pages/<uuid>.png`) + embedded text sidecars
// - `--interactive-pages`: persistent NDJSON worker operating directly on page PNGs & sidecars.
#pragma once

#include "pdf/reader/ocr.hpp"
#include "pdf/reader/reader.hpp"

class PDFDoc;

namespace mfbe::pdf_reader {

int run_inspect_pdf_mode(PDFDoc& doc);
int run_import_ocr_pages_mode(PDFDoc& doc, const Options& options, int requested_dpi);
int run_interactive_pages_mode(const Options& options, const OcrOptions& ocr_opts);

}  // namespace mfbe::pdf_reader

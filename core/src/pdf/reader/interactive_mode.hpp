// Feature 025 (T010; contracts/pdf-reader-interactive.md §2):
// Persistent NDJSON interactive worker loop for mfbe-pdf-reader --interactive.
#pragma once

#include "pdf/reader/ocr.hpp"
#include "pdf/reader/reader.hpp"

class PDFDoc;

namespace mfbe::pdf_reader {

// Emits the initial `ready` JSON event (with page sizes, embedded-text flags, and PDF metadata),
// then serves NDJSON requests on stdin until `quit` or EOF. Returns 0 on clean shutdown.
int run_interactive_mode(PDFDoc& doc, const Options& options, const OcrOptions& ocr_opts);

}  // namespace mfbe::pdf_reader

// Feature 027 (T024; contracts/pdf-reader-interactive.md §3):
// Isolated subprocess runner (`mfbe-pdf-reader --train-font --manifest <json> --out <dir>`)
// driving zero-ICU `tesseract::LSTMTrainer` directly on in-memory PNG line crops.
#pragma once

#include <filesystem>

namespace mfbe::pdf_reader {

int run_font_trainer(const std::filesystem::path& manifest_path,
                     const std::filesystem::path& out_dir);

#ifdef MFBE_TEST_HOOKS
// Synthesizes a tiny, genuine full-precision float `.traineddata` (inheriting the base pack's
// unicharset/recoder/dawgs) so Catch2 and Playwright E2E tests exercise real LSTMTrainer runs
// completely offline in under a second without shipping 15 MB tessdata_best fixtures in git.
int make_test_trainable_model(const std::filesystem::path& base_traineddata,
                              const std::filesystem::path& output_traineddata);
#endif

}  // namespace mfbe::pdf_reader

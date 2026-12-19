// Pure document-path extension classifier shared by the CEF shell drag-and-drop handler and
// headless shell unit tests (mfbe_shell_logic, zero CEF headers).
#pragma once

#include <string>

namespace mfbe::shell {

// True for paths the editor opens directly as documents/projects:
// .fb2, .fbd, .fb2ocr, .xml, .zip (case-insensitive).
bool isDocumentPath(const std::string& path);

}  // namespace mfbe::shell

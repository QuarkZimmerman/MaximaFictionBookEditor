// Feature 024 (T019; contracts/document-formats.md §3, data-model.md §5): clean-room RTF 1.x
// parser (standalone `.rtf` and RTF-disguised `.doc`) producing `ParsedDocumentIr` JSON and
// virtual media parts.
#pragma once

#include "docx/doc_reader.hpp"

#include <filesystem>
#include <string>

namespace mfbe::docx {

// Parses an RTF 1.x document from disk or in-memory bytes.
// Throws `DocxRefused` on oversized, malformed, or empty documents.
ParsedDocumentIrResult parse_rtf_file(const std::filesystem::path& path);
ParsedDocumentIrResult parse_rtf_bytes(const std::string& bytes);

}  // namespace mfbe::docx

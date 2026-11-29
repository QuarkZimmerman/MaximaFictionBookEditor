// Feature 024 (T018; contracts/document-formats.md §3, data-model.md §5): clean-room MS-DOC
// binary parser (Word 97-2003 + best-effort Word 6.0/95) producing `ParsedDocumentIr` JSON and
// virtual media parts for `docxImport.begin` / `docxImport.picture`.
#pragma once

#include <filesystem>
#include <string>
#include <unordered_map>
#include <vector>

namespace mfbe::docx {

struct ParsedDocumentIrResult {
    std::string ir_json;
    std::unordered_map<std::string, std::string> virtual_media;
    std::vector<std::string> stray_macros;
};

// Parses a Word 97-2003 or Word 6.0/95 binary `.doc` file from disk or in-memory bytes.
// Throws `DocxRefused` on encrypted, pre-Word-6, damaged, oversized, or empty documents.
ParsedDocumentIrResult parse_doc_file(const std::filesystem::path& path);
ParsedDocumentIrResult parse_doc_bytes(std::string bytes);

}  // namespace mfbe::docx

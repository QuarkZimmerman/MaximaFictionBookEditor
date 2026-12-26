#include "file_drop_uri.h"

#include "document_paths.h"

#include <cctype>
#include <string>

namespace mfbe::shell {
namespace {

bool asciiStartsWithCaseInsensitive(std::string_view text, std::string_view prefix) {
    if (text.size() < prefix.size()) {
        return false;
    }
    for (std::size_t i = 0; i < prefix.size(); ++i) {
        if (std::tolower(static_cast<unsigned char>(text[i])) !=
            std::tolower(static_cast<unsigned char>(prefix[i]))) {
            return false;
        }
    }
    return true;
}

bool asciiEqualsCaseInsensitive(std::string_view a, std::string_view b) {
    return a.size() == b.size() && asciiStartsWithCaseInsensitive(a, b);
}

int hexValue(char c) {
    if (c >= '0' && c <= '9')
        return c - '0';
    if (c >= 'a' && c <= 'f')
        return 10 + (c - 'a');
    if (c >= 'A' && c <= 'F')
        return 10 + (c - 'A');
    return -1;
}

std::optional<std::string> percentDecodeUtf8(std::string_view encoded) {
    std::string out;
    out.reserve(encoded.size());
    for (std::size_t i = 0; i < encoded.size(); ++i) {
        const char c = encoded[i];
        if (c == '\0') {
            return std::nullopt;
        }
        if (c == '%') {
            if (i + 2 >= encoded.size()) {
                return std::nullopt;
            }
            const int hi = hexValue(encoded[i + 1]);
            const int lo = hexValue(encoded[i + 2]);
            if (hi < 0 || lo < 0) {
                return std::nullopt;
            }
            const unsigned char byte = static_cast<unsigned char>((hi << 4) | lo);
            if (byte == 0) {
                return std::nullopt;
            }
            out.push_back(static_cast<char>(byte));
            i += 2;
        } else {
            out.push_back(c);
        }
    }
    return out;
}

}  // namespace

std::optional<std::string> decodeLocalFileUri(std::string_view url, bool windows_paths) {
    if (!asciiStartsWithCaseInsensitive(url, "file://")) {
        return std::nullopt;
    }
    std::string_view rest = url.substr(7);  // after "file://"

    // Strip unencoded query/fragment; Chromium percent-encodes literal '?' (%3F) and '#' (%23).
    const std::size_t delim = rest.find_first_of("?#");
    if (delim != std::string_view::npos) {
        rest = rest.substr(0, delim);
    }

    const std::size_t slash = rest.find('/');
    if (slash == std::string_view::npos) {
        return std::nullopt;
    }
    const std::string_view host = rest.substr(0, slash);
    if (!host.empty() && !asciiEqualsCaseInsensitive(host, "localhost")) {
        return std::nullopt;
    }

    const std::string_view raw_path = rest.substr(slash);  // begins with '/'
    auto decoded = percentDecodeUtf8(raw_path);
    if (!decoded || decoded->empty()) {
        return std::nullopt;
    }

    if (windows_paths) {
        // Expect "/C:/..." or "/C:" (drive-letter local path).
        if (decoded->size() < 3 || (*decoded)[0] != '/' ||
            std::isalpha(static_cast<unsigned char>((*decoded)[1])) == 0 || (*decoded)[2] != ':') {
            return std::nullopt;
        }
        if (decoded->size() > 3 && (*decoded)[3] != '/' && (*decoded)[3] != '\\') {
            return std::nullopt;
        }
        std::string win = decoded->substr(1);
        for (char& ch : win) {
            if (ch == '/') {
                ch = '\\';
            }
        }
        return win;
    }

    if ((*decoded)[0] != '/') {
        return std::nullopt;
    }
    return decoded;
}

LocalFileDropClassification classifyLocalFileDrop(std::string_view url, bool windows_paths) {
    if (!asciiStartsWithCaseInsensitive(url, "file:")) {
        return {LocalFileDropOutcome::NotFileUri, {}};
    }
    auto path = decodeLocalFileUri(url, windows_paths);
    if (!path || !isDocumentPath(*path)) {
        return {LocalFileDropOutcome::UnsupportedLocalFile, {}};
    }
    return {LocalFileDropOutcome::Document, std::move(*path)};
}

}  // namespace mfbe::shell

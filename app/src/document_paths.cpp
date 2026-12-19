#include "document_paths.h"

#include <mfbe/utf8_paths.hpp>

#include <algorithm>
#include <cctype>

namespace mfbe::shell {

bool isDocumentPath(const std::string& path) {
    std::string ext =
        mfbe::platform::utf8_from_path(mfbe::platform::path_from_utf8(path).extension());
    std::transform(ext.begin(), ext.end(), ext.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    // Feature 009 (DP-20): ZIP archives too, `.fb2.zip` included; Feature 025: `.fb2ocr` projects.
    return ext == ".fb2" || ext == ".fbd" || ext == ".fb2ocr" || ext == ".xml" || ext == ".zip";
}

}  // namespace mfbe::shell

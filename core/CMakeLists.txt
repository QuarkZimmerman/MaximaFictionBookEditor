# mfbe_core (static library) + mfbe-core (headless executable)

find_package(LibXml2 CONFIG REQUIRED)
find_package(nlohmann_json CONFIG REQUIRED)
find_package(spdlog CONFIG REQUIRED)
find_package(CLI11 CONFIG REQUIRED)
find_package(stduuid CONFIG REQUIRED)
find_package(platform_folders CONFIG REQUIRED)
find_package(unofficial-uwebsockets CONFIG REQUIRED)
# libcurl (feature 005: the AI assistant's HTTP client; ssl feature only, protocols http/https).
# OpenSSL (Linux/macOS), zlib and Threads are interface dependencies of the imported target;
# the port pre-defines CURL_STATICLIB on the static triplets.
find_package(CURL CONFIG REQUIRED)
# Feature 027 (D2): PCRE2 (default-features: false, interpreter-only) for Unicode-safe,
# backtracking-bounded post-OCR substitution regexes inside mfbe_core.
find_package(pcre2 CONFIG REQUIRED)
find_package(ZLIB REQUIRED)
find_package(JPEG REQUIRED)
find_package(PNG REQUIRED)
find_package(WebP CONFIG REQUIRED)
find_package(TIFF REQUIRED)
find_package(GIF REQUIRED)
find_package(Stb REQUIRED)
# Feature 014 (PD2): Poppler finishes the PDF export and reads PDFs; vcpkg ships it for pkg-config.
# Windows has no pkg-config of its own and the macOS builds take nothing from Homebrew, so vcpkg's
# own pkgconf (a host tool of vcpkg.json) reads the .pc files on every system. It is installed for
# the host triplet, which on Windows is not the target one (x64-windows, x64-windows-static).
if(NOT PKG_CONFIG_EXECUTABLE AND DEFINED VCPKG_INSTALLED_DIR)
  file(GLOB _mfbe_pkgconf_dirs LIST_DIRECTORIES true "${VCPKG_INSTALLED_DIR}/*/tools/pkgconf")
  find_program(PKG_CONFIG_EXECUTABLE NAMES pkgconf PATHS ${_mfbe_pkgconf_dirs} NO_DEFAULT_PATH)
endif()
find_package(PkgConfig REQUIRED)
# GLOBAL: the core tests read Poppler's objects too (the PDF export's structure checks).
pkg_check_modules(POPPLER REQUIRED IMPORTED_TARGET GLOBAL poppler)
# Little CMS (Poppler's cms feature) makes the sRGB profile of the PDF/A output intent.
pkg_check_modules(LCMS2 REQUIRED IMPORTED_TARGET lcms2)
# FreeType (Poppler's own dependency) reads the fonts the user adds: their faces, names, kind and
# embedding permission (feature 014, D7(c), DP-6).
find_package(Freetype REQUIRED)
# ZIP archives (feature 009, PD1): the ZIP reader and writer only; built with the bzip2, lzma and
# zstd features so every ZIP compression method libarchive reads is read (research DP-1, DP-3).
find_package(LibArchive REQUIRED)
find_path(HUNSPELL_INCLUDE_DIR NAMES hunspell/hunspell.hxx REQUIRED)
find_library(HUNSPELL_LIBRARY NAMES hunspell-1.7 hunspell libhunspell REQUIRED)

configure_file(
  "${CMAKE_CURRENT_SOURCE_DIR}/include/mfbe/version.hpp.in"
  "${CMAKE_CURRENT_BINARY_DIR}/generated/mfbe/version.hpp" @ONLY)

# UTF-8 text <-> path helpers (mfbe/utf8_paths.hpp) and the portable folder (mfbe/portable.hpp):
# a library of their own because the CEF shell, whose sources do not link the core, needs them
# too.
add_library(mfbe_paths STATIC
  "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/paths.cpp"
  "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/portable.cpp")
target_include_directories(mfbe_paths PUBLIC "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>")
target_link_libraries(mfbe_paths PRIVATE mfbe::options)

# All other translation units under src/ are part of the library (layout: see plan.md).
file(GLOB_RECURSE _mfbe_existing_sources CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/*.cpp")
list(FILTER _mfbe_existing_sources EXCLUDE REGEX "/src/platform/(paths|portable)\\.cpp$")
# Feature 016 (DP-1): the PDF reader's own sources make mfbe-pdf-reader, never the core library.
list(FILTER _mfbe_existing_sources EXCLUDE REGEX "/src/pdf/reader/")
# The regional date formatter (feature 003 US6) has one source per platform: the Windows
# long-date picture, CoreFoundation on macOS, the LC_TIME locale elsewhere.
list(FILTER _mfbe_existing_sources EXCLUDE REGEX "/src/platform/date_format_(win|mac|posix)\\.cpp$")
if(WIN32)
  list(APPEND _mfbe_existing_sources "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/date_format_win.cpp")
elseif(APPLE)
  list(APPEND _mfbe_existing_sources "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/date_format_mac.cpp")
else()
  list(APPEND _mfbe_existing_sources "${CMAKE_CURRENT_SOURCE_DIR}/src/platform/date_format_posix.cpp")
endif()

# Feature 021 (DP-2): uniform AES-256-GCM + CSPRNG primitive for encrypted Maxima Library lookup
# tokens — Windows CNG (bcrypt.lib) on Windows, OpenSSL libcrypto (already built via libcurl) on
# Linux and macOS, producing the identical on-disk token file format with zero OS keyring popups.
list(FILTER _mfbe_existing_sources EXCLUDE REGEX "/src/lookup/maxima_lookup_aes_gcm_(win|openssl)\\.cpp$")
if(WIN32)
  list(APPEND _mfbe_existing_sources "${CMAKE_CURRENT_SOURCE_DIR}/src/lookup/maxima_lookup_aes_gcm_win.cpp")
else()
  list(APPEND _mfbe_existing_sources "${CMAKE_CURRENT_SOURCE_DIR}/src/lookup/maxima_lookup_aes_gcm_openssl.cpp")
endif()

add_library(mfbe_core STATIC ${_mfbe_existing_sources})
# Feature 016 (find_reader): the build's own reader, for builds run in place (tests, journeys).
target_compile_definitions(mfbe_core PRIVATE
  MFBE_PDF_READER_BUILD_PATH="${CMAKE_BINARY_DIR}/bin/mfbe-pdf-reader${CMAKE_EXECUTABLE_SUFFIX}")
add_library(mfbe::core ALIAS mfbe_core)

target_include_directories(mfbe_core
  PUBLIC
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>"
    "$<BUILD_INTERFACE:${CMAKE_CURRENT_BINARY_DIR}/generated>"
  PRIVATE
    "${CMAKE_CURRENT_SOURCE_DIR}/src"
    "${HUNSPELL_INCLUDE_DIR}"
    "${Stb_INCLUDE_DIR}")

target_link_libraries(mfbe_core
  PUBLIC
    mfbe::options
    mfbe_paths
    nlohmann_json::nlohmann_json
    spdlog::spdlog
  PRIVATE
    LibXml2::LibXml2
    stduuid
    sago::platform_folders
    unofficial::uwebsockets::uwebsockets
    CURL::libcurl
    PCRE2::8BIT
    ZLIB::ZLIB
    JPEG::JPEG
    PNG::PNG
    WebP::webp WebP::webpdecoder
    TIFF::TIFF
    GIF::GIF
    LibArchive::LibArchive
    "${HUNSPELL_LIBRARY}")

target_compile_definitions(mfbe_core
  PRIVATE
    PCRE2_CODE_UNIT_WIDTH=8
  PUBLIC
    $<$<BOOL:${MFBE_TEST_HOOKS}>:MFBE_TEST_HOOKS=1>
    MFBE_RESOURCES_SOURCE_DIR="${MFBE_RESOURCES_SOURCE_DIR}"
    MFBE_SCRIPTS_SOURCE_DIR="${MFBE_SCRIPTS_SOURCE_DIR}")

if(NOT WIN32)
  # The legacy ZIP entry names of feature 009 (research DP-2) are decoded with iconv: part of
  # libc on Linux, a library of its own on macOS. Windows uses MultiByteToWideChar.
  find_package(Iconv REQUIRED)
  target_link_libraries(mfbe_core PRIVATE Iconv::Iconv)
endif()
target_link_libraries(mfbe_core PRIVATE PkgConfig::POPPLER PkgConfig::LCMS2 Freetype::Freetype)

if(WIN32)
  target_link_libraries(mfbe_core PRIVATE ws2_32 shell32 ole32 bcrypt winmm)
elseif(APPLE)
  find_package(OpenSSL REQUIRED)
  target_link_libraries(mfbe_core PRIVATE "-framework CoreFoundation" OpenSSL::Crypto)
else()
  find_package(OpenSSL REQUIRED)
  find_package(Threads REQUIRED)
  target_link_libraries(mfbe_core PRIVATE OpenSSL::Crypto Threads::Threads)
endif()

if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/main.cpp")
  add_executable(mfbe-core main.cpp)
  target_link_libraries(mfbe-core PRIVATE mfbe::core CLI11::CLI11)
  # The fonts subcommand reads the PDF export's added fonts (core/src/pdf/fonts.hpp), as the tests do.
  target_include_directories(mfbe-core PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
  set_target_properties(mfbe-core PROPERTIES
    RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
  install(TARGETS mfbe-core RUNTIME DESTINATION bin COMPONENT core)
endif()

# Feature 016 (PD2, DP-1): mfbe-pdf-reader reads one PDF for one import in a process of its own, so that
# a hostile file can end only it. No CEF, no server: Poppler, the picture encoders and the core's helpers.
# Feature 020 (PD1, PD2): Leptonica and Tesseract link ONLY into mfbe-pdf-reader, never mfbe-core or mfbe.
find_package(Leptonica CONFIG REQUIRED)
find_package(Tesseract CONFIG REQUIRED)
file(GLOB _mfbe_reader_sources CONFIGURE_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/pdf/reader/*.cpp")
add_executable(mfbe-pdf-reader ${_mfbe_reader_sources})
target_link_libraries(mfbe-pdf-reader PRIVATE mfbe::core PkgConfig::POPPLER Tesseract::libtesseract_lstm_trainer Tesseract::libtesseract leptonica)
target_include_directories(mfbe-pdf-reader PRIVATE "${CMAKE_CURRENT_SOURCE_DIR}/src")
set_target_properties(mfbe-pdf-reader PROPERTIES
  RUNTIME_OUTPUT_DIRECTORY "${CMAKE_BINARY_DIR}/bin")
install(TARGETS mfbe-pdf-reader RUNTIME DESTINATION bin COMPONENT core)

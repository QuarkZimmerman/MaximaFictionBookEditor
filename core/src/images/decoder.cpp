// Image decoding to RGBA8 (T091). See mfbe/images.hpp.
#include <mfbe/image_probe.hpp>
#include <mfbe/images.hpp>

#include <algorithm>
#include <cmath>
#include <csetjmp>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <functional>
#include <gif_lib.h>
#include <memory>
#include <mutex>
#include <new>
#include <png.h>
#include <tiffio.h>
#include <webp/decode.h>

// libjpeg needs <cstdio> (FILE) before jpeglib.h.
#include <jpeglib.h>

#define STB_IMAGE_IMPLEMENTATION
#define STBI_ONLY_BMP
#define STBI_NO_STDIO
#define STBI_NO_LINEAR
#define STBI_NO_HDR
#define STBI_ASSERT(x) ((void)0)
#define STBI_MAX_DIMENSIONS 65536
#if defined(__GNUC__)
#pragma GCC diagnostic push
#pragma GCC diagnostic ignored "-Wold-style-cast"
#pragma GCC diagnostic ignored "-Wcast-align"
#pragma GCC diagnostic ignored "-Wimplicit-fallthrough"
#pragma GCC diagnostic ignored "-Wdouble-promotion"
#pragma GCC diagnostic ignored "-Wshadow"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-but-set-variable"
#pragma GCC diagnostic ignored "-Wnull-dereference"
#pragma GCC diagnostic ignored "-Wsign-compare"
#endif
#include "setjmp_frame.hpp"

#include <stb_image.h>
#if defined(__GNUC__)
#pragma GCC diagnostic pop
#endif

namespace mfbe::images {
namespace {

void check_dimensions(std::int64_t width, std::int64_t height) {
    if (width <= 0 || height <= 0) {
        throw DecodeError("corrupt", "image has no pixels");
    }
    if (width > kMaxDimension || height > kMaxDimension || width * height > kMaxPixels) {
        throw DecodeError("tooLarge", "image exceeds " + std::to_string(kMaxPixels / 1000000) +
                                          " megapixels (" + std::to_string(width) + "x" +
                                          std::to_string(height) + ")");
    }
}

Bitmap make_bitmap(int width, int height, std::string_view type) {
    check_dimensions(width, height);
    Bitmap bitmap;
    bitmap.width = width;
    bitmap.height = height;
    bitmap.source_type = std::string(type);
    bitmap.rgba.resize(static_cast<std::size_t>(width) * static_cast<std::size_t>(height) * 4);
    return bitmap;
}

/* ----------------------------------------------------------------------------------------- */
/* JPEG (libjpeg-turbo)                                                                       */
/* ----------------------------------------------------------------------------------------- */

#ifdef _MSC_VER
#pragma warning(push)
#pragma warning(disable : 4324)  // jmp_buf is 16-byte aligned on x64: padding after pub is expected
#endif
struct JpegErrorManager {
    jpeg_error_mgr pub;  // first: libjpeg hands back cinfo->err, which jpeg_error_exit casts
    std::jmp_buf jump;
    char message[JMSG_LENGTH_MAX];
};
#ifdef _MSC_VER
#pragma warning(pop)
#endif

void jpeg_error_exit(j_common_ptr cinfo) {
    auto* err = reinterpret_cast<JpegErrorManager*>(cinfo->err);
    (*cinfo->err->format_message)(cinfo, err->message);
    std::longjmp(err->jump, 1);
}

void jpeg_output_message(j_common_ptr) {}  // silence warnings on stderr

struct JpegState {
    jpeg_decompress_struct cinfo{};
    JpegErrorManager err{};
    Bitmap bitmap;
    std::vector<std::uint8_t> cmyk_row;
    int min_width = 0;
    int min_height = 0;
    int dpi = 0;
};

// Runs between setjmp and jpeg_destroy; libjpeg errors longjmp out of here.
void jpeg_decode_body(JpegState& st, std::string_view bytes) {
    jpeg_decompress_struct& cinfo = st.cinfo;
    jpeg_mem_src(&cinfo, reinterpret_cast<const unsigned char*>(bytes.data()),
                 static_cast<unsigned long>(bytes.size()));
    if (jpeg_read_header(&cinfo, TRUE) != JPEG_HEADER_OK) {
        throw DecodeError("corrupt", "JPEG: no image header");
    }
    if (cinfo.density_unit == 1) {
        const int d = static_cast<int>(std::max(cinfo.X_density, cinfo.Y_density));
        if (d >= 50 && d <= 2400) {
            st.dpi = d;
        }
    } else if (cinfo.density_unit == 2) {
        const int d = static_cast<int>(
            std::lround(static_cast<double>(std::max(cinfo.X_density, cinfo.Y_density)) * 2.54));
        if (d >= 50 && d <= 2400) {
            st.dpi = d;
        }
    }
    check_dimensions(cinfo.image_width, cinfo.image_height);
    // DCT scaling for previews: the largest reduction keeping both axes >= the minimum.
    if (st.min_width > 0 && st.min_height > 0) {
        for (int denom = 8; denom >= 2; denom /= 2) {
            const long w = (static_cast<long>(cinfo.image_width) + denom - 1) / denom;
            const long h = (static_cast<long>(cinfo.image_height) + denom - 1) / denom;
            if (w >= st.min_width && h >= st.min_height) {
                cinfo.scale_num = 1;
                cinfo.scale_denom = static_cast<unsigned>(denom);
                break;
            }
        }
    }
    const bool cmyk = cinfo.jpeg_color_space == JCS_CMYK || cinfo.jpeg_color_space == JCS_YCCK;
    cinfo.out_color_space = cmyk ? JCS_CMYK : JCS_EXT_RGBA;
    jpeg_start_decompress(&cinfo);
    st.bitmap = make_bitmap(static_cast<int>(cinfo.output_width),
                            static_cast<int>(cinfo.output_height), "image/jpeg");
    const std::size_t stride = static_cast<std::size_t>(cinfo.output_width) * 4;
    if (cmyk) {
        st.cmyk_row.resize(stride);  // four components per pixel as well
    }
    while (cinfo.output_scanline < cinfo.output_height) {
        std::uint8_t* row =
            st.bitmap.rgba.data() + static_cast<std::size_t>(cinfo.output_scanline) * stride;
        if (cmyk) {
            JSAMPROW rows[1] = {st.cmyk_row.data()};
            jpeg_read_scanlines(&cinfo, rows, 1);
            // Adobe JPEGs store inverted CMYK; RGB = C * K / 255 is the usual approximation.
            for (std::size_t x = 0; x < cinfo.output_width; ++x) {
                const unsigned c = st.cmyk_row[x * 4], m = st.cmyk_row[x * 4 + 1],
                               y = st.cmyk_row[x * 4 + 2], k = st.cmyk_row[x * 4 + 3];
                row[x * 4] = static_cast<std::uint8_t>(c * k / 255);
                row[x * 4 + 1] = static_cast<std::uint8_t>(m * k / 255);
                row[x * 4 + 2] = static_cast<std::uint8_t>(y * k / 255);
                row[x * 4 + 3] = 255;
            }
        } else {
            JSAMPROW rows[1] = {row};
            jpeg_read_scanlines(&cinfo, rows, 1);
        }
    }
    jpeg_finish_decompress(&cinfo);
    st.bitmap.has_alpha = false;
}

// The only frame between libjpeg's setjmp and its longjmp. It holds no object with a destructor
// (MSVC's C4611), so a libjpeg error skips nothing; C++ exceptions of jpeg_decode_body pass
// through. False after a libjpeg error (the message in st->err).
#if defined(_MSC_VER)
// MSVC reports C4611 at every setjmp of C++ code, whatever the frame holds; this frame holds no
// object with a destructor (feature 011, D48), so the warning is known not to apply here.
#pragma warning(push)
#pragma warning(disable : 4611)
#endif
static MFBE_SETJMP_FRAME bool jpeg_run(JpegState* st, std::string_view bytes) {
    if (setjmp(st->err.jump)) {
        return false;
    }
    // jpeg_create_decompress() without its macro, whose expansion holds an old-style cast.
    jpeg_CreateDecompress(&st->cinfo, JPEG_LIB_VERSION, sizeof(st->cinfo));
    jpeg_decode_body(*st, bytes);
    return true;
}
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

Bitmap decode_jpeg(std::string_view bytes, int min_width, int min_height, int* dpi_out = nullptr) {
    auto st = std::make_unique<JpegState>();
    st->min_width = min_width;
    st->min_height = min_height;
    st->cinfo.err = jpeg_std_error(&st->err.pub);
    st->err.pub.error_exit = jpeg_error_exit;
    st->err.pub.output_message = jpeg_output_message;
    bool ok = false;
    try {
        ok = jpeg_run(st.get(), bytes);
    } catch (...) {
        jpeg_destroy_decompress(&st->cinfo);
        throw;
    }
    jpeg_destroy_decompress(&st->cinfo);
    if (!ok) {
        throw DecodeError("corrupt", std::string("JPEG: ") + st->err.message);
    }
    if (dpi_out != nullptr) {
        *dpi_out = st->dpi;
    }
    return std::move(st->bitmap);
}

/* ----------------------------------------------------------------------------------------- */
/* PNG (libpng)                                                                               */
/* ----------------------------------------------------------------------------------------- */

struct PngState {
    std::string_view data;
    std::size_t pos = 0;
    std::string error;
    Bitmap bitmap;
    std::vector<png_bytep> rows;
    // decode_png_rows: the row buffer, and where the rows go.
    std::vector<std::uint8_t> row;
    const std::function<void(int, int)>* start = nullptr;
    const std::function<void(const std::uint8_t*)>* emit = nullptr;
    int dpi = 0;
};

void png_read_from_memory(png_structp png, png_bytep out, png_size_t length) {
    auto* st = static_cast<PngState*>(png_get_io_ptr(png));
    if (st->pos + length > st->data.size()) {
        png_error(png, "unexpected end of PNG data");
    }
    std::memcpy(out, st->data.data() + st->pos, length);
    st->pos += length;
}

void png_on_error(png_structp png, png_const_charp message) {
    auto* st = static_cast<PngState*>(png_get_error_ptr(png));
    if (st != nullptr) {
        st->error = message == nullptr ? "PNG error" : message;
    }
    png_longjmp(png, 1);
}

void png_on_warning(png_structp, png_const_charp) {}

// The transformations every PNG gets: 8-bit RGBA rows. Returns the size.
std::pair<png_uint_32, png_uint_32> png_setup(PngState& st, png_structp png, png_infop info) {
    png_set_read_fn(png, &st, png_read_from_memory);
    png_set_user_limits(png, kMaxDimension, kMaxDimension);
    png_read_info(png, info);
    png_uint_32 res_x = 0, res_y = 0;
    int unit_type = 0;
    if (png_get_pHYs(png, info, &res_x, &res_y, &unit_type) != 0 &&
        unit_type == PNG_RESOLUTION_METER) {
        const int d =
            static_cast<int>(std::lround(static_cast<double>(std::max(res_x, res_y)) * 0.0254));
        if (d >= 50 && d <= 2400) {
            st.dpi = d;
        }
    }
    const png_uint_32 width = png_get_image_width(png, info);
    const png_uint_32 height = png_get_image_height(png, info);
    const int color_type = png_get_color_type(png, info);
    const int bit_depth = png_get_bit_depth(png, info);
    check_dimensions(width, height);
    if (color_type == PNG_COLOR_TYPE_PALETTE) {
        png_set_palette_to_rgb(png);
    }
    if (color_type == PNG_COLOR_TYPE_GRAY && bit_depth < 8) {
        png_set_expand_gray_1_2_4_to_8(png);
    }
    if (png_get_valid(png, info, PNG_INFO_tRNS) != 0) {
        png_set_tRNS_to_alpha(png);
    }
    if (bit_depth == 16) {
        png_set_strip_16(png);
    }
    if (color_type == PNG_COLOR_TYPE_GRAY || color_type == PNG_COLOR_TYPE_GRAY_ALPHA) {
        png_set_gray_to_rgb(png);
    }
    png_set_filler(png, 0xFF, PNG_FILLER_AFTER);
    png_set_interlace_handling(png);
    png_read_update_info(png, info);
    if (png_get_rowbytes(png, info) != static_cast<std::size_t>(width) * 4) {
        throw DecodeError("corrupt", "PNG: unexpected row layout");
    }
    return {width, height};
}

void png_read_whole(PngState& st, png_structp png, png_uint_32 width, png_uint_32 height) {
    st.bitmap = make_bitmap(static_cast<int>(width), static_cast<int>(height), "image/png");
    st.rows.resize(height);
    for (png_uint_32 y = 0; y < height; ++y) {
        st.rows[y] = st.bitmap.rgba.data() + static_cast<std::size_t>(y) * width * 4;
    }
    png_read_image(png, st.rows.data());
    png_read_end(png, nullptr);
    st.bitmap.update_alpha_flag();
}

void png_decode_body(PngState& st, png_structp png, png_infop info) {
    const auto [width, height] = png_setup(st, png, info);
    png_read_whole(st, png, width, height);
}

void png_rows_body(PngState& st, png_structp png, png_infop info) {
    const auto [width, height] = png_setup(st, png, info);
    (*st.start)(static_cast<int>(width), static_cast<int>(height));
    if (png_get_interlace_type(png, info) != PNG_INTERLACE_NONE) {
        png_read_whole(st, png, width, height);
        for (png_uint_32 y = 0; y < height; ++y)
            (*st.emit)(st.rows[y]);
        return;
    }
    st.row.resize(static_cast<std::size_t>(width) * 4);
    for (png_uint_32 y = 0; y < height; ++y) {
        png_read_row(png, st.row.data(), nullptr);
        (*st.emit)(st.row.data());
    }
    png_read_end(png, nullptr);
}

// As jpeg_run, for libpng: false after a libpng error (the message in st->error).
#if defined(_MSC_VER)
// MSVC reports C4611 at every setjmp of C++ code, whatever the frame holds; this frame holds no
// object with a destructor (feature 011, D48), so the warning is known not to apply here.
#pragma warning(push)
#pragma warning(disable : 4611)
#endif
static MFBE_SETJMP_FRAME bool png_run(PngState* st, png_structp png, png_infop info) {
    if (setjmp(png_jmpbuf(png))) {
        return false;
    }
    if (st->emit != nullptr) {
        png_rows_body(*st, png, info);
    } else {
        png_decode_body(*st, png, info);
    }
    return true;
}
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

Bitmap decode_png(std::string_view bytes, int* dpi_out = nullptr) {
    auto st = std::make_unique<PngState>();
    st->data = bytes;
    png_structp png =
        png_create_read_struct(PNG_LIBPNG_VER_STRING, st.get(), png_on_error, png_on_warning);
    if (png == nullptr) {
        throw DecodeError("corrupt", "PNG: cannot create reader");
    }
    png_infop info = png_create_info_struct(png);
    if (info == nullptr) {
        png_destroy_read_struct(&png, nullptr, nullptr);
        throw DecodeError("corrupt", "PNG: cannot create info");
    }
    bool ok = false;
    try {
        ok = png_run(st.get(), png, info);
    } catch (...) {
        png_destroy_read_struct(&png, &info, nullptr);
        throw;
    }
    png_destroy_read_struct(&png, &info, nullptr);
    if (!ok) {
        throw DecodeError("corrupt", "PNG: " + st->error);
    }
    if (dpi_out != nullptr) {
        *dpi_out = st->dpi;
    }
    return std::move(st->bitmap);
}

void decode_png_rows_impl(std::string_view bytes, const std::function<void(int, int)>& start,
                          const std::function<void(const std::uint8_t*)>& emit) {
    auto st = std::make_unique<PngState>();
    st->data = bytes;
    st->start = &start;
    st->emit = &emit;
    png_structp png =
        png_create_read_struct(PNG_LIBPNG_VER_STRING, st.get(), png_on_error, png_on_warning);
    if (png == nullptr) {
        throw DecodeError("corrupt", "PNG: cannot create reader");
    }
    png_infop info = png_create_info_struct(png);
    if (info == nullptr) {
        png_destroy_read_struct(&png, nullptr, nullptr);
        throw DecodeError("corrupt", "PNG: cannot create info");
    }
    bool ok = false;
    try {
        ok = png_run(st.get(), png, info);
    } catch (...) {
        png_destroy_read_struct(&png, &info, nullptr);
        throw;
    }
    png_destroy_read_struct(&png, &info, nullptr);
    if (!ok) {
        throw DecodeError("corrupt", "PNG: " + st->error);
    }
}

/* ----------------------------------------------------------------------------------------- */
/* GIF (giflib) - first frame                                                                 */
/* ----------------------------------------------------------------------------------------- */

struct GifReader {
    std::string_view data;
    std::size_t pos = 0;
};

int gif_read_from_memory(GifFileType* gif, GifByteType* out, int length) {
    auto* reader = static_cast<GifReader*>(gif->UserData);
    const std::size_t want = static_cast<std::size_t>(std::max(length, 0));
    const std::size_t have = std::min(want, reader->data.size() - reader->pos);
    std::memcpy(out, reader->data.data() + reader->pos, have);
    reader->pos += have;
    return static_cast<int>(have);
}

Bitmap decode_gif(std::string_view bytes) {
    GifReader reader{bytes, 0};
    int error = 0;
    GifFileType* gif = DGifOpen(&reader, gif_read_from_memory, &error);
    if (gif == nullptr) {
        throw DecodeError("corrupt", std::string("GIF: ") + GifErrorString(error));
    }
    struct Closer {
        GifFileType* g;
        ~Closer() { DGifCloseFile(g, nullptr); }
    } closer{gif};
    check_dimensions(gif->SWidth, gif->SHeight);
    if (DGifSlurp(gif) != GIF_OK || gif->ImageCount < 1) {
        throw DecodeError("corrupt", std::string("GIF: ") + GifErrorString(gif->Error));
    }
    const SavedImage& frame = gif->SavedImages[0];
    const GifImageDesc& desc = frame.ImageDesc;
    const ColorMapObject* map = desc.ColorMap != nullptr ? desc.ColorMap : gif->SColorMap;
    if (map == nullptr || frame.RasterBits == nullptr) {
        throw DecodeError("corrupt", "GIF: frame without colour map");
    }
    if (desc.Width <= 0 || desc.Height <= 0) {
        throw DecodeError("corrupt", "GIF: empty frame");
    }
    int transparent = -1;
    GraphicsControlBlock gcb;
    if (DGifSavedExtensionToGCB(gif, 0, &gcb) == GIF_OK) {
        transparent = gcb.TransparentColor;
    }
    Bitmap bitmap = make_bitmap(gif->SWidth, gif->SHeight, "image/gif");
    std::fill(bitmap.rgba.begin(), bitmap.rgba.end(), 0);  // transparent canvas
    // Interlaced frames are stored in four passes.
    std::vector<int> row_order(static_cast<std::size_t>(desc.Height));
    if (desc.Interlace) {
        const int starts[4] = {0, 4, 2, 1};
        const int steps[4] = {8, 8, 4, 2};
        std::size_t n = 0;
        for (int pass = 0; pass < 4; ++pass) {
            for (int y = starts[pass]; y < desc.Height; y += steps[pass]) {
                row_order[n++] = y;
            }
        }
    } else {
        for (int y = 0; y < desc.Height; ++y) {
            row_order[static_cast<std::size_t>(y)] = y;
        }
    }
    for (int stored = 0; stored < desc.Height; ++stored) {
        const int canvas_y = desc.Top + row_order[static_cast<std::size_t>(stored)];
        if (canvas_y < 0 || canvas_y >= gif->SHeight) {
            continue;
        }
        const GifByteType* src = frame.RasterBits + static_cast<std::size_t>(stored) *
                                                        static_cast<std::size_t>(desc.Width);
        for (int x = 0; x < desc.Width; ++x) {
            const int canvas_x = desc.Left + x;
            if (canvas_x < 0 || canvas_x >= gif->SWidth) {
                continue;
            }
            const int index = src[x];
            if (index == transparent || index >= map->ColorCount) {
                continue;
            }
            const GifColorType& c = map->Colors[index];
            std::uint8_t* dst = bitmap.rgba.data() + (static_cast<std::size_t>(canvas_y) *
                                                          static_cast<std::size_t>(gif->SWidth) +
                                                      static_cast<std::size_t>(canvas_x)) *
                                                         4;
            dst[0] = c.Red;
            dst[1] = c.Green;
            dst[2] = c.Blue;
            dst[3] = 255;
        }
    }
    bitmap.update_alpha_flag();
    return bitmap;
}

/* ----------------------------------------------------------------------------------------- */
/* BMP (stb_image)                                                                            */
/* ----------------------------------------------------------------------------------------- */

Bitmap decode_bmp(std::string_view bytes) {
    int width = 0, height = 0, channels = 0;
    if (!stbi_info_from_memory(reinterpret_cast<const stbi_uc*>(bytes.data()),
                               static_cast<int>(bytes.size()), &width, &height, &channels)) {
        throw DecodeError("corrupt", std::string("BMP: ") + stbi_failure_reason());
    }
    // stbi_info reports a negative height for top-down bitmaps; stbi_load normalises it.
    check_dimensions(width, height < 0 ? -static_cast<std::int64_t>(height) : height);
    stbi_uc* pixels =
        stbi_load_from_memory(reinterpret_cast<const stbi_uc*>(bytes.data()),
                              static_cast<int>(bytes.size()), &width, &height, &channels, 4);
    if (pixels == nullptr) {
        throw DecodeError("corrupt", std::string("BMP: ") + stbi_failure_reason());
    }
    Bitmap bitmap = make_bitmap(width, height, "image/bmp");
    std::memcpy(bitmap.rgba.data(), pixels, bitmap.rgba.size());
    stbi_image_free(pixels);
    bitmap.update_alpha_flag();
    return bitmap;
}

/* ----------------------------------------------------------------------------------------- */
/* WebP (libwebp)                                                                             */
/* ----------------------------------------------------------------------------------------- */

Bitmap decode_webp(std::string_view bytes) {
    WebPBitstreamFeatures features;
    if (WebPGetFeatures(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size(),
                        &features) != VP8_STATUS_OK) {
        throw DecodeError("corrupt", "WebP: invalid bitstream");
    }
    check_dimensions(features.width, features.height);
    Bitmap bitmap = make_bitmap(features.width, features.height, "image/webp");
    if (WebPDecodeRGBAInto(reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size(),
                           bitmap.rgba.data(), bitmap.rgba.size(), features.width * 4) == nullptr) {
        throw DecodeError("corrupt", "WebP: decode failed");
    }
    bitmap.update_alpha_flag();
    return bitmap;
}

/* ----------------------------------------------------------------------------------------- */
/* TIFF (libtiff)                                                                             */
/* ----------------------------------------------------------------------------------------- */

struct TiffReader {
    std::string_view data;
    toff_t pos = 0;
};

tmsize_t tiff_read(thandle_t handle, void* out, tmsize_t size) {
    auto* reader = static_cast<TiffReader*>(handle);
    if (reader->pos >= reader->data.size()) {
        return 0;
    }
    const auto have =
        std::min<std::size_t>(static_cast<std::size_t>(size),
                              reader->data.size() - static_cast<std::size_t>(reader->pos));
    std::memcpy(out, reader->data.data() + reader->pos, have);
    reader->pos += have;
    return static_cast<tmsize_t>(have);
}

tmsize_t tiff_write(thandle_t, void*, tmsize_t) {
    return 0;
}

toff_t tiff_seek(thandle_t handle, toff_t offset, int whence) {
    auto* reader = static_cast<TiffReader*>(handle);
    toff_t base = 0;
    if (whence == SEEK_CUR) {
        base = reader->pos;
    } else if (whence == SEEK_END) {
        base = reader->data.size();
    }
    reader->pos = std::min<toff_t>(base + offset, reader->data.size());
    return reader->pos;
}

int tiff_close(thandle_t) {
    return 0;
}

toff_t tiff_size(thandle_t handle) {
    return static_cast<TiffReader*>(handle)->data.size();
}

int tiff_map(thandle_t, void**, toff_t*) {
    return 0;
}

void tiff_unmap(thandle_t, void*, toff_t) {}

void tiff_silence(const char*, const char*, va_list) {}

void silence_libtiff() {
    static std::once_flag once;
    std::call_once(once, [] {
        TIFFSetErrorHandler(tiff_silence);
        TIFFSetWarningHandler(tiff_silence);
    });
}

int extract_tiff_dpi(TIFF* tiff) {
    float xres = 0.0f;
    float yres = 0.0f;
    std::uint16_t unit = RESUNIT_INCH;
    const bool has_x = TIFFGetField(tiff, TIFFTAG_XRESOLUTION, &xres) == 1;
    const bool has_y = TIFFGetField(tiff, TIFFTAG_YRESOLUTION, &yres) == 1;
    TIFFGetField(tiff, TIFFTAG_RESOLUTIONUNIT, &unit);
    if (!has_x && !has_y) {
        return 0;
    }
    const double raw =
        std::max(has_x ? static_cast<double>(xres) : 0.0, has_y ? static_cast<double>(yres) : 0.0);
    if (!std::isfinite(raw) || raw <= 0.0) {
        return 0;
    }
    double dpi = 0.0;
    if (unit == RESUNIT_INCH) {
        dpi = raw;
    } else if (unit == RESUNIT_CENTIMETER) {
        dpi = raw * 2.54;
    } else {
        return 0;
    }
    const int rounded = static_cast<int>(std::lround(dpi));
    return (rounded >= 50 && rounded <= 2400) ? rounded : 0;
}

std::vector<DecodedPageBitmap> decode_tiff_pages(std::string_view bytes, int max_pages) {
    silence_libtiff();
    TiffReader reader{bytes, 0};
    TIFF* tiff = TIFFClientOpen("memory", "rm", &reader, tiff_read, tiff_write, tiff_seek,
                                tiff_close, tiff_size, tiff_map, tiff_unmap);
    if (tiff == nullptr) {
        throw DecodeError("corrupt", "TIFF: cannot open");
    }
    struct Closer {
        TIFF* t;
        ~Closer() { TIFFClose(t); }
    } closer{tiff};

    std::vector<DecodedPageBitmap> pages;
    const int limit = std::max(1, max_pages);
    do {
        std::uint32_t width = 0, height = 0;
        if (TIFFGetField(tiff, TIFFTAG_IMAGEWIDTH, &width) != 1 ||
            TIFFGetField(tiff, TIFFTAG_IMAGELENGTH, &height) != 1) {
            throw DecodeError("corrupt", "TIFF: missing dimensions");
        }
        check_dimensions(width, height);
        Bitmap bitmap =
            make_bitmap(static_cast<int>(width), static_cast<int>(height), "image/tiff");
        std::vector<std::uint32_t> raster(bitmap.pixel_count());
        if (TIFFReadRGBAImageOriented(tiff, width, height, raster.data(), ORIENTATION_TOPLEFT, 1) !=
            1) {
            throw DecodeError("corrupt", "TIFF: decode failed");
        }
        for (std::size_t i = 0; i < raster.size(); ++i) {
            const std::uint32_t p = raster[i];
            bitmap.rgba[i * 4] = static_cast<std::uint8_t>(TIFFGetR(p));
            bitmap.rgba[i * 4 + 1] = static_cast<std::uint8_t>(TIFFGetG(p));
            bitmap.rgba[i * 4 + 2] = static_cast<std::uint8_t>(TIFFGetB(p));
            bitmap.rgba[i * 4 + 3] = static_cast<std::uint8_t>(TIFFGetA(p));
        }
        bitmap.update_alpha_flag();
        pages.push_back(DecodedPageBitmap{std::move(bitmap), extract_tiff_dpi(tiff)});
    } while (static_cast<int>(pages.size()) < limit && TIFFReadDirectory(tiff) == 1);
    return pages;
}

Bitmap decode_tiff(std::string_view bytes) {
    auto pages = decode_tiff_pages(bytes, 1);
    return std::move(pages.front().bitmap);
}

Bitmap decode_impl(std::string_view bytes, int min_width, int min_height) {
    const Probe header = probe(bytes);
    const std::string& type = header.contentType;
    if (header.width && header.height) {
        check_dimensions(*header.width, *header.height);  // refuse before touching the codec
    }
    if (type == "image/jpeg") {
        return decode_jpeg(bytes, min_width, min_height);
    }
    if (type == "image/png") {
        return decode_png(bytes);
    }
    if (type == "image/gif") {
        return decode_gif(bytes);
    }
    if (type == "image/bmp") {
        return decode_bmp(bytes);
    }
    if (type == "image/webp") {
        return decode_webp(bytes);
    }
    if (type == "image/tiff") {
        return decode_tiff(bytes);
    }
    throw DecodeError("unsupported",
                      type.empty() ? "not a recognised image format" : "no decoder for " + type);
}

}  // namespace

void Bitmap::update_alpha_flag() {
    has_alpha = false;
    for (std::size_t i = 3; i < rgba.size(); i += 4) {
        if (rgba[i] != 255) {
            has_alpha = true;
            return;
        }
    }
}

Bitmap decode(std::string_view bytes) {
    return decode_impl(bytes, 0, 0);
}

Bitmap decode_for_preview(std::string_view bytes, int min_width, int min_height) {
    return decode_impl(bytes, min_width, min_height);
}

std::optional<Bitmap> try_decode(std::string_view bytes, std::string* error) {
    try {
        return decode(bytes);
    } catch (const DecodeError& e) {
        if (error != nullptr) {
            *error = e.what();
        }
        return std::nullopt;
    } catch (const std::bad_alloc&) {
        if (error != nullptr) {
            *error = "tooLarge: out of memory";
        }
        return std::nullopt;
    }
}

void decode_png_rows(std::string_view bytes,
                     const std::function<void(int width, int height)>& start,
                     const std::function<void(const std::uint8_t* rgba)>& row) {
    decode_png_rows_impl(bytes, start, row);
}

std::vector<DecodedPageBitmap> decode_all_pages(std::string_view bytes, int max_pages) {
    const Probe header = probe(bytes);
    const std::string& type = header.contentType;
    if (header.width && header.height) {
        check_dimensions(*header.width, *header.height);
    }
    if (type == "image/tiff") {
        return decode_tiff_pages(bytes, max_pages);
    }
    int dpi = 0;
    if (type == "image/png") {
        Bitmap bmp = decode_png(bytes, &dpi);
        return {DecodedPageBitmap{std::move(bmp), dpi}};
    }
    if (type == "image/jpeg") {
        Bitmap bmp = decode_jpeg(bytes, 0, 0, &dpi);
        return {DecodedPageBitmap{std::move(bmp), dpi}};
    }
    Bitmap bmp = decode_impl(bytes, 0, 0);
    return {DecodedPageBitmap{std::move(bmp), 0}};
}

}  // namespace mfbe::images

// JPEG/PNG encoding (T091). See mfbe/images.hpp.
#include "setjmp_frame.hpp"

#include <mfbe/images.hpp>

#include <algorithm>
#include <cmath>
#include <csetjmp>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <jpeglib.h>
#include <memory>
#include <png.h>

namespace mfbe::images {
namespace {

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

void jpeg_output_message(j_common_ptr) {}

struct JpegEncodeState {
    jpeg_compress_struct cinfo{};
    JpegErrorManager err{};
    unsigned char* buffer = nullptr;
    unsigned long size = 0;
    std::vector<std::uint8_t> row;
};

// Alpha composited over white; libjpeg takes RGB rows.
void jpeg_encode_body(JpegEncodeState& st, const Bitmap& bitmap, int quality) {
    jpeg_compress_struct& cinfo = st.cinfo;
    jpeg_mem_dest(&cinfo, &st.buffer, &st.size);
    cinfo.image_width = static_cast<JDIMENSION>(bitmap.width);
    cinfo.image_height = static_cast<JDIMENSION>(bitmap.height);
    cinfo.input_components = 3;
    cinfo.in_color_space = JCS_RGB;
    jpeg_set_defaults(&cinfo);
    jpeg_set_quality(&cinfo, std::clamp(quality, 1, 100), TRUE);
    cinfo.optimize_coding = TRUE;
    jpeg_start_compress(&cinfo, TRUE);
    const std::size_t width = static_cast<std::size_t>(bitmap.width);
    st.row.resize(width * 3);
    while (cinfo.next_scanline < cinfo.image_height) {
        const std::uint8_t* src =
            bitmap.rgba.data() + static_cast<std::size_t>(cinfo.next_scanline) * width * 4;
        for (std::size_t x = 0; x < width; ++x) {
            const unsigned a = src[x * 4 + 3];
            for (std::size_t c = 0; c < 3; ++c) {
                const unsigned v = src[x * 4 + c];
                st.row[x * 3 + c] = static_cast<std::uint8_t>((v * a + 255 * (255 - a)) / 255);
            }
        }
        JSAMPROW rows[1] = {st.row.data()};
        jpeg_write_scanlines(&cinfo, rows, 1);
    }
    jpeg_finish_compress(&cinfo);
}

void png_write_to_string(png_structp png, png_bytep data, png_size_t length) {
    auto* out = static_cast<std::string*>(png_get_io_ptr(png));
    out->append(reinterpret_cast<const char*>(data), length);
}

void png_flush(png_structp) {}

struct PngEncodeState {
    std::string out;
    std::string error;
    std::vector<png_bytep> rows;
    std::vector<std::uint8_t> packed;
    int dpi = 0;
    bool opaque_ocr_page = false;
};

void png_on_error(png_structp png, png_const_charp message) {
    auto* st = static_cast<PngEncodeState*>(png_get_error_ptr(png));
    if (st != nullptr) {
        st->error = message == nullptr ? "PNG error" : message;
    }
    png_longjmp(png, 1);
}

void png_on_warning(png_structp, png_const_charp) {}

void png_encode_body(PngEncodeState& st, png_structp png, png_infop info, const Bitmap& bitmap) {
    png_set_write_fn(png, &st.out, png_write_to_string, png_flush);
    const std::size_t width = static_cast<std::size_t>(bitmap.width);
    const std::size_t height = static_cast<std::size_t>(bitmap.height);
    const std::size_t pixels = width * height;

    bool write_gray = false;
    if (st.opaque_ocr_page) {
        write_gray = true;
        for (std::size_t i = 0; i < pixels; ++i) {
            const std::uint8_t* p = &bitmap.rgba[i * 4];
            std::uint8_t r = p[0], g = p[1], b = p[2];
            const std::uint8_t a = p[3];
            if (a < 255) {
                r = static_cast<std::uint8_t>((r * a + 255 * (255 - a) + 127) / 255);
                g = static_cast<std::uint8_t>((g * a + 255 * (255 - a) + 127) / 255);
                b = static_cast<std::uint8_t>((b * a + 255 * (255 - a) + 127) / 255);
            }
            if (r != g || g != b) {
                write_gray = false;
                break;
            }
        }
    }

    const int color_type = st.opaque_ocr_page
                               ? (write_gray ? PNG_COLOR_TYPE_GRAY : PNG_COLOR_TYPE_RGB)
                               : (bitmap.has_alpha ? PNG_COLOR_TYPE_RGB_ALPHA : PNG_COLOR_TYPE_RGB);
    png_set_IHDR(png, info, static_cast<png_uint_32>(bitmap.width),
                 static_cast<png_uint_32>(bitmap.height), 8, color_type, PNG_INTERLACE_NONE,
                 PNG_COMPRESSION_TYPE_DEFAULT, PNG_FILTER_TYPE_DEFAULT);
    if (st.dpi > 0) {
        const auto ppm =
            static_cast<png_uint_32>(std::lround(static_cast<double>(st.dpi) / 0.0254));
        png_set_pHYs(png, info, ppm, ppm, PNG_RESOLUTION_METER);
    }
    if (st.opaque_ocr_page) {
        // Fast lossless PNG encoding for high-DPI OCR scan pages: level 2 + SUB filter avoids
        // trying all 5 PNG filters per scanline, cutting multi-hundred-page PDF import latency
        // substantially with minimal file-size overhead.
        png_set_compression_level(png, 2);
        png_set_filter(png, 0, PNG_FILTER_SUB);
    } else {
        png_set_compression_level(png, 6);
    }
    png_write_info(png, info);

    st.rows.resize(height);
    if (st.opaque_ocr_page && write_gray) {
        st.packed.resize(pixels);
        for (std::size_t i = 0; i < pixels; ++i) {
            const std::uint8_t* p = &bitmap.rgba[i * 4];
            const std::uint8_t a = p[3];
            st.packed[i] =
                a == 255 ? p[0]
                         : static_cast<std::uint8_t>((p[0] * a + 255 * (255 - a) + 127) / 255);
        }
        for (std::size_t y = 0; y < height; ++y) {
            st.rows[y] = st.packed.data() + y * width;
        }
    } else if (!st.opaque_ocr_page && bitmap.has_alpha) {
        for (std::size_t y = 0; y < height; ++y) {
            st.rows[y] = const_cast<png_bytep>(bitmap.rgba.data() + y * width * 4);
        }
    } else {
        st.packed.resize(pixels * 3);
        for (std::size_t i = 0; i < pixels; ++i) {
            const std::uint8_t* p = &bitmap.rgba[i * 4];
            const std::uint8_t a = st.opaque_ocr_page ? p[3] : 255;
            if (a == 255) {
                st.packed[i * 3] = p[0];
                st.packed[i * 3 + 1] = p[1];
                st.packed[i * 3 + 2] = p[2];
            } else {
                st.packed[i * 3] =
                    static_cast<std::uint8_t>((p[0] * a + 255 * (255 - a) + 127) / 255);
                st.packed[i * 3 + 1] =
                    static_cast<std::uint8_t>((p[1] * a + 255 * (255 - a) + 127) / 255);
                st.packed[i * 3 + 2] =
                    static_cast<std::uint8_t>((p[2] * a + 255 * (255 - a) + 127) / 255);
            }
        }
        for (std::size_t y = 0; y < height; ++y) {
            st.rows[y] = st.packed.data() + y * width * 3;
        }
    }
    png_write_image(png, st.rows.data());
    png_write_end(png, nullptr);
}

}  // namespace

// The only frame between libjpeg's setjmp and its longjmp; see the decoder's jpeg_run. False after
// a libjpeg error (the message in st->err).
#if defined(_MSC_VER)
// MSVC reports C4611 at every setjmp of C++ code, whatever the frame holds; this frame holds no
// object with a destructor (feature 011, D48), so the warning is known not to apply here.
#pragma warning(push)
#pragma warning(disable : 4611)
#endif
static MFBE_SETJMP_FRAME bool jpeg_encode_run(JpegEncodeState* st, const Bitmap* bitmap,
                                              int quality) {
    if (setjmp(st->err.jump)) {
        return false;
    }
    // jpeg_create_compress() without its macro, whose expansion holds an old-style cast.
    jpeg_CreateCompress(&st->cinfo, JPEG_LIB_VERSION, sizeof(st->cinfo));
    jpeg_encode_body(*st, *bitmap, quality);
    return true;
}
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

std::string encode_jpeg(const Bitmap& bitmap, int quality) {
    if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.rgba.size() < bitmap.pixel_count() * 4) {
        throw DecodeError("corrupt", "cannot encode an empty bitmap");
    }
    auto st = std::make_unique<JpegEncodeState>();
    st->cinfo.err = jpeg_std_error(&st->err.pub);
    st->err.pub.error_exit = jpeg_error_exit;
    st->err.pub.output_message = jpeg_output_message;
    bool ok = false;
    try {
        ok = jpeg_encode_run(st.get(), &bitmap, quality);
    } catch (...) {
        jpeg_destroy_compress(&st->cinfo);
        std::free(st->buffer);
        throw;
    }
    jpeg_destroy_compress(&st->cinfo);
    if (!ok) {
        std::free(st->buffer);
        throw DecodeError("corrupt", std::string("JPEG encode: ") + st->err.message);
    }
    std::string out(reinterpret_cast<const char*>(st->buffer), st->size);
    std::free(st->buffer);
    return out;
}

// As jpeg_encode_run, for libpng: false after a libpng error (the message in st->error).
#if defined(_MSC_VER)
// MSVC reports C4611 at every setjmp of C++ code, whatever the frame holds; this frame holds no
// object with a destructor (feature 011, D48), so the warning is known not to apply here.
#pragma warning(push)
#pragma warning(disable : 4611)
#endif
static MFBE_SETJMP_FRAME bool png_encode_run(PngEncodeState* st, png_structp png, png_infop info,
                                             const Bitmap* bitmap) {
    if (setjmp(png_jmpbuf(png))) {
        return false;
    }
    png_encode_body(*st, png, info, *bitmap);
    return true;
}
#if defined(_MSC_VER)
#pragma warning(pop)
#endif

namespace {

std::string encode_png_impl(const Bitmap& bitmap, int dpi, bool opaque_ocr_page) {
    if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.rgba.size() < bitmap.pixel_count() * 4) {
        throw DecodeError("corrupt", "cannot encode an empty bitmap");
    }
    auto st = std::make_unique<PngEncodeState>();
    st->dpi = dpi;
    st->opaque_ocr_page = opaque_ocr_page;
    png_structp png =
        png_create_write_struct(PNG_LIBPNG_VER_STRING, st.get(), png_on_error, png_on_warning);
    if (png == nullptr) {
        throw DecodeError("corrupt", "PNG encode: cannot create writer");
    }
    png_infop info = png_create_info_struct(png);
    if (info == nullptr) {
        png_destroy_write_struct(&png, nullptr);
        throw DecodeError("corrupt", "PNG encode: cannot create info");
    }
    bool ok = false;
    try {
        ok = png_encode_run(st.get(), png, info, &bitmap);
    } catch (...) {
        png_destroy_write_struct(&png, &info);
        throw;
    }
    png_destroy_write_struct(&png, &info);
    if (!ok) {
        throw DecodeError("corrupt", "PNG encode: " + st->error);
    }
    return std::move(st->out);
}

}  // namespace

std::string encode_png(const Bitmap& bitmap) {
    return encode_png_impl(bitmap, 0, false);
}

std::string encode_ocr_page_png(const Bitmap& bitmap, int dpi) {
    return encode_png_impl(bitmap, dpi, true);
}

}  // namespace mfbe::images

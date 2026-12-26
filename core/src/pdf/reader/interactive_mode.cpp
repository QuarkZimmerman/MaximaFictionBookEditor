// Feature 025 (T010, T037, T050, T061, T067; contracts/pdf-reader-interactive.md §2):
// Persistent NDJSON interactive worker loop for mfbe-pdf-reader --interactive.
#include "pdf/reader/interactive_mode.hpp"

#include "pdf/reader/interactive_ocr.hpp"
#include "pdf/reader/scan_preprocess.hpp"

#include <mfbe/ocr_project.hpp>
#include <mfbe/utf8_paths.hpp>

#include <Catalog.h>
#include <PDFDoc.h>
#include <TextOutputDev.h>
#include <XRef.h>

#ifdef __GLIBC__
#include <malloc.h>
#endif

#include <algorithm>
#include <filesystem>
#include <iostream>
#include <string>
#include <vector>

namespace mfbe::pdf_reader {
namespace {

namespace fs = std::filesystem;
using nlohmann::json;

ocr_project::OcrPageSplit parse_split(const json& req) {
    ocr_project::OcrPageSplit s;
    if (req.contains("split") && req["split"].is_object()) {
        const auto& js = req["split"];
        s.kind = js.value("kind", std::string("none"));
        s.ratio = std::clamp(js.value("ratio", 0.5), 0.15, 0.85);
    }
    return s;
}

ocr_project::OcrPageTransform parse_transform(const json& req) {
    ocr_project::OcrPageTransform tr;
    if (req.contains("transform") && req["transform"].is_object()) {
        const auto& jtr = req["transform"];
        tr.rotation_cw = jtr.value("rotationCw", 0);
        tr.skew_deg = std::clamp(jtr.value("skewDeg", 0.0), -15.0, 15.0);
        if (jtr.contains("crop") && jtr["crop"].is_object()) {
            const auto& jc = jtr["crop"];
            tr.crop.left = std::clamp(jc.value("left", 0.0), 0.0, 0.8);
            tr.crop.top = std::clamp(jc.value("top", 0.0), 0.0, 0.8);
            tr.crop.right = std::clamp(jc.value("right", 0.0), 0.0, 0.8);
            tr.crop.bottom = std::clamp(jc.value("bottom", 0.0), 0.0, 0.8);
        }
    }
    return tr;
}

ocr_project::OcrScanCleanup parse_cleanup(const json& req) {
    ocr_project::OcrScanCleanup cl;
    if (req.contains("cleanup") && req["cleanup"].is_object()) {
        const auto& jcl = req["cleanup"];
        cl.background_norm = jcl.value("backgroundNorm", false);
        cl.despeckle = jcl.value("despeckle", false);
        cl.brightness = std::clamp(jcl.value("brightness", 0), -50, 50);
        cl.contrast = std::clamp(jcl.value("contrast", 0), -50, 50);
        cl.invert = jcl.value("invert", false);
        cl.adaptive_binarize = jcl.value("adaptiveBinarize", false);
        cl.binarize_threshold = std::clamp(jcl.value("binarizeThreshold", 0), -50, 50);
        cl.stroke_weight = std::clamp(jcl.value("strokeWeight", 0), -2, 2);
    }
    return cl;
}

ocr_project::NormalizedRect parse_rect(const json& j) {
    ocr_project::NormalizedRect r;
    if (j.is_object()) {
        r.x = std::clamp(j.value("x", 0.0), 0.0, 0.995);
        r.y = std::clamp(j.value("y", 0.0), 0.0, 0.995);
        r.w = std::clamp(j.value("w", 0.0), 0.005, 1.0 - r.x);
        r.h = std::clamp(j.value("h", 0.0), 0.005, 1.0 - r.y);
    }
    return r;
}

std::vector<ocr_project::NormalizedRect> parse_masks(const json& req) {
    std::vector<ocr_project::NormalizedRect> out;
    if (req.contains("ignoredMasks") && req["ignoredMasks"].is_array()) {
        for (const auto& item : req["ignoredMasks"]) {
            if (item.is_object()) {
                out.push_back(parse_rect(item));
            }
        }
    }
    return out;
}

// Resolves `rel_file` strictly inside `out_dir`, rejecting absolute paths or `..` traversal.
fs::path resolve_out_file(const fs::path& out_dir, const std::string& rel_file) {
    if (rel_file.empty()) {
        return {};
    }
    const fs::path rel = platform::path_from_utf8(rel_file);
    if (rel.is_absolute()) {
        return {};
    }
    for (const auto& part : rel) {
        if (part == "..") {
            return {};
        }
    }
    return out_dir / rel;
}

bool page_has_readable_embedded_text(PDFDoc& doc, int page_num) {
    TextOutputDev device(nullptr, false, 0, false, false);
    doc.displayPage(&device, page_num, 72, 72, 0, true, false, false);
    std::unique_ptr<TextPage> text = device.takeText();
    if (!text) {
        return false;
    }
    TextWordList list(text.get(), false);
    json words = json::array();
    for (const TextWord* word : list.getWords()) {
        if (word != nullptr && word->getLength() > 0) {
            words.push_back({{"t", *word->getText()}});
        }
    }
    if (words.empty()) {
        return false;
    }
    const Readability r = readability(words);
    return r.tokens > 0 && (r.tokens < kGarbledPageTokens || r.plain >= kGarbledShare * r.tokens);
}

json extract_pdf_metadata(PDFDoc& doc) {
    auto info_entry = [&](const char* key) -> std::string {
        if (auto value = doc.getDocInfoStringEntry(key)) {
            std::string t = text_string(value->toStr());
            while (!t.empty() && t.back() == '\0') {
                t.pop_back();
            }
            return t;
        }
        return {};
    };
    std::string lang;
    if (XRef* xref = doc.getXRef()) {
        Object cat = xref->getCatalog();
        if (cat.isDict()) {
            Object lang_obj = cat.dictLookup("Lang");
            if (lang_obj.isString()) {
                lang = text_string(lang_obj.getString());
                while (!lang.empty() && lang.back() == '\0') {
                    lang.pop_back();
                }
            }
        }
    }
    return json{{"title", info_entry("Title")},
                {"author", info_entry("Author")},
                {"subject", info_entry("Subject")},
                {"keywords", info_entry("Keywords")},
                {"lang", lang}};
}

void emit_error(const json& id, const std::string& code, const std::string& message) {
    emit(dumped(json{{"id", id}, {"ok", false}, {"error", code}, {"message", message}}));
}

void trim_heap_interactive() {
#ifdef __GLIBC__
    malloc_trim(0);
#endif
}

}  // namespace

int run_interactive_mode(PDFDoc& doc, const Options& options, const OcrOptions& ocr_opts) {
    const int page_count = doc.getNumPages();
    if (page_count <= 0) {
        emit(R"({"event":"failed","reason":"damaged"})");
        return 1;
    }

    std::error_code ec;
    fs::create_directories(options.out, ec);

    // Inspect physical page dimensions and embedded-text availability once at open.
    json page_info = json::array();
    for (int n = 1; n <= page_count; ++n) {
        page_info.push_back(json{{"page", n},
                                 {"widthPts", doc.getPageCropWidth(n)},
                                 {"heightPts", doc.getPageCropHeight(n)},
                                 {"hasEmbeddedText", page_has_readable_embedded_text(doc, n)}});
    }

    emit(dumped(json{{"event", "ready"},
                     {"pages", page_count},
                     {"pageInfo", std::move(page_info)},
                     {"metadata", extract_pdf_metadata(doc)}}));

    InteractiveOcrEngine engine(ocr_opts, options.out);
    std::string line;
    while (std::getline(std::cin, line)) {
        if (line.empty()) {
            continue;
        }
        const json req = json::parse(line, nullptr, false);
        if (!req.is_object()) {
            emit_error(0, "invalidRequest", "Malformed JSON request");
            continue;
        }
        const json id = req.contains("id") ? req["id"] : json(0);
        const std::string op = req.value("op", std::string{});

        if (op == "quit") {
            emit(dumped(json{{"id", id}, {"ok", true}}));
            return 0;
        }

        if (op == "set-ocr-config") {
            OcrOptions next = ocr_opts;
            next.enabled = true;
            next.auto_detect = req.value("autoDetect", true);
            next.languages.clear();
            if (req.contains("languages") && req["languages"].is_array()) {
                for (const auto& l : req["languages"]) {
                    if (l.is_string()) {
                        next.languages.push_back(l.get<std::string>());
                    }
                }
            }
            if (req.contains("ocrDirs") && req["ocrDirs"].is_array()) {
                next.ocr_dirs.clear();
                for (const auto& d : req["ocrDirs"]) {
                    if (d.is_string() && !d.get<std::string>().empty()) {
                        next.ocr_dirs.push_back(platform::path_from_utf8(d.get<std::string>()));
                    }
                }
            }
            engine.reconfigure(std::move(next));
            emit(dumped(json{{"id", id}, {"ok", true}}));
            continue;
        }

        const int source_page = req.value("sourcePage", 0);
        if (source_page < 1 || source_page > page_count) {
            emit_error(id, "invalidPage", "sourcePage out of bounds");
            continue;
        }

        if (op == "render") {
            const std::string rel_file = req.value("outFile", std::string{});
            const fs::path dst = resolve_out_file(options.out, rel_file);
            if (dst.empty()) {
                emit_error(id, "invalidPath", "outFile must be a relative path inside scratch dir");
                continue;
            }
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = req.value("dpi", 150);
            p.max_dim = req.value("maxDim", 2400);
            p.grayscale = false;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = req.value("applyCleanup", true);

            PixPtr pix = render_transformed_page(doc, p);
            if (!pix) {
                emit_error(id, "renderFailed", "Failed to render PDF page");
                continue;
            }
            if (req.contains("rect") && req["rect"].is_object()) {
                PixPtr cropped = clip_normalized_rect(pix.get(), parse_rect(req["rect"]));
                if (cropped) {
                    pix = std::move(cropped);
                }
            }
            const std::string fmt = req.value("format", std::string("jpg"));
            const int q = std::clamp(req.value("quality", options.quality), 1, 100);
            std::string ct;
            int out_w = 0, out_h = 0;
            if (!encode_pix_to_file(pix.get(), fmt, q, dst, ct, out_w, out_h)) {
                emit_error(id, "encodeFailed", "Failed to encode rendered page");
                continue;
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"file", rel_file},
                             {"contentType", ct},
                             {"width", out_w},
                             {"height", out_h}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "crop-image") {
            const std::string rel_file = req.value("outFile", std::string{});
            const fs::path dst = resolve_out_file(options.out, rel_file);
            if (dst.empty()) {
                emit_error(id, "invalidPath", "outFile must be a relative path inside scratch dir");
                continue;
            }
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = req.value("dpi", 250);
            p.max_dim = req.value("maxDim", 3200);
            p.grayscale = false;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = req.value("applyCleanup", false);

            PixPtr pix = render_transformed_page(doc, p);
            if (!pix) {
                emit_error(id, "renderFailed", "Failed to render PDF page for image crop");
                continue;
            }
            if (req.contains("rect") && req["rect"].is_object()) {
                PixPtr cropped = clip_normalized_rect(pix.get(), parse_rect(req["rect"]));
                if (!cropped) {
                    emit_error(id, "cropFailed", "Failed to crop image area");
                    continue;
                }
                pix = std::move(cropped);
            }
            const int q = std::clamp(req.value("quality", 90), 1, 100);
            const std::string fmt = req.value("format", std::string("auto"));
            std::string ct;
            int out_w = 0, out_h = 0;
            if (!encode_pix_to_file(pix.get(), fmt, q, dst, ct, out_w, out_h)) {
                emit_error(id, "encodeFailed", "Failed to encode cropped image");
                continue;
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"file", rel_file},
                             {"contentType", ct},
                             {"width", out_w},
                             {"height", out_h}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "auto-rotate") {
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = 180;
            p.max_dim = 2200;
            p.grayscale = true;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = true;
            PixPtr gray = render_transformed_page(doc, p);
            if (!gray) {
                emit_error(id, "renderFailed", "Failed to render page for auto-rotate");
                continue;
            }
            int delta_cw = 0;
            double conf = 0.0;
            engine.detect_orientation(gray.get(), delta_cw, conf);
            emit(dumped(
                json{{"id", id}, {"ok", true}, {"deltaCw", delta_cw}, {"confidence", conf}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "auto-deskew") {
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = 180;
            p.max_dim = 2200;
            p.grayscale = true;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            // Detect skew on the un-skewed page so auto-deskew computes the total deskew angle.
            p.transform.skew_deg = 0.0;
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = true;
            PixPtr gray = render_transformed_page(doc, p);
            if (!gray) {
                emit_error(id, "renderFailed", "Failed to render page for auto-deskew");
                continue;
            }
            double skew_deg = 0.0;
            double conf = 0.0;
            detect_skew_angle(gray.get(), skew_deg, conf);
            emit(dumped(
                json{{"id", id}, {"ok", true}, {"skewDeg", skew_deg}, {"confidence", conf}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "auto-split") {
            const std::string orientation = req.value("orientation", std::string("vertical"));
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = 120;
            p.max_dim = 1600;
            p.grayscale = true;
            p.transform.rotation_cw = req.value("rotationCw", 0);
            p.apply_cleanup = false;
            PixPtr gray = render_transformed_page(doc, p);
            if (!gray) {
                emit_error(id, "renderFailed", "Failed to render page for auto-split");
                continue;
            }
            double ratio = 0.5;
            double conf = 0.0;
            detect_gutter_split(gray.get(), orientation != "horizontal", ratio, conf);
            emit(dumped(json{{"id", id}, {"ok", true}, {"ratio", ratio}, {"confidence", conf}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "analyze-layout") {
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = 200;
            p.max_dim = 2400;
            p.grayscale = true;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = true;
            PixPtr gray = render_transformed_page(doc, p);
            if (!gray) {
                emit_error(id, "renderFailed", "Failed to render page for layout analysis");
                continue;
            }
            const bool mark_hf = req.value("markHeadersFootersIgnored", true);
            const bool detect_titles = req.value("detectTitles", true);
            const auto detected = engine.analyze_layout(gray.get(), mark_hf, detect_titles);
            json arr = json::array();
            for (const auto& a : detected) {
                arr.push_back(
                    json{{"type", a.type},
                         {"semanticRole", a.semantic_role},
                         {"rect",
                          {{"x", a.rect.x}, {"y", a.rect.y}, {"w", a.rect.w}, {"h", a.rect.h}}}});
            }
            emit(dumped(json{{"id", id}, {"ok", true}, {"areas", std::move(arr)}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "recognize-area") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for recognize-area");
                continue;
            }
            RenderRequestParams p;
            p.source_page = source_page;
            p.dpi = req.value("dpi", 240);
            p.max_dim = 2800;
            p.grayscale = true;
            p.split = parse_split(req);
            p.transform = parse_transform(req);
            p.cleanup = parse_cleanup(req);
            p.apply_cleanup = true;
            int used_dpi = 240;
            PixPtr gray = render_transformed_page(doc, p, &used_dpi);
            if (!gray) {
                emit_error(id, "renderFailed", "Failed to render page for OCR");
                continue;
            }
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            InteractiveRecognizeOptions rec_opts;
            rec_opts.requested_language = req.value("language", std::string("auto"));
            rec_opts.detect_inline_styles = req.value("detectInlineStyles", true);
            rec_opts.detect_scripts = req.value("detectScripts", true);
            if (req.contains("styleCalibration") && req["styleCalibration"].is_object()) {
                rec_opts.style_calibration =
                    ocr_project::style_calibration_from_json(req["styleCalibration"]);
            }
            const auto ocr_res = engine.recognize_area(gray.get(), used_dpi, rect, masks, rec_opts);
            if (!ocr_res.ok) {
                emit_error(id, ocr_res.error_code, ocr_res.error_message);
                continue;
            }
            json uw_json = json::array();
            for (const auto& w : ocr_res.uncertain_words) {
                json item{{"start", w.start}, {"end", w.end}, {"conf", w.conf}};
                if (w.box.has_value()) {
                    item["box"] = {
                        {"x", w.box->x}, {"y", w.box->y}, {"w", w.box->w}, {"h", w.box->h}};
                }
                uw_json.push_back(std::move(item));
            }
            json styles_json = json::array();
            for (const auto& sp : ocr_res.styles) {
                styles_json.push_back(ocr_project::to_json(sp));
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"text", ocr_res.text},
                             {"detectedLang", ocr_res.detected_lang},
                             {"meanConf", ocr_res.mean_conf},
                             {"uncertainWords", std::move(uw_json)},
                             {"styles", std::move(styles_json)}}));
            trim_heap_interactive();
            continue;
        }

        if (op == "extract-embedded-text") {
            if (!req.contains("rect") || !req["rect"].is_object()) {
                emit_error(id, "invalidParams", "rect is required for extract-embedded-text");
                continue;
            }
            const auto split = parse_split(req);
            const auto transform = parse_transform(req);
            const auto rect = parse_rect(req["rect"]);
            const auto masks = parse_masks(req);
            const auto emb =
                engine.extract_embedded_text(doc, source_page, split, transform, rect, masks);
            json emb_styles = json::array();
            for (const auto& sp : emb.styles) {
                emb_styles.push_back(ocr_project::to_json(sp));
            }
            emit(dumped(json{{"id", id},
                             {"ok", true},
                             {"available", emb.available},
                             {"text", emb.text},
                             {"detectedLang", emb.detected_lang},
                             {"styles", std::move(emb_styles)}}));
            continue;
        }

        emit_error(id, "unknownOp", "Unknown interactive operation: " + op);
    }

    return 0;
}

}  // namespace mfbe::pdf_reader

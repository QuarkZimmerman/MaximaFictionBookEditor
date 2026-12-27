// Feature 025 (T055): Catch2 tests for cross-project OcrTemplatesStore
// (<Config>/ocr-templates.json): CRUD, case-insensitive unique names, corrupt-file resilience,
// atomic persistence, and installed vs portable directory isolation.
#include "test_support.hpp"

#include <mfbe/atomic_file.hpp>
#include <mfbe/ocr_templates.hpp>

#include <catch2/catch_test_macros.hpp>
#include <string>
#include <vector>

using namespace mfbe;
using namespace mfbe::ocr_project;

TEST_CASE("OcrTemplatesStore CRUD, case-insensitive uniqueness, and restart persistence",
          "[ocr][templates][025]") {
    test::TempDir cfg_dir;
    OcrTemplatesStore store(cfg_dir.path());
    CHECK(store.list().empty());

    OcrAreaTemplate t1;
    t1.name = "  A5 Paperback Odd  ";
    t1.areas.push_back(OcrTemplateArea{"ignored", {0.25, 0.02, 0.50, 0.05}, ""});
    t1.areas.push_back(OcrTemplateArea{"text", {0.10, 0.09, 0.80, 0.82}, ""});

    std::vector<OcrAreaTemplate> all;
    std::string err;
    REQUIRE(store.save(t1, all, err));
    CHECK_FALSE(t1.id.empty());
    CHECK(t1.name == "A5 Paperback Odd");
    CHECK_FALSE(t1.updated_at.empty());
    REQUIRE(all.size() == 1);

    // Duplicate name differing only in case must be rejected.
    OcrAreaTemplate dup;
    dup.name = "a5 paperback odd";
    dup.areas = t1.areas;
    CHECK_FALSE(store.save(dup, all, err));

    // Empty areas or blank name must be rejected.
    OcrAreaTemplate empty_areas;
    empty_areas.name = "Empty";
    CHECK_FALSE(store.save(empty_areas, all, err));

    // Update existing template in place by ID (legacy "notes" migrates cleanly to text + note).
    t1.areas[1].type = "notes";
    REQUIRE(store.save(t1, all, err));
    REQUIRE(all.size() == 1);
    CHECK(all[0].areas[1].type == "text");
    CHECK(all[0].areas[1].semantic_role == "note");

    // Rename works and persists across a fresh store instance (simulated restart).
    REQUIRE(store.rename(t1.id, "A5 Paperback Even", all, err));
    CHECK(all[0].name == "A5 Paperback Even");

    OcrTemplatesStore reloaded(cfg_dir.path());
    const auto persisted = reloaded.list();
    REQUIRE(persisted.size() == 1);
    CHECK(persisted[0].id == t1.id);
    CHECK(persisted[0].name == "A5 Paperback Even");
    REQUIRE(persisted[0].areas.size() == 2);
    CHECK(persisted[0].areas[1].type == "text");
    CHECK(persisted[0].areas[1].semantic_role == "note");

    // Serialized JSON omits legacy language/sectionTitle/applyPageCleanup fields (FR-024).
    const auto j = to_json(persisted[0]);
    REQUIRE(j["areas"].size() == 2);
    CHECK_FALSE(j["areas"][1].contains("language"));
    CHECK_FALSE(j["areas"][1].contains("sectionTitle"));
    CHECK_FALSE(j["areas"][1].contains("applyPageCleanup"));

    // Delete removes the template cleanly.
    REQUIRE(reloaded.remove(t1.id, all, err));
    CHECK(all.empty());
    CHECK(reloaded.list().empty());
}

TEST_CASE("OcrTemplatesStore ignores legacy template fields on load and omits them on save",
          "[ocr][templates][027]") {
    test::TempDir cfg_dir;
    const std::string legacy_json = R"({
      "version": 1,
      "templates": [{
        "id": "tpl_legacy",
        "name": "Legacy Layout",
        "updatedAt": "2026-12-01T00:00:00Z",
        "areas": [{
          "type": "text",
          "rect": {"x": 0.1, "y": 0.15, "w": 0.8, "h": 0.7},
          "language": "rus",
          "sectionTitle": true,
          "applyPageCleanup": true
        }]
      }]
    })";
    atomic_file::write_atomic(cfg_dir.path() / "ocr-templates.json", legacy_json);

    OcrTemplatesStore store(cfg_dir.path());
    auto items = store.list();
    REQUIRE(items.size() == 1);
    CHECK(items[0].name == "Legacy Layout");
    REQUIRE(items[0].areas.size() == 1);
    CHECK(items[0].areas[0].type == "text");

    std::vector<OcrAreaTemplate> all;
    std::string err;
    REQUIRE(store.save(items[0], all, err));
    const std::string saved_raw = atomic_file::read_file(cfg_dir.path() / "ocr-templates.json");
    CHECK(saved_raw.find("language") == std::string::npos);
    CHECK(saved_raw.find("sectionTitle") == std::string::npos);
    CHECK(saved_raw.find("applyPageCleanup") == std::string::npos);
}

TEST_CASE("OcrTemplatesStore handles corrupt JSON safely and isolates config folders",
          "[ocr][templates][025]") {
    test::TempDir installed_dir;
    test::TempDir portable_dir;

    atomic_file::write_atomic(installed_dir.path() / "ocr-templates.json", "{ not valid json !!!");
    OcrTemplatesStore installed(installed_dir.path());
    CHECK(installed.list().empty());

    OcrTemplatesStore portable(portable_dir.path());
    OcrAreaTemplate tpl;
    tpl.name = "Portable Only";
    tpl.areas.push_back(OcrTemplateArea{"text", {0.1, 0.1, 0.8, 0.8}, ""});
    std::vector<OcrAreaTemplate> all;
    std::string err;
    REQUIRE(portable.save(tpl, all, err));

    CHECK(portable.list().size() == 1);
    CHECK(installed.list().empty());
}

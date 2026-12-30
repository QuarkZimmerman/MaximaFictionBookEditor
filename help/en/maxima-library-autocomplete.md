---
title: Maxima Library Autocomplete and Disambiguation
summary: Understand role grouping, short descriptions, series disambiguation hints, normalized search, and Page X of Y pagination in Description lookup dropdowns.
keywords:
  - maxima library
  - autocomplete
  - disambiguation
  - short description
  - pagination
  - series
  - publisher
---

## What it is {#what-it-is}

When Maxima Library integration is enabled, `Description` view autocomplete dropdowns for **Persons**, **Author Series**, **Publisher**, and **Publisher Series** display rich disambiguation hints and exact multi-page navigation matching the Maxima Library site.

All short descriptions, author lists, ancestor chains, zero-book markers, and `?` suffixes are strictly display-only inside dropdowns and are never written into form inputs or saved FB2 files.

## How to use it {#how-to-use-it}

- **Persons (Authors, Translators, Other persons)**: Matches from the edited role appear first, followed by dimmed secondary role sections (**Authors** first for non-Author roles) and **No role yet** at the bottom. Optional short descriptions appear dimmed as `Name (note)`.
- **Author Series (`All`, `Authors' series`, `Makers' series`)**: Each row keeps the series name first, followed by at most one dimmed bracketed hint combining `0 books` (for empty series) or up to 3 clickable authors with `[note]` and `and N more` (for duplicate names), plus `Subseries in Root → Parent` clickable ancestor chains.
- **Publishers**: Optional short descriptions appear dimmed as `Publisher Name (note)` in both typing autocomplete and exact-name blur disambiguation.
- **Publisher Series (`All`, `By publisher`)**: Formally linked publishers appear as clickable links (` | `), unlinked legacy text shows a non-clickable trailing `?` (such as `Publisher: AST?`), and unset publishers are omitted. Duplicate series combine publisher info (`[note]` or `?`) and `0 books` inside one bracketed hint and omit the second line.
- **Normalized Search & Pagination**: Typing punctuation, dash, quote, or `е`/`ё` variants (such as `HarperCollins` or `STALKER`) preserves server match ranking, while leaving a field validates the exact stored name. Multi-page results show **Previous**, **Page X of Y**, and **Next**; single-page, empty, and blur lists hide the pager while keeping **Close**.

## Tips {#tips}

- Click any embedded author, ancestor series, or linked publisher name inside a dropdown row to inspect its catalog page in your browser without selecting the row or closing the dropdown.
- Use **Up/Down Arrow**, **Enter**, and **Escape** to navigate selectable rows cleanly while skipping person role dividers.

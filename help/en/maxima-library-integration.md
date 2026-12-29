---
title: Maxima Library Integration
summary: Configure optional live catalog autocomplete and identity lookup for Description metadata via Maxima Library.
keywords:
  - maxima library
  - catalog lookup
  - autocomplete
  - access token
  - description metadata
---

## What it is {#what-it-is}

Maxima Library integration connects `Description` view fields to the Maxima Library Lookup Service v2 for optional live catalog autocomplete and verification of authors, translators, other roles, series/sequences, and publishers.

The integration is **disabled by default**. Offline editing and saving always continue normally even if the server is unreachable or integration is off.

## How to use it {#how-to-use-it}

1. Open `Tools > Settings... > Maxima Library integration`.
2. Tick **Enable Maxima Library integration** and keep the default HTTPS **Maxima Library domain** (`https://www.maxima-library.com`) or enter your server address.
3. Click **Open Maxima Library token settings** to generate a personal read-only Lookup Access Token on the site, then paste it into **Access Token**.
4. Click **Test integration** and wait for verification to succeed, then click **Apply** or **OK** to save.
5. In `Description` view, type in author/role, series, or publisher fields to browse live suggestions, switch series filter tabs (`All`, `Authors' series`, `Makers' series`, `By publisher`), and select a matching record. Person suggestions for **Authors**, **Translators**, and **Other persons** prioritize people who have previously appeared in the edited role first, followed by dimmed secondary role sections (with **Authors** first for non-Author roles) and **No role yet** for linkless records at the bottom. When a catalog person has a short disambiguating description, it is shown dimmed in round brackets right after their name inside the dropdown only (it helps tell identical names apart and is never written into the FB2 document).

## Options {#options}

- **Enable Maxima Library integration**: Enables or disables live catalog requests; queries are sent only when you interact with supported Description fields.
- **Maxima Library domain**: Base HTTPS address of the Maxima Library server (remote domains require HTTPS).
- **Access Token**: Personal read-only Lookup Access Token, stored encrypted locally; use **Show** / **Hide** to inspect it.
- **Test integration**: Verifies connectivity, TLS certificate, protocol version, and token validity; a passing test is required before saving enabled changes.
- **Record badges**: Confirmed picks show a **Library #id** badge; when multiple catalog records share an exact name, a **Pick one** badge lets you choose optionally without blocking save.

## Tips {#tips}

- If the server is offline, rate-limited, or returns a temporary error, a status banner offers **Retry**, **Settings...**, or **Dismiss** while normal offline editing continues.
- Click **Site** beside any dropdown match to open that catalog record on Maxima Library in your web browser.
- If a saved encrypted token becomes unreadable on another machine, paste a fresh token and click **Test integration**.

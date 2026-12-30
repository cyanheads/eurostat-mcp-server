<div align="center">
  <h1>@cyanheads/eurostat-mcp-server</h1>
  <p><b>Search and query the Eurostat catalogue — EU economy, demography, trade, health, and NUTS regional data via MCP. STDIO or Streamable HTTP.</b>
  <div>8 Tools (up to 11 with the dataframe canvas) • 2 Resources • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.13.1-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/eurostat-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/eurostat-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/eurostat-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-v1.5.0-blueviolet.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/eurostat-mcp-server/releases/latest/download/eurostat-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22eurostat-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Feurostat-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://eurostat.caseyjhand.com/mcp](https://eurostat.caseyjhand.com/mcp)

</div>

---

## Overview

EU statistics from Eurostat: economy, demography, trade, health, and NUTS regional data, including detailed Comext trade and PRODCOM industrial production. Search or browse the catalogue, inspect a dataset's dimensions, then query a slice or bulk-download the whole thing.

### Tools

The three `eurostat_dataframe_*` tools need the dataframe canvas, which is on by default and off with `CANVAS_PROVIDER_TYPE=none`; `eurostat_dataframe_drop` also needs `EUROSTAT_DATAFRAME_DROP_ENABLED=true`.

| Tool | Description |
|:---|:---|
| `eurostat_search_datasets` | Search the Eurostat catalogue by keyword — returns codes, descriptions, period coverage, and theme breadcrumbs |
| `eurostat_browse_themes` | Navigate the Eurostat theme hierarchy — list root themes or drill into subthemes and datasets |
| `eurostat_get_dataset_info` | Fetch dataset description, explanatory notes and footnote files, dimensions with sample values and classification levels, time range, observation count, last-update date and the published dataset DOI |
| `eurostat_get_dimension_values` | List all valid codes for one dataset dimension, paged, with classification `level` filtering, a code/label word filter, a code-prefix filter and NUTS hierarchy filtering for `geo` |
| `eurostat_query_dataset` | Fetch a bounded preview of decoded observations with dimension filters, NUTS geo-level, and time-range controls |
| `eurostat_download_dataset` | Download a whole dataset via the SDMX bulk endpoint and stage every row on the dataframe canvas, within a 55 s time budget beside the 50 MiB byte budget; either keeps the rows read |
| `eurostat_list_releases` | List upcoming and past entries from Eurostat's release calendar — default next 90 days of data releases, with title or dataset-code search, date-range, and article filters |
| `eurostat_get_methodology` | Read Eurostat ESMS/SIMS methodology pages (definitions, series breaks, comparability, revision practices, and country quality reports) by dataset code or document code, outline-first or by section ID |
| `eurostat_dataframe_describe` | List the tables staged on a dataframe canvas, with row counts and column types |
| `eurostat_dataframe_query` | Run a read-only SQL SELECT across staged tables |
| `eurostat_dataframe_drop` | Remove one staged table from a dataframe canvas, leaving its other tables in place (opt-in) |

### Resources

| Resource | Description |
|:---|:---|
| `eurostat://dataset/{dataset_code}` | Dataset metadata by URI, including the DOI when Eurostat supplies one |
| `skill://eurostat-guide/SKILL.md` | Statistical comparison gates, identifier provenance, and SQL analysis workflows |

The same metadata is available through `eurostat_get_dataset_info` for tool-only clients.

### Agent skill

[eurostat-guide](skills/eurostat-guide/SKILL.md) covers finding datasets and codes, choosing period ranges, country and regional comparisons, methodology lookup, Comext aggregation, missing-data interpretation, and SQL joins over staged observations. It ships with plugin, npm, Docker, and MCPB installs and is served over MCP at `skill://eurostat-guide/SKILL.md`; supporting SQL examples are included under the skill's `references/` directory.

## Capability reference

### `eurostat_search_datasets` <sub>tool</sub>

- `query` (also accepted as `keyword`) matches all words across the dataset label, theme breadcrumb and code. Search ignores case, accents, typographic quotes and dashes, non-decomposing Latin letters (`ł`, `ø`, `đ`, `ð`, `ħ`, `ı`, `æ`, `þ`; `ß` stays distinct and umlauts are not transliterated), and spacing beside punctuation (`Rev.2` finds `Rev. 2`). Dataset search, dimension `filter` and release `query` trim quotes and `,;:?!` at word edges and skip standalone runs of `/` or `-` when words remain. Internal punctuation and terms such as `R&D` and `Rev. 2` keep their meaning. Dataset search preserves existing value-label and singular fallback matches before trying cleaned words. A pasted title keeps phrase priority. Catalogue matches come first, followed by matches that need a whole-word singular in a label or theme for a supported plural (`electricity prices households` also finds `nrg_pc_204`). Within each group the order is a label containing the query as a phrase beginning at the start of a word, then a label or code containing every word, then a theme breadcrumb only, each group in table-of-contents order. When no dataset holds every word, a query of up to 10 distinct words is searched again with each missing word also matching where it begins a word of the English label of one of the dataset's dimension values (`pharmacist` finds `Pharmacists`, `med_spec=PHARM`). If both typed passes find nothing, eligible plural words retry once as whole-word singulars (catalogue text first, then dimension value labels), disclosing the matched singular form(s) in `notice` and binding the cursor to that retry. `limit` is a positive integer (default 20), clamped to 100 with a notice. Page by passing `nextCursor` back as `cursor`; cursor calls ignore `limit`
- Results carry `code`, `label`, `type` (`dataset` / `table`), period coverage, `obsCount`, `lastUpdated`, and `themePath`, with `totalMatches` across every page. A row found through dimension value labels carries `matchedValues` (capped at 10 per row while retaining at least one match per missing query word; `dimension`, `code`, `label`, where `code` is the filter `eurostat_query_dataset` takes) alongside `matchedValueCount` (the uncapped total), and the response carries a `notice` (naming `eurostat_get_dimension_values` when any row was capped, and disclosing singular retries or the forms and count added to catalogue matches). Fails as `no_match` (naming the words whose removal finds matches or, when none does, the words that match no dataset, checking the first 32 distinct words; it also says when dimension value labels were not searched, because their index has not loaded or the query has more than 10 distinct words), `invalid_cursor`, or a retryable `upstream_fault` when no catalogue is loaded and Eurostat's table of contents is unreachable
- If the Comext dataflow list cannot be loaded, results carry `comextListMissing` and a `notice`; a catalogue that could not be refreshed carries `catalogueLoadedAt`

---

### `eurostat_browse_themes` <sub>tool</sub>

- Omit `theme_code` for the top-level theme folders; pass a folder code for its immediate children. Codes resolve exact-first, then case-insensitively. The Comext collections sit under `ext_go_detail` (detailed trade, in `ext_go`) and `prom` (PRODCOM, in `icts`)
- Items carry `code`, `label`, `type` (`folder` / `dataset` / `table`), and `hasChildren`; datasets and tables add their period, `obsCount` and `lastUpdated` (`dd.mm.yyyy`, as `eurostat_search_datasets` reports it) when Eurostat reports them, with a `parentPath` breadcrumb and `otherPlacements` for a folder filed in several branches; fails as `not_found` for an unknown code, `not_a_folder` for a dataset or table code, or a retryable `upstream_fault` when no catalogue is loaded and Eurostat's table of contents is unreachable
- If the Comext dataflow list cannot be loaded, `ext_go` and `icts` carry `comextListMissing` and a `notice`; a catalogue that could not be refreshed carries `catalogueLoadedAt`

---

### `eurostat_get_dataset_info` <sub>tool</sub>

- One `dataset_code`; returns every dimension with `valuesCount` and up to 10 `sampleValues` (carrying `level` for non-`geo` codes with an SDMX `LEVEL` annotation), plus `description` (direct English dataflow description, HTML normalized to plain text), `notes` (English explanatory links followed by footnote files that can explain flags and breaks by country and period), `timeRange`, `obsCount`, `lastUpdated`, the ESMS `metadataUrl` (read by section with `eurostat_get_methodology`), and the dataset `doi` when published. All five tools that take `dataset_code` also accept `code` and trim surrounding whitespace
- Fails as `not_found` for an unknown dataset, or `upstream_fault` when Eurostat refuses a structure request or returns unreadable metadata. The recovery hint identifies the failed read

---

### `eurostat_get_dimension_values` <sub>tool</sub>

- `dataset_code` plus `dimension`, resolved exact-first then case-insensitively (`TIME_PERIOD` aliases `time`); returned value codes and labels stay unchanged. For `geo`, `geo_level` picks a NUTS level (`aggregate`, `country` by default when any constrained code carries a mapped NUTS level, `nuts1`, `nuts2`, `nuts3`) or `other` for constrained `geo` codes carrying no mapped NUTS level (such as capitals, regional groupings, or unannotated codes); when no constrained `geo` code carries a mapped NUTS level, omitting `geo_level` lists all constrained codes with `geoLevel` absent, and explicit `geo_level: "other"` is also accepted. For non-`geo` dimensions carrying SDMX `LEVEL` annotations (such as ECOICOP, NACE or citizenship), each value carries `level` and `level` filters by one or more tokens case-insensitively (e.g. `["1"]`, `["AGG"]`). `filter` keeps values whose code and label contain every word given, ignoring case, accents, typographic quotes and dashes, and non-decomposing Latin letters like `ł`/`ø` (`palma frankfurt` finds `DE_EDDF_ES_LEPA`, `lodzkie` finds `Łódzkie`; `ß` stays distinct and umlauts are not transliterated); `code_prefix` keeps values whose code starts with the text, ignoring case (`geo_level` `nuts2` with `DE` lists the German NUTS 2 regions), and on the 28 collision-free main-host geographic dimensions rewrites a leading `GR`/`GB` to `EL`/`UK` in any case with a notice (dotted prefixes stay literal). All apply before paging; `filter` and `code_prefix` are counted in `matchCount`
- `limit` defaults to 25 and clamps to 1,000 with a notice. Pages contain that many values, fewer at the end, with `totalCount` for the full list; a page with more after it carries `truncated`, `nextCursor` (pass back as `cursor`), and a `notice`. Continuations retain the effective count and ignore a new `limit`; older cursors above 1,000 normalize to 1,000 with disclosure. Fails as `not_found`, `no_results`, `conflicting_params`, `no_levels` (when `level` is passed for a dimension with no `LEVEL` annotations), `invalid_cursor`, `upstream_fault` (retryable when the endpoint is down), or `canvas_not_found`
- `canvas_id` stages the dimension's whole list on that canvas as a `code` / `label` table (`canvasId` / `tableName` / `stagedRowCount`), whatever `filter`, `code_prefix` or `limit` say, narrowed only by explicit `geo_level` or `level`, to label a download's code columns through a join; it never starts a canvas of its own. A `geo` or leveled classification table adds a nullable `level` column and, without `geo_level`/`level`, holds every level, aggregates overlapping their members: filter `level` before joining or aggregating (unmapped `geo` codes stage with `level` as `NULL`). On a leveled dataset that lists no country values (`tgs00010` is NUTS 2 only), omitting `geo_level` with `canvas_id` still stages every level it lists over an empty page, and the `notice` names the levels with their rows; without staging the call fails as `no_results`. On an unleveled `geo` dataset, omitting `geo_level` (or passing explicit `geo_level: "other"` on any dataset with unmapped codes) lists those codes inline and stages them with `level` as `NULL` and no overlap notice

---

### `eurostat_query_dataset` <sub>tool</sub>

- `dataset_code` plus `filters` (`{dimension_code: [values]}`), `geo_level` (the 5 Eurostat Statistics API NUTS levels: `aggregate`, `country`, `nuts1`, `nuts2`, `nuts3`), and either `since_period` / `until_period` (`2020`, `2020-Q1`, `2020-01`, down to `YYYY-Wnn` and `YYYY-Dnnn`) or `last_n_periods`; `preview_limit` is a positive integer (default 25), clamped to 500 with a notice; `lang` is `EN`, `FR`, or `DE`
- Filter values can be arrays or lists within an array element. `["DE + FR"]` and `["DE, FR"]` both send `DE` and `FR`. Across 28 collision-free main-host geographic dimensions (`geo`, `partner`, `citizen`, `c_birth`, `c_resid`, `cities`, `rep_airp`, etc.), `GR` maps to `EL` and `GB` to `UK` in any case, with a notice. Comext (`DS-*`) and non-geographic dimensions (`product`, `rawmat`, `material`, `crudeoil`) keep literal codes. A value containing `.` stays one value that matches nothing. A valid value with no cell in the selected periods contributes no rows, and `emptyValues` names it
- `stage: true` stages the whole match on an available canvas, regardless of size; reuse `canvas_id` or omit it to create one. Without it, automatic staging starts above 5,000 observations. `truncated` still describes that threshold; `tableName` identifies a staged result. Canvas-disabled deployments disclose an explicit staging request as unavailable
- `last_n_periods` counts dataset time positions, which can include periods with no populated cells. A notice names gaps across the full match (up to the newest 24, with an omitted count) and advises a larger N (the exact one for a single frequency), or a `since_period`–`until_period` range ending at the slice's latest period with a cell, only when every such period follows that period
- Eurostat keeps only periods wholly inside `since_period`–`until_period`, per frequency. A notice names a period a bound falls inside and the bound that includes it. A one-day range goes out as `time=<date>`, because Eurostat ignores one-day bounds
- Each observation carries code/label pairs per dimension, a nullable `value`, `status` (OBS_FLAG), and `confStatus` (CONF_STATUS); `obsCount`, `missingObsCount`, `absentCellCount` (periods a matched series lacks inside each frequency's span, from its first to its latest period with a cell; they are not observations and are never staged), `timeRange`, and `lastUpdated` (ISO 8601 when reported, reading `UPDATE_DATA` ahead of top-level `updated`) cover the whole match. Observed `geo` codes carrying an earlier NUTS or statistical region version marker are grouped in `earlierRegions` (with an overlap `notice` naming up to 24 marked NUTS-shaped codes that appear beside a newer region of the same country and level in the same period, including a later marked version, noting that a marked code can overlap a newer region or hold the only figure for its territory). When any matched observation carries a `d` ("definition differs") flag, a `notice` points to `eurostat_get_methodology` with `dataset_code`. When Eurostat marks the dataset as discontinued or no longer updated and names a replacement, a `notice` identifies the replacement (checked inline on `lang: "EN"` and via a cached lightweight dataflow status read on `FR`/`DE`; an unverified status check is disclosed in `notice`). A notice names periods outside that span. `truncated` is true above 5,000 observations, `unmatchedValues` names filter values that matched nothing, and `emptyValues` names values the dataset has but this match carries no cell for (under `geo_level`, every code of that level with none)
- Fails as `not_found`, `no_results` (naming any replacement dataset, the unmatched values with their dimension's valid codes, or a value search when it holds more than 25, the periods with no value, why a range selected no period, or `geo_level` as the likely cause when Eurostat's reply says nothing more), `invalid_dimension` (naming every filter key that is not a dimension, with the dataset's dimensions in key order), `invalid_period`, `conflicting_params`, a non-retryable `extraction_too_big` for a query too large to serve, a retryable `async_response` while Eurostat prepares a large extraction (repeat the call in a few minutes), `retry_deadline_exceeded` when the Statistics API does not complete the query within the request deadline, `canvas_not_found`, or `upstream_fault` for an unmodeled HTTP refusal or an outage. The recovery hint names the failed request

---

### `eurostat_download_dataset` <sub>tool</sub>

- `dataset_code` plus the same `filters` map and `since_period` / `until_period` (no `last_n_periods`: the TSV keeps a column per period unless a range drops it); `preview_limit` is a positive integer (default 25), clamped to 500 with a notice
- The wholly-inside rule and its notice apply here too. A one-day range requests that day and the next, and the later day's column is dropped before anything is counted or staged
- Stages one row per non-blank TSV cell. A row with null `obs_value` and no flag, status or text (an unflagged `:`) is not an observation: it is a period the series lacks, a period of a frequency the series has no observation of (the padding of a mixed-frequency slice), or a period before or after the span in which any downloaded row has an observation, which a notice names
- `filters` follow the query tool's rules, except that a `time` or `time_period` key is rejected (the period is set with `since_period` / `until_period`): comma and plus lists use the same trimming and main-host geographic alias rules (`GR`/`GB` → `EL`/`UK` in any case across the 28 geographic dimensions), and a value containing `.` is rejected as `invalid_dimension` before any request, since no Eurostat code contains one. A valid value with no observation in the selected periods adds no rows, and `emptyValues` names it (omitted when `budgetExceeded` is true)
- Returns `rowCount` (echoed as `totalCount`), `missingCount`, `absentCellCount` (the unflagged rows at periods of a frequency the series carries, inside that frequency's span from its first to its latest period with an observation in any downloaded row), `earlierRegions` (on `geo` downloads, observed `geo` codes carrying an earlier NUTS or statistical region version marker, checked concurrently via the cached compressed `ESTAT:GEO` codelist within the remaining time budget and ignoring unflagged `:` rows; emits an overlap `notice` when marked regions appear beside newer regions of the same country and level in the same period, or discloses when earlier versions could not be checked), `periodRange` (bounded by rows carrying a value, flag, status, or text), `lastUpdated` (ISO 8601 when reported), and `bytesRead` for the whole download; a concurrent lightweight dataflow status check (started once TSV headers arrive) adds a replacement `notice` when Eurostat names a successor or discloses when status could not be verified, and any observation carrying a `d` ("definition differs") flag adds a `notice` pointing to `eurostat_get_methodology`. Fails as `not_found`, `invalid_dimension` (a `time` or `time_period` filter key is answered with the `since_period`/`until_period` to set instead), `invalid_period`, `filter_arity`, a retryable `async_queued` (Eurostat is still preparing the extraction: repeat the call in a few minutes, or narrow it), a non-retryable `extraction_too_big`, `no_results`, `upstream_fault` (retryable when the SDMX endpoint is down), `retry_deadline_exceeded` when the call's time budget ends before the first row arrives or a filtered download's structure read outlasts the request deadline, or `canvas_not_found`
- Two budgets bound the transfer: the `EUROSTAT_BULK_MAX_BYTES` budget (default 50 MiB decoded) and a time budget counted from the call's start (55 s by default, under the 60 s MCP SDK client timeout). Either one, reached after rows have streamed, retains the complete rows read as a prefix and returns `budgetExceeded: true`; the `notice` names which budget stopped it. A byte budget too small for a complete header and usable row fails as `byte_budget_exceeded`, with the configured limit and narrowing guidance. `bytesRead` counts accepted decoded bytes, never more than the byte budget; incomplete trailing rows are discarded.

---

### `eurostat_list_releases` <sub>tool</sub>

- `from_date` and `to_date` (`YYYY-MM-DD`, inclusive) default to today in `Europe/Luxembourg` and 90 days after `from_date` (Eurostat's calendar covers roughly two years back and one year ahead); `query` (up to 200 characters; blank counts as unset) matches every word against the release title (ignoring case, accents, typographic quotes and dashes, non-decomposing Latin letters like `ł`/`ø`, and spacing beside punctuation) or, for tokens holding a digit or `_`, prefix-matches `datasetCodes` case-insensitively; `include_articles` defaults to `false` (returning only entries tagged `"Data release"`) and when `true` also includes news articles, Statistics Explained, publications, and events; `limit` is a positive integer (default 20), clamped to 100 with a notice; page by passing `nextCursor` back as `cursor` (bound to `from_date`, `to_date`, `include_articles`, and `query`; cursor calls ignore `limit`)
- Each release carries `date` (`YYYY-MM-DD`, `Europe/Luxembourg`), `title`, optional `referencePeriod`, optional `theme`, `types` (in Eurostat display order), `euroIndicator` (PEEI flag), and optional `datasetCodes` (cleaned and deduplicated; often omitted on calendar entries, and some HICP entries name discontinued codes — check `eurostat_get_dataset_info` for replacements), ordered deterministically by date, title, and reference period; enrichment carries `fromDate`, `toDate`, `totalMatches`, `truncated`, optional `nextCursor`, optional `query`, and `notice` (limit clamps, empty-window guidance including a reminder that most calendar entries name no dataset code when a code-like query finds nothing, or hidden non-data-release matches when `include_articles` is `false`). Normalized windows are cached in memory for 1 hour (8 MiB budget)
- Fails as `invalid_date_range` (`from_date` after `to_date`, including when an omitted `from_date` defaults after a past `to_date`), `invalid_cursor`, `upstream_fault` (retryable on transient failures and HTTP 429 rate limits, carrying `Retry-After` wait guidance when Eurostat supplies it), or a retryable `retry_deadline_exceeded` when Eurostat's release calendar does not respond within the request deadline

---

### `eurostat_get_methodology` <sub>tool</sub>

- Pass exactly one of `dataset_code` (also accepted as `code`, resolved via the dataset's cached or lightweight `ESMS_HTML` link) or `document` (a bare Eurostat document code like `employ_esms` or a Eurostat `metadataUrl`). Omit `sections` for outline mode, or pass `sections` (array of section IDs from an outline, e.g. `["compar_geo", "rev_practice"]`) to fetch rendered Markdown content; parent IDs expand to their non-empty subsections in document order
- Outline mode returns `document`, `title`, optional `datasetCode`, `compilingAgency` (distinguishing national quality reports from European files), `url`, `lastUpdated`, non-empty `outline` (`id`, `number`, `title`, subtree character `length`), `relatedDocuments` (related European files, EU parent, and country quality reports), and `annexes`. Section mode returns the requested `sections` (`id`, `number`, `title`, `content`), with a `notice` naming any unknown IDs alongside valid IDs when only part of `sections` matched. Older table-based country reports use the same section IDs and traversal. Numeric superscripts immediately after digits retain a caret (`10^9`, `32^7`). Parsed pages are cached in memory for 1 hour (16 MiB budget)
- Fails as `conflicting_params`, `invalid_document`, `not_found`, `no_metadata` (points to `eurostat_get_dataset_info` for dataset description and explanatory notes), `section_not_found`, `upstream_fault` (retryable on outages and HTTP 429/503 with `Retry-After` guidance; non-retryable on non-methodology HTML), or a retryable `retry_deadline_exceeded`

---

### `eurostat_dataframe_describe` <sub>tool</sub>

- `canvas_id` from a staging response; lists each table's `name`, `rowCount`, typed columns, and `expiresAt` (sliding `CANVAS_TTL_MS`, default 24h); fails as `canvas_not_found` or `canvas_disabled`
- Columns depend on the staging tool: `eurostat_query_dataset` writes a code and a `_label` column per dimension, `eurostat_download_dataset` codes only plus `time` (both share the `obs_*` and `conf_status*` measures), and `eurostat_get_dimension_values` writes `code` and `label` (plus `level` for `geo` and leveled classifications)

---

### `eurostat_dataframe_query` <sub>tool</sub>

- One read-only `SELECT` per call; chained statements, other verbs, and functions that read files or external data are rejected
- Returns `columns`, `rows`, `rowCount`, and required boolean `truncated`. Every row supplied by the canvas is returned intact, up to `CANVAS_DEFAULT_ROW_LIMIT` (default 10,000). Cells render as lossless JSON, including nesting and quoted strings; 64-bit integers arrive as strings. Fails as `missing_table`, `canvas_not_found`, or `canvas_disabled`
- A cut sets `truncated: true` and adds a notice. Page an unchanged deterministic SELECT with a total `ORDER BY` (tie-breakers required), `LIMIT` and `OFFSET`; advance by actual `rowCount`. Restart an initially unordered result sorted at offset zero. Volatile SQL and changing or expired tables cannot provide stable paging

---

### `eurostat_dataframe_drop` <sub>tool</sub>

- `canvas_id` plus `table_name`, exactly as `eurostat_dataframe_describe` lists it; removes that one table and leaves the canvas and its other tables in place. Listed only when `EUROSTAT_DATAFRAME_DROP_ENABLED=true` is set beside the canvas
- Returns `canvasId`, `tableName`, `dropped`, and `expiresAt`; `dropped` is `false`, with a `notice`, when nothing by that name was staged, so repeating a drop is safe. Fails as `canvas_not_found`, `identifier_reserved`, or `canvas_disabled`

---

### `eurostat://dataset/{dataset_code}` <sub>resource</sub>

- Same payload as `eurostat_get_dataset_info`, returned as `application/json`; a failed read carries the same `reason` and a recovery hint, and `retryable` on an outage
- `dataset_code` comes from `eurostat_search_datasets` or `eurostat_browse_themes`

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

Eurostat-specific:

- The Statistics API (JSON-stat 2.0) for slices, the SDMX 2.1 TSV bulk endpoint, a more compact format, for whole datasets, the catalogue TOC cached in memory for 12 hours, the release calendar endpoint cached per date window for 1 hour, and ESMS/SIMS methodology HTML pages cached in memory for 1 hour
- The Comext host's `DS-*` collections (detailed trade by CN8, HS, SITC, BEC and CPA, and PRODCOM) through the same tools. Filter every request, `freq` included, since trade flows mix annual and monthly series; aggregates such as `TOTAL`, `EU27_2020`, and `EXT_EU27_2020` double-count when summed with their members. PRODCOM text values arrive in `valueText` / `obs_value_text`
- NUTS geo-level filtering (`aggregate` / `country` / `nuts1` / `nuts2` / `nuts3`, plus `other` on `eurostat_get_dimension_values` for non-NUTS codes), earlier-NUTS version detection (`earlierRegions`), and OBS_FLAG (with `d`-flag pointers to `eurostat_get_methodology`) and CONF_STATUS decoded into separate fields
- Too-large-to-serve responses come back as non-retryable `extraction_too_big` errors that name the dimensions left to filter. An extraction Eurostat is still preparing comes back as a retryable `async_response` (query) or `async_queued` (download), whose hint offers the repeat in a few minutes alongside the same narrowing advice. On either query refusal, a confirmed unknown dimension or wholly unmatched value list takes precedence. If the check is inconclusive, the original refusal stands. For HTTP 414, split the longest filter list across calls. Use `geo_level` in a query instead of `filters.geo` only when you want the entire level
- A query with `stage: true`, a match above 5,000 observations, or any bulk download is staged as a SQL table (`canvasId` / `tableName` / `stagedRowCount`) on the DuckDB dataframe canvas, which is on by default. The `.mcpb` bundle strips the native DuckDB binding and runs with `CANVAS_PROVIDER_TYPE=none`, so SQL analytics need the npm, Docker, or from-source install

Agent-friendly output:

- Typed error contracts: every declared failure carries a `reason` and a `recovery.hint` naming the next tool to call
- Next-step hints: `eurostat_search_datasets` and `eurostat_browse_themes` return a `nextStep` pointing at the follow-up call
- Unknown stays unknown: counts and period bounds Eurostat doesn't report (`obsCount`, `timeRange.start` / `end`, `lastUpdated`) are omitted rather than zeroed
- Effective-query echo: `appliedFilters` on `eurostat_query_dataset` and `appliedQuery` (with the SDMX `url`) on `eurostat_download_dataset`, plus a `notice` when the preview omits rows

## Getting started

Connect to the hosted instance:

```sh
claude mcp add --transport http eurostat-mcp-server https://eurostat.caseyjhand.com/mcp
```

Or run it locally:

```sh
claude mcp add eurostat-mcp-server -- npx -y @cyanheads/eurostat-mcp-server
```

For other clients, add this to the MCP config file:

```json
{
  "mcpServers": {
    "eurostat-mcp-server": {
      "command": "npx",
      "args": ["-y", "@cyanheads/eurostat-mcp-server"]
    }
  }
}
```

No API key is required. For Docker or a source build, see [Running the server](#running-the-server).

## Configuration

| Variable | Description | Default |
|:---|:---|:---|
| `EUROSTAT_BASE_URL` | Eurostat API base URL; its origin also serves the release calendar and ESMS/SIMS methodology pages. | `https://ec.europa.eu/eurostat/api/dissemination` |
| `EUROSTAT_COMEXT_BASE_URL` | Comext dissemination host, which serves every `DS-*` dataset code (detailed trade and PRODCOM). | `https://ec.europa.eu/eurostat/api/comext/dissemination` |
| `EUROSTAT_REQUEST_TIMEOUT_MS` | Total allowance for one request, including retries, backoff and body reads, in ms. | `30000` |
| `EUROSTAT_METADATA_TIMEOUT_MS` | Total allowance for one dataset's SDMX dataflow structure, including retries, backoff and body reads, in ms. | `120000` (2 min) |
| `EUROSTAT_TOC_CACHE_TTL_MS` | Catalogue TOC cache lifetime, in ms. | `43200000` (12 h) |
| `EUROSTAT_BULK_TIMEOUT_MS` | Time budget for one `eurostat_download_dataset` call, counted from its start (structure read, attempts, backoff, body and staging), in ms. Ending the transfer after rows have streamed keeps them as a prefix with `budgetExceeded`; before the first row the call fails as `retry_deadline_exceeded`. Under the 60 s MCP SDK client timeout. | `55000` |
| `EUROSTAT_BULK_MAX_BYTES` | Byte budget for one bulk download. | `52428800` (50 MiB) |
| `CANVAS_PROVIDER_TYPE` | Dataframe canvas backend; `none` disables the canvas and its tools. The `.mcpb` bundle sets `none`. | `duckdb` |
| `CANVAS_TTL_MS` | Sliding lifetime of a staged canvas, in ms. | `86400000` (24 h) |
| `CANVAS_DEFAULT_ROW_LIMIT` | Max complete rows one `eurostat_dataframe_query` returns before reporting `truncated`. | `10000` |
| `EUROSTAT_CLAMP_LIMITS` | Clamp positive integer read limits to preview 500, search and releases 100, and dimension values 1,000 with a notice. `false` restores schemas rejecting over-cap inputs; zero, negatives, fractions and nonnumeric inputs are always rejected. Each clamp logs once and increments `eurostat.limit_clamps`, labelled by tool. | `true` |
| `EUROSTAT_DATAFRAME_DROP_ENABLED` | `true` lists `eurostat_dataframe_drop`; no effect with `CANVAS_PROVIDER_TYPE=none`. | `false` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | HTTP server port. | `3010` |
| `MCP_SESSION_MODE` | HTTP session mode: `stateless`, `stateful`, or `auto`. The server declares `stateless`; a set value overrides it. | `stateless` |
| `MCP_AUTH_MODE` | Authentication: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (`debug`, `info`, `warning`, `error`, etc.). | `info` |
| `LOGS_DIR` | Directory for log files (Node.js only). | `<project-root>/logs` |
| `LOG_TOOL_FAILURE_PAYLOADS` | Log each failed tool call's arguments and result, redacted by key name and capped at `LOG_TOOL_FAILURE_PAYLOAD_MAX_BYTES` (default `16384`). A secret inside a free-form value is not redacted. | `false` |
| `STORAGE_PROVIDER_TYPE` | Storage backend: `in-memory`, `filesystem`, `supabase`, `cloudflare-kv/r2/d1`. | `in-memory` |
| `OTEL_ENABLED` | Enable [OpenTelemetry](https://github.com/cyanheads/mcp-ts-core/tree/main/docs/telemetry). | `false` |
| `MCP_USAGE_REPORTING` | Opt in to daily tool-call counts, failure types, and latency summaries. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports are off by default. Set `MCP_USAGE_REPORTING=true` to opt in. A `DO_NOT_TRACK` value other than `0`, `false`, `no`, or `off` keeps reports off.

The server sends reports to `https://telemetry.cyanheads.com/v1/reports` daily and at shutdown. They include tool-call counts, failure types, latency, server and runtime versions, OS, and CPU architecture. A keyed hash of a random ID identifies the installation. Reports never include argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

Requires [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).

```sh
git clone https://github.com/cyanheads/eurostat-mcp-server.git
cd eurostat-mcp-server && bun install
cp .env.example .env # optional; every setting has a default
```

- **Build and run the production version**:

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:http
  # or
  bun run start:stdio
  ```

- **Run checks and tests**:
  ```sh
  bun run devcheck  # Lints, formats, type-checks, and more
  bun run test      # Runs the test suite
  bun run lint:mcp  # Validates MCP definitions against spec
  ```

### Docker

```sh
docker run --rm -p 3010:3010 ghcr.io/cyanheads/eurostat-mcp-server:latest
```

The image defaults to HTTP transport, stateless session mode, and logs to `/var/log/eurostat-mcp-server`. For stdio, use `docker run -i --rm -e MCP_TRANSPORT_TYPE=stdio ghcr.io/cyanheads/eurostat-mcp-server:latest`. Build locally with `docker build -t eurostat-mcp-server .`; OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:---|:---|
| `src/index.ts` | `createApp()` entry point — registers tools and the resource, inits services, gates the dataframe tools on the canvas and the drop tool on its own flag. |
| `src/mcp-server/tools` | Tool definitions (`*.tool.ts`). Eight discovery, calendar, methodology and data tools, plus three canvas-gated dataframe tools, one of them opt-in. |
| `src/mcp-server/resources` | Resource definitions. Dataset metadata resource. |
| `src/services/eurostat-catalogue` | Catalogue service — fetches and parses the Eurostat TOC, merges the Comext dataflow list into it, and builds the dimension value index search falls back to (metabase codes, codelist labels), with a TTL-bounded in-memory cache. |
| `src/services/eurostat-data` | Statistics API service — SDMX metadata parsing with a per-dataset cache, JSON-stat 2.0 decoding, earlier-NUTS version detection and `ESTAT:GEO` codelist cache, async-response detection, canvas row source. |
| `src/services/eurostat-bulk` | SDMX 2.1 TSV bulk service — streaming download, byte and time budgets, SOAP fault mapping, canvas row source. |
| `src/services/eurostat-calendar` | Release calendar service — fetches, strictly window-filters, normalizes, caches (1 h), and paginates entries from Eurostat's release calendar JSON endpoint. |
| `src/services/eurostat-methodology` | Methodology service — resolves datasets to Eurostat ESMS/SIMS/ESMS-IP2/ESQRS HTML pages, parses sections, related documents and annexes in linear time, and caches parsed pages (1 h / 16 MiB). |
| `src/services/eurostat-codelists.ts` | OBS_FLAG and CONF_STATUS codelists, the measure column names both stagers write, and the text-value decoder. |
| `src/services/eurostat-hosts.ts` | Which host serves a dataset code: `DS-*` to the Comext host, everything else to the main one. |
| `src/services/canvas-accessor.ts` | Accessor for the optional DataCanvas and the acquire helper canvas-touching tools share. |
| `src/services/shared-load.ts` | Lets concurrent callers await one shared download, so one caller's cancellation releases only that caller. |
| `src/config` | Server-specific environment variable parsing and validation with Zod. |
| `skills/` | Published eurostat-guide and SQL reference, served over MCP and included in installation packages. |
| `tests/` | Unit and integration tests, mirroring the `src/` structure. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for logging, `ctx.state` for storage
- Register new tools and resources in the `createApp()` arrays in `src/index.ts`
- Wrap external API calls: validate raw → normalize to domain type → return output schema; never fabricate missing fields

## Contributing

Issues are welcome. Run checks and tests before submitting:

```sh
bun run devcheck
bun run test
```

## License

This project is licensed under the Apache 2.0 License. See the [LICENSE](./LICENSE) file for details.

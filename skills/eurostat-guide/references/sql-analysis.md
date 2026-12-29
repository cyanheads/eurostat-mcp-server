# SQL analysis patterns

Use a single read-only SELECT through eurostat_dataframe_query. Replace the illustrative names below with table and column names returned by eurostat_dataframe_describe. String values use single quotes; identifiers needing quotation use double quotes. These examples assume the described observation table has geo, time and obs_value columns.

Before a join expected to have one observation per geography and period, inspect duplicate keys:

```sql
SELECT geo, time, COUNT(*) AS observations
FROM observations_table
GROUP BY geo, time
HAVING COUNT(*) > 1
ORDER BY geo, time
```

If this returns rows, inspect the remaining dimensions. Restrict them or include them in the intended key before joining. Do not use DISTINCT to hide multiplied observations.

Attach a staged geographic value list without losing observations whose labels are absent. On a leveled dataset, a geo list staged without geo_level holds every level, so keep the level of the observations (here country) in the join, or aggregates and regions join beside the countries:

```sql
SELECT d.geo, g.label AS geo_label, d.time, d.obs_value
FROM observations_table AS d
LEFT JOIN geographic_labels AS g ON d.geo = g.code AND g.level = 'country'
ORDER BY d.geo, d.time
```

On a mixed geo dataset staged without geo_level, unmapped non-NUTS codes (those listed by geo_level "other") carry `level` as `NULL`, so select them with `AND g.level IS NULL` (not `g.level = 'other'`). On an unleveled geo dataset (where no code carries a mapped NUTS level) or a table staged with explicit geo_level "other", every row of the staged table has `level` as `NULL` — omit the `g.level` predicate there or every label will be dropped. The ordering is total only when the selected slice has one row per geo/time pair. Otherwise add the other identifying dimensions as tie-breakers. A value-list table has code and label, and a geo or leveled classification list also level; an observation table produced by the bulk path has no dimension-label companions. Describe both tables instead of assuming their shapes match.

Inspect missingness alongside an aggregate:

```sql
SELECT geo, COUNT(*) AS rows_staged, COUNT(obs_value) AS numeric_cells,
       AVG(obs_value) AS mean_value
FROM observations_table
GROUP BY geo
ORDER BY geo
```

AVG ignores null numeric values. Use it only when that average answers the statistical question; do not replace missing observations with zero.

A table staged by eurostat_query_dataset has a row only for each published cell, so a period a series lacks is not a row; the query's absentCellCount counts those inside each frequency's span. A table staged by eurostat_download_dataset also holds those periods as rows with null obs_value, obs_flag, conf_status and (on DS-* tables) obs_value_text, including periods outside the span, which its absentCellCount leaves out. To count the null cells that are observations, exclude them:

```sql
SELECT geo,
       COUNT(*) AS rows_staged,
       COUNT(*) FILTER (WHERE obs_value IS NOT NULL OR obs_flag IS NOT NULL
                          OR conf_status IS NOT NULL) AS observations,
       COUNT(*) FILTER (WHERE obs_value IS NULL AND obs_flag IS NULL
                          AND conf_status IS NULL) AS unflagged_null_rows
FROM observations_table
GROUP BY geo
ORDER BY geo
```

On a DS-* table add OR obs_value_text IS NOT NULL to the observation test and AND obs_value_text IS NULL to the unflagged test; otherwise a text value such as KG counts as an unflagged row. In a mixed-frequency slice, compare each row's frequency dimension (freq on Comext) with the shape of its time code: an unflagged null row at a monthly period of an annual series is padding, not a gap, and one before the first or after the latest period any row of its frequency has an observation in is padding too. For DS-* tables, inspect obs_value_text before interpreting every null numeric cell as missing data. When a query or download reports earlierRegions (especially with an overlap notice), inspect geo codes by period before summing or ranking at one level so an earlier NUTS code is not double-counted beside a current region for the same territory, without dropping marked codes blindly if they hold the only figure for that period. Inspect obs_flag and conf_status alongside the values before drawing conclusions, and call eurostat_get_methodology when obs_flag contains 'd'.

When a SQL result is truncated, retrieve deterministic pages of an unchanged query with a total ORDER BY and LIMIT/OFFSET. Advance OFFSET by the returned rowCount. Restart at offset zero if the first query was unordered. Expired or changing tables and volatile expressions cannot provide stable paging. Integer counts may arrive as strings to preserve precision; do not coerce them to an unsafe JavaScript number.

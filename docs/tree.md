# eurostat-mcp-server - Directory Structure

Generated on: 2026-12-30 03:23:59

```text
eurostat-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── docs/
│   ├── design.md
│   └── idea.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   └── tree.ts
├── skills/
│   └── eurostat-guide/
│       ├── references/
│       │   └── sql-analysis.md
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── prompts/
│   │   │   └── definitions/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       └── eurostat-dataset.resource.ts
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── eurostat-browse-themes.tool.ts
│   │       │   ├── eurostat-dataframe-describe.tool.ts
│   │       │   ├── eurostat-dataframe-drop.tool.ts
│   │       │   ├── eurostat-dataframe-query.tool.ts
│   │       │   ├── eurostat-download-dataset.tool.ts
│   │       │   ├── eurostat-get-dataset-info.tool.ts
│   │       │   ├── eurostat-get-dimension-values.tool.ts
│   │       │   ├── eurostat-get-methodology.tool.ts
│   │       │   ├── eurostat-list-releases.tool.ts
│   │       │   ├── eurostat-query-dataset.tool.ts
│   │       │   └── eurostat-search-datasets.tool.ts
│   │       ├── clamp-read-limit.ts
│   │       ├── hoist-dimensions.ts
│   │       ├── narrowing-advice.ts
│   │       ├── notice-text.ts
│   │       └── value-list-paging.ts
│   ├── services/
│   │   ├── eurostat-bulk/
│   │   │   ├── eurostat-bulk-service.ts
│   │   │   └── types.ts
│   │   ├── eurostat-calendar/
│   │   │   ├── eurostat-calendar-service.ts
│   │   │   └── types.ts
│   │   ├── eurostat-catalogue/
│   │   │   ├── dimension-value-index.ts
│   │   │   ├── eurostat-catalogue-service.ts
│   │   │   ├── search-text.ts
│   │   │   └── types.ts
│   │   ├── eurostat-data/
│   │   │   ├── earlier-regions.ts
│   │   │   ├── eurostat-data-service.ts
│   │   │   ├── sdmx-metadata.ts
│   │   │   └── types.ts
│   │   ├── eurostat-methodology/
│   │   │   ├── esms-parser.ts
│   │   │   ├── eurostat-methodology-service.ts
│   │   │   └── types.ts
│   │   ├── canvas-accessor.ts
│   │   ├── eurostat-codelists.ts
│   │   ├── eurostat-filters.ts
│   │   ├── eurostat-hosts.ts
│   │   ├── eurostat-outage.ts
│   │   ├── eurostat-periods.ts
│   │   ├── fold-for-match.ts
│   │   ├── shared-load.ts
│   │   └── xml-entities.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── fixtures/
│   │   ├── comext/
│   │   │   ├── comext-dataflows.xml
│   │   │   ├── ds-045409-a-de-us-2204-21-since-2024.json
│   │   │   ├── ds-045409-a-de-us-2204-and-2204-21-since-2024.json
│   │   │   ├── ds-045409-a-de-us-220421-since-2024.tsv
│   │   │   ├── ds-045409-constraint.xml
│   │   │   ├── ds-045409-dataflow.xml
│   │   │   ├── ds-045409-datastructure.xml
│   │   │   ├── ds-045409-de-fr-2023-06-to-2023-12.json
│   │   │   ├── ds-045409-de-fr-2023-06-to-2023-12.tsv
│   │   │   ├── ds-045409-de-fr-2023-06-to-2024.json
│   │   │   ├── ds-045409-de-fr-2023-06-to-2024.tsv
│   │   │   ├── ds-045409-de-fr-no-period.json
│   │   │   ├── ds-045409-de-fr-us-2204-since-2025-01.json
│   │   │   ├── ds-045409-de-fr-us-2204-since-2025-01.tsv
│   │   │   ├── ds-045409-de-us-m-2026-06-07.tsv
│   │   │   ├── ds-045409-eu27-us-total-2024-01-02.json
│   │   │   ├── ds-045409-extraction-too-big.json
│   │   │   ├── ds-045409-fault-413.xml
│   │   │   ├── ds-045409-m-de-fr-it-es-us-2204-since-2026-01.json
│   │   │   ├── ds-045409-m-de-fr-it-es-us-2204-since-2026-01.tsv
│   │   │   ├── ds-045409-m-de-us-2204-last6.json
│   │   │   ├── ds-059358-de-2022.json
│   │   │   ├── ds-059358-de-2022.tsv
│   │   │   ├── ds-999999-data.xml
│   │   │   ├── ds-999999-dataflow.xml
│   │   │   └── ds-999999-statistics.json
│   │   ├── dimension-value-index/
│   │   │   ├── codelists-excerpt.xml
│   │   │   └── metabase-excerpt.tsv
│   │   ├── dimension-values/
│   │   │   ├── apri-lrnt-constraint.xml
│   │   │   ├── apri-lrnt-dataflow.xml
│   │   │   ├── avia-par-de-airp-pr.json
│   │   │   ├── bop-euins6-a-constraint.xml
│   │   │   ├── bop-euins6-a-dataflow.xml
│   │   │   ├── classification-levels.ts
│   │   │   ├── demo-r-pjangrp3-geo-nuts3.json
│   │   │   ├── ds-045409-product-2204-excerpt.json
│   │   │   ├── ds-045409-product-excerpt.json
│   │   │   ├── env-air-no2-constraint.xml
│   │   │   ├── env-air-no2-dataflow.xml
│   │   │   ├── geo-codes-unmapped-level.xml
│   │   │   ├── geo-unmapped-levels.ts
│   │   │   ├── hlth-cd-apr-constraint.xml
│   │   │   ├── hlth-cd-apr-dataflow.xml
│   │   │   ├── nama-10-gdp-constraint.xml
│   │   │   ├── nama-10-gdp-dataflow.xml
│   │   │   ├── nama-10-gdp-na-item.json
│   │   │   ├── nama-10r-2gdp-constraint.xml
│   │   │   ├── nama-10r-2gdp-dataflow.xml
│   │   │   ├── prc-colc-rents-constraint.xml
│   │   │   ├── prc-colc-rents-dataflow.xml
│   │   │   ├── prc-hicp-ctr-constraint.xml
│   │   │   ├── prc-hicp-ctr-dataflow.xml
│   │   │   ├── prc-hicp-manr-coicop.json
│   │   │   ├── rail-go-natlreg-constraint.xml
│   │   │   ├── rail-go-natlreg-dataflow.xml
│   │   │   ├── sbs-ovw-act-nace-r2.json
│   │   │   ├── tgs00010-constraint.xml
│   │   │   └── tgs00010-dataflow.xml
│   │   ├── methodology/
│   │   │   ├── df-lfst-r-lfu3rt-none.xml
│   │   │   ├── df-nrg-d-cv-none.xml
│   │   │   ├── df-une-rt-m-none.xml
│   │   │   ├── ef_sims.htm.txt
│   │   │   ├── employ_esms.htm.txt
│   │   │   ├── employ_esqrs_uk.htm.txt
│   │   │   ├── employ_simslfs2_es.htm.txt
│   │   │   ├── lfst-r-lfu3rt-es-sample.json
│   │   │   ├── nrg_bal_esms.htm.txt
│   │   │   ├── reg_lmk_esms.htm.txt
│   │   │   ├── sdg_01_41_esmsip2.htm.txt
│   │   │   ├── tour_occ_esmssp_be.htm.txt
│   │   │   └── une_rt_m_esms.htm.txt
│   │   ├── calendar-2027-01.json
│   │   ├── calendar-edge-cases.json
│   │   ├── cei-gsr020-rawmat-gr.json
│   │   ├── codelist-geo-earlier-sample.xml
│   │   ├── demo-r-d2jan-country-2013-2023.json
│   │   ├── demo-r-d2jan-nuts2-2013-2023.json
│   │   ├── demo-r-d2jan-t-total-2013-2023.tsv
│   │   ├── demo-r-mwk-ts-de-2022-to-2023.json
│   │   ├── demo-r-mwk-ts-de-2022-to-2023.tsv
│   │   ├── ds-045409-queue-ticket.xml
│   │   ├── earn-ses-annual-de-2020.json
│   │   ├── ert-bil-eur-d-usd-2022-06-15.json
│   │   ├── ert-bil-eur-d-usd-no-period.json
│   │   ├── eurostat-sdmx-descriptions.ts
│   │   ├── eurostat-sdmx-metadata.ts
│   │   ├── hicp-ds-045409-en.json
│   │   ├── hicp-fp-en.json
│   │   ├── hicp-fpd-en.json
│   │   ├── hicp-inw-en.json
│   │   ├── hicp-manr-2025-10.tsv
│   │   ├── hicp-manr-2026-en.json
│   │   ├── hicp-manr-2026-fr.json
│   │   ├── hicp-manr-bare-noresults.json
│   │   ├── hicp-manr-de.json
│   │   ├── hicp-manr-en.json
│   │   ├── hicp-manr-fr.json
│   │   ├── hicp-minr-en.json
│   │   ├── hlth-cd-apr-f-dot-i-prvt.json
│   │   ├── hlth-cd-apr-fi-prev.json
│   │   ├── hlth-cd-apr-xx-prvt.json
│   │   ├── ilc-li02-datastructure.xml
│   │   ├── ilc-li02-fr-indic-il-incgrp-150.json
│   │   ├── lfsa-egan-mt-lu-cy-ee-2010-to-2022.json
│   │   ├── lfst-r-lfu3rt-nuts2-2018-2019.json
│   │   ├── nama-10-gdp-country-level-2022-06-to-2023-06.json
│   │   ├── nama-10-gdp-datastructure.xml
│   │   ├── nama-10-gdp-de-1975-to-1995.json
│   │   ├── nama-10-gdp-de-2022-06-to-2024.json
│   │   ├── nama-10-gdp-de-2022.json
│   │   ├── nama-10-gdp-de-2024-to-2031-06.json
│   │   ├── nama-10-gdp-de-fr-1975-to-1995.json
│   │   ├── nama-10-gdp-de-fr-1975-to-1995.tsv
│   │   ├── nama-10-gdp-de-fr-since-2024.json
│   │   ├── nama-10-gdp-de-no-period.json
│   │   ├── nama-10-gdp-de-since-2030.json
│   │   ├── nama-10-gdp-de-until-1980.json
│   │   ├── nama-10-pc-me-rs-last30.json
│   │   ├── nama-10r-2gdp-de11-no02-ch01-last1.json
│   │   ├── nama-10r-2gdp-de11-no02-ch01-last4.json
│   │   ├── nama-10r-2gdp-de11-no02-ch01-since-2020.json
│   │   ├── nama-10r-2gdp-de11-no02-ch01-since-2020.tsv
│   │   ├── nama-10r-2gdp-de11-no02-ch01-since-2024.tsv
│   │   ├── nama-10r-2gdp-de11-no02-since-2020.json
│   │   ├── nama-10r-2gdp-de11-xx99-ch01-last1.json
│   │   ├── nama-10r-2gdp-no02-ch01-since-2020.json
│   │   ├── nama-10r-2gdp-no02-last30.json
│   │   ├── nama-10r-2gdp-no02-since-2020.json
│   │   ├── nama-10r-2gdp-no02-since-2020.tsv
│   │   ├── nama-10r-2gdp-nuts2-last1.json
│   │   ├── no-results-reply.json
│   │   ├── nrg-pc-204-de-2022-01-to-2023.json
│   │   ├── nrg-pc-204-de-2022-06-to-2023.json
│   │   ├── status-ds-045409.xml
│   │   ├── status-prc-hicp-fp.xml
│   │   ├── status-prc-hicp-fpd.xml
│   │   ├── status-prc-hicp-inw.xml
│   │   ├── status-prc-hicp-manr.xml
│   │   ├── status-prc-hicp-minr.xml
│   │   ├── sts-inpr-m-ie-confidential.json
│   │   ├── sts-inpr-m-ie-empty.json
│   │   ├── toc-2026-10-14-excerpt.tsv
│   │   ├── tour-cap-nuts2-lt-2015-2016.json
│   │   ├── tps00001-datastructure.xml
│   │   ├── tps00001-el-de.tsv
│   │   ├── une-rt-m-geo-de-lower-last1.json
│   │   ├── une-rt-m-geo-de-lower-last3.json
│   │   ├── une-rt-m-geo-de-xx-age-zzz-since-2026-01.json
│   │   ├── une-rt-m-geo-de-xx-last1.json
│   │   ├── une-rt-m-geo-de-xx-since-2024-01.json
│   │   ├── une-rt-m-geo-xx-age-zzz-last1.json
│   │   ├── une-rt-m-geo-xx-last1.json
│   │   ├── une-rt-m-unit-fake-last1.json
│   │   ├── urb-cpop1-datastructure.xml
│   │   ├── urb-cpop1-de1001v-country-last1.json
│   │   └── urb-cpop1-de1001v-last1-excerpt.json
│   ├── helpers/
│   │   ├── comext-fixtures.ts
│   │   └── real-canvas.ts
│   ├── integration/
│   │   ├── session-mode.int.test.ts
│   │   └── tool-registration.int.test.ts
│   ├── prompts/
│   ├── resources/
│   │   └── eurostat-dataset.resource.test.ts
│   ├── services/
│   │   ├── eurostat-methodology/
│   │   │   ├── esms-parser.test.ts
│   │   │   └── eurostat-methodology-service.test.ts
│   │   ├── canvas-accessor.test.ts
│   │   ├── dimension-value-index.test.ts
│   │   ├── earlier-regions.test.ts
│   │   ├── eurostat-bulk-service.test.ts
│   │   ├── eurostat-calendar-service.test.ts
│   │   ├── eurostat-catalogue-service.test.ts
│   │   ├── eurostat-comext-bulk.test.ts
│   │   ├── eurostat-comext-catalogue.test.ts
│   │   ├── eurostat-comext-data.test.ts
│   │   ├── eurostat-data-service.test.ts
│   │   ├── eurostat-filters.test.ts
│   │   ├── eurostat-hosts.test.ts
│   │   ├── eurostat-outage.test.ts
│   │   ├── eurostat-periods.test.ts
│   │   ├── eurostat-sdmx-metadata.test.ts
│   │   └── fold-for-match.test.ts
│   └── tools/
│       ├── eurostat-browse-themes.tool.test.ts
│       ├── eurostat-comext-tools.test.ts
│       ├── eurostat-dataframe-describe.tool.test.ts
│       ├── eurostat-dataframe-drop.tool.test.ts
│       ├── eurostat-dataframe-query.tool.test.ts
│       ├── eurostat-download-dataset.tool.test.ts
│       ├── eurostat-get-dataset-info.tool.test.ts
│       ├── eurostat-get-dimension-values.tool.test.ts
│       ├── eurostat-get-methodology.tool.test.ts
│       ├── eurostat-input-normalization.test.ts
│       ├── eurostat-list-releases.tool.test.ts
│       ├── eurostat-query-dataset.tool.test.ts
│       ├── eurostat-search-datasets.tool.test.ts
│       ├── narrowing-advice.test.ts
│       ├── read-limit-policy.test.ts
│       └── security-and-edge-cases.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._

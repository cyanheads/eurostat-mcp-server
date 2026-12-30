/**
 * @fileoverview Tool for listing scheduled and past releases from Eurostat's release calendar.
 * @module mcp-server/tools/definitions/eurostat-list-releases.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { clampReadLimit } from '@/mcp-server/tools/clamp-read-limit.js';
import {
  getEurostatCalendarService,
  hasDatasetCodeToken,
} from '@/services/eurostat-calendar/eurostat-calendar-service.js';

/** Selects the advertised limit policy before registration. */
export const createEurostatListReleases = (clampLimits: boolean) =>
  tool('eurostat_list_releases', {
    title: 'List Eurostat Releases',
    description:
      "List upcoming and past entries from Eurostat's release calendar (typically ~2 years back and ~1 year ahead, dated in Europe/Luxembourg). Defaults to data releases over the next 90 days; filter by title words or dataset codes, date range, or set include_articles to include news articles, Statistics Explained, publications, and events. Dataset codes are often omitted and some HICP entries name discontinued codes — check eurostat_get_dataset_info for replacements.",
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
    input: z.object({
      query: z
        .string()
        .max(200)
        .optional()
        .describe(
          `Match every word in titles (fold case, accents, quotes/dashes, ł/ø and punctuation spacing) or, with digits or "_", at a code start. Ignore edge "',;:?! and standalone / or - unless nothing remains. Blank is unset.`,
        ),
      from_date: z.iso
        .date()
        .optional()
        .describe('Inclusive start date (YYYY-MM-DD). Defaults to today in Europe/Luxembourg.'),
      to_date: z.iso
        .date()
        .optional()
        .describe('Inclusive end date (YYYY-MM-DD). Defaults to 90 days after from_date.'),
      include_articles: z
        .boolean()
        .default(false)
        .describe(
          'When false (default), return only entries tagged "Data release". Set true to also include article, publication, and event-only entries.',
        ),
      limit: (clampLimits ? z.number().multipleOf(1).min(1) : z.number().int().min(1).max(100))
        .default(20)
        .describe(
          `Releases per page, default 20; ${clampLimits ? 'values above 100 clamp to 100 with a notice' : 'maximum 100, larger values are rejected'}. Fixed by page 1 and ignored with cursor.`,
        ),
      cursor: z
        .string()
        .optional()
        .describe(
          'Opaque nextCursor from the previous page, bound to from_date, to_date, include_articles, and query.',
        ),
    }),
    output: z.object({
      releases: z
        .array(
          z
            .object({
              date: z.string().describe('Release date (YYYY-MM-DD, Europe/Luxembourg).'),
              title: z.string().describe('Release title.'),
              referencePeriod: z
                .string()
                .optional()
                .describe('Reference period (e.g., "December 2026"); omitted when blank.'),
              theme: z.string().optional().describe('Eurostat theme; omitted when blank.'),
              types: z
                .array(z.string())
                .describe('Release type labels in Eurostat order (e.g., "Data release").'),
              euroIndicator: z
                .boolean()
                .describe('True when flagged as a Euro indicator (PEEI) release.'),
              datasetCodes: z
                .array(z.string())
                .optional()
                .describe(
                  'Dataset codes on the entry; omitted when absent. Absence does not mean no dataset releases; some HICP entries name discontinued codes — check eurostat_get_dataset_info for replacements.',
                ),
            })
            .describe('A scheduled or past calendar release.'),
        )
        .describe('Page of matching entries, ordered by date, title, and reference period.'),
    }),
    enrichment: {
      fromDate: z.string().describe('Effective inclusive start date (YYYY-MM-DD).'),
      toDate: z.string().describe('Effective inclusive end date (YYYY-MM-DD).'),
      totalMatches: z.number().describe('Total matching entries across all pages.'),
      truncated: z.boolean().describe('True when more matches follow; pass nextCursor as cursor.'),
      nextCursor: z
        .string()
        .optional()
        .describe('Cursor for the next page; omitted on the last page.'),
      query: z.string().optional().describe('Submitted query terms; omitted when unset.'),
      notice: z.string().optional().describe('Limit clamp disclosure or empty-result guidance.'),
    },
    enrichmentTrailer: {
      notice: { render: escapeMarkdownInline },
    },
    errors: [
      {
        reason: 'invalid_date_range',
        code: JsonRpcErrorCode.ValidationError,
        when: 'from_date is after to_date (including an omitted from_date defaulting to today in Europe/Luxembourg after a past to_date).',
        recovery:
          'Pass from_date on or before to_date (YYYY-MM-DD), or omit to_date to default to 90 days after from_date.',
        thrownBy: 'service',
      },
      {
        reason: 'invalid_cursor',
        code: JsonRpcErrorCode.InvalidParams,
        when: 'The cursor is malformed or came from a different date window, query, or include_articles setting.',
        recovery:
          'Repeat the call without a cursor, then page using the nextCursor that call returns.',
        thrownBy: 'service',
      },
      {
        reason: 'upstream_fault',
        code: JsonRpcErrorCode.ServiceUnavailable,
        when: "Eurostat's release calendar failed, rate-limited (HTTP 429), or returned an unreadable response.",
        recovery:
          "Retry in a few minutes: Eurostat's release calendar was unreachable or returned an error.",
        thrownBy: 'service',
      },
      {
        reason: 'retry_deadline_exceeded',
        code: JsonRpcErrorCode.Timeout,
        retryable: true,
        when: "Eurostat's release calendar did not respond within the request deadline, retries included.",
        recovery:
          "Eurostat's release calendar did not respond within the request deadline. Retry in a few minutes, or try a narrower from_date/to_date window.",
        thrownBy: 'service',
      },
    ],

    async handler(input, ctx) {
      const effectiveCursor = input.cursor?.trim() || undefined;
      const pageLimit = effectiveCursor
        ? { value: input.limit }
        : clampReadLimit(input.limit, 100, 'limit', 'eurostat_list_releases', ctx);

      const svc = getEurostatCalendarService();
      const result = await svc.listReleases(
        {
          query: input.query,
          fromDate: input.from_date,
          toDate: input.to_date,
          includeArticles: input.include_articles,
          limit: pageLimit.value,
          cursor: effectiveCursor,
        },
        ctx,
      );

      const { releases, fromDate, toDate, totalMatches, hiddenArticleMatches, nextCursor, query } =
        result;
      const hasMore = nextCursor !== undefined;

      ctx.log.info('Release calendar query complete', {
        fromDate,
        toDate,
        query,
        includeArticles: input.include_articles,
        totalMatches,
        returned: releases.length,
        hasMore,
      });

      ctx.enrich({
        fromDate,
        toDate,
        totalMatches,
        truncated: hasMore,
        ...(hasMore && { nextCursor }),
        ...(query !== undefined && { query }),
      });

      const notices: string[] = pageLimit.notice ? [pageLimit.notice] : [];
      if (totalMatches === 0) {
        const subject = input.include_articles ? 'calendar entries' : 'data releases';
        const base =
          query !== undefined
            ? `No ${subject} matched "${query}" between ${fromDate} and ${toDate}.`
            : `No ${subject} scheduled between ${fromDate} and ${toDate}.`;
        if (!input.include_articles && hiddenArticleMatches > 0) {
          const noun = hiddenArticleMatches === 1 ? 'entry' : 'entries';
          const pronoun = hiddenArticleMatches === 1 ? 'it' : 'them';
          notices.push(
            `${base} ${hiddenArticleMatches} non-data-release ${noun} matched in this window; pass include_articles: true to include ${pronoun}.`,
          );
        } else if (query !== undefined) {
          const codeHint = hasDatasetCodeToken(query)
            ? ' Most calendar entries name no dataset code, so the release may be listed by title alone.'
            : '';
          notices.push(`${base} Broaden the query or widen from_date/to_date.${codeHint}`);
        } else {
          notices.push(
            `${base} Eurostat's calendar covers roughly two years back and one year ahead; try an earlier or wider date window.`,
          );
        }
      } else if (releases.length === 0) {
        notices.push(
          `Cursor offset is past the end of the ${totalMatches} matching ${totalMatches === 1 ? 'entry' : 'entries'} between ${fromDate} and ${toDate}. Repeat without a cursor to start from page 1.`,
        );
      }

      if (notices.length > 0) ctx.enrich.notice(notices.join(' '));
      return { releases };
    },

    format: (result) => {
      if (result.releases.length === 0) {
        return [{ type: 'text', text: 'No releases found.' }];
      }
      const lines: string[] = [
        `**Showing ${result.releases.length} release${result.releases.length === 1 ? '' : 's'}**\n`,
      ];
      for (const r of result.releases) {
        lines.push(`## ${r.date} — ${escapeMarkdownInline(r.title)}`);
        const meta: string[] = [];
        if (r.referencePeriod) meta.push(`**Period:** ${escapeMarkdownInline(r.referencePeriod)}`);
        if (r.theme) meta.push(`**Theme:** ${escapeMarkdownInline(r.theme)}`);
        meta.push(`**Types:** ${r.types.map(escapeMarkdownInline).join(', ')}`);
        meta.push(`**Euro indicator:** ${r.euroIndicator ? 'true' : 'false'}`);
        lines.push(meta.join(' | '));
        if (r.datasetCodes && r.datasetCodes.length > 0) {
          lines.push(`**Datasets:** ${r.datasetCodes.map(escapeMarkdownInline).join(', ')}`);
        }
      }
      return [{ type: 'text', text: lines.join('\n') }];
    },
  });

/** Default-on read-limit policy; startup selects the deployment policy explicitly. */
export const eurostatListReleases = createEurostatListReleases(true);

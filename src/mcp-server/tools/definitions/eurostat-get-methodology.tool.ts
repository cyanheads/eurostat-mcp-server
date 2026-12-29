/**
 * @fileoverview Tool for reading Eurostat ESMS/SIMS/ESMS-IP2/ESQRS methodology pages by section.
 * @module mcp-server/tools/definitions/eurostat-get-methodology.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline, markdownLink } from '@cyanheads/mcp-ts-core/utils';
import { getEurostatMethodologyService } from '@/services/eurostat-methodology/eurostat-methodology-service.js';

/** Wrap `value` in a CommonMark inline code span sized past any internal backtick run. */
function markdownCodeSpan(value: string): string {
  if (value === '') return '';
  let maxRun = 0;
  for (const [run] of value.matchAll(/`+/g)) {
    if (run.length > maxRun) maxRun = run.length;
  }
  const fence = '`'.repeat(maxRun + 1);
  const pad =
    value.startsWith('`') ||
    value.endsWith('`') ||
    (value.startsWith(' ') && value.endsWith(' ') && /[^ ]/.test(value))
      ? ' '
      : '';
  return `${fence}${pad}${value}${pad}${fence}`;
}

export const eurostatGetMethodology = tool('eurostat_get_methodology', {
  title: 'Get Eurostat Methodology',
  description:
    'Read a Eurostat ESMS/SIMS methodology page (definitions, series breaks, comparability, revision practices, and country quality reports) by dataset_code or document. Omit sections to return the section outline with character lengths, related documents (including national reports), and annexes; pass section IDs to fetch their rendered Markdown content, expanding parent IDs to their non-empty subsections.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },
  inputAliases: { code: 'dataset_code' },
  input: z.object({
    dataset_code: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Dataset code (e.g., "lfst_r_lfu3rt", or "DS-045409" for Comext). Pass either dataset_code or document, not both.',
      ),
    document: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Metadata document code (e.g., "employ_esms") or Eurostat metadataUrl. Pass either dataset_code or document, not both.',
      ),
    sections: z
      .array(z.string())
      .optional()
      .describe(
        'Section IDs from an outline call (e.g., ["compar_geo", "rev_practice"]). Omit for the outline, related documents, and annexes; parent IDs return their non-empty subsections.',
      ),
  }),
  output: z.object({
    document: z.string().describe('Normalized lowercase metadata document code.'),
    datasetCode: z
      .string()
      .optional()
      .describe('Dataset code resolved to this document; omitted when called with document.'),
    title: z.string().describe('Methodology page title.'),
    compilingAgency: z
      .string()
      .optional()
      .describe('Compiling agency from the header; distinguishes national reports.'),
    url: z.string().describe('Methodology page URL.'),
    lastUpdated: z
      .string()
      .optional()
      .describe('Metadata last-update date; omitted when not reported.'),
    outline: z
      .array(
        z
          .object({
            id: z.string().describe('Section ID to pass in sections.'),
            number: z.string().describe('Eurostat section number (e.g., "15.1").'),
            title: z.string().describe('Section heading.'),
            length: z
              .number()
              .describe('Total rendered characters returned when requesting this ID.'),
          })
          .describe('Non-empty methodology section entry.'),
      )
      .optional()
      .describe('Non-empty sections in document order; present when sections is omitted.'),
    relatedDocuments: z
      .array(
        z
          .object({
            document: z.string().describe('Related document code to pass in document.'),
            title: z.string().describe('Related document or national report title.'),
          })
          .describe('Related Eurostat methodology document.'),
      )
      .optional()
      .describe('Related European and national metadata documents; present in outline mode.'),
    annexes: z
      .array(
        z
          .object({
            title: z.string().describe('Annex or footnote title.'),
            url: z.string().describe('Resolved annex URL.'),
          })
          .describe('Linked annex or footnote document.'),
      )
      .optional()
      .describe('Linked annex and footnote files; present in outline mode.'),
    sections: z
      .array(
        z
          .object({
            id: z.string().describe('Section ID.'),
            number: z.string().describe('Eurostat section number.'),
            title: z.string().describe('Section heading.'),
            content: z.string().describe('Rendered Markdown content of the section.'),
          })
          .describe('Requested methodology section.'),
      )
      .optional()
      .describe('Requested sections in document order; present when sections is provided.'),
  }),
  enrichment: {
    notice: z
      .string()
      .optional()
      .describe(
        'Names unknown section IDs alongside valid IDs when only part of sections matched.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: escapeMarkdownInline },
  },
  errors: [
    {
      reason: 'conflicting_params',
      code: JsonRpcErrorCode.ValidationError,
      when: 'Neither or both of dataset_code and document were supplied.',
      recovery: 'Pass exactly one of dataset_code or document to identify the methodology page.',
    },
    {
      reason: 'invalid_document',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The document code or URL failed host, path, or identifier validation.',
      recovery:
        'Pass a bare Eurostat document code like "employ_esms" or a Eurostat metadata page URL without query parameters.',
      thrownBy: 'service',
    },
    {
      reason: 'not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'The dataset code or metadata document was not found on Eurostat.',
      recovery:
        'Verify the dataset code with eurostat_search_datasets or pick a document code from relatedDocuments in an outline.',
      thrownBy: 'service',
    },
    {
      reason: 'no_metadata',
      code: JsonRpcErrorCode.NotFound,
      when: 'The dataset exists but publishes no linked methodology page.',
      recovery:
        'Use eurostat_get_dataset_info to read the dataset description and explanatory notes, or pass a related document code directly.',
      thrownBy: 'service',
    },
    {
      reason: 'section_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'None of the requested section IDs matched any non-empty section in the document.',
      recovery:
        'Omit sections to fetch the document outline, then retry with valid section IDs listed there.',
      thrownBy: 'service',
    },
    {
      reason: 'upstream_fault',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Eurostat failed, rate-limited the request, or returned an unreadable non-methodology page.',
      recovery:
        'Retry in a few minutes when the error is marked retryable, as failed methodology reads are not cached.',
      thrownBy: 'service',
    },
    {
      reason: 'retry_deadline_exceeded',
      code: JsonRpcErrorCode.Timeout,
      retryable: true,
      when: 'The dataset lookup or metadata page request exceeded the request deadline across retries.',
      recovery:
        'Retry in a few minutes; Eurostat did not return the methodology page within the request deadline.',
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const datasetCode = input.dataset_code?.trim() || undefined;
    const document = input.document?.trim() || undefined;
    if (Boolean(datasetCode) === Boolean(document)) {
      throw ctx.fail(
        'conflicting_params',
        datasetCode
          ? 'Pass either dataset_code or document, not both.'
          : 'Pass either dataset_code or document to identify the methodology page.',
      );
    }

    const svc = getEurostatMethodologyService();
    const { unknownSections, validSections, ...result } = await svc.getMethodology(
      {
        ...(datasetCode && { datasetCode }),
        ...(document && { document }),
        ...(input.sections && { sections: input.sections }),
      },
      ctx,
    );

    ctx.log.info('Methodology fetched', {
      document: result.document,
      ...(datasetCode && { datasetCode }),
      mode: result.sections ? 'sections' : 'outline',
      count: result.sections ? result.sections.length : (result.outline?.length ?? 0),
    });

    if (unknownSections && unknownSections.length > 0 && validSections) {
      const unknownText = unknownSections.join(', ');
      const validText = validSections.join(', ');
      ctx.enrich.notice(
        `Unknown section ID${unknownSections.length === 1 ? '' : 's'} in "${result.document}": ${unknownText}. Valid section IDs: ${validText}.`,
      );
    }

    return result;
  },

  format: (result) => {
    const lines: string[] = [`# ${escapeMarkdownInline(result.title)}`];
    const metaParts: string[] = [`**Document:** ${markdownCodeSpan(result.document)}`];
    if (result.datasetCode) {
      metaParts.push(`**Dataset:** ${markdownCodeSpan(result.datasetCode)}`);
    }
    if (result.lastUpdated) {
      metaParts.push(`**Last updated:** ${escapeMarkdownInline(result.lastUpdated)}`);
    }
    lines.push(metaParts.join(' | '));
    if (result.compilingAgency) {
      lines.push(`**Compiling agency:** ${escapeMarkdownInline(result.compilingAgency)}`);
    }
    lines.push(`**URL:** ${markdownLink(result.url, result.url)}`);

    if (result.outline) {
      lines.push(
        `\n## Outline (${result.outline.length} section${result.outline.length === 1 ? '' : 's'})`,
      );
      for (const entry of result.outline) {
        const prefix = entry.number ? `${entry.number}. ` : '';
        lines.push(
          `- ${markdownCodeSpan(entry.id)} — ${prefix}${escapeMarkdownInline(entry.title)} (${entry.length.toLocaleString('en-US')} chars)`,
        );
      }
    }

    if (result.relatedDocuments && result.relatedDocuments.length > 0) {
      lines.push(`\n## Related Documents (${result.relatedDocuments.length})`);
      for (const rel of result.relatedDocuments) {
        lines.push(`- ${markdownCodeSpan(rel.document)} — ${escapeMarkdownInline(rel.title)}`);
      }
    }

    if (result.annexes && result.annexes.length > 0) {
      lines.push(`\n## Annexes (${result.annexes.length})`);
      for (const annex of result.annexes) {
        lines.push(`- ${markdownLink(annex.title, annex.url)}`);
      }
    }

    if (result.sections) {
      for (const sec of result.sections) {
        const prefix = sec.number ? `${sec.number}. ` : '';
        lines.push(
          `\n## ${prefix}${escapeMarkdownInline(sec.title)} (${markdownCodeSpan(sec.id)})\n`,
        );
        lines.push(sec.content);
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

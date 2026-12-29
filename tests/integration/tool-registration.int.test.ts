/**
 * @fileoverview Tool registration gates. Boots the built server over HTTP under
 * each combination of the settings that gate the dataframe tools, set in the
 * environment or in a `.env` file, and checks the two surfaces a gate controls:
 * `tools/list`, which is what a client can call, and the landing page, where a
 * gated tool stays visible with the reason it is off and the setting that turns
 * it on. Also holds `tools/list` description prose, which every client loads
 * once per session, to a byte budget.
 * @module tests/integration/tool-registration.int.test
 */

import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DIST_INDEX = fileURLToPath(new URL('../../dist/index.js', import.meta.url));

/** A pre-2026 protocol revision; a stateless server answers it without `initialize`. */
const PROTOCOL_VERSION = '2025-11-25';

/** The startup record naming the port the server actually bound. */
const LISTENING = /HTTP transport listening at http:\/\/127\.0\.0\.1:(\d+)\//;

const CORE_TOOLS = [
  'eurostat_search_datasets',
  'eurostat_browse_themes',
  'eurostat_get_dataset_info',
  'eurostat_get_dimension_values',
  'eurostat_query_dataset',
  'eurostat_download_dataset',
  'eurostat_list_releases',
  'eurostat_get_methodology',
];

interface RunningServer {
  port: number;
  stop: () => Promise<void>;
}

interface LandingCard {
  disabled: boolean;
  hint?: string;
  reason?: string;
}

let workDir: string;

/** Every server this suite spawned, so `afterAll` can stop one a timed-out test never reached. */
const children = new Set<ChildProcess>();

beforeAll(() => {
  if (!existsSync(DIST_INDEX)) {
    throw new Error(`Built server not found at ${DIST_INDEX}. Run "bun run rebuild" first.`);
  }
  workDir = mkdtempSync(join(tmpdir(), 'eurostat-tool-registration-'));
});

afterAll(async () => {
  await Promise.all([...children].map(stopProcess));
  rmSync(workDir, { recursive: true, force: true });
});

/** Stops the one child process this suite started, escalating to SIGKILL after 3 s. */
function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => child.kill('SIGKILL'), 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill('SIGTERM');
  });
}

interface SpawnedServer {
  child: ChildProcess;
  /** The server's own log file. Under Vitest's `NODE_ENV=test` it is the only log sink. */
  log: () => string;
  /** Everything written to stdout and stderr, where a startup banner lands. */
  output: () => string;
}

interface SpawnOptions {
  /**
   * Working directory, where the framework looks for `.env`. Defaults to the
   * suite's `workDir`, which holds none, so a local file stays out.
   */
  cwd?: string;
  /** Variables kept out of the child's environment, so a `.env` in `cwd` is what sets them. */
  unset?: readonly string[];
}

/**
 * Spawns `dist/index.js` over HTTP with `gate` layered over the inherited
 * environment. Every gate variable is removed from what the child inherits first,
 * so the shell running the suite cannot decide a case.
 */
function spawnServer(
  gate: Record<string, string>,
  { cwd = workDir, unset = [] }: SpawnOptions = {},
): SpawnedServer {
  const {
    CANVAS_PROVIDER_TYPE: _canvas,
    EUROSTAT_DATAFRAME_DROP_ENABLED: _drop,
    EUROSTAT_CLAMP_LIMITS: _clamp,
    // DEBUG would add a stack trace to a startup banner.
    DEBUG: _debug,
    ...inherited
  } = process.env;
  const logsDir = mkdtempSync(join(workDir, 'logs-'));
  const env: NodeJS.ProcessEnv = {
    ...inherited,
    MCP_TRANSPORT_TYPE: 'http',
    MCP_HTTP_HOST: '127.0.0.1',
    // The OS picks a free port; the server logs the one it bound.
    MCP_HTTP_PORT: '0',
    MCP_LOG_LEVEL: 'info',
    LOGS_DIR: logsDir,
    CANVAS_TEMP_PATH: join(workDir, 'canvas'),
    // Nothing here should reach upstream; a stray call fails against a closed local port.
    EUROSTAT_BASE_URL: 'http://127.0.0.1:9',
    EUROSTAT_COMEXT_BASE_URL: 'http://127.0.0.1:9',
    ...gate,
  };
  for (const name of unset) delete env[name];
  const child = spawn(process.execPath, [DIST_INDEX], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);

  let output = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    output += chunk.toString();
  });
  const logFile = join(logsDir, 'combined.log');
  return {
    child,
    log: () => (existsSync(logFile) ? readFileSync(logFile, 'utf8') : ''),
    output: () => output,
  };
}

/** Boots the server and resolves once it logs the port it is listening on. */
async function startServer(
  gate: Record<string, string>,
  options?: SpawnOptions,
): Promise<RunningServer> {
  const { child, log, output } = spawnServer(gate, options);
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const port = LISTENING.exec(log())?.[1];
    if (port !== undefined) return { port: Number(port), stop: () => stopProcess(child) };
    if (child.exitCode !== null) {
      throw new Error(`Server exited with code ${child.exitCode}: ${output().slice(-1500)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await stopProcess(child);
  throw new Error(`Server did not report a listening port: ${log().slice(-1500)}`);
}

/** Boots the server with `gate` and resolves with its exit code once it stops on its own. */
async function runToExit(
  gate: Record<string, string>,
): Promise<{ code: number | null; output: string }> {
  const { child, output } = spawnServer(gate);
  const code = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Server kept running: ${output()}`)), 15_000);
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve(exitCode);
    });
  }).finally(() => stopProcess(child));
  return { code, output: output() };
}

/** Boots the server, starts it with `gate`, runs `body`, and always stops it. */
async function withServer(
  gate: Record<string, string>,
  body: (port: number) => Promise<void>,
  options?: SpawnOptions,
): Promise<void> {
  const server = await startServer(gate, options);
  try {
    await body(server.port);
  } finally {
    await server.stop();
  }
}

interface JsonRpcMessage {
  error?: { code: number; message: string };
  id?: number;
  result?: Record<string, unknown>;
}

/** Sends one JSON-RPC request to the MCP endpoint and returns its response message. */
async function rpc(
  port: number,
  method: string,
  params: Record<string, unknown>,
): Promise<JsonRpcMessage> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      'Content-Type': 'application/json',
      'MCP-Protocol-Version': PROTOCOL_VERSION,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const text = await response.text();
  const message = response.headers.get('content-type')?.includes('text/event-stream')
    ? text
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice('data:'.length).trim())
        .filter(Boolean)
        .map((data) => JSON.parse(data) as JsonRpcMessage)
        .find((event) => event.id === 1)
    : (JSON.parse(text) as JsonRpcMessage);
  if (message === undefined) throw new Error(`No JSON-RPC reply in response: ${text}`);
  return message;
}

/** Names `tools/list` serves — the tools a client can call. */
async function listedTools(port: number): Promise<string[]> {
  const message = await rpc(port, 'tools/list', {});
  const tools = message.result?.tools as { name: string }[] | undefined;
  if (!tools) throw new Error(`tools/list returned no tools: ${JSON.stringify(message)}`);
  return tools.map((t) => t.name);
}

/** Undoes the escaping the landing page's HTML template applies to text. */
function decodeHtml(text: string): string {
  return text
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

/**
 * The landing-page card for `name`: whether it renders as disabled, and the
 * reason and hint a disabled card carries. `undefined` when the page has no card
 * for the tool at all.
 */
async function landingCard(port: number, name: string): Promise<LandingCard | undefined> {
  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  const start = html.indexOf(`id="tool-${name}"`);
  if (start === -1) return;
  const card = html.slice(start, html.indexOf('</article>', start));
  const reason = /<p class="disabled-reason"><strong>Disabled\.<\/strong> ([^<]*)<\/p>/.exec(
    card,
  )?.[1];
  const hint = /<pre class="disabled-hint"><code>([^<]*)<\/code><\/pre>/.exec(card)?.[1];
  return {
    disabled: card.includes('data-mutability="disabled"'),
    ...(reason !== undefined && { reason: decodeHtml(reason) }),
    ...(hint !== undefined && { hint: decodeHtml(hint) }),
  };
}

const CANVAS_OFF_REASON =
  'This deployment runs without a dataframe canvas, so there are no tables to address.';

/** Calls the drop tool with a well-formed canvas id no canvas carries. */
const callDrop = (port: number) =>
  rpc(port, 'tools/call', {
    name: 'eurostat_dataframe_drop',
    arguments: { canvas_id: 'zzzzzzzzzz', table_name: 'df_abcd1234' },
  });

/** Asserts the drop tool is uncallable: the server answers that no such tool is registered. */
async function expectDropUncallable(port: number): Promise<void> {
  const message = await callDrop(port);
  expect(message.result).toBeUndefined();
  expect(message.error?.message).toContain('eurostat_dataframe_drop not found');
}

describe('dataframe tool registration', () => {
  it.each(['true', 'false'])(
    'registers the read-limit policy selected by EUROSTAT_CLAMP_LIMITS=%s',
    async (flag) => {
      await withServer(
        { CANVAS_PROVIDER_TYPE: 'none', EUROSTAT_CLAMP_LIMITS: flag },
        async (port) => {
          const message = await rpc(port, 'tools/list', {});
          const tools = message.result?.tools as Array<{
            name: string;
            inputSchema: { properties: { limit?: Record<string, unknown> } };
          }>;
          for (const [name, defaultLimit, maximum] of [
            ['eurostat_get_dimension_values', 25, 1000],
            ['eurostat_list_releases', 20, 100],
          ] as const) {
            const entry = tools.find((tool) => tool.name === name);
            expect(entry?.inputSchema.properties.limit, name).toMatchObject({
              default: defaultLimit,
              minimum: 1,
            });
            if (flag === 'false') {
              expect(entry?.inputSchema.properties.limit, name).toHaveProperty('maximum', maximum);
            } else {
              expect(entry?.inputSchema.properties.limit, name).not.toHaveProperty('maximum');
            }
          }
        },
      );
    },
  );
  for (const [label, gate] of [
    ['unset', {}],
    ['empty', { CANVAS_PROVIDER_TYPE: '' }],
  ] satisfies [string, Record<string, string>][]) {
    it(`defaults the canvas to duckdb when CANVAS_PROVIDER_TYPE is ${label}`, async () => {
      await withServer(gate, async (port) => {
        expect(await listedTools(port)).toEqual([
          ...CORE_TOOLS,
          'eurostat_dataframe_describe',
          'eurostat_dataframe_query',
        ]);
      });
    });
  }

  it('keeps every dataframe tool off tools/list without a canvas, naming each setting still missing', async () => {
    await withServer({ CANVAS_PROVIDER_TYPE: 'none' }, async (port) => {
      expect(await listedTools(port)).toEqual(CORE_TOOLS);

      for (const name of ['eurostat_dataframe_describe', 'eurostat_dataframe_query']) {
        expect(await landingCard(port, name)).toEqual({
          disabled: true,
          reason: CANVAS_OFF_REASON,
          hint: 'CANVAS_PROVIDER_TYPE=duckdb',
        });
      }
      // Turning the canvas on alone would still leave the drop tool off, so its hint names both.
      expect(await landingCard(port, 'eurostat_dataframe_drop')).toEqual({
        disabled: true,
        reason: CANVAS_OFF_REASON,
        hint: 'CANVAS_PROVIDER_TYPE=duckdb\nEUROSTAT_DATAFRAME_DROP_ENABLED=true',
      });
      await expectDropUncallable(port);
    });
  });

  it('names only the canvas for the drop tool when its own flag is already on', async () => {
    await withServer(
      { CANVAS_PROVIDER_TYPE: 'none', EUROSTAT_DATAFRAME_DROP_ENABLED: 'true' },
      async (port) => {
        expect(await listedTools(port)).toEqual(CORE_TOOLS);
        expect(await landingCard(port, 'eurostat_dataframe_drop')).toEqual({
          disabled: true,
          reason: CANVAS_OFF_REASON,
          hint: 'CANVAS_PROVIDER_TYPE=duckdb',
        });
        await expectDropUncallable(port);
      },
    );
  });

  for (const flag of [undefined, 'false']) {
    it(`lists describe and query but not drop when the canvas is on and the drop flag is ${flag ?? 'unset'}`, async () => {
      const gate: Record<string, string> = { CANVAS_PROVIDER_TYPE: 'duckdb' };
      if (flag !== undefined) gate.EUROSTAT_DATAFRAME_DROP_ENABLED = flag;

      await withServer(gate, async (port) => {
        expect(await listedTools(port)).toEqual([
          ...CORE_TOOLS,
          'eurostat_dataframe_describe',
          'eurostat_dataframe_query',
        ]);
        expect(await landingCard(port, 'eurostat_dataframe_describe')).toEqual({ disabled: false });
        expect(await landingCard(port, 'eurostat_dataframe_query')).toEqual({ disabled: false });
        expect(await landingCard(port, 'eurostat_dataframe_drop')).toEqual({
          disabled: true,
          reason:
            'Table cleanup is disabled in this deployment, so a staged table leaves only when its canvas expires.',
          hint: 'EUROSTAT_DATAFRAME_DROP_ENABLED=true',
        });
        await expectDropUncallable(port);
      });
    });
  }

  it('registers the live drop tool when the canvas and the drop flag are both on', async () => {
    await withServer(
      { CANVAS_PROVIDER_TYPE: 'duckdb', EUROSTAT_DATAFRAME_DROP_ENABLED: 'true' },
      async (port) => {
        expect(await listedTools(port)).toEqual([
          ...CORE_TOOLS,
          'eurostat_dataframe_describe',
          'eurostat_dataframe_query',
          'eurostat_dataframe_drop',
        ]);
        expect(await landingCard(port, 'eurostat_dataframe_drop')).toEqual({ disabled: false });

        // The handler runs: an unknown canvas comes back as its typed failure, not "tool not found".
        const message = await callDrop(port);
        expect(message.error).toBeUndefined();
        expect(message.result).toMatchObject({
          isError: true,
          structuredContent: {
            error: {
              code: JsonRpcErrorCode.NotFound,
              data: { reason: 'canvas_not_found', recovery: { hint: expect.any(String) } },
            },
          },
        });
      },
    );
  });

  // The gate reads server config before createApp, so check that it sees .env at startup.
  it('reads the gate settings from a .env file in the working directory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'eurostat-dotenv-'));
    const dotenv = {
      CANVAS_PROVIDER_TYPE: 'duckdb',
      EUROSTAT_DATAFRAME_DROP_ENABLED: 'true',
      CANVAS_TEMP_PATH: join(cwd, 'canvas'),
    };
    try {
      writeFileSync(
        join(cwd, '.env'),
        Object.entries(dotenv)
          .map(([name, value]) => `${name}=${value}\n`)
          .join(''),
      );
      await withServer(
        {},
        async (port) => {
          expect(await listedTools(port)).toEqual([
            ...CORE_TOOLS,
            'eurostat_dataframe_describe',
            'eurostat_dataframe_query',
            'eurostat_dataframe_drop',
          ]);
        },
        { cwd, unset: Object.keys(dotenv) },
      );
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('fails startup with the configuration banner when the drop flag does not parse', async () => {
    const { code, output } = await runToExit({
      CANVAS_PROVIDER_TYPE: 'duckdb',
      EUROSTAT_DATAFRAME_DROP_ENABLED: 'maybe',
    });
    expect(code).toBe(1);
    expect(output).toContain('Configuration error — server failed to start');
    expect(output).toContain('EUROSTAT_DATAFRAME_DROP_ENABLED');
    // A clean banner, not an uncaught error's stack trace.
    expect(output).not.toMatch(/^\s+at /m);
  });
});

describe('usage reports', () => {
  it.each([
    { flag: '', doNotTrack: '', enabled: false },
    { flag: 'true', doNotTrack: '1', enabled: false },
    { flag: 'true', doNotTrack: '', enabled: true },
  ])(
    'honors reporting flag "$flag" and DO_NOT_TRACK "$doNotTrack" at shutdown',
    async ({ flag, doNotTrack, enabled }) => {
      const reports: string[] = [];
      const receiver = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        reports.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(204).end();
      });
      try {
        await new Promise<void>((resolve, reject) => {
          receiver.once('error', reject);
          receiver.listen(0, '127.0.0.1', resolve);
        });
        const address = receiver.address();
        if (typeof address !== 'object' || address === null) throw new Error('No receiver address');
        const canvasId = 'zzzzzzzzzz';
        await withServer(
          {
            CANVAS_PROVIDER_TYPE: 'duckdb',
            MCP_USAGE_REPORTING: flag,
            DO_NOT_TRACK: doNotTrack,
            MCP_USAGE_REPORTING_ENDPOINT: `http://127.0.0.1:${address.port}/v1/reports`,
            XDG_CONFIG_HOME: workDir,
          },
          async (port) => {
            const { result } = await rpc(port, 'tools/call', {
              name: 'eurostat_dataframe_describe',
              arguments: { canvas_id: canvasId },
            });
            expect(result).toMatchObject({
              isError: true,
              structuredContent: { error: { data: { reason: 'canvas_not_found' } } },
            });
            expect(result?.content).toEqual(
              expect.arrayContaining([
                expect.objectContaining({
                  type: 'text',
                  text: expect.stringContaining('reason canvas_not_found'),
                }),
              ]),
            );
          },
        );
        expect(reports).toHaveLength(enabled ? 1 : 0);
        if (enabled) {
          expect(JSON.parse(reports[0] ?? '')).toMatchObject({
            server: { name: 'eurostat-mcp-server' },
            tools: [{ name: 'eurostat_dataframe_describe', ok: 0, failed: 1 }],
            failures: [{ reason: 'canvas_not_found', count: 1 }],
          });
          expect(reports[0]).not.toContain(canvasId);
        }
      } finally {
        await new Promise<void>((resolve) => receiver.close(() => resolve()));
      }
    },
  );
});

describe('explicit tool input aliases', () => {
  const slice = {
    filters: { geo: ['DE', 'FR'] },
    since_period: '1975',
    until_period: '1995',
    preview_limit: 1,
  };
  const cases = [
    {
      tool: 'get_dataset_info',
      key: 'dataset_code',
      alias: 'code',
      value: 'nama_10_gdp',
      extra: {},
    },
    {
      tool: 'get_dimension_values',
      key: 'dataset_code',
      alias: 'code',
      value: 'nama_10_gdp',
      extra: { dimension: 'na_item', limit: 1 },
    },
    {
      tool: 'query_dataset',
      key: 'dataset_code',
      alias: 'code',
      value: 'nama_10_gdp',
      extra: slice,
    },
    {
      tool: 'download_dataset',
      key: 'dataset_code',
      alias: 'code',
      value: 'nama_10_gdp',
      extra: slice,
    },
    {
      tool: 'search_datasets',
      key: 'query',
      alias: 'keyword',
      value: 'gross domestic product',
      extra: { limit: 1 },
      optional: false,
    },
    {
      tool: 'get_methodology',
      key: 'dataset_code',
      alias: 'code',
      value: 'lfst_r_lfu3rt',
      extra: {},
      optional: true,
    },
  ] as const;

  it('accepts alias-only calls, advertises canonical keys and rejects collisions and unknown keys', async () => {
    const upstream = createServer((request, response) => {
      const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      const reply = [
        [/^\/catalogue\/toc\//, 'toc-2026-10-14-excerpt.tsv', 'text/tab-separated-values'],
        [/^\/sdmx\/2.1\/dataflow\/ESTAT$/, 'comext/comext-dataflows.xml', 'application/xml'],
        [
          /^\/sdmx\/2.1\/dataflow\/ESTAT\/lfst_r_lfu3rt$/,
          'methodology/df-lfst-r-lfu3rt-none.xml',
          'application/xml',
        ],
        [
          /^\/sdmx\/2.1\/dataflow\//,
          'dimension-values/nama-10-gdp-dataflow.xml',
          'application/xml',
        ],
        [/^\/sdmx\/2.1\/datastructure\//, 'nama-10-gdp-datastructure.xml', 'application/xml'],
        [
          /^\/sdmx\/2.1\/contentconstraint\//,
          'dimension-values/nama-10-gdp-constraint.xml',
          'application/xml',
        ],
        [/^\/sdmx\/2.1\/data\//, 'nama-10-gdp-de-fr-1975-to-1995.tsv', 'text/tab-separated-values'],
        [/^\/statistics\/1.0\/data\//, 'nama-10-gdp-de-fr-1975-to-1995.json', 'application/json'],
        [/^\/eurostat\/cache\/metadata\/en\//, 'methodology/reg_lmk_esms.htm.txt', 'text/html'],
      ] as const;
      const match = reply.find(([pattern]) => pattern.test(pathname));
      if (!match) {
        response.writeHead(404).end();
        return;
      }
      const [, file, contentType] = match;
      response.writeHead(200, { 'Content-Type': contentType });
      response.end(readFileSync(new URL(`../fixtures/${file}`, import.meta.url)));
    });
    try {
      await new Promise<void>((resolve, reject) => {
        upstream.once('error', reject);
        upstream.listen(0, '127.0.0.1', resolve);
      });
      const address = upstream.address();
      if (typeof address !== 'object' || address === null) throw new Error('No upstream address');
      const baseUrl = `http://127.0.0.1:${address.port}`;
      await withServer(
        {
          CANVAS_PROVIDER_TYPE: 'none',
          EUROSTAT_BASE_URL: baseUrl,
          EUROSTAT_COMEXT_BASE_URL: baseUrl,
        },
        async (port) => {
          const list = await rpc(port, 'tools/list', {});
          const advertised = list.result?.tools as Array<{
            name: string;
            inputSchema: { properties: Record<string, unknown>; required: string[] };
          }>;
          for (const entry of cases) {
            const { tool, key, alias, value, extra } = entry;
            const optional = 'optional' in entry && entry.optional;
            const name = `eurostat_${tool}`;
            const inputSchema = advertised.find((item) => item.name === name)?.inputSchema;
            expect(inputSchema?.properties).toHaveProperty(key);
            expect(inputSchema?.properties).not.toHaveProperty(alias);
            if (!optional) expect(inputSchema?.required).toContain(key);

            const call = (args: Record<string, unknown>) =>
              rpc(port, 'tools/call', { name, arguments: { ...args, ...extra } });
            const canonical = await call({ [key]: value });
            expect(canonical.error, name).toBeUndefined();
            expect(canonical.result?.isError, JSON.stringify(canonical.result)).not.toBe(true);
            expect(canonical.result?.structuredContent, name).toBeDefined();
            const aliased = await call({ [alias]: key === 'dataset_code' ? ` ${value} ` : value });
            expect(aliased.result?.isError, name).not.toBe(true);
            expect(aliased.result?.structuredContent).toEqual(canonical.result?.structuredContent);
            expect(aliased.result?.content).toEqual(canonical.result?.content);

            for (const unexpected of [alias, 'unexpected_key']) {
              const failed = await call({ [key]: value, [unexpected]: value });
              expect(failed.result).toMatchObject({
                isError: true,
                structuredContent: { error: { data: { reason: 'invalid_arguments' } } },
                content: expect.arrayContaining([
                  expect.objectContaining({
                    type: 'text',
                    text: expect.stringContaining(unexpected),
                  }),
                ]),
              });
              if (unexpected === alias)
                expect(JSON.stringify(failed.result?.content)).toContain(key);
            }
          }
        },
      );
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});

/** Every string-valued `description` key removed, at any depth. */
function withoutDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(withoutDescriptions);
  if (node === null || typeof node !== 'object') return node;
  return Object.fromEntries(
    Object.entries(node)
      .filter(([key, value]) => !(key === 'description' && typeof value === 'string'))
      .map(([key, value]) => [key, withoutDescriptions(value)]),
  );
}

/**
 * The bytes descriptions add to one serialized `tools/list` entry: the tool
 * description, every input and output field's, and the `errors[].when` text the
 * framework folds into the output schema's error reason.
 */
const descriptionBytes = (entry: unknown): number =>
  Buffer.byteLength(JSON.stringify(entry)) -
  Buffer.byteLength(JSON.stringify(withoutDescriptions(entry)));

/** Ceilings in bytes, canvas on: the whole list, and the two data tools, which carry the most. */
const DESCRIPTION_BUDGET = {
  total: 50_059,
  eurostat_query_dataset: 11_400,
  eurostat_download_dataset: 10_200,
} as const;

describe('tools/list description budget', () => {
  it('keeps the description bytes of every tool listed with the canvas on under budget', async () => {
    await withServer({ CANVAS_PROVIDER_TYPE: 'duckdb' }, async (port) => {
      const message = await rpc(port, 'tools/list', {});
      const tools = message.result?.tools as Array<{ name: string }>;
      expect(tools.map(({ name }) => name)).toEqual([
        ...CORE_TOOLS,
        'eurostat_dataframe_describe',
        'eurostat_dataframe_query',
      ]);
      const measured = new Map(tools.map((entry) => [entry.name, descriptionBytes(entry)]));
      const total = [...measured.values()].reduce((sum, bytes) => sum + bytes, 0);
      const over = Object.entries(DESCRIPTION_BUDGET).flatMap(([name, ceiling]) => {
        const bytes = name === 'total' ? total : measured.get(name);
        return bytes !== undefined && bytes <= ceiling
          ? []
          : [`${name}: ${bytes} B > ${ceiling} B`];
      });
      expect(over).toEqual([]);
    });
  });
});

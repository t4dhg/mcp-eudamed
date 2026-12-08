import { afterEach, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { existsSync, readdirSync } from 'node:fs';
import { createServer } from '../server.js';
import { device } from './helpers/dataset-fixture.js';
import { snapshotClient, type SnapshotClientOptions } from './helpers/snapshot-client.js';
const clients: Client[] = [];
afterEach(async () => {
  await Promise.all(clients.map((c) => c.close()));
  clients.length = 0;
});
const defaultFetch: typeof fetch = async (input) =>
  new Response(
    JSON.stringify({
      value: String(input).includes('/reference')
        ? [{ CODE: 'STATUS_ID', ID: -1, LANGUAGE: 'en', VALUE: 'Active' }]
        : [{ ACTOR_ID: 'US-MF-000000001', NAME: 'Example', ACT_EMAIL: 'private@example.org' }],
    }),
  );
const exampleRow = device(1, { PRIMARY_DI: '0001', TRADE_NAME: 'Example' });
async function connect(customFetch?: typeof fetch, options: SnapshotClientOptions = {}) {
  const harness = await snapshotClient({
    rows: [exampleRow],
    fetch: customFetch ?? defaultFetch,
    ...options,
  });
  const server = createServer(harness.client);
  const client = new Client({ name: 'test', version: '1.0.0' });
  clients.push(client);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return Object.assign(client, { harness });
}
/** The data folder as results show it: under the (test) home folder, written from "~". */
function shown(dir: string) {
  const home = process.env.HOME!;
  expect(dir.startsWith(`${home}/`)).toBe(true);
  return `~${dir.slice(home.length)}`;
}

describe('MCP protocol', () => {
  it('discovers seven tools, annotates what they change, and executes each read over the protocol', async () => {
    const client = await connect();
    const tools = await client.listTools();
    expect(
      Object.fromEntries(
        tools.tools.map((t) => [
          t.name,
          [
            t.annotations?.readOnlyHint,
            t.annotations?.destructiveHint,
            t.annotations?.openWorldHint,
          ],
        ]),
      ),
    ).toEqual({
      // Device tools write the downloaded data to local disk, so they are not read-only.
      eudamed_devices: [false, false, true],
      eudamed_status: [true, false, true],
      eudamed_actors: [true, false, true],
      eudamed_discover_actors: [true, false, true],
      eudamed_references: [true, false, true],
      eudamed_investigate: [false, false, true],
      eudamed_delete_local_data: [false, true, false],
    });
    for (const [name, args] of [
      ['eudamed_devices', { tradeName: 'Example' }],
      ['eudamed_status', {}],
      ['eudamed_actors', { actorId: 'US-MF-000000001' }],
      ['eudamed_discover_actors', { name: 'Example' }],
      ['eudamed_references', {}],
      ['eudamed_investigate', { tradeName: 'Example' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toBeTruthy();
    }
  });
  it('rejects invalid tool calls with the reason as MCP errors', async () => {
    const client = await connect();
    const result = await client.callTool({ name: 'eudamed_devices', arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(
      'At least one device filter or keywords is required.',
    );
    expect(JSON.stringify(result.content)).not.toContain('unexpected integration error');
  });
  it('tells the agent to offer deleting the local data once the user has finished', async () => {
    const client = await connect();
    const instructions = client.getInstructions() ?? '';
    expect(instructions).toMatch(/finished/);
    expect(instructions).toContain('eudamed_delete_local_data');
    expect(instructions).toMatch(/preparing-dataset/);
    expect(instructions).not.toMatch(/^Read-only public EUDAMED/);
  });
  it('serves workflow resources and prompts without fetching private data', async () => {
    const client = await connect();
    const resources = await client.listResources();
    const prompts = await client.listPrompts();
    expect(resources.resources.length).toBe(5);
    expect(prompts.prompts.length).toBe(3);
    for (const resource of resources.resources) {
      const result = await client.readResource({ uri: resource.uri });
      expect('text' in result.contents[0] && result.contents[0].text).toBeTruthy();
    }
    for (const prompt of prompts.prompts) {
      const result = await client.getPrompt({ name: prompt.name, arguments: { query: 'Example' } });
      expect(JSON.stringify(result.messages)).toContain('Example');
    }
  });
});

describe('MCP output boundaries', () => {
  it('retains device evidence and raw fields when reference decoding fails', async () => {
    const client = await connect(async () => new Response('', { status: 400 }));
    const result = await client.callTool({
      name: 'eudamed_devices',
      arguments: { primaryDi: '0001', raw: true },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      referenceError: expect.stringContaining('EUDAMED returned HTTP 400'),
      records: [
        expect.objectContaining({
          raw: expect.objectContaining({ PRIMARY_DI: '0001', TRADE_NAME: 'Example' }),
        }),
      ],
      total: 1,
      dataset: { snapshot: expect.objectContaining({ records: 1 }) },
      localData: { path: shown(client.harness.dir), sizeBytes: expect.any(Number) },
    });
  });
  it('rejects oversized MCP output with actionable guidance', async () => {
    const client = await connect(undefined, {
      rows: [device(1, { PRIMARY_DI: '0001', MEDICAL_PURPOSE: 'x'.repeat(260000) })],
    });
    const result = await client.callTool({
      name: 'eudamed_devices',
      arguments: { primaryDi: '0001', raw: true },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('lower limits');
    expect(JSON.stringify(result.content).length).toBeLessThan(500);
  });
});

describe('investigation report over MCP', () => {
  it('returns concise prose in text content and detailed evidence as structured content', async () => {
    const client = await connect();
    const result = await client.callTool({
      name: 'eudamed_investigate',
      arguments: { primaryDi: '0001' },
    });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      targetEvidence: expect.any(Array),
      portfolioEvidence: expect.any(Array),
      report: expect.stringContaining('EUDAMED investigation'),
    });
    expect(result.content).toEqual([
      expect.objectContaining({ type: 'text', text: expect.stringContaining('Primary DI: 0001') }),
    ]);
  });
  it('propagates MCP cancellation to the active HTTP request', async () => {
    // The device search is local; the manufacturer lookup that follows is the HTTP request.
    let aborted = false;
    let started!: () => void;
    const began = new Promise<void>((r) => {
      started = r;
    });
    const client = await connect(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          started();
          init!.signal!.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('stop'));
          });
        }),
      { rows: [device(1, { PRIMARY_DI: '0001', MF_SRN: 'US-MF-000000001' })] },
    );
    const controller = new AbortController();
    const call = expect(
      client.callTool(
        { name: 'eudamed_investigate', arguments: { primaryDi: '0001' } },
        undefined,
        { signal: controller.signal },
      ),
    ).rejects.toThrow();
    await began;
    controller.abort();
    await call;
    await new Promise((r) => setTimeout(r, 10));
    expect(aborted).toBe(true);
  });
});

it('returns CODE-scoped decoded labels alongside raw IDs over MCP', async () => {
  const client = await connect(
    async () =>
      new Response(
        JSON.stringify({
          value: [
            { CODE: 'RISK_CLASS_ID', ID: -10, LANGUAGE: 'en', VALUE: 'Class III' },
            { CODE: 'PLACED_ON_THE_MARKET_ID', ID: -10, LANGUAGE: 'en', VALUE: 'Antarctica' },
          ],
        }),
      ),
    { rows: [device(1, { PRIMARY_DI: '0001', RISK_CLASS_ID: -10, PLACED_ON_THE_MARKET_ID: -10 })] },
  );
  const result = await client.callTool({
    name: 'eudamed_devices',
    arguments: { riskClass: 'Class III' },
  });
  expect(result.isError).not.toBe(true);
  expect(result.structuredContent).toMatchObject({
    records: [
      {
        decoded: {
          RISK_CLASS_ID: { id: -10, label: 'Class III' },
          PLACED_ON_THE_MARKET_ID: { id: -10, label: 'Antarctica' },
        },
      },
    ],
  });
});

describe('local device data over MCP', () => {
  it('answers with progress, not an error or an empty result, while the first download runs', async () => {
    const client = await connect(undefined, { ready: false });
    for (const [name, args] of [
      ['eudamed_devices', { tradeName: 'Example' }],
      ['eudamed_investigate', { tradeName: 'Example' }],
    ] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({
        status: 'preparing-dataset',
        retryAfterSeconds: 60,
        update: { startedBy: 'this-session' },
        localData: { path: shown(client.harness.dir) },
      });
      expect(JSON.stringify(result.content)).toContain('this is not an empty result');
      // The account's home folder never appears in results.
      expect(JSON.stringify(result)).not.toContain(process.env.HOME!);
      expect(result.structuredContent).not.toHaveProperty('records');
    }
    await client.harness.dataset.backgroundSync;
    const ready = await client.callTool({
      name: 'eudamed_devices',
      arguments: { tradeName: 'Example' },
    });
    expect(ready.structuredContent).toMatchObject({ total: 1 });
  });

  it('waits for the first download while sending progress when the client asks for progress', async () => {
    // Slow the full download, so the wait spans several progress updates.
    const client = await connect(undefined, {
      ready: false,
      wrapBulk: (bulk) => async (input, init) => {
        if (!new Headers(init?.headers).get('range'))
          await new Promise((resolve) => setTimeout(resolve, 150));
        return bulk(input, init);
      },
    });
    const updates: { progress: number; total?: number; message?: string }[] = [];
    const result = await client.callTool(
      { name: 'eudamed_devices', arguments: { tradeName: 'Example' } },
      undefined,
      { onprogress: (update) => void updates.push(update) },
    );
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ total: 1 });
    expect(result.structuredContent).not.toHaveProperty('status');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    expect(updates.every((u) => u.total === 100 && typeof u.message === 'string')).toBe(true);
    for (let i = 1; i < updates.length; i++)
      expect(updates[i].progress).toBeGreaterThan(updates[i - 1].progress);
    expect(updates.at(-1)).toMatchObject({ progress: 100 });
    expect(updates[0].message).toMatch(/EUDAMED/);
  });

  it('answers at once when the progress wait is turned off, even if the client asks for progress', async () => {
    const client = await connect(undefined, { ready: false, config: { progressWaitMs: 0 } });
    const updates: unknown[] = [];
    const result = await client.callTool(
      { name: 'eudamed_devices', arguments: { tradeName: 'Example' } },
      undefined,
      { onprogress: (update) => void updates.push(update) },
    );
    expect(result.structuredContent).toMatchObject({ status: 'preparing-dataset' });
    expect(updates).toEqual([]);
    await client.harness.dataset.backgroundSync;
  });

  it('stops waiting at the configured limit and says the data is still being prepared', async () => {
    // A download that never delivers, until the test closes the dataset.
    const client = await connect(undefined, {
      ready: false,
      config: { progressWaitMs: 100 },
      wrapBulk: (bulk) => async (input, init) => {
        if (new Headers(init?.headers).get('range')) return bulk(input, init);
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        );
      },
    });
    const updates: unknown[] = [];
    const started = Date.now();
    const result = await client.callTool(
      { name: 'eudamed_devices', arguments: { tradeName: 'Example' } },
      undefined,
      { onprogress: (update) => void updates.push(update) },
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.structuredContent).toMatchObject({ status: 'preparing-dataset' });
    expect(updates.length).toBeGreaterThanOrEqual(1);
    await client.harness.dataset.close();
  });

  it('deletes the local data only when confirmed, and fetches it again on the next search', async () => {
    const client = await connect();
    const { dir, dataset } = client.harness;
    const refused = await client.callTool({ name: 'eudamed_delete_local_data', arguments: {} });
    expect(refused.isError).toBe(true);
    expect(readdirSync(dir).length).toBeGreaterThan(0);
    const deleted = await client.callTool({
      name: 'eudamed_delete_local_data',
      arguments: { confirm: true },
    });
    expect(deleted.isError).not.toBe(true);
    expect(deleted.structuredContent).toMatchObject({
      status: 'deleted',
      path: shown(dir),
      freedBytes: expect.any(Number),
      deleted: expect.arrayContaining(['manifest.json']),
    });
    expect((deleted.structuredContent as { freedBytes: number }).freedBytes).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(false);
    const next = await client.callTool({
      name: 'eudamed_devices',
      arguments: { tradeName: 'Example' },
    });
    expect(next.structuredContent).toMatchObject({ status: 'preparing-dataset' });
    await dataset.backgroundSync;
  });
});

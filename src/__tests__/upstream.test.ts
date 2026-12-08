import { expect, it } from 'vitest';
import { EudamedClient } from '../client.js';
import { readConfig } from '../config.js';
import { normalizeDevice } from '../evidence.js';
const refs = [
  { CODE: 'RISK_CLASS_ID', ID: -10, LANGUAGE: 'en', VALUE: 'Class III' },
  { CODE: 'PLACED_ON_THE_MARKET_ID', ID: -10, LANGUAGE: 'en', VALUE: 'Antarctica' },
];
const actorId = 'US-MF-000000001';
const ok = (value: unknown[]) => new Response(JSON.stringify({ value }));
function api(fetch: typeof globalThis.fetch) {
  return new EudamedClient({ ...readConfig({}), maxRetries: 0 }, { fetch });
}
it('preserves HTTP evidence without treating 404 as an empty result', async () => {
  const client = api(async () => new Response(' Data not found ', { status: 404 }));
  const error = await client.actors({ actorId }).catch((e: unknown) => e);
  expect(error).toMatchObject({
    status: 404,
    details: {
      sourceUrl: expect.stringContaining(`ACTOR_ID=${actorId}`),
      responseBody: ' Data not found ',
      bodyTruncated: false,
      retrievedAt: expect.any(String),
    },
    message: expect.stringContaining('This is a failed request, not an empty search.'),
  });
  // The retired per-device endpoint's advice no longer applies to actor or reference requests.
  expect((error as Error).message).not.toContain('Manual device search');
});
it('rejects unknown risk class labels before searching devices', async () => {
  await expect(api(async () => ok(refs)).devices({ riskClass: 'Class nonsense' })).rejects.toThrow(
    /risk class/i,
  );
});
it('keeps equal IDs in different reference categories separate', () => {
  const result = normalizeDevice(
    { PRIMARY_DI: '0001', RISK_CLASS_ID: -10, PLACED_ON_THE_MARKET_ID: -10 },
    refs,
  );
  expect(result.decoded.RISK_CLASS_ID).toEqual({ id: -10, label: 'Class III', status: 'resolved' });
  expect(result.decoded.PLACED_ON_THE_MARKET_ID.label).toBe('Antarctica');
});
it('bounds error bodies and retains status and truncation evidence', async () => {
  const client = api(async () => new Response('x'.repeat(10000), { status: 404 }));
  await expect(client.actors({ actorId })).rejects.toMatchObject({
    status: 404,
    details: { responseBody: 'x'.repeat(4096), bodyTruncated: true },
  });
});
it('rejects ambiguous class labels and wrong-category labels', async () => {
  for (const rows of [[...refs, { ...refs[0], ID: -11 }], [refs[1]]]) {
    await expect(
      api(async () => ok(rows)).devices({
        riskClass: rows.length === 1 ? 'Antarctica' : 'Class III',
      }),
    ).rejects.toThrow(/risk class/i);
  }
});
it('rejects malformed category IDs before any I/O', async () => {
  const urls: string[] = [];
  const client = api(async (url) => {
    urls.push(String(url));
    return ok([]);
  });
  for (const args of [
    { applicableLegislationId: 1.5 },
    { specialDeviceTypeId: NaN },
    { nomenclatureCode: ' ' },
  ])
    await expect(client.devices(args)).rejects.toThrow();
  expect(urls).toEqual([]);
});
it('rejects unsafe numeric strings and incomplete reference label resolution', async () => {
  await expect(
    api(async () => ok([])).devices({ riskClass: '999999999999999999999999' }),
  ).rejects.toThrow();
  const client = new EudamedClient(
    { ...readConfig({}), maxPages: 1 },
    {
      fetch: async (url) => {
        const next = new URL(String(url));
        next.searchParams.set('$after', 'cursor');
        return new Response(JSON.stringify({ value: refs, nextLink: next.href }));
      },
    },
  );
  await expect(client.devices({ riskClass: 'Class III' })).rejects.toThrow(/incomplete/i);
});
it('preserves received HTTP status and partial body when the error stream breaks', async () => {
  let reads = 0;
  const client = api(
    async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            if (reads++ === 0) controller.enqueue(new TextEncoder().encode('Data not found'));
            else controller.error(new Error('private transport detail'));
          },
        }),
        { status: 404 },
      ),
  );
  await expect(client.actors({ actorId })).rejects.toMatchObject({
    code: 'HTTP',
    status: 404,
    details: {
      sourceUrl: expect.stringContaining(`ACTOR_ID=${actorId}`),
      responseBody: 'Data not found',
      bodyReadFailed: true,
    },
  });
});

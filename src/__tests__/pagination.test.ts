import { expect, it } from 'vitest';
import { EudamedClient } from '../client.js';
import { readConfig } from '../config.js';
function clientWith(pages: unknown[], maxPages = 10) {
  const urls: string[] = [];
  const client = new EudamedClient(
    { ...readConfig({}), maxPages },
    {
      fetch: async (input) => {
        urls.push(String(input));
        return new Response(JSON.stringify(pages.shift()));
      },
    },
  );
  return { client, urls };
}
const actorId = 'US-MF-000000001';
const next =
  'https://api.datalake.sante.service.ec.europa.eu/eudamed/actors?ACTOR_ID=US-MF-000000001&format=json&api-version=v1.0&%24after=cursor';
it('follows nextLink and preserves observation and cache pagination metadata', async () => {
  const { client, urls } = clientWith([
    { value: [{ ACTOR_ID: actorId, NAME: 'Page one' }], nextLink: next },
    { value: [{ ACTOR_ID: actorId, NAME: 'Page two' }] },
  ]);
  const result = await client.actors({ actorId });
  expect(result.records).toHaveLength(2);
  expect(urls[1]).toBe(next);
  expect(result.provenance.pagination).toMatchObject({ pagesFetched: 2, complete: true });
  const cached = await client.actors({ actorId });
  expect(cached.provenance.pagination).toEqual(result.provenance.pagination);
  expect(cached.provenance.cacheHit).toBe(true);
});
it('keeps cached evidence intact when the first caller edits its pagination', async () => {
  const { client, urls } = clientWith([
    { value: [{ ACTOR_ID: actorId, NAME: 'Page one' }], nextLink: next },
    { value: [{ ACTOR_ID: actorId, NAME: 'Page two' }] },
  ]);
  const result = await client.actors({ actorId });
  result.provenance.pagination.pagesFetched = 1;
  result.provenance.pagination.complete = false;
  result.provenance.pagination.pageUrls.pop();

  const cached = await client.actors({ actorId });
  expect(cached.provenance.cacheHit).toBe(true);
  expect(cached.provenance.pagination).toEqual({
    pagesFetched: 2,
    complete: true,
    pageUrls: [urls[0], next],
  });
  expect(cached.provenance.warnings.join(' ')).not.toMatch(/page limit/i);
});
it.each([
  'https://evil.example/actors',
  'https://api.datalake.sante.service.ec.europa.eu/other',
  'https://user:pass@api.datalake.sante.service.ec.europa.eu/eudamed/actors',
])('rejects unsafe continuation %s before fetching it', async (nextLink) => {
  const { client, urls } = clientWith([{ value: [{ ACTOR_ID: actorId }], nextLink }]);
  await expect(client.actors({ actorId })).rejects.toThrow(/continuation/i);
  expect(urls).toHaveLength(1);
});
it('returns bounded results with incomplete pagination rather than claiming a complete search', async () => {
  const { client, urls } = clientWith([{ value: [{ ACTOR_ID: actorId }], nextLink: next }], 1);
  const result = await client.actors({ actorId });
  expect(urls).toHaveLength(1);
  expect(result.provenance.pagination).toMatchObject({ pagesFetched: 1, complete: false });
  expect(result.provenance.warnings.join(' ')).toMatch(/page limit/i);
});
it('rejects looping continuation links', async () => {
  const { client } = clientWith([
    { value: [], nextLink: next },
    { value: [], nextLink: next },
  ]);
  await expect(client.actors({ actorId })).rejects.toThrow(/continuation/i);
});

it.each([
  next.replace('ACTOR_ID=US-MF-000000001', 'ACTOR_ID=US-MF-000000002'),
  `${next}&ACTOR_ID=US-MF-000000002`,
  `${next}&api-version=v9.0`,
  `${next}&NAME=Example`,
  `${next}&%24after=other`,
])(
  'rejects a continuation link that changes or duplicates a query parameter: %s',
  async (nextLink) => {
    const { client, urls } = clientWith([
      { value: [], nextLink },
      { value: [{ ACTOR_ID: 'US-MF-000000002' }] },
    ]);
    await expect(client.actors({ actorId })).rejects.toThrow(/Changed query/);
    expect(urls).toHaveLength(1);
  },
);
it('does not cache a partially fetched query when a subsequent page fails', async () => {
  let calls = 0;
  const client = new EudamedClient(
    { ...readConfig({}), maxRetries: 0 },
    {
      fetch: async () => {
        calls++;
        return calls === 1
          ? new Response(JSON.stringify({ value: [{ ACTOR_ID: actorId }], nextLink: next }))
          : new Response('', { status: 503 });
      },
    },
  );
  await expect(client.actors({ actorId })).rejects.toThrow('HTTP 503');
  await expect(client.actors({ actorId })).rejects.toThrow('HTTP 503');
  expect(calls).toBe(3);
});
it('exposes incomplete actor and reference pagination in the investigation report', async () => {
  const { investigate } = await import('../investigation.js');
  const { snapshotClient } = await import('./helpers/snapshot-client.js');
  const { device } = await import('./helpers/dataset-fixture.js');
  const { client } = await snapshotClient({
    rows: [device(1, { PRIMARY_DI: '0001', MF_SRN: actorId })],
    config: { maxPages: 1 },
    fetch: async (input) => {
      const u = new URL(String(input));
      u.searchParams.set('$after', 'cursor');
      return new Response(JSON.stringify({ value: [], nextLink: u.toString() }));
    },
  });
  const result = await investigate(client, { primaryDi: '0001' });
  expect(result.limits.incompletePaginationQueries).toHaveLength(2);
  expect(result.limits.incompletePaginationQueries.join(' ')).toMatch(/\/actors\?.*\/reference\?/);
  expect(result.report).toContain('2 queries stopped at the page limit');
});

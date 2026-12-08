import { describe, expect, it } from 'vitest';
import { EudamedError } from '../errors.js';
import { DatasetNotReadyError } from '../dataset/dataset.js';
import { localQueryRunner, type OpenQueries } from '../dataset/runners.js';
import { investigate } from '../investigation.js';
import { device } from './helpers/dataset-fixture.js';
import { snapshotClient } from './helpers/snapshot-client.js';

const unreadable: OpenQueries = () => ({
  run: async () => {
    throw new EudamedError('DATASET', 'Local device snapshot is unreadable.');
  },
  close: async () => undefined,
});
/** Fails only the queries whose serialized form contains `needle`. */
const failingWhen =
  (needle: string): OpenQueries =>
  (path) => {
    const local = localQueryRunner(path);
    return {
      run: async (query, signal) => {
        if (JSON.stringify(query).includes(needle))
          throw new EudamedError('DATASET', 'Local device query failed.');
        return local.run(query, signal);
      },
      close: () => local.close(),
    };
  };
const actorsAnswer: typeof fetch = async (input) =>
  new Response(
    JSON.stringify({
      value: String(input).includes('/actors') ? [{ ACTOR_ID: 'GB-MF-000017972' }] : [],
    }),
  );

describe('investigations over the local snapshot', () => {
  it('stops and reports that the data is being prepared rather than returning a partial investigation', async () => {
    const { client, dataset } = await snapshotClient({ ready: false });
    const error = await investigate(client, { tradeName: 'Example' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatasetNotReadyError);
    await dataset.backgroundSync;
  });

  it('checks dataset health when every device search fails on the local data', async () => {
    const { client } = await snapshotClient({ openQueries: unreadable, fetch: actorsAnswer });
    const result = await investigate(client, { tradeName: 'Example', primaryDi: '0001' });
    expect(result.status).toBe('partial');
    expect(result.datasetHealth?.status).toBe('local-data-unreadable');
    expect(result.report).toContain('Dataset health: local-data-unreadable');
    expect(result.failures.map((f) => f.step)).toEqual([
      'device-search:primaryDi',
      'device-search:tradeName',
    ]);
  });

  it('does not check dataset health when another device search succeeded', async () => {
    const { client } = await snapshotClient({
      openQueries: failingWhen('"tradeName"'),
      fetch: actorsAnswer,
    });
    const result = await investigate(client, {
      tradeName: 'Example',
      primaryDi: '00000000000001',
    });
    expect(result.failures.map((f) => f.step)).toEqual(['device-search:tradeName']);
    expect(result.datasetHealth).toBeNull();
  });

  it('does not check dataset health for a successful search with no match', async () => {
    const { client, urls } = await snapshotClient({ fetch: actorsAnswer });
    const result = await investigate(client, { tradeName: 'Nothing like this' });
    expect(result.status).toBe('completed');
    expect(result.identityStatus).toBe('not-found');
    expect(result.datasetHealth).toBeNull();
    expect(urls.some((url) => url.pathname.endsWith('/actors'))).toBe(false);
  });

  it('matches names whole but ignores case and accents, without reporting a false conflict', async () => {
    const { client } = await snapshotClient({
      rows: [device(1, { TRADE_NAME: 'Dermoscope Médical', DEVICE_NAME: 'Łódź imager' })],
    });
    const result = await investigate(client, {
      tradeName: 'dermoscope medical',
      deviceName: 'LODZ IMAGER',
    });
    expect(result.identityStatus).toBe('candidate');
    expect(result.conflicts).toEqual([]);
    const partial = await investigate(client, { tradeName: 'dermoscope' });
    expect(partial.identityStatus).toBe('not-found');
  });

  it('names the snapshot and the local query in the report instead of an API URL', async () => {
    const { client } = await snapshotClient({ rows: [device(1, { TRADE_NAME: 'Example' })] });
    const result = await investigate(client, { primaryDi: '00000000000001' });
    expect(result.deviceSnapshot).toMatchObject({ records: 1, etag: '"fixture-1"' });
    expect(result.report).toContain(
      'Device data: EUDAMED public daily extract last modified Tue, 08 Dec 2026 05:30:33 GMT (1 devices), searched on this computer.',
    );
    expect(result.report).toContain('local query: PRIMARY\\_DI = "00000000000001"');
    expect(result.report).not.toContain('/eudamed/udi');
    expect(result.report).not.toContain('Upstream coverage: unknown');
  });

  it('lists locally truncated searches by their local query', async () => {
    const { client } = await snapshotClient({
      rows: [1, 2, 3].map((i) => device(i, { TRADE_NAME: 'Example' })),
    });
    const result = await investigate(client, { tradeName: 'Example', maxDevices: 2 });
    expect(result.limits.locallyTruncatedQueries).toEqual([
      'TRADE_NAME = "Example"; offset 0, limit 2',
      'MF_SRN = "US-MF-000000001"; offset 0, limit 2',
    ]);
  });
});

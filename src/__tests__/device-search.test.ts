import { describe, expect, it } from 'vitest';
import { DatasetNotReadyError } from '../dataset/dataset.js';
import { device, gzipDevices, searchFixture } from './helpers/dataset-fixture.js';
import { bulkUrl, snapshotClient, snapshotClock, snapshotEtag } from './helpers/snapshot-client.js';

const ids = (result: { records: { ID?: unknown }[] }) => result.records.map((r) => r.ID);
const sortedIds = (result: { records: { ID?: unknown }[] }) =>
  ids(result).sort((a, b) => Number(a) - Number(b));
const references = [
  { CODE: 'RISK_CLASS_ID', ID: -10, LANGUAGE: 'en', VALUE: 'Class III' },
  { CODE: 'PLACED_ON_THE_MARKET_ID', ID: -11, LANGUAGE: 'en', VALUE: 'Class III' },
];
const referenceFetch: typeof fetch = async () =>
  new Response(JSON.stringify({ value: references }));

describe('device search over the local snapshot', () => {
  it('matches names anywhere by default and whole names only with exact=true', async () => {
    const { client } = await snapshotClient();
    expect(ids(await client.devices({ tradeName: 'SKIN' }))).toEqual([2, 4]);
    expect(ids(await client.devices({ tradeName: ' skinny  FIT ', exact: true }))).toEqual([2]);
    expect(ids(await client.devices({ tradeName: 'skin', exact: true }))).toEqual([]);
    expect(ids(await client.devices({ deviceName: 'lesion' }))).toEqual([1]);
  });

  it('finds a manufacturer by part of its name, ignoring case and accents', async () => {
    const { client } = await snapshotClient();
    expect(ids(await client.devices({ manufacturerName: 'LODZ medical' }))).toEqual([3]);
    expect(ids(await client.devices({ manufacturerName: 'lodz', exact: true }))).toEqual([]);
  });

  it('searches keywords as word prefixes across all text fields, or only the chosen ones', async () => {
    const { client } = await snapshotClient();
    // Device name (1), trade-name prefix (2) and intended purpose (3); never mid-word (4).
    expect(sortedIds(await client.devices({ keywords: 'skin' }))).toEqual([1, 2, 3]);
    expect(
      ids(await client.devices({ keywords: 'skin', keywordFields: ['medicalPurpose'] })),
    ).toEqual([3]);
    expect(ids(await client.devices({ keywords: 'protect skin patients' }))).toEqual([3]);
  });

  it('treats nomenclatureCode as an EMDN prefix unless exact=true', async () => {
    const { client } = await snapshotClient();
    expect(ids(await client.devices({ nomenclatureCode: 'z1204' }))).toEqual([1, 5]);
    expect(ids(await client.devices({ nomenclatureCode: 'Z120402', exact: true }))).toEqual([5]);
    expect(ids(await client.devices({ nomenclatureCode: 'Z1204', exact: true }))).toEqual([]);
  });

  it('combines filters and always matches identifiers whole', async () => {
    const { client } = await snapshotClient();
    expect(
      sortedIds(await client.devices({ manufacturerSrn: 'US-MF-000000001', keywords: 'skin' })),
    ).toEqual([1, 2]);
    expect(ids(await client.devices({ primaryDi: ' 00000000000001 ' }))).toEqual([1]);
    expect(ids(await client.devices({ primaryDi: '0000000000000' }))).toEqual([]);
    expect(ids(await client.devices({ basicUdi: 'basic-5' }))).toEqual([5]);
    expect(ids(await client.devices({ reference: 'REF-6', exact: true }))).toEqual([6]);
  });

  it('reports the exact total, pages with offset and summarises every match', async () => {
    const { client } = await snapshotClient();
    const first = await client.devices({ manufacturerSrn: 'US-MF-000000001', limit: 2 });
    expect(ids(first)).toEqual([1, 2]);
    expect(first.total).toBe(4);
    expect(first.provenance).toMatchObject({
      matched: 4,
      returned: 2,
      truncated: true,
      locallyTruncated: true,
    });
    expect(first.facets).toEqual({
      manufacturers: [{ srn: 'US-MF-000000001', name: 'Example Medical Ltd', count: 4 }],
      riskClasses: [
        { id: -1, count: 2 },
        { id: -11, count: 1 },
        { id: -10, count: 1 },
      ],
    });
    expect(first.provenance.warnings.join(' ')).toContain('Showing 1-2 of 4 matches');
    const last = await client.devices({ manufacturerSrn: 'US-MF-000000001', limit: 2, offset: 2 });
    expect(ids(last)).toEqual([4, 5]);
    expect(last.offset).toBe(2);
    expect(last.provenance.truncated).toBe(false);
    expect(last.provenance.warnings.join(' ')).not.toContain('Showing');
  });

  it('records the local snapshot as provenance instead of a query URL', async () => {
    const { client } = await snapshotClient();
    const result = await client.devices({ tradeName: 'skin', limit: 5 });
    expect(result.provenance).toMatchObject({
      sourceUrl: bulkUrl,
      retrievedAt: '2026-12-08T09:00:00.000Z',
      coverage: 'public-extract-snapshot',
      returnedByApi: 2,
      pagination: { pagesFetched: 0, complete: true, pageUrls: [] },
      snapshot: { etag: snapshotEtag, lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT', records: 6 },
      localQuery: 'TRADE_NAME contains "skin"; offset 0, limit 5',
    });
    expect(result.dataset.snapshot.records).toBe(6);
    expect(result.dataset.update.state).toBe('current');
    expect(result.localData.sizeBytes).toBeGreaterThan(0);
    expect(result.provenance.warnings.join(' ')).toContain('EUDAMED public daily extract');
    expect(JSON.stringify(result)).not.toContain('/eudamed/udi');
    expect(result.provenance.coverage).not.toBe('unknown');
  });

  it('describes every kind of filter in the local query', async () => {
    const { client } = await snapshotClient({ fetch: referenceFetch });
    const result = await client.devices({
      primaryDi: '00000000000001',
      riskClass: 'Class III',
      nomenclatureCode: 'Z12',
      manufacturerName: 'example',
      keywords: 'skin',
      keywordFields: ['deviceName', 'medicalPurpose'],
    });
    expect(result.provenance.localQuery).toBe(
      'PRIMARY_DI = "00000000000001" AND RISK_CLASS_ID = -10 AND NOMENCLATURE_CODE starts with "Z12" AND MF_NAME contains "example" AND keywords "skin" in DEVICE_NAME, MEDICAL_PURPOSE; offset 0, limit 20',
    );
    expect(ids(result)).toEqual([1]);
  });

  it('says that no match in the snapshot is not proof of absence', async () => {
    const { client } = await snapshotClient();
    const result = await client.devices({ tradeName: 'nothing like this' });
    expect(result.total).toBe(0);
    expect(result.facets).toBeNull();
    expect(result.provenance.warnings.join(' ')).toMatch(/does not prove absence/);
    expect(result.nextSteps.join(' ')).toMatch(/looser search/i);
  });

  it('requires a filter or keywords before it touches the device data', async () => {
    const { client, server } = await snapshotClient({ ready: false });
    for (const input of [
      {},
      { offset: 5 },
      { keywordFields: ['medicalPurpose' as const] },
      { tradeName: 'x', keywordFields: ['medicalPurpose' as const] },
      { keywords: '   ' },
      { tradeName: ' ' },
    ])
      await expect(client.devices(input)).rejects.toThrow();
    expect(server.requests).toHaveLength(0);
  });

  it('rejects keywords without a letter or digit', async () => {
    const { client } = await snapshotClient();
    await expect(client.devices({ keywords: '"*' })).rejects.toThrow(/letter or digit/);
  });

  it('resolves a risk class label through reference data, then filters on its ID', async () => {
    const { client, urls } = await snapshotClient({ fetch: referenceFetch });
    const result = await client.devices({ riskClass: 'class iii' });
    expect(ids(result)).toEqual([1]);
    expect(result.filterReferenceProvenance).not.toBeNull();
    const before = urls.length;
    expect(ids(await client.devices({ riskClass: -11 }))).toEqual([5]);
    expect(ids(await client.devices({ riskClass: '-11' }))).toEqual([5]);
    expect(urls).toHaveLength(before);
  });

  it('filters numeric categories by exact value', async () => {
    const { client } = await snapshotClient({
      rows: [
        device(1, { SPECIAL_DEVICE_TYPE_ID: 7, APPLICABLE_LEGISLATION_ID: 0 }),
        device(2, { SPECIAL_DEVICE_TYPE_ID: 7, APPLICABLE_LEGISLATION_ID: -2 }),
        device(3, { SPECIAL_DEVICE_TYPE_ID: 8, APPLICABLE_LEGISLATION_ID: 0 }),
      ],
    });
    expect(
      ids(await client.devices({ specialDeviceTypeId: 7, applicableLegislationId: 0 })),
    ).toEqual([1]);
  });

  it('does not match a missing name to the literal text "undefined" or "null"', async () => {
    const { client } = await snapshotClient({ rows: [device(1, { TRADE_NAME: null })] });
    for (const tradeName of ['undefined', 'null'])
      for (const exact of [true, false])
        expect((await client.devices({ tradeName, exact })).records).toEqual([]);
  });

  it('keeps leading zeroes and the original record fields', async () => {
    const { client } = await snapshotClient({
      rows: [device(1, { PRIMARY_DI: '000123', TRADE_NAME: 'Example' })],
    });
    const result = await client.devices({ tradeName: 'example', exact: true });
    expect(result.records[0]).toMatchObject({ PRIMARY_DI: '000123', TRADE_NAME: 'Example' });
  });

  it('reports a preparing dataset, and starts it, when nothing has been downloaded yet', async () => {
    const { client, dataset } = await snapshotClient({ ready: false });
    const error = await client.devices({ tradeName: 'skin' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatasetNotReadyError);
    expect((error as DatasetNotReadyError).readiness.state).toBe('preparing');
    expect(dataset.backgroundSync).not.toBeNull();
    await dataset.backgroundSync;
    expect(ids(await client.devices({ tradeName: 'skin' }))).toEqual([2, 4]);
  });

  it('stops before querying when the request is already cancelled', async () => {
    const { client } = await snapshotClient();
    await expect(
      client.devices({ tradeName: 'skin' }, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
  });
});

describe('freshness of device results', () => {
  const nextMorning = Date.parse('2026-12-09T09:00:00Z');
  const warnings = (result: { provenance: { warnings: string[] } }) =>
    result.provenance.warnings.join(' ');

  it('answers from the previous snapshot while the newer daily file is prepared, then switches', async () => {
    let clock = snapshotClock;
    const { client, server, dataset } = await snapshotClient({ now: () => clock });
    server.publish(
      gzipDevices([...searchFixture, device(7, { TRADE_NAME: 'Skin Seven' })]),
      '"v2"',
    );
    clock = nextMorning;
    const during = await client.devices({ tradeName: 'skin' });
    expect(ids(during)).toEqual([2, 4]);
    expect(['checking', 'downloading', 'indexing']).toContain(during.dataset.update.state);
    expect(warnings(during)).toMatch(/these results use the snapshot above/);
    await dataset.backgroundSync;
    const after = await client.devices({ tradeName: 'skin' });
    expect(ids(after)).toEqual([2, 4, 7]);
    expect(after.provenance.snapshot?.etag).toBe('"v2"');
    expect(warnings(after)).not.toMatch(/snapshot above/);
  });

  it('says when an update failed and the results come from the previous snapshot', async () => {
    let clock = snapshotClock;
    const { client, server, dataset } = await snapshotClient({ now: () => clock });
    server.publish(gzipDevices([device(1)]), '"too-small"');
    clock = nextMorning;
    await client.devices({ tradeName: 'skin' });
    await dataset.backgroundSync;
    const result = await client.devices({ tradeName: 'skin' });
    expect(result.dataset.update.state).toBe('failed');
    expect(warnings(result)).toMatch(
      /Updating to a newer EUDAMED daily file failed \(.*fewer records/,
    );
    expect(result.provenance.snapshot?.etag).toBe(snapshotEtag);
  });

  it('says when it could not check for a newer file', async () => {
    let clock = snapshotClock;
    const { client, server } = await snapshotClient({ now: () => clock });
    server.status = 503;
    clock = nextMorning;
    const result = await client.devices({ tradeName: 'skin' });
    expect(result.dataset.update.state).toBe('not-checked');
    expect(warnings(result)).toMatch(/Could not check EUDAMED for a newer daily file \(.*HTTP 503/);
    expect(ids(result)).toEqual([2, 4]);
  });

  it('says when automatic updates are off', async () => {
    const { client } = await snapshotClient({ autoSync: false });
    const result = await client.devices({ tradeName: 'skin' });
    expect(warnings(result)).toMatch(/Automatic daily updates are off/);
  });

  it('adds no freshness warning when the snapshot is current', async () => {
    const { client } = await snapshotClient();
    const result = await client.devices({ tradeName: 'skin' });
    expect(result.dataset.update.state).toBe('current');
    expect(warnings(result)).not.toMatch(/snapshot above|Could not check|updates are off/);
  });
});

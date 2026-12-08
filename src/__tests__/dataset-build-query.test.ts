import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { buildSnapshot, explainSqliteError, tooManyRejected } from '../dataset/build.js';
import { explainQuery, openSnapshot, runQuery, type DeviceQuery } from '../dataset/query.js';
import { device, gzipDevices, gzipLines, searchFixture } from './helpers/dataset-fixture.js';

let dir: string;
let db: DatabaseSync;
const ids = (query: Partial<DeviceQuery>) =>
  runQuery(db, { limit: 100, offset: 0, ...query })
    .rows.map((row) => row.ID)
    .sort();

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'eudamed-build-'));
  const gz = join(dir, 'input.json.gz');
  writeFileSync(
    gz,
    gzipDevices(
      [
        ...searchFixture,
        { ...device(7), NEW_COLUMN: 'later attribute' },
        // Siblings and a parent of Z1204 that a prefix search for Z1204 must not include.
        device(10, { NOMENCLATURE_CODE: 'Z1205' }),
        device(11, { NOMENCLATURE_CODE: 'Z13' }),
        // A category ID published as text must still match its number.
        { ...device(12), SPECIAL_DEVICE_TYPE_ID: '8' } as unknown as ReturnType<typeof device>,
      ],
      [
        JSON.stringify({ ...device(8), PRIMARY_DI: null, BASIC_UDI: null, UUID: null, ID: null }),
        '{"ID": 9, "TRADE_NAME": "truncated',
      ],
    ),
  );
  const result = await buildSnapshot(gz, join(dir, 'snapshot.sqlite'));
  expect(result).toMatchObject({ records: 10, rejected: 2, unknownColumns: ['NEW_COLUMN'] });
  db = openSnapshot(join(dir, 'snapshot.sqlite'));
});
afterAll(() => {
  db?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe('identifiers', () => {
  it('match trimmed and case-insensitively, keeping raw values intact', () => {
    expect(ids({ equals: { PRIMARY_DI: ' 00000000000001 ' } })).toEqual([1]);
    expect(ids({ equals: { BASIC_UDI: 'basic-3' } })).toEqual([3]);
    const row = runQuery(db, { equals: { PRIMARY_DI: '00000000000005' }, limit: 1, offset: 0 })
      .rows[0];
    expect(row.PRIMARY_DI).toBe('00000000000005');
    expect(row.NOMENCLATURE_CODE).toBe(' Z120402');
    expect(row).not.toHaveProperty('MF_ACTOR_NAMES');
  });
});

describe('keywords', () => {
  it('match whole words and word prefixes across all text fields, not mid-word', () => {
    // 1: device name "Skin ...", 2: trade name "Skinny", 3: intended purpose; 4 "Maskintech" is mid-word.
    expect(ids({ keywords: { text: 'skin' } })).toEqual([1, 2, 3]);
  });
  it('can be limited to the intended purpose', () => {
    expect(ids({ keywords: { text: 'SKIN', fields: ['medicalPurpose'] } })).toEqual([3]);
  });
  it('require every word', () => {
    expect(ids({ keywords: { text: 'skin imaging' } })).toEqual([1]);
  });
  it('fold Greek case and accents', () => {
    expect(ids({ keywords: { text: 'δερμα' } })).toEqual([6]);
    expect(ids({ keywords: { text: 'ΣΥΣΤΗΜΑ' } })).toEqual([6]);
  });
  it('reject text without letters or digits', () => {
    expect(() => runQuery(db, { keywords: { text: ' ;; ' }, limit: 1, offset: 0 })).toThrow(
      /letter or digit/,
    );
  });
});

describe('names', () => {
  it('contains matches substrings, including mid-word', () => {
    expect(ids({ names: { tradeName: { value: 'SKIN', mode: 'contains' } } })).toEqual([2, 4]);
  });
  it('exact requires the whole normalized name', () => {
    expect(ids({ names: { tradeName: { value: ' skinny  FIT ', mode: 'exact' } } })).toEqual([2]);
    expect(ids({ names: { tradeName: { value: 'skinny', mode: 'exact' } } })).toEqual([]);
  });
  it('fold accents and letters without decompositions in manufacturer names', () => {
    expect(
      ids({ names: { manufacturerName: { value: 'lodz medical', mode: 'contains' } } }),
    ).toEqual([3]);
  });
});

describe('categories', () => {
  it('treat EMDN codes as a hierarchy by default', () => {
    expect(ids({ emdn: { code: 'z1204', mode: 'prefix' } })).toEqual([1, 5]);
    expect(ids({ emdn: { code: 'Z12', mode: 'prefix' } })).toEqual([1, 10, 5]);
    expect(ids({ emdn: { code: 'Z12040192', mode: 'exact' } })).toEqual([1]);
    expect(ids({ emdn: { code: 'Z1204', mode: 'exact' } })).toEqual([]);
  });
  it('combine numeric IDs with other filters', () => {
    expect(ids({ numbers: { RISK_CLASS_ID: -10 } })).toEqual([1]);
    expect(ids({ numbers: { RISK_CLASS_ID: -1 }, keywords: { text: 'skin' } })).toEqual([2, 3]);
    expect(ids({ numbers: { SPECIAL_DEVICE_TYPE_ID: 7 } })).toEqual([1]);
    expect(ids({ numbers: { SPECIAL_DEVICE_TYPE_ID: 8 } })).toEqual([12]);
  });
});

describe('totals, pages and facets', () => {
  it('count every match, page without overlap and summarise beyond the page', () => {
    const first = runQuery(db, { keywords: { text: 'skin' }, limit: 2, offset: 0 });
    const second = runQuery(db, { keywords: { text: 'skin' }, limit: 2, offset: 2 });
    expect(first.total).toBe(3);
    expect(first.rows).toHaveLength(2);
    expect(second.rows).toHaveLength(1);
    expect(second.total).toBe(3);
    expect(
      [...first.rows, ...second.rows].map((r) => r.ID).sort((a, b) => Number(a) - Number(b)),
    ).toEqual([1, 2, 3]);
    expect(first.facets?.manufacturers).toEqual([
      { srn: 'US-MF-000000001', name: 'Example Medical Ltd', count: 2 },
      { srn: 'PL-MF-000000002', name: 'Łódź Médical Sp. z o.o.', count: 1 },
    ]);
    expect(first.facets?.riskClasses).toEqual([
      { id: -1, count: 2 },
      { id: -10, count: 1 },
    ]);
  });
  it('omits facets when the page already holds every match', () => {
    expect(runQuery(db, { keywords: { text: 'skin' }, limit: 10, offset: 0 }).facets).toBeNull();
  });
  it('decides on facets by whether the matches fit one page, whichever page is asked for', () => {
    // 3 matches, pages of 3: no facets even on a later page that holds fewer rows.
    expect(runQuery(db, { keywords: { text: 'skin' }, limit: 3, offset: 1 }).facets).toBeNull();
    expect(runQuery(db, { keywords: { text: 'skin' }, limit: 2, offset: 2 }).facets).not.toBeNull();
  });
});

describe('query plans on a large snapshot', () => {
  // Device rows average about 700 bytes; reading them for every match made category queries over
  // hundreds of thousands of devices take minutes. Matching and facets must use the narrow tables.
  const scansDevices = (query: Partial<DeviceQuery>) =>
    explainQuery(db, { limit: 5, offset: 0, ...query }).some((step) =>
      /\b(?:SCAN|SEARCH) d\b(?! USING (?:COVERING )?INDEX| USING INTEGER PRIMARY KEY)/.test(step),
    );
  it('filters numeric categories without scanning device rows', () => {
    expect(scansDevices({ numbers: { RISK_CLASS_ID: -10 } })).toBe(false);
    expect(
      scansDevices({ numbers: { APPLICABLE_LEGISLATION_ID: -1, SPECIAL_DEVICE_TYPE_ID: 2 } }),
    ).toBe(false);
  });
  it('matches identifiers, EMDN codes and keywords without reading device rows', () => {
    expect(scansDevices({ emdn: { code: 'Z12', mode: 'prefix' } })).toBe(false);
    expect(scansDevices({ equals: { MF_SRN: 'US-MF-000000001' } })).toBe(false);
    expect(scansDevices({ keywords: { text: 'skin' } })).toBe(false);
  });
  it('finds whole names through an index instead of reading every name', () => {
    const plan = explainQuery(db, {
      names: { tradeName: { value: 'skinny fit', mode: 'exact' } },
      limit: 5,
      offset: 0,
    });
    expect(plan.join('\n')).toMatch(/USING (?:COVERING )?INDEX names_trade/);
  });
  it('still returns full device rows for the page', () => {
    const page = runQuery(db, { numbers: { RISK_CLASS_ID: -10 }, limit: 5, offset: 0 });
    expect(page.rows.length).toBeGreaterThan(0);
    expect(page.rows[0]).toHaveProperty('TRADE_NAME');
    expect(page.rows.every((row) => row.RISK_CLASS_ID === -10)).toBe(true);
  });
});

describe('unknown columns', () => {
  it('records a bounded list, so a file with many new columns still yields a usable snapshot', async () => {
    const gz = join(dir, 'wide.json.gz');
    const wide = Object.fromEntries(
      Array.from({ length: 1500 }, (_, i) => [`EXTRA_${i}_${'X'.repeat(300)}`, i]),
    );
    writeFileSync(gz, gzipDevices([{ ...device(1), ...wide }]));
    const result = await buildSnapshot(gz, join(dir, 'wide.sqlite'));
    expect(result.records).toBe(1);
    expect(result.unknownColumns).toHaveLength(100);
    expect(result.unknownColumns.every((name) => name.length <= 200)).toBe(true);
  });
});

describe('build failures', () => {
  it('stops once more than 1% of records are invalid, as soon as that is clear', () => {
    // Validation after the build rejects over 1%: past 100,000 records, stop there instead.
    expect(() => tooManyRejected(1001, 99000)).toThrow(/1001 of the first 100001 records/);
    expect(() => tooManyRejected(989, 99011)).not.toThrow();
    expect(() => tooManyRejected(900, 50000)).not.toThrow();
    expect(() => tooManyRejected(1001, 1000)).toThrow();
  });
  it('names the Node.js version needed when SQLite lacks full-text search', () => {
    const error = explainSqliteError(new Error('no such module: fts5'));
    expect(error).toMatchObject({ code: 'DATASET' });
    expect((error as Error).message).toContain('Node.js 22.16');
    expect((error as Error).message).toContain(process.version);
    const other = new Error('disk I/O error');
    expect(explainSqliteError(other)).toBe(other);
  });
  it('rejects a line longer than any real record without holding it in memory', async () => {
    const gz = join(dir, 'long-line.json.gz');
    writeFileSync(gz, gzipLines([JSON.stringify(device(1)), 'x'.repeat(3 * 1024 * 1024)]));
    const output = join(dir, 'long-line.sqlite');
    await expect(buildSnapshot(gz, output)).rejects.toMatchObject({ code: 'DATASET' });
    expect(existsSync(output)).toBe(false);
  });
  it('stops decompressing beyond the uncompressed size limit', async () => {
    const gz = join(dir, 'expands.json.gz');
    writeFileSync(gz, gzipDevices(Array.from({ length: 50 }, (_, i) => device(i + 1))));
    const output = join(dir, 'expands.sqlite');
    await expect(buildSnapshot(gz, output, { maxUncompressedBytes: 10000 })).rejects.toMatchObject({
      code: 'DATASET',
    });
    expect(existsSync(output)).toBe(false);
  });
  it('gives up early on a file that is mostly invalid instead of reading all of it', async () => {
    const gz = join(dir, 'garbage.json.gz');
    writeFileSync(
      gz,
      gzipLines([
        JSON.stringify(device(1)),
        ...Array.from({ length: 3000 }, () => '{"not":"a device"}'),
      ]),
    );
    const output = join(dir, 'garbage.sqlite');
    await expect(buildSnapshot(gz, output)).rejects.toMatchObject({ code: 'DATASET' });
    expect(existsSync(output)).toBe(false);
  });
  it('rejects a truncated gzip and leaves no partial snapshot', async () => {
    const gz = join(dir, 'truncated.json.gz');
    const full = gzipDevices(searchFixture);
    writeFileSync(gz, full.subarray(0, full.length - 20));
    const output = join(dir, 'broken.sqlite');
    await expect(buildSnapshot(gz, output)).rejects.toThrow();
    expect(existsSync(output)).toBe(false);
  });
});

// Drive the built package's local device data end to end: download from a stand-in for the bulk
// endpoint, index in the build worker thread, search in the query worker thread, then delete.
// Unit tests run the indexer and queries in-thread, so only this exercises the shipped workers.
// Usage: node scripts/dataset-smoke.mjs [path to the package's dist/index.js]
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';

const entry = resolve(process.argv[2] ?? 'dist/index.js');
const { EudamedClient, readConfig } = await import(pathToFileURL(entry).href);
const { workerQueryRunner } = await import(
  pathToFileURL(join(dirname(entry), 'dataset', 'runners.js')).href
);

// Synthetic records with placeholder identifiers only.
const rows = [
  {
    ID: 1,
    PRIMARY_DI: '00000000000017',
    BASIC_UDI: 'BASIC-1',
    TRADE_NAME: 'Lumen Imager',
    DEVICE_NAME: 'Imaging software',
    MEDICAL_PURPOSE: 'Images skin lesions',
    NOMENCLATURE_CODE: 'Z12040192',
    RISK_CLASS_ID: -1,
    MF_SRN: 'US-MF-000000001',
    MF_NAME: 'Example Médical Ltd',
  },
  {
    ID: 2,
    PRIMARY_DI: '00000000000024',
    BASIC_UDI: 'BASIC-2',
    TRADE_NAME: 'Wound Kit',
    NOMENCLATURE_CODE: 'M9001',
    RISK_CLASS_ID: -2,
    MF_SRN: 'US-MF-000000001',
    MF_NAME: 'Example Médical Ltd',
  },
];
const file = gzipSync(rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
const etag = '"smoke-1"';
const requests = [];
const bulkFetch = async (_url, init) => {
  const range = new Headers(init?.headers).get('range');
  requests.push(range);
  const headers = { etag, 'last-modified': 'Tue, 08 Dec 2026 05:30:33 GMT' };
  const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
  if (!match)
    return new Response(file, {
      status: 200,
      headers: { ...headers, 'content-length': String(file.length) },
    });
  const start = Number(match[1]);
  const end = match[2] ? Number(match[2]) : file.length - 1;
  return new Response(file.subarray(start, end + 1), {
    status: 206,
    headers: { ...headers, 'content-range': `bytes ${start}-${end}/${file.length}` },
  });
};

const dataDir = join(mkdtempSync(join(tmpdir(), 'eudamed-dataset-smoke-')), 'data');
try {
  const client = new EudamedClient(
    readConfig({ EUDAMED_DATA_DIR: dataDir, EUDAMED_MIN_RECORDS: '1' }),
    { fetch: bulkFetch },
  );
  const synced = await client.dataset.sync();
  assert.equal(synced.outcome, 'updated');
  assert.equal(synced.snapshot.records, 2);

  const keywords = await client.devices({ keywords: 'skin' });
  assert.deepEqual(
    keywords.records.map((r) => r.PRIMARY_DI),
    ['00000000000017'],
  );
  assert.equal(keywords.provenance.coverage, 'public-extract-snapshot');
  const partial = await client.devices({ manufacturerName: 'medical', limit: 1 });
  assert.equal(partial.total, 2);
  assert.equal(partial.records.length, 1);
  assert.ok(partial.facets, 'facets summarise matches that were not returned');
  const emdn = await client.devices({ nomenclatureCode: 'Z1204' });
  assert.deepEqual(
    emdn.records.map((r) => r.ID),
    [1],
  );
  await assert.rejects(client.devices({ keywords: 'skin' }, { signal: AbortSignal.abort() }), {
    code: 'CANCELLED',
  });
  // The query worker is recreated after a cancellation.
  assert.equal((await client.devices({ tradeName: 'kit' })).total, 1);

  // Cancelling one query stops its worker, but a query waiting on that worker still answers.
  const manifest = JSON.parse(readFileSync(join(dataDir, 'manifest.json'), 'utf8'));
  const runner = workerQueryRunner(join(dataDir, manifest.snapshotFile));
  const query = { keywords: { text: 'skin' }, limit: 5, offset: 0 };
  const waiting = runner.run(query);
  const cancelled = new AbortController();
  const stopped = runner.run(query, cancelled.signal);
  cancelled.abort();
  await assert.rejects(stopped, { code: 'CANCELLED' });
  assert.equal((await waiting).total, 1);
  await runner.close();

  const deleted = await client.dataset.deleteLocalData();
  assert.ok(deleted.freedBytes > 0);
  assert.equal(existsSync(dataDir), false);
  await client.dataset.close();
  console.log(
    `Dataset smoke passed on ${process.version}: download, worker indexing, worker search, cancellation and deletion`,
  );
} finally {
  rmSync(join(dataDir, '..'), { recursive: true, force: true });
}

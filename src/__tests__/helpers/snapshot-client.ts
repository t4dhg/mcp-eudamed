import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { EudamedClient } from '../../client.js';
import { readConfig, type Config } from '../../config.js';
import { buildSnapshot } from '../../dataset/build.js';
import { DeviceDataset } from '../../dataset/dataset.js';
import { localQueryRunner, type OpenQueries } from '../../dataset/runners.js';
import { bulkServer, type BulkServer } from './bulk-server.js';
import { gzipLines, searchFixture } from './dataset-fixture.js';

export const bulkUrl = 'https://bulk.example.test/eudamed-udi-full/?format=json&api-version=v1.0';
export const snapshotEtag = '"fixture-1"';
/** After the 07:00 Brussels publication, so a snapshot built "now" counts as today's. */
export const snapshotClock = Date.parse('2026-12-08T09:00:00Z');

export interface SnapshotClientOptions {
  /** Device records in the bulk file. Defaults to the discriminating search fixture. */
  rows?: Record<string, unknown>[];
  /** Handles actor and reference requests. Defaults to empty successful responses. */
  fetch?: typeof fetch;
  config?: Partial<Config>;
  sleep?: (ms: number) => Promise<void>;
  /** Replace the query runner, e.g. to make every local query fail. */
  openQueries?: OpenQueries;
  /** false: no snapshot has been downloaded yet. */
  ready?: boolean;
  /** The dataset's clock; defaults to snapshotClock. */
  now?: () => number;
  autoSync?: boolean;
  /** Wrap the stand-in bulk endpoint, e.g. to slow or stall the download. */
  wrapBulk?: (bulk: typeof fetch) => typeof fetch;
}
export interface SnapshotClient {
  client: EudamedClient;
  dataset: DeviceDataset;
  server: BulkServer;
  dir: string;
  /** Actor and reference URLs requested over HTTP. */
  urls: URL[];
}

const emptyFetch: typeof fetch = async () => new Response(JSON.stringify({ value: [] }));

/** An EudamedClient whose device data is a real local snapshot built from `rows`. */
export async function snapshotClient(options: SnapshotClientOptions = {}): Promise<SnapshotClient> {
  // Under the per-file temporary HOME that the test setup removes afterwards.
  const dir = join(mkdtempSync(join(process.env.HOME!, 'snapshot-')), 'data');
  const rows = options.rows ?? searchFixture;
  const server = bulkServer(gzipLines(rows.map((row) => JSON.stringify(row))), snapshotEtag);
  const dataset = new DeviceDataset(
    { dataDir: dir, bulkUrl, autoSync: options.autoSync ?? true, minRecords: 1 },
    {
      fetch: options.wrapBulk ? options.wrapBulk(server.fetch) : server.fetch,
      now: options.now ?? (() => snapshotClock),
      sleep: async () => undefined,
      build: buildSnapshot,
      openQueries: options.openQueries ?? localQueryRunner,
      freeBytes: () => 1e12,
    },
  );
  if (options.ready !== false) await dataset.sync();
  const urls: URL[] = [];
  const http = options.fetch ?? emptyFetch;
  const client = new EudamedClient(
    { ...readConfig({}), ...options.config },
    {
      fetch: async (input, init) => {
        urls.push(new URL(String(input)));
        return http(input, init);
      },
      sleep: options.sleep,
      dataset,
    },
  );
  return { client, dataset, server, dir, urls };
}

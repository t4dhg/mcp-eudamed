import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildSnapshot } from '../dataset/build.js';
import { DatasetNotReadyError, DeviceDataset, type DatasetOptions } from '../dataset/dataset.js';
import { SyncLock } from '../dataset/lock.js';
import { readManifest, readProgress } from '../dataset/manifest.js';
import { localQueryRunner } from '../dataset/runners.js';
import { bulkServer, type BulkServer } from './helpers/bulk-server.js';
import { device, gzipDevices, searchFixture } from './helpers/dataset-fixture.js';

const url = 'https://bulk.example.test/eudamed-udi-full/?format=json&api-version=v1.0';
const byPrimaryDi = (primaryDi: string) => ({
  equals: { PRIMARY_DI: primaryDi },
  limit: 10,
  offset: 0,
});
let dir: string;
let clock: number;
let server: BulkServer;
let free: number;
function dataset(
  options: Partial<DatasetOptions> = {},
  deps: Partial<ConstructorParameters<typeof DeviceDataset>[1]> = {},
) {
  return new DeviceDataset(
    { dataDir: dir, bulkUrl: url, autoSync: true, minRecords: 1, ...options },
    {
      fetch: server.fetch,
      now: () => clock,
      sleep: async () => undefined,
      build: buildSnapshot,
      openQueries: localQueryRunner,
      freeBytes: () => free,
      ...deps,
    },
  );
}
async function settle(subject: DeviceDataset) {
  await subject.backgroundSync?.catch(() => undefined);
}
beforeEach(() => {
  dir = join(mkdtempSync(join(tmpdir(), 'eudamed-dataset-')), 'data');
  clock = Date.parse('2026-12-08T09:00:00Z');
  server = bulkServer(gzipDevices(searchFixture), '"v1"');
  free = 1e12;
});
afterEach(() => rmSync(join(dir, '..'), { recursive: true, force: true }));

describe('first use', () => {
  it('starts the download in the background and says the data is being prepared', async () => {
    const subject = dataset();
    const first = await subject.query(byPrimaryDi('00000000000001')).catch((e: unknown) => e);
    expect(first).toBeInstanceOf(DatasetNotReadyError);
    expect((first as DatasetNotReadyError).readiness.state).toBe('preparing');
    expect(subject.backgroundSync).not.toBeNull();
    await settle(subject);
    const answer = await subject.query(byPrimaryDi('00000000000001'));
    expect(answer.result.rows.map((r) => r.ID)).toEqual([1]);
    expect(answer.snapshot).toMatchObject({ etag: '"v1"', records: 6 });
    expect(answer.update.state).toBe('current');
    expect(readdirSync(dir).sort()).toEqual([
      '.mcp-eudamed',
      'manifest.json',
      'progress.json',
      readManifest(dir)!.snapshotFile,
    ]);
  });

  it('does not download anything when automatic sync is off', async () => {
    const subject = dataset({ autoSync: false });
    const error = await subject.query(byPrimaryDi('00000000000001')).catch((e: unknown) => e);
    expect((error as DatasetNotReadyError).readiness.state).toBe('disabled');
    expect((error as DatasetNotReadyError).message).toContain('mcp-eudamed sync');
    expect(server.requests).toHaveLength(0);
  });

  it('waits for another session that is already downloading instead of starting a second download', async () => {
    mkdirSync(dir, { recursive: true });
    const other = SyncLock.acquire(dir)!;
    const error = await dataset()
      .query(byPrimaryDi('00000000000001'))
      .catch((e: unknown) => e);
    expect((error as DatasetNotReadyError).readiness.state).toBe('preparing');
    expect(server.requests.filter((r) => r.range !== 'bytes=0-0')).toHaveLength(0);
    other.release();
  });
});

describe('daily freshness', () => {
  async function synced() {
    const subject = dataset();
    await subject.sync();
    server.requests.length = 0;
    return subject;
  }

  it('checks EUDAMED at most once per publication day', async () => {
    const subject = await synced();
    clock = Date.parse('2026-12-08T22:00:00Z');
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(0);
  });

  it('after the next 07:00 Brussels publication, one ranged check and no download when unchanged', async () => {
    const subject = await synced();
    clock = Date.parse('2026-12-09T06:30:00Z');
    const answer = await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toEqual([{ range: 'bytes=0-0', ifMatch: null, ifNoneMatch: null }]);
    expect(answer.update.state).toBe('current');
    expect(readManifest(dir)!.checkedAt).toBe('2026-12-09T06:30:00.000Z');
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(1);
  });

  it('keeps answering from the previous snapshot while a new publication downloads, then swaps it', async () => {
    const subject = await synced();
    const oldFile = readManifest(dir)!.snapshotFile;
    server.publish(gzipDevices([...searchFixture, device(42)]), '"v2"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    const during = await subject.query(byPrimaryDi('00000000000042'));
    expect(during.result.total).toBe(0);
    expect(during.snapshot.etag).toBe('"v1"');
    expect(during.update.state).not.toBe('current');
    await settle(subject);
    const after = await subject.query(byPrimaryDi('00000000000042'));
    expect(after.result.total).toBe(1);
    expect(after.snapshot.etag).toBe('"v2"');
    expect(existsSync(join(dir, oldFile))).toBe(false);
  });
});

describe('failures keep the previous snapshot', () => {
  it('rejects a new file with far fewer records than the last one', async () => {
    const subject = dataset();
    await subject.sync();
    server.publish(gzipDevices([device(1)]), '"tiny"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    await expect(subject.sync()).rejects.toThrow(/fewer records/);
    expect(readManifest(dir)!.etag).toBe('"v1"');
    expect((await subject.query(byPrimaryDi('00000000000003'))).result.total).toBe(1);
    expect(readProgress(dir)).toMatchObject({ phase: 'failed' });
  });

  it('does not retry a failed update on every query', async () => {
    const subject = dataset();
    await subject.sync();
    server.publish(gzipDevices([device(1)]), '"tiny"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    await subject.query(byPrimaryDi('00000000000001'));
    await settle(subject);
    expect(readProgress(dir)).toMatchObject({ phase: 'failed' });
    const before = server.requests.length;
    clock += 10 * 60 * 1000;
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(before);
  });

  it('refuses to start when the disk cannot hold the download and index', async () => {
    free = 1000;
    await expect(dataset().sync()).rejects.toMatchObject({ code: 'DISK' });
    expect(server.requests.filter((r) => r.range !== 'bytes=0-0')).toHaveLength(0);
  });
});

describe('a finished download of an older file', () => {
  it('is discarded once EUDAMED publishes a newer file, so the new file is indexed', async () => {
    let interrupt = true;
    const subject = dataset(
      {},
      {
        build: async (...args: Parameters<typeof buildSnapshot>) => {
          if (interrupt) {
            interrupt = false;
            throw new Error('indexing interrupted');
          }
          return buildSnapshot(...args);
        },
      },
    );
    await expect(subject.sync()).rejects.toThrow('indexing interrupted');
    server.publish(gzipDevices([...searchFixture, device(42)]), '"v2"');
    const result = await subject.sync();
    expect(result.snapshot).toMatchObject({ etag: '"v2"', records: 7 });
    expect(readManifest(dir)!.etag).toBe('"v2"');
  });
});

describe('a lock taken over during indexing', () => {
  it('does not swap in its snapshot, leaving the work to the session that took over', async () => {
    const subject = dataset(
      {},
      {
        build: async (...args: Parameters<typeof buildSnapshot>) => {
          // This session paused long enough for another to treat its lock as abandoned.
          writeFileSync(join(dir, 'sync.lock'), JSON.stringify({ pid: 1, token: 'other' }));
          return buildSnapshot(...args);
        },
      },
    );
    await expect(subject.sync()).rejects.toThrow('Another session took over');
    expect(readManifest(dir)).toBeNull();
    expect(readFileSync(join(dir, 'sync.lock'), 'utf8')).toContain('"other"');
    // progress.json now belongs to the other session: this one does not mark it failed.
    expect(readProgress(dir)?.phase).not.toBe('failed');
  });
});

describe('data folder ownership', () => {
  it('refuses to put device data into a folder that already holds other files', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), "the user's own file");
    await expect(dataset().sync()).rejects.toMatchObject({ code: 'DATASET' });
    expect(readFileSync(join(dir, 'manifest.json'), 'utf8')).toBe("the user's own file");
    expect(readdirSync(dir)).toEqual(['manifest.json']);
    expect(server.requests).toHaveLength(0);
  });

  it('deletes nothing from a folder this server did not set up', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'manifest.json'), "the user's own file");
    writeFileSync(join(dir, 'progress.json'), 'also theirs');
    const removed = await dataset().deleteLocalData();
    expect(removed.deleted).toEqual([]);
    expect(readdirSync(dir).sort()).toEqual(['manifest.json', 'progress.json']);
  });

  it('keeps files added to its folder later and the folder itself', async () => {
    const subject = dataset();
    await subject.sync();
    writeFileSync(join(dir, 'notes.txt'), 'keep me');
    const removed = await subject.deleteLocalData();
    expect(removed.deleted).toContain('manifest.json');
    expect(readdirSync(dir)).toEqual(['notes.txt']);
  });

  it('leaves an empty folder that existed before it was used, and skips directories', async () => {
    mkdirSync(dir, { recursive: true });
    const subject = dataset();
    await subject.sync();
    mkdirSync(join(dir, 'progress.json.1.tmp'));
    const removed = await subject.deleteLocalData();
    expect(removed.deleted).not.toContain('progress.json.1.tmp');
    expect(readdirSync(dir)).toEqual(['progress.json.1.tmp']);
  });
});

describe('deleting local data', () => {
  it('removes every file this server created and reports the space freed', async () => {
    const subject = dataset();
    await subject.sync();
    const removed = await subject.deleteLocalData();
    expect(removed.freedBytes).toBeGreaterThan(0);
    expect(existsSync(dir)).toBe(false);
    expect(subject.localState().present).toBe(false);
  });

  it('refuses while another session holds the download lock', async () => {
    const subject = dataset();
    await subject.sync();
    const other = SyncLock.acquire(dir)!;
    await expect(subject.deleteLocalData()).rejects.toMatchObject({ code: 'DATASET' });
    expect(readManifest(dir)).not.toBeNull();
    other.release();
  });
});

describe('queries in flight', () => {
  it('lets a running query finish before its index is closed for a swap or deletion', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const events: string[] = [];
    const subject = new DeviceDataset(
      { dataDir: dir, bulkUrl: url, autoSync: true, minRecords: 1 },
      {
        fetch: server.fetch,
        now: () => clock,
        build: buildSnapshot,
        freeBytes: () => free,
        openQueries: (path) => {
          const local = localQueryRunner(path);
          return {
            run: async (query, signal) => {
              await gate;
              events.push('query finished');
              return local.run(query, signal);
            },
            close: async () => {
              events.push('index closed');
              await local.close();
            },
          };
        },
      },
    );
    await subject.sync();
    const running = subject.query(byPrimaryDi('00000000000001'));
    await new Promise((resolve) => setTimeout(resolve, 5));
    const deleting = subject.deleteLocalData();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual([]);
    release();
    expect((await running).result.total).toBe(1);
    await deleting;
    expect(events).toEqual(['query finished', 'index closed']);
  });
});

it('opens one index when concurrent queries reach a new snapshot together, and closes it', async () => {
  const opened: string[] = [];
  const closed: string[] = [];
  const subject = new DeviceDataset(
    { dataDir: dir, bulkUrl: url, autoSync: true, minRecords: 1 },
    {
      fetch: server.fetch,
      now: () => clock,
      build: buildSnapshot,
      freeBytes: () => free,
      openQueries: (path) => {
        opened.push(path);
        const local = localQueryRunner(path);
        return {
          run: (query, signal) => local.run(query, signal),
          close: async () => {
            closed.push(path);
            await local.close();
          },
        };
      },
    },
  );
  await subject.sync();
  await Promise.all([1, 2, 3].map(() => subject.query(byPrimaryDi('00000000000001'))));
  expect(opened).toHaveLength(1);
  await subject.close();
  expect(closed).toEqual(opened);
});

describe('parallel searches on a new publication day', () => {
  it('check and update once, and this session keeps track of the update it started', async () => {
    const subject = dataset();
    await subject.sync();
    server.requests.length = 0;
    server.publish(gzipDevices([...searchFixture, device(42)]), '"v2"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    const answers = await Promise.all([
      subject.query(byPrimaryDi('00000000000001')),
      subject.query(byPrimaryDi('00000000000002')),
    ]);
    expect(answers.map((answer) => answer.snapshot.etag)).toEqual(['"v1"', '"v1"']);
    expect(server.requests.filter((r) => r.range === 'bytes=0-0')).toHaveLength(1);
    expect(subject.backgroundSync).not.toBeNull();
    expect(subject.update().startedBy).toBe('this-session');
    await settle(subject);
    expect(server.requests.filter((r) => r.range === null)).toHaveLength(1);
    expect(readManifest(dir)!.etag).toBe('"v2"');
  });
});

describe('a data folder the server may not use', () => {
  it('is reported as a failure with its reason, not as a download that never ends', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'notes.txt'), "the user's own file");
    const subject = dataset();
    await subject.query(byPrimaryDi('00000000000001')).catch(() => undefined);
    await settle(subject);
    const error = (await subject
      .query(byPrimaryDi('00000000000001'))
      .catch((e: unknown) => e)) as DatasetNotReadyError;
    expect(error.readiness.state).toBe('failed');
    expect(error.readiness.retryAfterSeconds).toBe(1800);
    expect(error.message).toContain('already holds other files');
    expect(error.message).not.toContain('being downloaded');
    // Nothing was written there, and the refusal is not retried on every search.
    expect(subject.backgroundSync).toBeNull();
    expect(readdirSync(dir)).toEqual(['notes.txt']);
    expect(server.requests).toHaveLength(0);
  });
});

describe('retry timing', () => {
  it('retries a failed update after 30 minutes, not before', async () => {
    const subject = dataset();
    await subject.sync();
    server.publish(gzipDevices([device(1)]), '"tiny"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    await subject.query(byPrimaryDi('00000000000001'));
    await settle(subject);
    const failedAt = clock;
    const before = server.requests.length;
    clock = failedAt + 29 * 60 * 1000;
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(before);
    clock = failedAt + 31 * 60 * 1000;
    await subject.query(byPrimaryDi('00000000000001'));
    await settle(subject);
    expect(server.requests.length).toBeGreaterThan(before);
  });

  it('after a failed check, checks again only after 10 minutes', async () => {
    const subject = dataset();
    await subject.sync();
    server.requests.length = 0;
    server.status = 503;
    clock = Date.parse('2026-12-09T08:00:00Z');
    const failedAt = clock;
    const answer = await subject.query(byPrimaryDi('00000000000001'));
    expect(answer.update).toMatchObject({
      state: 'not-checked',
      error: expect.stringContaining('503'),
    });
    expect(server.requests).toHaveLength(1);
    clock = failedAt + 9 * 60 * 1000;
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(1);
    clock = failedAt + 11 * 60 * 1000;
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(2);
  });

  it('counts a check made exactly at 07:00 Brussels as the check for that day', async () => {
    const subject = dataset();
    clock = Date.parse('2026-12-09T06:00:00Z');
    await subject.sync();
    server.requests.length = 0;
    clock = Date.parse('2026-12-09T20:00:00Z');
    await subject.query(byPrimaryDi('00000000000001'));
    expect(server.requests).toHaveLength(0);
  });

  it('lets a later successful check outrank an older failure', async () => {
    const subject = dataset();
    await subject.sync();
    writeFileSync(
      join(dir, 'progress.json'),
      JSON.stringify({
        ...readProgress(dir),
        phase: 'failed',
        error: 'old failure',
        updatedAt: '2026-12-08T08:00:00.000Z',
      }),
    );
    expect(subject.update()).toMatchObject({ state: 'current', error: null });
  });
});

describe('validation of a new file', () => {
  it('rejects a file with fewer valid records than the configured minimum', async () => {
    await expect(dataset({ minRecords: 10 }).sync()).rejects.toThrow(
      /only 6 valid records, fewer than the 10 expected/,
    );
    expect(readManifest(dir)).toBeNull();
  });

  it('rejects a file in which more than a few records fail validation', async () => {
    const broken = Array.from({ length: 11 }, (_, i) => `{"ID": ${100 + i}, "broken`);
    server.publish(gzipDevices(searchFixture, broken), '"v1"');
    await expect(dataset().sync()).rejects.toThrow(/11 records in the new EUDAMED file failed/);
    expect(readManifest(dir)).toBeNull();
  });
});

describe('disk space', () => {
  it('removes the previous snapshot first when only that makes room for the new one', async () => {
    const subject = dataset();
    await subject.sync();
    const oldFile = readManifest(dir)!.snapshotFile;
    const oldBytes = statSync(join(dir, oldFile)).size;
    const next = gzipDevices([...searchFixture, device(42)]);
    server.publish(next, '"v2"');
    clock = Date.parse('2026-12-09T08:00:00Z');
    const needed = next.length * 5.5 + 512 * 1024 * 1024;
    free = needed - Math.floor(oldBytes / 2);
    const result = await subject.sync();
    expect(result.outcome).toBe('updated');
    expect(existsSync(join(dir, oldFile))).toBe(false);
    expect(subject.update().note).toMatch(/previous snapshot was removed first/);
  });

  it('clears an unfinished index left by an interrupted run before measuring free space', async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, '.mcp-eudamed'),
      JSON.stringify({ createdBy: 'mcp-eudamed', createdDirectory: true }),
    );
    const leftover = join(dir, 'udi-0123456789abcdef.sqlite.tmp');
    writeFileSync(leftover, 'unfinished index');
    const subject = dataset({}, { freeBytes: () => (existsSync(leftover) ? 0 : 1e12) });
    await expect(subject.sync()).resolves.toMatchObject({ outcome: 'updated' });
    expect(existsSync(leftover)).toBe(false);
  });
});

describe('deleting with care', () => {
  it('keeps an empty folder that existed before the server used it', async () => {
    mkdirSync(dir, { recursive: true });
    const subject = dataset();
    await subject.sync();
    await subject.deleteLocalData();
    expect(existsSync(dir)).toBe(true);
    expect(readdirSync(dir)).toEqual([]);
  });

  it('keeps files whose names only resemble its own', async () => {
    const subject = dataset();
    await subject.sync();
    const lookalikes = ['manifest.json.bak', 'udi-0123456789abcdef.sqlite.old', 'sync.lock.old'];
    for (const name of lookalikes) writeFileSync(join(dir, name), 'not ours');
    const removed = await subject.deleteLocalData();
    for (const name of lookalikes) expect(removed.deleted).not.toContain(name);
    expect(readdirSync(dir).sort()).toEqual([...lookalikes].sort());
  });

  it('leaves no lock behind, so the next search can download again', async () => {
    const subject = dataset();
    await subject.sync();
    await subject.deleteLocalData();
    expect(existsSync(join(dir, 'sync.lock'))).toBe(false);
    await subject.sync();
    expect(readManifest(dir)!.etag).toBe('"v1"');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { downloadResumable, probeRemote } from '../dataset/download.js';
import { bulkServer } from './helpers/bulk-server.js';

const url = 'https://bulk.example.test/eudamed-udi-full/?format=json&api-version=v1.0';
let dir: string;
let part: string;
let meta: string;
const sleeps: number[] = [];
const options = (fetch: typeof globalThis.fetch, extra = {}) => ({
  fetch,
  url,
  partPath: part,
  metaPath: meta,
  sleep: async (ms: number) => {
    sleeps.push(ms);
  },
  ...extra,
});
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eudamed-download-'));
  part = join(dir, 'file.part');
  meta = join(dir, 'file.part.json');
  sleeps.length = 0;
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('probeRemote', () => {
  it('reads version and size from a one-byte ranged GET, since HEAD is unsupported', async () => {
    const server = bulkServer(randomBytes(5000), '"abc"');
    await expect(probeRemote(server.fetch, url)).resolves.toEqual({
      etag: '"abc"',
      lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT',
      totalBytes: 5000,
    });
    expect(server.requests).toEqual([{ range: 'bytes=0-0', ifMatch: null, ifNoneMatch: null }]);
  });
  it('reports an unpublished file as a dataset problem, not an empty result', async () => {
    const server = bulkServer(randomBytes(10));
    server.status = 404;
    await expect(probeRemote(server.fetch, url)).rejects.toMatchObject({
      code: 'DATASET',
      status: 404,
    });
  });
});

describe('downloadResumable', () => {
  it('downloads the whole file and records its version', async () => {
    const content = randomBytes(64 * 1024);
    const server = bulkServer(content, '"v1"');
    const result = await downloadResumable(options(server.fetch));
    expect(result).toEqual({
      etag: '"v1"',
      lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT',
      totalBytes: content.length,
    });
    expect(readFileSync(part).equals(content)).toBe(true);
  });

  it('resumes an interrupted download from the bytes already received, pinned to the same version', async () => {
    const content = randomBytes(64 * 1024);
    const server = bulkServer(content, '"v1"');
    server.dropNextAfter(20000);
    await downloadResumable(options(server.fetch));
    expect(server.requests).toEqual([
      { range: null, ifMatch: null, ifNoneMatch: null },
      { range: 'bytes=20000-', ifMatch: '"v1"', ifNoneMatch: null },
    ]);
    expect(readFileSync(part).equals(content)).toBe(true);
    expect(sleeps).toHaveLength(1);
  });

  it('resumes a partial file left by an earlier process', async () => {
    const content = randomBytes(30000);
    const server = bulkServer(content, '"v1"');
    writeFileSync(part, content.subarray(0, 12345));
    writeFileSync(
      meta,
      JSON.stringify({
        etag: '"v1"',
        totalBytes: 30000,
        lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT',
      }),
    );
    await downloadResumable(options(server.fetch));
    expect(server.requests[0]).toEqual({
      range: 'bytes=12345-',
      ifMatch: '"v1"',
      ifNoneMatch: null,
    });
    expect(readFileSync(part).equals(content)).toBe(true);
  });

  it('starts again when a resumed response does not start where the part file ends', async () => {
    const content = randomBytes(30000);
    const server = bulkServer(content, '"v1"');
    writeFileSync(part, content.subarray(0, 12345));
    writeFileSync(meta, JSON.stringify({ etag: '"v1"', totalBytes: 30000, lastModified: null }));
    let first = true;
    const misplaced: typeof fetch = async (input, init) => {
      if (!first) return server.fetch(input, init);
      first = false;
      // A 206 for the whole file, not for the bytes still missing.
      return new Response(new Uint8Array(content), {
        status: 206,
        headers: { etag: '"v1"', 'content-range': 'bytes 0-29999/30000' },
      });
    };
    await downloadResumable(options(misplaced));
    expect(readFileSync(part).equals(content)).toBe(true);
  });

  it('does not retry when writing to this computer fails, and says why', async () => {
    const server = bulkServer(randomBytes(5000), '"v1"');
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    await expect(
      downloadResumable(
        options(server.fetch, {
          onProgress: () => {
            throw full;
          },
        }),
      ),
    ).rejects.toMatchObject({ code: 'DISK', message: expect.stringContaining('disk filled up') });
    expect(server.requests).toHaveLength(1);
    expect(sleeps).toHaveLength(0);
  });

  it('gives up on a connection that stops sending data', async () => {
    // Like fetch, aborting the request errors its body; until then no byte ever arrives.
    const stalled: typeof fetch = async (_input, init) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
          pull: () => new Promise(() => undefined),
        }),
        { headers: { etag: '"v1"', 'content-length': '5000' } },
      );
    await expect(
      downloadResumable(options(stalled, { idleTimeoutMs: 20, maxAttempts: 1 })),
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });

  it('waits before retrying a response that ended early', async () => {
    const content = randomBytes(5000);
    const server = bulkServer(content, '"v1"');
    let first = true;
    const short: typeof fetch = async (input, init) => {
      if (!first) return server.fetch(input, init);
      first = false;
      return new Response(new Uint8Array(content.subarray(0, 1000)), {
        headers: { etag: '"v1"', 'content-length': '5000' },
      });
    };
    await downloadResumable(options(short));
    expect(sleeps).toHaveLength(1);
    expect(readFileSync(part).equals(content)).toBe(true);
  });

  it('starts again from zero when a new file was published mid-download', async () => {
    const old = randomBytes(30000);
    const next = randomBytes(40000);
    const server = bulkServer(old, '"v1"');
    writeFileSync(part, old.subarray(0, 10000));
    writeFileSync(meta, JSON.stringify({ etag: '"v1"', totalBytes: 30000, lastModified: null }));
    server.publish(next, '"v2"');
    const result = await downloadResumable(options(server.fetch));
    expect(server.requests.map((r) => r.range)).toEqual(['bytes=10000-', null]);
    expect(result.etag).toBe('"v2"');
    expect(readFileSync(part).equals(next)).toBe(true);
  });

  it('does not retry when the file has not been published', async () => {
    const server = bulkServer(randomBytes(10));
    server.status = 404;
    await expect(downloadResumable(options(server.fetch))).rejects.toMatchObject({
      code: 'DATASET',
      status: 404,
    });
    expect(server.requests).toHaveLength(1);
  });

  it('retries transient upstream failures with backoff', async () => {
    const content = randomBytes(1000);
    const server = bulkServer(content);
    server.status = 503;
    const failing = server.fetch;
    let calls = 0;
    const flaky: typeof fetch = async (input, init) => {
      if (++calls === 3) server.status = null;
      return failing(input, init);
    };
    await downloadResumable(options(flaky));
    expect(sleeps).toHaveLength(2);
    expect(readFileSync(part).equals(content)).toBe(true);
  });

  it('keeps the partial file when cancelled, so a later run can resume', async () => {
    const content = randomBytes(64 * 1024);
    const server = bulkServer(content);
    server.dropNextAfter(10000);
    const controller = new AbortController();
    const cancelling = options(server.fetch, {
      sleep: async () => {
        controller.abort();
      },
      signal: controller.signal,
    });
    await expect(downloadResumable(cancelling)).rejects.toMatchObject({ code: 'CANCELLED' });
    expect(existsSync(part)).toBe(true);
    expect(readFileSync(part).length).toBe(10000);
  });

  it('refuses a file larger than the size limit before writing anything', async () => {
    const server = bulkServer(randomBytes(5000), '"big"');
    await expect(
      downloadResumable(options(server.fetch, { maxBytes: 4000 })),
    ).rejects.toMatchObject({ code: 'DATASET' });
    expect(existsSync(part)).toBe(false);
  });

  it('stops writing when a response sends more bytes than it advertised', async () => {
    const content = randomBytes(5000);
    // Advertises 1000 bytes and then keeps sending.
    const lying: typeof fetch = async () =>
      new Response(content, {
        headers: {
          etag: '"x"',
          'last-modified': 'Tue, 08 Dec 2026 05:30:33 GMT',
          'content-length': '1000',
        },
      });
    await expect(downloadResumable(options(lying, { maxAttempts: 1 }))).rejects.toMatchObject({
      code: 'DATASET',
    });
    expect(existsSync(part) ? readFileSync(part).length : 0).toBeLessThanOrEqual(1000);
  });

  it('gives up after the attempt limit instead of looping forever', async () => {
    const server = bulkServer(randomBytes(10));
    server.status = 500;
    await expect(
      downloadResumable(options(server.fetch, { maxAttempts: 3 })),
    ).rejects.toMatchObject({
      status: 500,
    });
    expect(server.requests).toHaveLength(3);
  });
});

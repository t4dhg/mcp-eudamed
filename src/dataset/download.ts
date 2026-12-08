import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { z } from 'zod';
import { cancellationError, checkSignal, delay } from '../cancellation.js';
import { EudamedError } from '../errors.js';

export interface RemoteFile {
  etag: string;
  lastModified: string | null;
  totalBytes: number;
}
const remoteFileSchema = z.object({
  etag: z.string().min(1),
  lastModified: z.string().nullable(),
  totalBytes: z.number().int().positive(),
});

export interface DownloadOptions {
  fetch: typeof fetch;
  url: string;
  partPath: string;
  metaPath: string;
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  maxAttempts?: number;
  /** Abort and resume a connection that delivers no bytes for this long. */
  idleTimeoutMs?: number;
  onProgress?: (bytes: number, totalBytes: number) => void;
  /** The version just probed: a part file of any other version is discarded, even if complete. */
  expectedEtag?: string;
  /** Refuse a larger file. Defaults to maxDownloadBytes. */
  maxBytes?: number;
}

/** The 8 December 2026 file was 1.83 GB; a file ten times larger is not what EUDAMED publishes. */
export const maxDownloadBytes = 20 * 1024 ** 3;
function tooLarge(totalBytes: number, maxBytes: number): EudamedError {
  return new EudamedError(
    'DATASET',
    `The EUDAMED device data file is ${totalBytes} bytes, more than the ${maxBytes}-byte limit; the bulk API contract may have changed.`,
  );
}

function statusError(status: number, url: string): EudamedError {
  if (status === 404)
    return new EudamedError(
      'DATASET',
      'EUDAMED has not published the device data file (HTTP 404). Try again later; this is not an empty search.',
      404,
    );
  return new EudamedError(
    'HTTP',
    `EUDAMED device data file request failed with HTTP ${status}; URL: ${url}. This is a failed request, not an empty search.`,
    status,
    status === 429 || status >= 500,
  );
}

// Writing to this computer failed: retrying the download cannot help.
const fileSystemCodes = new Set([
  'ENOSPC',
  'EDQUOT',
  'EROFS',
  'EACCES',
  'EPERM',
  'EIO',
  'ENOENT',
  'EISDIR',
  'EMFILE',
  'ENFILE',
  'EBUSY',
]);

function transportError(cause: unknown, timedOut: boolean, signal?: AbortSignal): EudamedError {
  if (signal?.aborted) return cancellationError(signal);
  if (cause instanceof EudamedError) return cause;
  const code = (cause as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && fileSystemCodes.has(code))
    return new EudamedError(
      'DISK',
      code === 'ENOSPC' || code === 'EDQUOT'
        ? 'The disk filled up while downloading the EUDAMED device data. Free some space or set EUDAMED_DATA_DIR to a larger disk.'
        : `Writing the EUDAMED device data to this computer failed (${code}).`,
    );
  return timedOut
    ? new EudamedError('TIMEOUT', 'EUDAMED device data request stalled', undefined, true)
    : new EudamedError('NETWORK', 'EUDAMED device data download was interrupted', undefined, true);
}

function idleWatchdog(controller: AbortController, ms: number) {
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, ms);
  };
  arm();
  return { arm, stop: () => clearTimeout(timer), timedOut: () => timedOut };
}

/** Learn the published file's version and size from a one-byte ranged GET; HEAD is unsupported. */
export async function probeRemote(
  fetcher: typeof fetch,
  url: string,
  signal?: AbortSignal,
  timeoutMs = 30000,
): Promise<RemoteFile> {
  checkSignal(signal);
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const watchdog = idleWatchdog(controller, timeoutMs);
  try {
    const response = await fetcher(url, {
      method: 'GET',
      headers: { Range: 'bytes=0-0', Accept: 'application/gzip' },
      redirect: 'error',
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    if (response.status !== 200 && response.status !== 206) throw statusError(response.status, url);
    const totalBytes =
      response.status === 206
        ? Number(/\/(\d+)$/.exec(response.headers.get('content-range') ?? '')?.[1])
        : Number(response.headers.get('content-length'));
    const parsed = remoteFileSchema.safeParse({
      etag: response.headers.get('etag'),
      lastModified: response.headers.get('last-modified'),
      totalBytes,
    });
    if (!parsed.success)
      throw new EudamedError(
        'SCHEMA',
        'EUDAMED device data file response lacks a version (ETag) or size; the bulk API contract may have changed.',
      );
    return parsed.data;
  } catch (cause) {
    throw transportError(cause, watchdog.timedOut(), signal);
  } finally {
    watchdog.stop();
    signal?.removeEventListener('abort', abort);
  }
}

function readMeta(path: string): RemoteFile | null {
  try {
    const parsed = remoteFileSchema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Download the bulk file to `partPath`, resuming with Range + If-Match (developer guide 7.3).
 * The part file and its metadata survive the process, so another MCP session can resume it.
 */
export async function downloadResumable(options: DownloadOptions): Promise<RemoteFile> {
  const maxAttempts = options.maxAttempts ?? 20;
  const maxBytes = options.maxBytes ?? maxDownloadBytes;
  let meta = readMeta(options.metaPath);
  if (meta && meta.totalBytes > maxBytes) meta = null;
  const reset = () => {
    meta = null;
    rmSync(options.partPath, { force: true });
    rmSync(options.metaPath, { force: true });
  };
  if (!meta || (options.expectedEtag !== undefined && meta.etag !== options.expectedEtag)) reset();
  let lastError: EudamedError | null = null;
  const pause = async (attempt: number) => {
    if (attempt >= maxAttempts) return;
    const ms = Math.min(1000 * 2 ** (attempt - 1), 30000) + Math.floor(Math.random() * 500);
    await (options.sleep ? options.sleep(ms) : delay(ms, options.signal));
  };
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    checkSignal(options.signal);
    let have = meta && existsSync(options.partPath) ? statSync(options.partPath).size : 0;
    if (meta && have === meta.totalBytes) return meta;
    if (meta && have > meta.totalBytes) {
      reset();
      have = 0;
    }
    const headers: Record<string, string> = { Accept: 'application/gzip' };
    if (meta && have > 0) {
      headers.Range = `bytes=${have}-`;
      headers['If-Match'] = meta.etag;
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    options.signal?.addEventListener('abort', abort, { once: true });
    const watchdog = idleWatchdog(controller, options.idleTimeoutMs ?? 60000);
    try {
      const response = await options.fetch(options.url, {
        method: 'GET',
        headers,
        redirect: 'error',
        signal: controller.signal,
      });
      if (response.status === 412) {
        // A new file was published since the part started: start it from zero. Without
        // If-Match the next request cannot return 412, so this cannot loop.
        await response.body?.cancel().catch(() => undefined);
        reset();
        attempt--;
        continue;
      }
      if (response.status === 416) {
        await response.body?.cancel().catch(() => undefined);
        reset();
        continue;
      }
      if (response.status !== 200 && response.status !== 206) {
        await response.body?.cancel().catch(() => undefined);
        throw statusError(response.status, options.url);
      }
      let current: RemoteFile;
      let append = false;
      if (response.status === 206) {
        const range = /^bytes (\d+)-\d+\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
        if (!meta || !range || Number(range[1]) !== have || Number(range[2]) !== meta.totalBytes) {
          await response.body?.cancel().catch(() => undefined);
          reset();
          continue;
        }
        current = meta;
        append = true;
      } else {
        const parsed = remoteFileSchema.safeParse({
          etag: response.headers.get('etag'),
          lastModified: response.headers.get('last-modified'),
          totalBytes: Number(response.headers.get('content-length')),
        });
        if (!parsed.success) {
          await response.body?.cancel().catch(() => undefined);
          throw new EudamedError(
            'SCHEMA',
            'EUDAMED device data file response lacks a version (ETag) or size; the bulk API contract may have changed.',
          );
        }
        current = parsed.data;
        if (current.totalBytes > maxBytes) {
          await response.body?.cancel().catch(() => undefined);
          throw tooLarge(current.totalBytes, maxBytes);
        }
        meta = current;
        writeFileSync(options.metaPath, JSON.stringify(current));
        have = 0;
      }
      if (!response.body)
        throw new EudamedError('NETWORK', 'EUDAMED returned an empty body', undefined, true);
      let received = have;
      // Write each chunk before reading the next, so every byte received is on disk, and
      // resumable, even when the connection drops straight afterwards. (Readable.fromWeb reads
      // ahead and discards its buffer when the source errors.)
      const fd = openSync(options.partPath, append ? 'a' : 'w');
      let closed = false;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (received + value.length > current.totalBytes) {
            await reader.cancel().catch(() => undefined);
            closeSync(fd);
            closed = true;
            reset();
            throw new EudamedError(
              'DATASET',
              'EUDAMED sent more data than the file size it announced; the download was discarded.',
            );
          }
          for (let offset = 0; offset < value.length;)
            offset += writeSync(fd, value, offset, value.length - offset);
          received += value.length;
          watchdog.arm();
          options.onProgress?.(received, current.totalBytes);
        }
      } finally {
        if (!closed) closeSync(fd);
        // Cancel rather than only release: a body left unread holds the connection open.
        await reader.cancel().catch(() => undefined);
      }
      const size = statSync(options.partPath).size;
      if (size === current.totalBytes) return current;
      if (size > current.totalBytes) reset();
      lastError = new EudamedError('NETWORK', 'EUDAMED download ended early', undefined, true);
      await pause(attempt);
    } catch (cause) {
      const error = transportError(cause, watchdog.timedOut(), options.signal);
      if (!error.retryable) throw error;
      lastError = error;
      await pause(attempt);
    } finally {
      watchdog.stop();
      options.signal?.removeEventListener('abort', abort);
    }
  }
  throw (
    lastError ?? new EudamedError('DATASET', 'EUDAMED download did not complete', undefined, true)
  );
}

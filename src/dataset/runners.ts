import { Worker } from 'node:worker_threads';
import { cancellationError, checkSignal } from '../cancellation.js';
import { EudamedError } from '../errors.js';
import type { BuildOptions, BuildResult } from './build.js';
import { openSnapshot, runQuery, type DeviceQuery, type QueryResult } from './query.js';
import type { DatabaseSync } from 'node:sqlite';

export interface QueryRunner {
  run(query: DeviceQuery, signal?: AbortSignal): Promise<QueryResult>;
  close(): Promise<void>;
}
export type OpenQueries = (snapshotPath: string) => QueryRunner;
export type BuildFunction = (
  gzPath: string,
  dbPath: string,
  options?: BuildOptions,
) => Promise<BuildResult>;
export interface WorkerFailure {
  code: EudamedError['code'];
  message: string;
}

export function describeFailure(error: unknown, fallback: string): WorkerFailure {
  return error instanceof EudamedError
    ? { code: error.code, message: error.message }
    : { code: 'DATASET', message: fallback };
}

/** Runs queries on the calling thread; used by tests and short-lived scripts. */
export function localQueryRunner(path: string): QueryRunner {
  let db: DatabaseSync | null = null;
  return {
    async run(query, signal) {
      checkSignal(signal);
      db ??= openSnapshot(path);
      return runQuery(db, query);
    },
    async close() {
      db?.close();
      db = null;
    },
  };
}

/**
 * Runs queries in a worker thread, so a long substring scan never blocks the MCP connection and
 * cancelling a request terminates its scan. Queries that were waiting on the same worker are not
 * failed by that: they are sent again to a new worker.
 */
export function workerQueryRunner(path: string): QueryRunner {
  interface Request {
    query: DeviceQuery;
    worker: Worker;
    resolve: (result: QueryResult) => void;
    reject: (error: Error) => void;
  }
  let worker: Worker | null = null;
  let nextId = 0;
  const pending = new Map<number, Request>();
  const on = (target: Worker) => [...pending].filter(([, request]) => request.worker === target);
  const failOn = (target: Worker, error: Error) => {
    for (const [id, request] of on(target)) {
      pending.delete(id);
      request.reject(error);
    }
  };
  // An idle worker must not keep the process alive, but one with a query in flight must, or a
  // short-lived caller exits before the answer arrives.
  const settle = (target: Worker) => {
    if (on(target).length === 0) target.unref();
  };
  const start = () => {
    const created = new Worker(new URL('./query-worker.js', import.meta.url), {
      workerData: { path },
    });
    created.on(
      'message',
      (message: { id: number; result?: QueryResult; error?: WorkerFailure }) => {
        const request = pending.get(message.id);
        if (!request || request.worker !== created) return;
        pending.delete(message.id);
        if (message.error)
          request.reject(new EudamedError(message.error.code, message.error.message));
        else request.resolve(message.result!);
      },
    );
    created.on('error', () =>
      failOn(created, new EudamedError('DATASET', 'Local device query failed.')),
    );
    created.on('exit', () => {
      if (worker === created) worker = null;
      failOn(created, new EudamedError('DATASET', 'Local device query stopped unexpectedly.'));
    });
    created.unref();
    return created;
  };
  const post = (id: number, request: Request) => {
    worker ??= start();
    request.worker = worker;
    worker.ref();
    worker.postMessage({ id, query: request.query });
  };
  return {
    run(query, signal) {
      checkSignal(signal);
      const id = ++nextId;
      return new Promise<QueryResult>((resolve, reject) => {
        const abort = () => {
          const request = pending.get(id);
          if (!request) return;
          pending.delete(id);
          const stopped = request.worker;
          if (worker === stopped) worker = null;
          // Move the other queries off the worker being stopped before it exits.
          for (const [otherId, other] of on(stopped)) post(otherId, other);
          void stopped.terminate();
          reject(cancellationError(signal!));
        };
        const request: Request = {
          query,
          worker: null as unknown as Worker,
          resolve: (result) => {
            signal?.removeEventListener('abort', abort);
            settle(request.worker);
            resolve(result);
          },
          reject: (error) => {
            signal?.removeEventListener('abort', abort);
            settle(request.worker);
            reject(error);
          },
        };
        signal?.addEventListener('abort', abort, { once: true });
        pending.set(id, request);
        post(id, request);
      });
    },
    async close() {
      const current = worker;
      worker = null;
      await current?.terminate();
    },
  };
}

/** Builds the snapshot in a worker thread so indexing millions of rows never blocks the server. */
export const buildInWorker: BuildFunction = (gzPath, dbPath, options = {}) =>
  new Promise<BuildResult>((resolve, reject) => {
    checkSignal(options.signal);
    const worker = new Worker(new URL('./build-worker.js', import.meta.url), {
      workerData: { gzPath, dbPath },
    });
    let settled = false;
    const settle = (action: () => void) => {
      if (settled) return;
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      action();
    };
    const abort = () => void worker.terminate();
    options.signal?.addEventListener('abort', abort, { once: true });
    worker.on(
      'message',
      (
        message: { type: string; records?: number; result?: BuildResult } & Partial<WorkerFailure>,
      ) => {
        if (message.type === 'progress') options.onProgress?.(message.records!);
        else if (message.type === 'done') settle(() => resolve(message.result!));
        else settle(() => reject(new EudamedError(message.code ?? 'DATASET', message.message!)));
      },
    );
    worker.on('error', () =>
      settle(() => reject(new EudamedError('DATASET', 'Building the local device index failed.'))),
    );
    worker.on('exit', () =>
      settle(() =>
        reject(
          options.signal?.aborted
            ? cancellationError(options.signal)
            : new EudamedError('DATASET', 'Building the local device index stopped unexpectedly.'),
        ),
      ),
    );
  });

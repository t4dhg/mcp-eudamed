import type { DatabaseSync } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { openSnapshot, runQuery, type DeviceQuery } from './query.js';
import { describeFailure } from './runners.js';

const { path } = workerData as { path: string };
let db: DatabaseSync | null = null;
parentPort!.on('message', ({ id, query }: { id: number; query: DeviceQuery }) => {
  try {
    db ??= openSnapshot(path);
    parentPort!.postMessage({ id, result: runQuery(db, query) });
  } catch (error) {
    parentPort!.postMessage({ id, error: describeFailure(error, 'Local device query failed.') });
  }
});

import { parentPort, workerData } from 'node:worker_threads';
import { buildSnapshot } from './build.js';
import { describeFailure } from './runners.js';

const { gzPath, dbPath } = workerData as { gzPath: string; dbPath: string };
try {
  const result = await buildSnapshot(gzPath, dbPath, {
    onProgress: (records) => parentPort!.postMessage({ type: 'progress', records }),
  });
  parentPort!.postMessage({ type: 'done', result });
} catch (error) {
  const failure = describeFailure(
    error,
    `Building the local device index failed: ${error instanceof Error ? error.message : 'unknown error'}`,
  );
  parentPort!.postMessage({ type: 'error', ...failure });
}

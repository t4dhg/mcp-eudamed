import { delay } from './cancellation.js';
import type { DeviceDataset, UpdateInfo } from './dataset/dataset.js';

export interface ProgressUpdate {
  progress: number;
  total: number;
  message: string;
}

const preparing = new Set<UpdateInfo['state']>(['checking', 'downloading', 'indexing']);
// Share of the whole preparation each phase takes, from the full-scale run of 8 December 2026
// (about 11 minutes downloading, 9 indexing).
const downloadShare = 55;

/** One overall percentage across checking, downloading and indexing. */
function overall(update: UpdateInfo): number {
  const percent = update.percent ?? 0;
  if (update.state === 'downloading') return Math.round((percent * downloadShare) / 100);
  if (update.state === 'indexing')
    return downloadShare + Math.round((percent * (100 - downloadShare)) / 100);
  return 0;
}

function describe(update: UpdateInfo): string {
  const percent = update.percent === null ? '' : ` ${update.percent}%`;
  const eta =
    update.etaSeconds === null
      ? ''
      : `, about ${Math.max(1, Math.round(update.etaSeconds / 60))} min left in this step`;
  const who = update.startedBy === 'another-session' ? ' (by another session)' : '';
  return `EUDAMED device data: ${update.state}${percent}${eta}${who}`;
}

/**
 * Wait for the local device data while reporting progress, for clients that asked for progress.
 * Returns true once preparation has ended (the caller then searches again; a failure is reported
 * by that search) and false if it is still running when `maxWaitMs` has passed. 100 is sent only
 * when the data is ready; a failed preparation ends without it.
 */
export async function waitForDeviceData(
  dataset: DeviceDataset,
  report: (update: ProgressUpdate) => Promise<void>,
  options: { maxWaitMs: number; signal?: AbortSignal; intervalMs?: number },
): Promise<boolean> {
  const deadline = Date.now() + options.maxWaitMs;
  const interval = options.intervalMs ?? 2000;
  let last = -1;
  // Progress must increase with every notification, so repeat only when it has moved.
  const send = async (progress: number, message: string) => {
    if (progress <= last) return;
    last = progress;
    await report({ progress, total: 100, message });
  };
  for (;;) {
    const update = dataset.update();
    if (!preparing.has(update.state)) {
      if (update.state === 'current') await send(100, 'EUDAMED device data is ready');
      return true;
    }
    // 99 at most until preparation has really ended, so 100 always means ready.
    await send(Math.min(99, overall(update)), describe(update));
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await Promise.race([
      dataset.backgroundSync ?? new Promise<void>(() => undefined),
      delay(Math.min(interval, remaining), options.signal),
    ]);
  }
}

import { describe, expect, it } from 'vitest';
import type { DeviceDataset, UpdateInfo } from '../dataset/dataset.js';
import { waitForDeviceData, type ProgressUpdate } from '../progress.js';

const idle: UpdateInfo = {
  state: 'current',
  startedBy: 'this-session',
  percent: null,
  etaSeconds: null,
  checkedAt: null,
  error: null,
  note: null,
};

/** A dataset whose update() walks through the given states, then stays on the last one. */
function walking(states: Partial<UpdateInfo>[]): DeviceDataset {
  let step = 0;
  return {
    update: () => ({ ...idle, ...states[Math.min(step++, states.length - 1)] }),
    backgroundSync: null,
  } as unknown as DeviceDataset;
}

async function watch(states: Partial<UpdateInfo>[], maxWaitMs = 10000) {
  const reports: ProgressUpdate[] = [];
  const ended = await waitForDeviceData(
    walking(states),
    async (update) => {
      reports.push(update);
    },
    { maxWaitMs, intervalMs: 1 },
  );
  return { ended, reports, progress: reports.map((report) => report.progress) };
}

describe('waitForDeviceData', () => {
  it('reports one rising percentage across downloading and indexing, and 100 only when ready', async () => {
    const { ended, reports, progress } = await watch([
      { state: 'downloading', percent: 50 },
      { state: 'downloading', percent: 50 },
      { state: 'indexing', percent: 0 },
      { state: 'indexing', percent: 99 },
      { state: 'current' },
    ]);
    expect(ended).toBe(true);
    // Downloading is 55% of the whole, indexing the other 45%; the unchanged step is not repeated.
    expect(progress).toEqual([28, 55, 99, 100]);
    expect(reports.every((report) => report.total === 100)).toBe(true);
    expect(reports.at(-1)!.message).toBe('EUDAMED device data is ready');
    expect(reports.filter((report) => report.message.includes('ready'))).toHaveLength(1);
  });

  it('never sends a lower value than before', async () => {
    const { progress } = await watch([
      { state: 'indexing', percent: 50 },
      // Another session restarted from the download: its lower figure is not sent.
      { state: 'downloading', percent: 90 },
      { state: 'current' },
    ]);
    expect(progress).toEqual([78, 100]);
  });

  it('ends without announcing readiness when preparation failed', async () => {
    const { ended, reports, progress } = await watch([
      { state: 'downloading', percent: 10 },
      { state: 'failed', error: 'disk full' },
    ]);
    expect(ended).toBe(true);
    expect(progress).toEqual([6]);
    expect(reports.some((report) => report.message.includes('ready'))).toBe(false);
  });

  it('gives up at the limit with the progress so far, never 100', async () => {
    const { ended, progress } = await watch([{ state: 'downloading', percent: 40 }], 0);
    expect(ended).toBe(false);
    expect(progress).toEqual([22]);
  });

  it('describes the step, its time left and who is preparing the data', async () => {
    const { reports } = await watch(
      [{ state: 'downloading', percent: 34, etaSeconds: 360, startedBy: 'another-session' }],
      0,
    );
    expect(reports[0].message).toBe(
      'EUDAMED device data: downloading 34%, about 6 min left in this step (by another session)',
    );
  });
});

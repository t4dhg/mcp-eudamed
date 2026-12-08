import type { EudamedClient } from './client.js';
import type { UpdateInfo } from './dataset/dataset.js';
import { errorMessage } from './errors.js';

interface Output {
  write(text: string): unknown;
}

function progressLine(update: UpdateInfo): string {
  const percent = update.percent === null ? '' : ` ${update.percent}%`;
  const eta =
    update.etaSeconds === null
      ? ''
      : ` (about ${Math.max(1, Math.round(update.etaSeconds / 60))} min left)`;
  return `${update.state}${percent}${eta}`;
}

/**
 * Bring the local device data up to date in the foreground, printing progress. For machines that
 * set EUDAMED_AUTO_SYNC=false, or to prepare the data before the first device search.
 * Returns the process exit code.
 */
export async function runSync(
  client: EudamedClient,
  out: Output,
  options: { signal?: AbortSignal; intervalMs?: number } = {},
): Promise<number> {
  const { dataset } = client;
  out.write(`Source: ${dataset.options.bulkUrl}\nData folder: ${dataset.options.dataDir}\n`);
  let last = '';
  const report = () => {
    const update = dataset.update();
    if (!['checking', 'downloading', 'indexing'].includes(update.state)) return;
    const line = progressLine(update);
    if (line !== last) out.write(`${line}\n`);
    last = line;
  };
  const running = dataset.sync(options.signal);
  report();
  const timer = setInterval(report, options.intervalMs ?? 5000);
  try {
    const { outcome, snapshot } = await running;
    if (outcome === 'busy') {
      out.write(
        'Another EUDAMED MCP session is already updating the device data. Try again when it has finished.\n',
      );
      return 1;
    }
    const detail = `${snapshot!.records} devices, file last modified ${snapshot!.lastModified ?? 'unknown'}`;
    out.write(
      outcome === 'current'
        ? `Already up to date: ${detail}.\n`
        : `Updated: ${detail}, ${(dataset.localData().sizeBytes / 1024 ** 3).toFixed(1)} GB on disk.\n`,
    );
    return 0;
  } catch (error) {
    if (options.signal?.aborted) {
      out.write('Stopped. The partial download is kept and resumes next time.\n');
      return 130;
    }
    out.write(`Sync failed: ${errorMessage(error)}\n`);
    return 1;
  } finally {
    clearInterval(timer);
    await client.dataset.close();
  }
}

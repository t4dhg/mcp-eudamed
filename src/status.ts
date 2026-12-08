import type { EudamedClient } from './client.js';
import { actorRecordSchema } from './schemas.js';
import { checkSignal, type RequestOptions } from './cancellation.js';
import { EudamedError, errorMessage, devicePortalUrl } from './errors.js';
// Public historical positive control, observed 2026-11-09. Disappearance is not proof of outage.
const actorId = 'GB-MF-000017972';
const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

/**
 * Report where device data stands without changing anything: the published daily file, the copy
 * on this computer, any update in progress, and an actor control for the API that is still live.
 */
export async function checkStatus(client: EudamedClient, options: RequestOptions = {}) {
  const failure = (error: unknown) => {
    checkSignal(options.signal);
    return {
      status: error instanceof EudamedError ? (error.status ?? null) : null,
      error: errorMessage(error),
    };
  };
  checkSignal(options.signal);
  let device;
  try {
    const remote = await client.dataset.probe(options.signal);
    device = { available: true, ...remote, status: 206, error: null };
  } catch (error) {
    device = {
      available: false,
      etag: null,
      lastModified: null,
      totalBytes: null,
      ...failure(error),
    };
  }
  const deviceProbe = {
    endpoint: 'eudamed-udi-full',
    sourceUrl: client.dataset.options.bulkUrl,
    checkedAt: new Date().toISOString(),
    ...device,
  };
  let actors;
  try {
    checkSignal(options.signal);
    const result = await client.http.get('actors', { ACTOR_ID: actorId }, actorRecordSchema, {
      ...options,
      bypassCache: true,
    });
    actors = {
      endpoint: 'actors',
      status: 200,
      matched: result.records.some((row) => row.ACTOR_ID === actorId),
      sourceUrl: result.sourceUrl,
      retrievedAt: result.retrievedAt,
      error: null,
    };
  } catch (error) {
    actors = { endpoint: 'actors', matched: false, ...failure(error) };
  }
  const local = {
    ...client.dataset.localState(),
    ...(await client.dataset.checkLocal(options.signal)),
  };
  const { update, snapshot } = local;
  const autoSync = client.dataset.options.autoSync;
  const failed =
    update.state === 'failed' ? ` The last update attempt failed: ${update.error}.` : '';
  let status: string;
  let interpretation: string;
  if (['checking', 'downloading', 'indexing'].includes(update.state)) {
    status = 'syncing';
    const percent = update.percent === null ? '' : ` (${update.percent}%)`;
    const who = update.startedBy === 'another-session' ? ' by another session' : '';
    interpretation = `EUDAMED device data is being ${update.state === 'checking' ? 'checked' : update.state} on this computer${who}${percent}. ${snapshot ? 'Device searches use the previous snapshot meanwhile.' : 'Device searches work once it finishes.'}`;
  } else if (local.searchable === false) {
    status = 'local-data-unreadable';
    interpretation = `The EUDAMED device data on this computer cannot be searched (${local.error}). Ask the user whether to delete it with eudamed_delete_local_data; the next device search then downloads it again.`;
  } else if (deviceProbe.available) {
    if (!snapshot) {
      status = 'not-downloaded';
      interpretation = autoSync
        ? `No EUDAMED device data on this computer yet. The first device search downloads the daily extract (${gigabytes(deviceProbe.totalBytes!)}) and indexes it in the background, which takes several minutes.${failed}`
        : `No EUDAMED device data on this computer yet, and automatic download is off. Run "npx -y @t4dhg/mcp-eudamed sync" to download the daily extract (${gigabytes(deviceProbe.totalBytes!)}).${failed}`;
    } else if (snapshot.etag === deviceProbe.etag) {
      status = 'available';
      interpretation = `The device data on this computer is the current EUDAMED daily extract (last modified ${snapshot.lastModified ?? 'unknown'}, ${snapshot.records} devices). Device searches run locally.`;
    } else {
      status = 'update-available';
      interpretation = `A newer EUDAMED daily extract is published (last modified ${deviceProbe.lastModified ?? 'unknown'}). The data on this computer (last modified ${snapshot.lastModified ?? 'unknown'}) stays searchable until ${autoSync ? 'the next device search has downloaded and indexed the new file' : 'the sync command is run'}.${failed}`;
    }
  } else if (actors.matched) {
    status = 'upstream-unavailable';
    interpretation = `The EUDAMED daily device file could not be reached (${deviceProbe.error}) while the actor API answered. ${snapshot ? `Device searches keep using the local snapshot (last modified ${snapshot.lastModified ?? 'unknown'}).` : 'Device searches are unavailable until the file can be downloaded.'} Failed requests do not establish absence.`;
  } else {
    status = 'inconclusive';
    interpretation =
      'Neither the EUDAMED daily device file nor the actor control could be confirmed; the cause may be on this side of the network. Availability applies only to these checks at observation time.';
  }
  return {
    status,
    probes: { device: deviceProbe, actors },
    local,
    canary: { manufacturerSrn: actorId, lastKnownGood: '2026-11-09' },
    manualSearchUrl: devicePortalUrl,
    interpretation,
  };
}

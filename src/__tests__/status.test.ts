import { describe, expect, it } from 'vitest';
import { EudamedError } from '../errors.js';
import { gzipDevices, device } from './helpers/dataset-fixture.js';
import { snapshotClient, snapshotEtag } from './helpers/snapshot-client.js';

const actorControl = 'GB-MF-000017972';
const actorFetch =
  (healthy = true): typeof fetch =>
  async () =>
    healthy
      ? new Response(JSON.stringify({ value: [{ ACTOR_ID: actorControl }] }))
      : new Response('down', { status: 503 });

describe('eudamed_status', () => {
  it('reports not-downloaded without starting the download itself', async () => {
    const { client, dataset, server } = await snapshotClient({ ready: false, fetch: actorFetch() });
    const status = await client.status();
    expect(status.status).toBe('not-downloaded');
    expect(status.probes.device).toMatchObject({
      available: true,
      etag: snapshotEtag,
      lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT',
      totalBytes: expect.any(Number),
      error: null,
    });
    expect(status.local.present).toBe(false);
    expect(status.interpretation).toMatch(/first device search downloads/i);
    expect(server.requests).toEqual([{ range: 'bytes=0-0', ifMatch: null, ifNoneMatch: null }]);
    expect(dataset.backgroundSync).toBeNull();
  });

  it('reports available when the local snapshot is the published file', async () => {
    const { client } = await snapshotClient({ fetch: actorFetch() });
    const status = await client.status();
    expect(status.status).toBe('available');
    expect(status.local).toMatchObject({ present: true, snapshot: { etag: snapshotEtag } });
    expect(status.probes.actors).toMatchObject({ matched: true, status: 200 });
  });

  it('reports update-available when EUDAMED has published a newer file', async () => {
    const { client, server } = await snapshotClient({ fetch: actorFetch() });
    server.publish(gzipDevices([device(1)]), '"fixture-2"');
    const status = await client.status();
    expect(status.status).toBe('update-available');
    expect(status.interpretation).toMatch(/newer EUDAMED daily extract/);
    expect(status.interpretation).toMatch(/stays searchable/);
  });

  it('reports syncing while the download runs in this session', async () => {
    const { client, dataset } = await snapshotClient({ ready: false, fetch: actorFetch() });
    await client.devices({ tradeName: 'skin' }).catch(() => undefined);
    const status = await client.status();
    expect(status.status).toBe('syncing');
    expect(status.local.update.startedBy).toBe('this-session');
    await dataset.backgroundSync;
    expect((await client.status()).status).toBe('available');
  });

  it('separates an unreachable device file from a general outage', async () => {
    const { client, server } = await snapshotClient({ fetch: actorFetch() });
    server.status = 503;
    const status = await client.status();
    expect(status.status).toBe('upstream-unavailable');
    expect(status.probes.device).toMatchObject({ available: false, status: 503 });
    expect(status.interpretation).toMatch(/keep using the local snapshot/);
  });

  it('reports local data that cannot be searched, and how to recover', async () => {
    const { client } = await snapshotClient({
      fetch: actorFetch(),
      openQueries: () => ({
        run: async () => {
          throw new EudamedError('DATASET', 'Local device snapshot is unreadable.');
        },
        close: async () => undefined,
      }),
    });
    const status = await client.status();
    expect(status.status).toBe('local-data-unreadable');
    expect(status.local).toMatchObject({
      present: true,
      searchable: false,
      error: 'Local device snapshot is unreadable.',
    });
    expect(status.interpretation).toContain('eudamed_delete_local_data');
    const healthy = await (await snapshotClient({ fetch: actorFetch() })).client.status();
    expect(healthy.local).toMatchObject({ searchable: true, error: null });
  });

  it('stays inconclusive when neither the file nor the actor control answers', async () => {
    const { client, server } = await snapshotClient({
      fetch: actorFetch(false),
      sleep: async () => undefined,
    });
    server.status = 503;
    expect((await client.status()).status).toBe('inconclusive');
  });

  it('checks the actor control afresh every time rather than from cache', async () => {
    let calls = 0;
    const { client } = await snapshotClient({
      fetch: async (...args) => {
        calls++;
        return actorFetch()(...args);
      },
    });
    await client.status();
    await client.status();
    expect(calls).toBe(2);
  });

  it('no longer reports the retired per-device endpoint or its outage heuristic', async () => {
    const { client } = await snapshotClient({ fetch: actorFetch() });
    const text = JSON.stringify(await client.status());
    expect(text).not.toContain('/eudamed/udi');
    expect(text).not.toContain('Data not found');
    expect(text).not.toContain('probable-device-dataset-outage');
  });
});

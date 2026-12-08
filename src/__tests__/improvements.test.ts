import { describe, it, expect, vi } from 'vitest';
import { EudamedClient } from '../client.js';
import { readConfig } from '../config.js';
import { investigate } from '../investigation.js';
import { device } from './helpers/dataset-fixture.js';
import { snapshotClient } from './helpers/snapshot-client.js';
const srn = (n: number) => `US-MF-${String(n).padStart(9, '0')}`;
const row = {
  PRIMARY_DI: '0001',
  TRADE_NAME: 'Current',
  MF_SRN: 'US-MF-000000001',
  VERSION_NUMBER: 2,
};
const response = (value: unknown[]) => new Response(JSON.stringify({ value }));
describe('investigation improvements', () => {
  it('keeps identifier matches despite stale names and separates unrelated portfolio devices', async () => {
    const { client } = await snapshotClient({
      rows: [device(1, row), device(2, { ...row, PRIMARY_DI: '0002', TRADE_NAME: 'Other' })],
      fetch: async (input) =>
        response(String(input).includes('/actors') ? [{ ACTOR_ID: row.MF_SRN }] : []),
    });
    const result = await investigate(client, { primaryDi: '0001', tradeName: 'Old name' });
    expect(result.searches.map((s) => [s.field, s.result?.provenance.localQuery])).toEqual([
      ['primaryDi', 'PRIMARY_DI = "0001"; offset 0, limit 10'],
      ['tradeName', 'TRADE_NAME = "Old name"; offset 0, limit 10'],
    ]);
    expect(result.targetEvidence.map((r) => r.identity.primaryDi)).toEqual(['0001']);
    expect(result.portfolioEvidence.map((r) => r.identity.primaryDi)).toEqual(['0002']);
    expect(result.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'tradeName', supplied: 'Old name', observed: 'Current' }),
      ]),
    );
    expect(result.report).toContain('0001');
    expect(result.report).toContain('unverified');
  });
  it('retains contradictory identity routes without silently choosing one', async () => {
    const { client } = await snapshotClient({
      rows: [
        device(1, { PRIMARY_DI: '0001', BASIC_UDI: 'BASIC-OTHER' }),
        device(2, { PRIMARY_DI: '0002', BASIC_UDI: 'BASIC-X' }),
      ],
    });
    const result = await investigate(client, { primaryDi: '0001', basicUdi: 'BASIC-X' });
    expect(result.conflicts.some((c) => c.field === 'basicUdi')).toBe(true);
    expect(result.identityStatus).toBe('conflicting');
    expect(result.searches.map((s) => s.field)).toEqual(['primaryDi', 'basicUdi']);
  });
  it('enforces a whole-investigation deadline and stops further requests', async () => {
    const fetcher = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
    );
    // The snapshot is built with real timers; only the investigation runs on fake ones.
    const { client: api } = await snapshotClient({ rows: [device(1, row)], fetch: fetcher });
    vi.useFakeTimers();
    try {
      const pending = investigate(api, { tradeName: 'Current', deadlineMs: 20 });
      await vi.advanceTimersByTimeAsync(25);
      const result = await pending;
      expect(result.status).toBe('timed-out');
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(result.report).toContain('timed-out');
    } finally {
      vi.useRealTimers();
    }
  });
});
describe('cancellation', () => {
  it('aborts queued requests without blocking unrelated later work', async () => {
    let release!: () => void;
    const started: string[] = [];
    const api = new EudamedClient(readConfig({}), {
      fetch: async (input) => {
        started.push(String(input));
        if (started.length === 1)
          await new Promise<void>((r) => {
            release = r;
          });
        return response([{ ACTOR_ID: srn(1) }]);
      },
    });
    const first = api.actors({ actorId: srn(1) });
    await new Promise((r) => setTimeout(r, 0));
    const controller = new AbortController();
    const cancelled = expect(
      api.actors({ actorId: srn(2) }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    controller.abort();
    await cancelled;
    release();
    await first;
    await api.actors({ actorId: srn(3) });
    expect(started).toHaveLength(2);
    expect(started[1]).toContain(srn(3));
  });
  it('cancels a retry delay before another fetch', async () => {
    const controller = new AbortController();
    const fetcher = vi.fn(
      async () => new Response('', { status: 429, headers: { 'Retry-After': '2' } }),
    );
    const api = new EudamedClient(readConfig({}), { fetch: fetcher });
    const rejected = expect(
      api.actors({ actorId: srn(1) }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    await new Promise((r) => setTimeout(r, 10));
    controller.abort();
    await rejected;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

describe('deadline and report integrity', () => {
  it('retains already gathered targets when later reference loading times out', async () => {
    const { client: api } = await snapshotClient({
      rows: [device(1, { PRIMARY_DI: '0001', MF_SRN: null, MF_NAME: null })],
      fetch: async (_input, init) =>
        new Promise((_resolve, reject) =>
          init!.signal!.addEventListener('abort', () => reject(new Error('stop'))),
        ),
    });
    const result = await investigate(api, { primaryDi: '0001', deadlineMs: 30 });
    expect(result.status).toBe('timed-out');
    expect(result.targetEvidence[0].identity.primaryDi).toBe('0001');
    expect(result.targetEvidence[0].decoded.RISK_CLASS_ID.status).toBe('unresolved');
    expect(result.report).toContain('Failed step references');
  });
  it('handles already cancelled investigations without any fetch', async () => {
    const { client: api, urls, server } = await snapshotClient({ ready: false });
    const result = await investigate(api, { primaryDi: '0001' }, { signal: AbortSignal.abort() });
    expect(result.status).toBe('cancelled');
    expect(result.identityStatus).toBe('unresolved');
    expect(urls).toHaveLength(0);
    expect(server.requests).toHaveLength(0);
  });
  it('cancels an in-flight request without retrying', async () => {
    const controller = new AbortController();
    let started!: () => void;
    const began = new Promise<void>((r) => {
      started = r;
    });
    const fetcher = vi.fn<typeof fetch>(
      async (_url, init) =>
        new Promise((_resolve, reject) => {
          started();
          init!.signal!.addEventListener('abort', () => reject(new Error('stop')));
        }),
    );
    const api = new EudamedClient(readConfig({}), { fetch: fetcher });
    const result = expect(
      api.actors({ actorId: srn(1) }, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'CANCELLED' });
    await began;
    controller.abort();
    await result;
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});

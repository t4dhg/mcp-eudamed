import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SyncLock } from '../dataset/lock.js';
import { runSync } from '../sync-command.js';
import { snapshotClient } from './helpers/snapshot-client.js';

function sink() {
  const lines: string[] = [];
  return { lines, write: (text: string) => lines.push(text), text: () => lines.join('') };
}

describe('sync command', () => {
  it('downloads and indexes in the foreground, then reports that it is current', async () => {
    const { client, dir } = await snapshotClient({ ready: false });
    const first = sink();
    expect(await runSync(client, first)).toBe(0);
    expect(first.text()).toContain(`Data folder: ${dir}`);
    expect(first.text()).toMatch(/Updated: 6 devices, file last modified Tue, 08 Dec 2026/);
    const second = sink();
    expect(await runSync(client, second)).toBe(0);
    expect(second.text()).toMatch(/Already up to date: 6 devices/);
    expect(second.text()).not.toContain('Updated:');
  });

  it('leaves the work to a session that is already updating', async () => {
    const { client, dir } = await snapshotClient({ ready: false });
    // Another session set up the folder and is downloading.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, '.mcp-eudamed'), '{"createdDirectory":true}');
    const other = SyncLock.acquire(dir)!;
    const out = sink();
    expect(await runSync(client, out)).toBe(1);
    expect(out.text()).toContain('Another EUDAMED MCP session is already updating');
    other.release();
  });

  it('reports a failure with its reason and a non-zero exit code', async () => {
    const { client, server } = await snapshotClient({ ready: false });
    server.status = 404;
    const out = sink();
    expect(await runSync(client, out)).toBe(1);
    expect(out.text()).toContain('Sync failed: EUDAMED has not published the device data file');
  });

  it('reports a stop as resumable rather than as a failure', async () => {
    const { client, server } = await snapshotClient({ ready: false });
    const controller = new AbortController();
    server.dropNextAfter(10);
    const out = sink();
    const pending = runSync(client, out, { signal: controller.signal });
    controller.abort();
    expect(await pending).toBe(130);
    expect(out.text()).toContain('Stopped. The partial download is kept and resumes next time.');
    expect(out.text()).not.toContain('Sync failed');
  });

  it('prints progress while it runs', async () => {
    const { client } = await snapshotClient({ ready: false });
    const out = sink();
    await runSync(client, out, { intervalMs: 1 });
    expect(out.text()).toMatch(/^(checking|downloading|indexing)/m);
  });
});

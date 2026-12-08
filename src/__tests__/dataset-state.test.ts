import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultDataDirectory } from '../dataset/paths.js';
import { readManifest, writeManifest, type Manifest } from '../dataset/manifest.js';
import { SyncLock, activeLockHolder } from '../dataset/lock.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'eudamed-state-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('defaultDataDirectory', () => {
  it.each([
    ['darwin', {}, '/home/u/Library/Caches/mcp-eudamed'],
    ['linux', {}, '/home/u/.cache/mcp-eudamed'],
    ['linux', { XDG_CACHE_HOME: '/xdg' }, '/xdg/mcp-eudamed'],
    ['linux', { XDG_CACHE_HOME: 'relative/cache' }, '/home/u/.cache/mcp-eudamed'],
    [
      'win32',
      { LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' },
      'C:\\Users\\u\\AppData\\Local\\mcp-eudamed',
    ],
  ] as const)('%s %j', (platform, env, expected) => {
    expect(defaultDataDirectory(env, platform, '/home/u')).toBe(expected);
  });
});

const manifest: Manifest = {
  formatVersion: 1,
  schemaVersion: 1,
  etag: '"0x0000000000000001"',
  lastModified: 'Tue, 08 Dec 2026 05:30:33 GMT',
  totalBytes: 1800000000,
  sourceUrl: 'https://example.test/eudamed-udi-full/?format=json&api-version=v1.0',
  downloadedAt: '2026-12-08T07:10:00.000Z',
  builtAt: '2026-12-08T07:20:00.000Z',
  checkedAt: '2026-12-08T07:10:00.000Z',
  records: 7000000,
  rejected: 0,
  unknownColumns: [],
  snapshotFile: 'udi-0123456789abcdef.sqlite',
};

describe('manifest', () => {
  it('round-trips and leaves no temporary file behind', () => {
    writeManifest(dir, manifest);
    expect(readManifest(dir)).toEqual(manifest);
    expect(readdirSync(dir)).toEqual(['manifest.json']);
  });
  it('treats a missing or corrupt manifest as no snapshot', () => {
    expect(readManifest(dir)).toBeNull();
    writeFileSync(join(dir, 'manifest.json'), '{"formatVersion": 1, "etag": ');
    expect(readManifest(dir)).toBeNull();
  });
  it('rejects a snapshot file name that could escape the data directory', () => {
    writeFileSync(
      join(dir, 'manifest.json'),
      JSON.stringify({ ...manifest, snapshotFile: '../../elsewhere.sqlite' }),
    );
    expect(readManifest(dir)).toBeNull();
  });
});

describe('SyncLock', () => {
  it('admits one holder at a time', () => {
    const first = SyncLock.acquire(dir);
    expect(first).not.toBeNull();
    expect(SyncLock.acquire(dir)).toBeNull();
    expect(activeLockHolder(dir)?.pid).toBe(process.pid);
    first!.release();
    expect(activeLockHolder(dir)).toBeNull();
    expect(SyncLock.acquire(dir)).not.toBeNull();
  });
  it('takes over a lock whose holder stopped sending heartbeats', () => {
    const abandoned = SyncLock.acquire(dir);
    expect(abandoned).not.toBeNull();
    const later = () => Date.now() + 61000;
    expect(activeLockHolder(dir, later)).toBeNull();
    expect(SyncLock.acquire(dir, later)).not.toBeNull();
  });
  it('leaves alone a lock that another session took over after this one went quiet', () => {
    const quiet = SyncLock.acquire(dir)!;
    const later = () => Date.now() + 61000;
    const successor = SyncLock.acquire(dir, later)!;
    expect(successor).not.toBeNull();
    expect(quiet.held()).toBe(false);
    quiet.heartbeat();
    quiet.release();
    expect(successor.held()).toBe(true);
    expect(SyncLock.acquire(dir)).toBeNull();
    successor.release();
    expect(SyncLock.acquire(dir)).not.toBeNull();
  });
  it('treats a fresh lock file that is still being written as held, and an old one as abandoned', () => {
    writeFileSync(join(dir, 'sync.lock'), '');
    expect(activeLockHolder(dir)).not.toBeNull();
    expect(SyncLock.acquire(dir)).toBeNull();
    const later = () => Date.now() + 61000;
    expect(activeLockHolder(dir, later)).toBeNull();
    expect(SyncLock.acquire(dir, later)).not.toBeNull();
  });
  it('never refreshes the lock of a successor with its own heartbeat', () => {
    const quiet = SyncLock.acquire(dir)!;
    const successor = SyncLock.acquire(dir, () => Date.now() + 61000)!;
    const past = new Date(Date.now() - 30000);
    utimesSync(join(dir, 'sync.lock'), past, past);
    quiet.heartbeat();
    expect(Math.round(statSync(join(dir, 'sync.lock')).mtimeMs / 1000)).toBe(
      Math.round(past.getTime() / 1000),
    );
    successor.release();
  });
  it('keeps a lock alive while heartbeats continue', () => {
    const lock = SyncLock.acquire(dir)!;
    lock.heartbeat();
    expect(activeLockHolder(dir, () => Date.now() + 30000)?.pid).toBe(process.pid);
  });
});

import {
  closeSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { dataFiles } from './paths.js';

/** A holder that has not refreshed the lock for this long is presumed gone. */
export const lockStaleMs = 60000;
export const lockHeartbeatMs = 10000;

export interface LockHolder {
  pid: number;
  host: string;
  startedAt: string;
}

/** The current holder of the sync lock, if it is still sending heartbeats. */
export function activeLockHolder(dir: string, now: () => number = Date.now): LockHolder | null {
  const path = join(dir, dataFiles.lock);
  let modified: number;
  try {
    modified = statSync(path).mtimeMs;
  } catch {
    return null;
  }
  if (now() - modified > lockStaleMs) return null;
  try {
    const holder = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockHolder>;
    return {
      pid: Number(holder.pid),
      host: String(holder.host ?? ''),
      startedAt: String(holder.startedAt ?? ''),
    };
  } catch {
    // A fresh lock that is not readable yet is being written by its new holder right now.
    return { pid: Number.NaN, host: '', startedAt: '' };
  }
}

/** One process at a time downloads and indexes; every MCP session is its own process. */
export class SyncLock {
  private released = false;
  private constructor(
    private readonly path: string,
    private readonly token: string,
  ) {}

  static acquire(dir: string, now: () => number = Date.now): SyncLock | null {
    const path = join(dir, dataFiles.lock);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = openSync(path, 'wx');
        const token = randomUUID();
        try {
          writeSync(
            fd,
            JSON.stringify({
              pid: process.pid,
              host: hostname(),
              startedAt: new Date(now()).toISOString(),
              token,
            }),
          );
        } finally {
          closeSync(fd);
        }
        return new SyncLock(path, token);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (activeLockHolder(dir, now)) return null;
        rmSync(path, { force: true });
      }
    }
    return null;
  }

  /** Whether the lock file is still this holder's, not one another session took over. */
  held(): boolean {
    if (this.released) return false;
    try {
      return (
        (JSON.parse(readFileSync(this.path, 'utf8')) as { token?: unknown }).token === this.token
      );
    } catch {
      return false;
    }
  }

  heartbeat() {
    if (!this.held()) return;
    const time = new Date();
    try {
      utimesSync(this.path, time, time);
    } catch {
      // The lock was removed by the user or by a takeover; the next heartbeat check reports it.
    }
  }

  release() {
    if (this.released) return;
    const mine = this.held();
    this.released = true;
    if (mine) rmSync(this.path, { force: true });
  }
}

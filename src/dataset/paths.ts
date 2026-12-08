import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { posix, sep, win32 } from 'node:path';

/** The OS cache directory: data that can be deleted and downloaded again at any time. */
export function defaultDataDirectory(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  if (platform === 'win32')
    return win32.join(env.LOCALAPPDATA || win32.join(home, 'AppData', 'Local'), 'mcp-eudamed');
  if (platform === 'darwin') return posix.join(home, 'Library', 'Caches', 'mcp-eudamed');
  // The XDG specification says to ignore a relative XDG_CACHE_HOME.
  const xdg = env.XDG_CACHE_HOME && posix.isAbsolute(env.XDG_CACHE_HOME) ? env.XDG_CACHE_HOME : '';
  return posix.join(xdg || posix.join(home, '.cache'), 'mcp-eudamed');
}

export const dataFiles = {
  /** Marks a folder this server set up; nothing is written to or deleted from a folder without it. */
  marker: '.mcp-eudamed',
  manifest: 'manifest.json',
  progress: 'progress.json',
  lock: 'sync.lock',
  part: 'eudamed-udi-full.json.gz.part',
  partMeta: 'eudamed-udi-full.json.gz.part.json',
} as const;

/** Snapshot file names are derived from the ETag so a new publication never overwrites an open one. */
export function snapshotFileName(etag: string): string {
  return `udi-${createHash('sha256').update(etag).digest('hex').slice(0, 16)}.sqlite`;
}
export const snapshotFilePattern = /^udi-[0-9a-f]{16}\.sqlite$/;

/**
 * A path as shown to the agent and the user: the home folder becomes "~", so results do not carry
 * the account name. The user can still find the folder from it.
 */
export function displayPath(path: string, home: string = homedir()): string {
  if (home && (path === home || path.startsWith(home + sep))) return `~${path.slice(home.length)}`;
  return path;
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// The default data directory derives from the home directory. Point it at a throwaway folder so
// no test can ever read or write the real device data in the user's cache.
const home = mkdtempSync(join(tmpdir(), 'eudamed-home-'));
for (const key of ['HOME', 'USERPROFILE', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'EUDAMED_DATA_DIR'])
  delete process.env[key];
process.env.HOME = home;
process.env.USERPROFILE = home;
afterAll(() => rmSync(home, { recursive: true, force: true }));

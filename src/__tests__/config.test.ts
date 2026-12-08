import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readConfig } from '../config.js';
import { defaultDataDirectory } from '../dataset/paths.js';

describe('device data configuration', () => {
  it('defaults to the published bulk file, the OS cache folder and automatic download', () => {
    const config = readConfig({});
    expect(config.bulkUrl).toBe(
      'https://api.datalake.sante.service.ec.europa.eu/eudamed-udi-full/?format=json&api-version=v1.0',
    );
    expect(config.dataDir).toBe(defaultDataDirectory({}));
    expect(config.dataDir.startsWith(homedir())).toBe(true);
    expect(config.autoSync).toBe(true);
    expect(config.minRecords).toBe(1000000);
    expect(config.progressWaitMs).toBe(25000);
  });

  it('applies overrides and carries the API version into the bulk URL', () => {
    const dataDir = join(homedir(), 'eudamed-data');
    const config = readConfig({
      EUDAMED_DATA_DIR: dataDir,
      EUDAMED_BULK_URL: 'https://mirror.example.test/eudamed-udi-full',
      EUDAMED_API_VERSION: 'v2.0',
      EUDAMED_AUTO_SYNC: 'false',
      EUDAMED_MIN_RECORDS: '5',
      EUDAMED_PROGRESS_WAIT_MS: '0',
    });
    expect(config).toMatchObject({
      dataDir,
      bulkUrl: 'https://mirror.example.test/eudamed-udi-full?format=json&api-version=v2.0',
      autoSync: false,
      minRecords: 5,
      progressWaitMs: 0,
    });
    for (const [value, expected] of [
      ['0', false],
      ['1', true],
      ['true', true],
    ] as const)
      expect(readConfig({ EUDAMED_AUTO_SYNC: value }).autoSync).toBe(expected);
  });

  it.each([
    { EUDAMED_BULK_URL: 'http://mirror.example.test/eudamed-udi-full/' },
    { EUDAMED_BULK_URL: 'https://user:pass@mirror.example.test/' },
    { EUDAMED_BULK_URL: 'https://mirror.example.test/?format=csv' },
    { EUDAMED_DATA_DIR: 'relative/folder' },
    { EUDAMED_AUTO_SYNC: 'sometimes' },
    { EUDAMED_MIN_RECORDS: '0' },
    { EUDAMED_PROGRESS_WAIT_MS: '-1' },
    { EUDAMED_PROGRESS_WAIT_MS: '3600001' },
  ])('rejects unsafe or ambiguous device data settings: %o', (env) => {
    expect(() => readConfig(env)).toThrow();
  });
});

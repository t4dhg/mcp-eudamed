import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { defaultDataDirectory } from './dataset/paths.js';
const positive = (fallback: number, max: number) =>
  z.coerce.number().int().min(1).max(max).default(fallback);
const httpsUrl = (fallback: string) =>
  z
    .string()
    .url()
    .default(fallback)
    .refine((value) => {
      const u = new URL(value);
      return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
    }, 'URL must be HTTPS without credentials, query or fragment');
const schema = z.object({
  EUDAMED_BASE_URL: httpsUrl('https://api.datalake.sante.service.ec.europa.eu/eudamed'),
  EUDAMED_BULK_URL: httpsUrl('https://api.datalake.sante.service.ec.europa.eu/eudamed-udi-full/'),
  EUDAMED_DATA_DIR: z
    .string()
    .refine(isAbsolute, 'EUDAMED_DATA_DIR must be an absolute path')
    .optional(),
  EUDAMED_AUTO_SYNC: z
    .enum(['true', 'false', '1', '0'])
    .default('true')
    .transform((value) => value === 'true' || value === '1'),
  EUDAMED_MIN_RECORDS: positive(1000000, 100000000),
  EUDAMED_PROGRESS_WAIT_MS: z.coerce.number().int().min(0).max(3600000).default(25000),
  EUDAMED_API_VERSION: z
    .string()
    .regex(/^v\d+\.\d+$/)
    .default('v1.0'),
  EUDAMED_MAX_PAGES: positive(10, 50),
  EUDAMED_TIMEOUT_MS: positive(15000, 120000),
  EUDAMED_MAX_RETRIES: z.coerce.number().int().min(0).max(3).default(2),
  EUDAMED_CACHE_TTL_MS: z.coerce.number().int().min(0).max(86400000).default(60000),
  EUDAMED_REFERENCE_TTL_MS: z.coerce.number().int().min(0).max(86400000).default(3600000),
  EUDAMED_MAX_RESPONSE_BYTES: positive(10000000, 50000000),
});
export function readConfig(env: Record<string, string | undefined> = process.env) {
  const c = schema.parse(env);
  const bulkUrl = new URL(c.EUDAMED_BULK_URL);
  bulkUrl.searchParams.set('format', 'json');
  bulkUrl.searchParams.set('api-version', c.EUDAMED_API_VERSION);
  return {
    baseUrl: c.EUDAMED_BASE_URL.replace(/\/$/, ''),
    apiVersion: c.EUDAMED_API_VERSION,
    timeoutMs: c.EUDAMED_TIMEOUT_MS,
    maxPages: c.EUDAMED_MAX_PAGES,
    maxRetries: c.EUDAMED_MAX_RETRIES,
    cacheTtlMs: c.EUDAMED_CACHE_TTL_MS,
    referenceTtlMs: c.EUDAMED_REFERENCE_TTL_MS,
    maxResponseBytes: c.EUDAMED_MAX_RESPONSE_BYTES,
    bulkUrl: bulkUrl.toString(),
    dataDir: c.EUDAMED_DATA_DIR ?? defaultDataDirectory(env),
    autoSync: c.EUDAMED_AUTO_SYNC,
    minRecords: c.EUDAMED_MIN_RECORDS,
    progressWaitMs: c.EUDAMED_PROGRESS_WAIT_MS,
  };
}
export type Config = ReturnType<typeof readConfig>;

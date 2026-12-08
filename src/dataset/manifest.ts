import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { dataFiles, snapshotFilePattern } from './paths.js';

const manifestSchema = z.object({
  formatVersion: z.literal(1),
  schemaVersion: z.number().int(),
  etag: z.string().min(1),
  lastModified: z.string().nullable(),
  totalBytes: z.number().int().nonnegative(),
  sourceUrl: z.string(),
  downloadedAt: z.string(),
  builtAt: z.string(),
  checkedAt: z.string(),
  records: z.number().int().nonnegative(),
  rejected: z.number().int().nonnegative(),
  unknownColumns: z.array(z.string()).max(1000),
  snapshotFile: z.string().regex(snapshotFilePattern),
});
export type Manifest = z.infer<typeof manifestSchema>;

const progressSchema = z.object({
  phase: z.enum(['checking', 'downloading', 'indexing', 'failed', 'complete']),
  pid: z.number().int(),
  startedAt: z.string(),
  phaseStartedAt: z.string(),
  updatedAt: z.string(),
  etag: z.string().nullable(),
  bytes: z.number().nonnegative(),
  totalBytes: z.number().nonnegative().nullable(),
  records: z.number().nonnegative(),
  estimatedRecords: z.number().nonnegative().nullable(),
  error: z.string().nullable(),
  note: z.string().nullable(),
});
export type Progress = z.infer<typeof progressSchema>;

/** Write via a temporary file and rename, so readers never observe a half-written file. */
export function writeJsonAtomic(path: string, value: unknown) {
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2));
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readJson<T>(path: string, schema: z.ZodType<T>): T | null {
  try {
    const parsed = schema.safeParse(JSON.parse(readFileSync(path, 'utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export const readManifest = (dir: string) =>
  readJson(join(dir, dataFiles.manifest), manifestSchema);
export const writeManifest = (dir: string, manifest: Manifest) =>
  writeJsonAtomic(join(dir, dataFiles.manifest), manifest);
export const readProgress = (dir: string) =>
  readJson(join(dir, dataFiles.progress), progressSchema);
export const writeProgress = (dir: string, progress: Progress) =>
  writeJsonAtomic(join(dir, dataFiles.progress), progress);

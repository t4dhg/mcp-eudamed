import { createReadStream, rmSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { checkSignal } from '../cancellation.js';
import { EudamedError } from '../errors.js';
import { deviceSchema } from '../schemas.js';
import { SNAPSHOT_SCHEMA_VERSION, omittedColumns, storedColumns } from './columns.js';
import { normalizeText } from './normalize.js';

export interface BuildResult {
  records: number;
  rejected: number;
  unknownColumns: string[];
}
export interface BuildOptions {
  onProgress?: (records: number) => void;
  signal?: AbortSignal;
  /** Stop beyond this many decompressed bytes. Defaults to maxUncompressedBytes. */
  maxUncompressedBytes?: number;
}

// The 8 December 2026 file decompressed to about 14 GB, with records of about 2 KB per line.
export const maxUncompressedBytes = 64 * 1024 ** 3;
const maxLineBytes = 1024 * 1024;

/**
 * Stop reading a file that cannot pass validation (more than 1% rejected) as soon as that is
 * clear, rather than after indexing all of it: past 100,000 records, or sooner when invalid
 * records outnumber valid ones past the first thousand.
 */
export function tooManyRejected(rejected: number, records: number) {
  if (
    (rejected > 1000 && rejected > records) ||
    (rejected + records >= 100000 && rejected > records * 0.01)
  )
    throw new EudamedError(
      'DATASET',
      `${rejected} of the first ${rejected + records} records in the EUDAMED device data file failed validation; the file format may have changed.`,
    );
}

/**
 * Split decompressed bytes into lines without letting one line, or the whole file, grow without
 * bound: the file comes from the network, so its shape is not trusted.
 */
async function* boundedLines(
  chunks: AsyncIterable<Buffer>,
  maxTotal: number,
): AsyncGenerator<string> {
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let total = 0;
  const overlong = () =>
    new EudamedError(
      'DATASET',
      `A line in the EUDAMED device data file is longer than ${maxLineBytes} bytes; the file format may have changed.`,
    );
  for await (const chunk of chunks) {
    total += chunk.length;
    if (total > maxTotal)
      throw new EudamedError(
        'DATASET',
        `The EUDAMED device data file decompresses to more than ${maxTotal} bytes; the file format may have changed.`,
      );
    let start = 0;
    for (
      let newline = chunk.indexOf(10, start);
      newline !== -1;
      newline = chunk.indexOf(10, start)
    ) {
      const piece = chunk.subarray(start, newline);
      if (pendingBytes + piece.length > maxLineBytes) throw overlong();
      yield (pendingBytes ? Buffer.concat([...pending, piece]) : piece).toString('utf8');
      pending = [];
      pendingBytes = 0;
      start = newline + 1;
    }
    if (start < chunk.length) {
      pendingBytes += chunk.length - start;
      if (pendingBytes > maxLineBytes) throw overlong();
      pending.push(chunk.subarray(start));
    }
  }
  if (pendingBytes) yield Buffer.concat(pending).toString('utf8');
}

const knownColumns = new Set<string>([...storedColumns, ...omittedColumns]);
const batchSize = 10000;
const maxUnknownColumns = 100;

function sqlValue(value: unknown): SQLInputValue {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string') return value;
  if (typeof value === 'boolean') return value ? 1 : 0;
  return JSON.stringify(value);
}

const schema = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE devices (${storedColumns.join(', ')});
CREATE TABLE names (n_trade TEXT, n_device TEXT, n_mf TEXT);
-- Narrow copy of the filter and facet columns, so large result sets never read device rows.
-- INTEGER affinity stores a numeric string such as "7" as 7, so a filter on 7 still finds it.
CREATE TABLE facts (
  mf_srn TEXT, risk_class_id INTEGER, applicable_legislation_id INTEGER,
  special_device_type_id INTEGER
);
CREATE VIRTUAL TABLE device_text USING fts5(
  trade_name, device_name, device_model, reference, mf_name, medical_purpose,
  content='', tokenize='unicode61 remove_diacritics 2'
);`;

// Expression indexes; queries must use these exact expressions to benefit from them.
const indexes = `
CREATE INDEX devices_primary_di ON devices(lower(trim(PRIMARY_DI)));
CREATE INDEX devices_basic_udi ON devices(lower(trim(BASIC_UDI)));
CREATE INDEX devices_mf_srn ON devices(lower(trim(MF_SRN)));
CREATE INDEX devices_reference ON devices(lower(trim(REFERENCE)));
CREATE INDEX devices_emdn ON devices(upper(trim(NOMENCLATURE_CODE)));
CREATE INDEX names_trade ON names(n_trade);
CREATE INDEX names_device ON names(n_device);
CREATE INDEX names_mf ON names(n_mf);`;

/** Node.js builds before 22.16 ship SQLite without FTS5, which keyword search needs. */
export function explainSqliteError(error: unknown): unknown {
  if (error instanceof Error && /no such module: fts5/i.test(error.message))
    return new EudamedError(
      'DATASET',
      `This Node.js (${process.version}) has SQLite without full-text search (FTS5), which device search needs. Use Node.js 22.16 or later.`,
    );
  return error;
}

/**
 * Stream a gzip-compressed JSON Lines extract into a new SQLite snapshot at `dbPath`.
 * The output is removed on any failure, so a partial snapshot can never be opened.
 */
export async function buildSnapshot(
  gzPath: string,
  dbPath: string,
  options: BuildOptions = {},
): Promise<BuildResult> {
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  // Tracked here: DatabaseSync.isOpen and isTransaction need Node 22.15 and 22.16.
  let open = true;
  let inTransaction = false;
  const exec = (sql: string) => {
    db.exec(sql);
    if (sql === 'BEGIN') inTransaction = true;
    if (sql === 'COMMIT' || sql === 'ROLLBACK') inTransaction = false;
  };
  const source = createReadStream(gzPath);
  const gunzip = createGunzip();
  try {
    db.exec(
      'PRAGMA page_size=8192; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF; PRAGMA cache_size=-131072; PRAGMA locking_mode=EXCLUSIVE;',
    );
    try {
      db.exec(schema);
    } catch (error) {
      throw explainSqliteError(error);
    }
    const insertDevice = db.prepare(
      `INSERT INTO devices (rowid, ${storedColumns.join(', ')}) VALUES (?${', ?'.repeat(storedColumns.length)})`,
    );
    const insertNames = db.prepare(
      'INSERT INTO names (rowid, n_trade, n_device, n_mf) VALUES (?, ?, ?, ?)',
    );
    const insertFacts = db.prepare(
      'INSERT INTO facts (rowid, mf_srn, risk_class_id, applicable_legislation_id, special_device_type_id) VALUES (?, ?, ?, ?, ?)',
    );
    const insertText = db.prepare(
      'INSERT INTO device_text (rowid, trade_name, device_name, device_model, reference, mf_name, medical_purpose) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const finished = pipeline(source, gunzip).then(
      () => null,
      (error: unknown) => error,
    );
    const lines = boundedLines(gunzip, options.maxUncompressedBytes ?? maxUncompressedBytes);
    let records = 0;
    let rejected = 0;
    const unknownColumns = new Set<string>();
    exec('BEGIN');
    for await (const line of lines) {
      if (!line.trim()) continue;
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        rejected++;
        tooManyRejected(rejected, records);
        continue;
      }
      if (!deviceSchema.safeParse(value).success) {
        rejected++;
        tooManyRejected(rejected, records);
        continue;
      }
      const row = value as Record<string, unknown>;
      // Bounded: the names are untrusted, and the list is kept in the manifest and shown in status.
      for (const key of Object.keys(row))
        if (!knownColumns.has(key) && unknownColumns.size < maxUnknownColumns)
          unknownColumns.add(key.slice(0, 200));
      records++;
      insertDevice.run(records, ...storedColumns.map((column) => sqlValue(row[column])));
      insertNames.run(
        records,
        normalizeText(row.TRADE_NAME),
        normalizeText(row.DEVICE_NAME),
        normalizeText(row.MF_NAME),
      );
      insertFacts.run(
        records,
        sqlValue(row.MF_SRN),
        sqlValue(row.RISK_CLASS_ID),
        sqlValue(row.APPLICABLE_LEGISLATION_ID),
        sqlValue(row.SPECIAL_DEVICE_TYPE_ID),
      );
      insertText.run(
        records,
        normalizeText(row.TRADE_NAME),
        normalizeText(row.DEVICE_NAME),
        normalizeText(row.DEVICE_MODEL),
        normalizeText(row.REFERENCE),
        normalizeText(row.MF_NAME),
        normalizeText(row.MEDICAL_PURPOSE),
      );
      if (records % batchSize === 0) {
        exec('COMMIT');
        checkSignal(options.signal);
        options.onProgress?.(records);
        exec('BEGIN');
      }
    }
    exec('COMMIT');
    const streamError = await finished;
    if (streamError) throw streamError;
    checkSignal(options.signal);
    // Sorting millions of names for their indexes grows with the page cache: at full scale a
    // 128 MB cache took the build to 1.4 GB of memory, 32 MB keeps it near 0.5 GB (8 Dec 2026).
    db.exec('PRAGMA cache_size=-32768');
    db.exec(indexes);
    // Merge the full-text index built in many small batches: faster keyword queries, smaller file.
    db.exec("INSERT INTO device_text(device_text) VALUES('optimize')");
    checkSignal(options.signal);
    const meta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    meta.run('schemaVersion', String(SNAPSHOT_SCHEMA_VERSION));
    meta.run('records', String(records));
    meta.run('rejected', String(rejected));
    meta.run('unknownColumns', JSON.stringify([...unknownColumns].sort()));
    db.exec('PRAGMA analysis_limit=1000; ANALYZE;');
    options.onProgress?.(records);
    return { records, rejected, unknownColumns: [...unknownColumns].sort() };
  } catch (error) {
    if (inTransaction) exec('ROLLBACK');
    db.close();
    open = false;
    rmSync(dbPath, { force: true });
    throw error;
  } finally {
    source.destroy();
    gunzip.destroy();
    if (open) db.close();
  }
}

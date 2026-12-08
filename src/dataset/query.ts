import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { EudamedError } from '../errors.js';
import { SNAPSHOT_SCHEMA_VERSION, keywordColumns, type KeywordField } from './columns.js';
import { ftsMatchQuery, normalizeText } from './normalize.js';

export type IdentifierColumn = 'PRIMARY_DI' | 'BASIC_UDI' | 'MF_SRN' | 'REFERENCE';
export type NumericColumn =
  'RISK_CLASS_ID' | 'APPLICABLE_LEGISLATION_ID' | 'SPECIAL_DEVICE_TYPE_ID';
export type NameField = 'tradeName' | 'deviceName' | 'manufacturerName';
export interface DeviceQuery {
  equals?: Partial<Record<IdentifierColumn, string>>;
  numbers?: Partial<Record<NumericColumn, number>>;
  emdn?: { code: string; mode: 'prefix' | 'exact' };
  names?: Partial<Record<NameField, { value: string; mode: 'contains' | 'exact' }>>;
  keywords?: { text: string; fields?: KeywordField[] };
  limit: number;
  offset: number;
}
export type DeviceRow = Record<string, string | number | null>;
export interface ManufacturerFacet {
  srn: string | null;
  name: string | null;
  count: number;
}
export interface RiskClassFacet {
  id: number | null;
  count: number;
}
export interface QueryResult {
  total: number;
  rows: DeviceRow[];
  facets: { manufacturers: ManufacturerFacet[]; riskClasses: RiskClassFacet[] } | null;
}

const nameColumns: Record<NameField, string> = {
  tradeName: 'n_trade',
  deviceName: 'n_device',
  manufacturerName: 'n_mf',
};

export function openSnapshot(path: string): DatabaseSync {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'schemaVersion'").get();
    if (row?.value !== String(SNAPSHOT_SCHEMA_VERSION))
      throw new EudamedError('DATASET', 'Local device snapshot has an outdated layout.');
    return db;
  } catch (error) {
    db.close();
    throw error instanceof EudamedError
      ? error
      : new EudamedError('DATASET', 'Local device snapshot is unreadable.');
  }
}

// Column names interpolated into SQL come only from these fixed maps, never from input.
const identifierColumns = new Set<string>(['PRIMARY_DI', 'BASIC_UDI', 'MF_SRN', 'REFERENCE']);
const factColumns: Record<NumericColumn, string> = {
  RISK_CLASS_ID: 'risk_class_id',
  APPLICABLE_LEGISLATION_ID: 'applicable_legislation_id',
  SPECIAL_DEVICE_TYPE_ID: 'special_device_type_id',
};

/**
 * The statement selecting every match. It reads only the narrow tables (facts, names, the
 * full-text index) and the device indexes, never device rows: those are fetched for the page.
 */
function matchStatement(query: DeviceQuery): { sql: string; parameters: SQLInputValue[] } {
  const conditions: string[] = [];
  const parameters: SQLInputValue[] = [];
  let from = 'facts f';
  let rank = '0';
  if (query.keywords) {
    const match = ftsMatchQuery(
      query.keywords.text,
      (query.keywords.fields ?? []).map((field) => keywordColumns[field]),
    );
    if (!match) throw new EudamedError('SCHEMA', 'Keywords need at least one letter or digit.');
    from =
      '(SELECT rowid AS id, rank FROM device_text WHERE device_text MATCH ?) k JOIN facts f ON f.rowid = k.id';
    parameters.push(match);
    rank = 'k.rank';
  }
  const identifiers = Object.entries(query.equals ?? {});
  if (identifiers.length || query.emdn) from += ' JOIN devices d ON d.rowid = f.rowid';
  const names = Object.entries(query.names ?? {}) as [
    NameField,
    { value: string; mode: 'contains' | 'exact' },
  ][];
  if (names.length) from += ' JOIN names n ON n.rowid = f.rowid';
  for (const [field, { value, mode }] of names) {
    const needle = normalizeText(value);
    if (!needle) throw new EudamedError('SCHEMA', 'Name filters need at least one character.');
    conditions.push(
      mode === 'exact' ? `n.${nameColumns[field]} = ?` : `instr(n.${nameColumns[field]}, ?) > 0`,
    );
    parameters.push(needle);
  }
  for (const [column, value] of identifiers) {
    if (!identifierColumns.has(column))
      throw new EudamedError('SCHEMA', `Unknown identifier filter ${column}.`);
    conditions.push(`lower(trim(d.${column})) = lower(trim(?))`);
    parameters.push(value);
  }
  for (const [column, value] of Object.entries(query.numbers ?? {})) {
    const factColumn = factColumns[column as NumericColumn];
    if (!factColumn) throw new EudamedError('SCHEMA', `Unknown numeric filter ${column}.`);
    conditions.push(`f.${factColumn} = ?`);
    parameters.push(value);
  }
  if (query.emdn) {
    const code = query.emdn.code.trim().toUpperCase();
    if (query.emdn.mode === 'exact') {
      conditions.push('upper(trim(d.NOMENCLATURE_CODE)) = ?');
      parameters.push(code);
    } else {
      // A half-open range keeps the expression index usable for prefix matching.
      conditions.push(
        'upper(trim(d.NOMENCLATURE_CODE)) >= ? AND upper(trim(d.NOMENCLATURE_CODE)) < ?',
      );
      parameters.push(code, `${code}\u{10FFFF}`);
    }
  }
  return {
    sql: `SELECT f.rowid AS id, ${rank} AS rank, f.mf_srn AS mf, f.risk_class_id AS rc FROM ${from} WHERE ${conditions.join(' AND ') || '1'}`,
    parameters,
  };
}

/** SQLite's plan for selecting the matches, one line per step; for checking index use. */
export function explainQuery(db: DatabaseSync, query: DeviceQuery): string[] {
  const { sql, parameters } = matchStatement(query);
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...parameters) as { detail: string }[]).map(
    (step) => step.detail,
  );
}

export function runQuery(db: DatabaseSync, query: DeviceQuery): QueryResult {
  const { sql, parameters } = matchStatement(query);
  db.exec('DROP TABLE IF EXISTS temp.hits');
  try {
    db.prepare(`CREATE TEMP TABLE hits AS ${sql}`).run(...parameters);
    const total = Number(db.prepare('SELECT count(*) AS total FROM temp.hits').get()!.total);
    const rows = db
      .prepare(
        'SELECT d.* FROM (SELECT id, rank FROM temp.hits ORDER BY rank, id LIMIT ? OFFSET ?) h JOIN devices d ON d.rowid = h.id ORDER BY h.rank, h.id',
      )
      .all(query.limit, query.offset) as DeviceRow[];
    let facets: QueryResult['facets'] = null;
    // Facets whenever the matches do not fit in one page, whichever page this is.
    if (total > query.limit) {
      const nameOf = db.prepare(
        'SELECT d.MF_NAME AS name FROM temp.hits h JOIN devices d ON d.rowid = h.id WHERE h.mf IS ? LIMIT 1',
      );
      const manufacturers = (
        db
          .prepare(
            'SELECT mf AS srn, count(*) AS count FROM temp.hits GROUP BY mf ORDER BY count DESC, srn LIMIT 10',
          )
          .all() as { srn: string | null; count: number }[]
      ).map(({ srn, count }) => ({
        srn,
        name: ((nameOf.get(srn) as { name: string | null } | undefined)?.name ?? null) as
          string | null,
        count,
      }));
      const riskClasses = db
        .prepare(
          'SELECT rc AS id, count(*) AS count FROM temp.hits GROUP BY rc ORDER BY count DESC, id LIMIT 20',
        )
        .all() as unknown as RiskClassFacet[];
      facets = { manufacturers, riskClasses };
    }
    return { total, rows, facets };
  } finally {
    db.exec('DROP TABLE IF EXISTS temp.hits');
  }
}

const nameLabels: Record<NameField, string> = {
  tradeName: 'TRADE_NAME',
  deviceName: 'DEVICE_NAME',
  manufacturerName: 'MF_NAME',
};
const keywordLabels: Record<KeywordField, string> = {
  tradeName: 'TRADE_NAME',
  deviceName: 'DEVICE_NAME',
  model: 'DEVICE_MODEL',
  reference: 'REFERENCE',
  manufacturerName: 'MF_NAME',
  medicalPurpose: 'MEDICAL_PURPOSE',
};

/** A readable account of a local query, recorded as its provenance. Values are JSON-quoted. */
export function describeQuery(query: DeviceQuery): string {
  const parts: string[] = [];
  for (const [column, value] of Object.entries(query.equals ?? {}))
    parts.push(`${column} = ${JSON.stringify(value)}`);
  for (const [column, value] of Object.entries(query.numbers ?? {}))
    parts.push(`${column} = ${value}`);
  if (query.emdn)
    parts.push(
      `NOMENCLATURE_CODE ${query.emdn.mode === 'exact' ? '=' : 'starts with'} ${JSON.stringify(query.emdn.code)}`,
    );
  for (const [field, { value, mode }] of Object.entries(query.names ?? {}) as [
    NameField,
    { value: string; mode: 'contains' | 'exact' },
  ][])
    parts.push(
      `${nameLabels[field]} ${mode === 'exact' ? '=' : 'contains'} ${JSON.stringify(value)}`,
    );
  if (query.keywords)
    parts.push(
      `keywords ${JSON.stringify(query.keywords.text)} in ${
        query.keywords.fields?.length
          ? query.keywords.fields.map((field) => keywordLabels[field]).join(', ')
          : 'all text fields'
      }`,
    );
  return `${parts.join(' AND ')}; offset ${query.offset}, limit ${query.limit}`;
}

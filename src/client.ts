import { checkStatus } from './status.js';
import { EudamedError } from './errors.js';
import { parseDeviceIdentifier, emptySearchSteps } from './identifiers.js';
import { discoverActors } from './discovery.js';
import { checkSignal, type RequestOptions } from './cancellation.js';
import { z } from 'zod';
import { readConfig, type Config } from './config.js';
import { HttpClient, type Dependencies, type Observation, type Pagination } from './http-client.js';
import {
  DeviceDataset,
  type DeviceAnswer,
  type LocalData,
  type SnapshotInfo,
  type UpdateInfo,
} from './dataset/dataset.js';
import { describeQuery, type DeviceQuery, type QueryResult } from './dataset/query.js';
import {
  actorRecordSchema,
  discoverySchema,
  actorSchema,
  referenceInputSchema,
  referenceSchema,
  searchSchema,
  type Device,
  type DeviceSearch,
} from './schemas.js';
export const parameterNames = {
  manufacturerSrn: 'MF_SRN',
  tradeName: 'TRADE_NAME',
  deviceName: 'DEVICE_NAME',
  basicUdi: 'BASIC_UDI',
  primaryDi: 'PRIMARY_DI',
  reference: 'REFERENCE',
  riskClass: 'RISK_CLASS_ID',
  applicableLegislationId: 'APPLICABLE_LEGISLATION_ID',
  nomenclatureCode: 'NOMENCLATURE_CODE',
  specialDeviceTypeId: 'SPECIAL_DEVICE_TYPE_ID',
} as const;
export function normalized(value: unknown) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}
export interface Provenance {
  sourceUrl: string;
  retrievedAt: string;
  apiVersion: string;
  cacheHit: boolean;
  returnedByApi: number;
  matched: number;
  returned: number;
  truncated: boolean;
  locallyTruncated: boolean;
  coverage: 'unknown' | 'public-extract-snapshot';
  pagination: Pagination;
  warnings: string[];
  /** Device results only: the daily extract that the local search ran against. */
  snapshot?: { etag: string; lastModified: string | null; records: number };
  /** Device results only: the local search that produced the records. */
  localQuery?: string;
}
export interface Result<T> {
  records: T[];
  provenance: Provenance;
}
export interface DeviceResult extends Result<Device> {
  /** Every match in the snapshot, not only the records returned. */
  total: number;
  offset: number;
  /** Top manufacturers and risk classes across all matches, when not all are returned. */
  facets: QueryResult['facets'];
  dataset: { snapshot: SnapshotInfo; update: UpdateInfo };
  localData: LocalData;
  identifier: ReturnType<typeof parseDeviceIdentifier> | null;
  filterReferenceProvenance: Provenance | null;
  nextSteps: string[];
}
export interface ClientDependencies extends Dependencies {
  /** Local device data; by default kept in config.dataDir and refreshed from config.bulkUrl. */
  dataset?: DeviceDataset;
}
/** Drop unset entries; undefined when nothing is left, so the query stays minimal. */
function defined<T>(entries: Record<string, T | undefined>): Record<string, T> | undefined {
  const kept = Object.entries(entries).filter(
    (entry): entry is [string, T] => entry[1] !== undefined,
  );
  return kept.length ? Object.fromEntries(kept) : undefined;
}
function updateWarnings(update: UpdateInfo): string[] {
  const percent = update.percent === null ? '' : `, ${update.percent}%`;
  switch (update.state) {
    case 'checking':
      return ['Checking EUDAMED for a newer daily file; these results use the snapshot above.'];
    case 'downloading':
    case 'indexing':
      return [
        `A newer EUDAMED daily file is being prepared (${update.state}${percent}); these results use the snapshot above until it is ready.`,
      ];
    case 'failed':
      return [
        `Updating to a newer EUDAMED daily file failed (${update.error ?? 'unknown error'}); these results use the snapshot above. The update is retried automatically.`,
      ];
    case 'disabled':
      return [
        'Automatic daily updates are off (EUDAMED_AUTO_SYNC=false); this snapshot changes only when the sync command runs.',
      ];
    case 'not-checked':
      return update.error
        ? [
            `Could not check EUDAMED for a newer daily file (${update.error}); these results use the snapshot above.`,
          ]
        : [];
    default:
      return [];
  }
}
export class EudamedClient {
  readonly http: HttpClient;
  readonly dataset: DeviceDataset;
  constructor(
    readonly config: Config = readConfig(),
    deps: ClientDependencies = {},
  ) {
    this.http = new HttpClient(config, deps);
    this.dataset =
      deps.dataset ??
      new DeviceDataset(
        {
          dataDir: config.dataDir,
          bulkUrl: config.bulkUrl,
          autoSync: config.autoSync,
          minRecords: config.minRecords,
        },
        { fetch: deps.fetch, now: deps.now, sleep: deps.sleep },
      );
  }
  private result<T>(observation: Observation<T>, matches: T[], limit: number): Result<T> {
    return {
      records: matches.slice(0, limit),
      provenance: {
        sourceUrl: observation.sourceUrl,
        retrievedAt: observation.retrievedAt,
        apiVersion: this.config.apiVersion,
        cacheHit: observation.cacheHit,
        returnedByApi: observation.records.length,
        matched: matches.length,
        returned: Math.min(matches.length, limit),
        truncated: matches.length > limit || !observation.pagination.complete,
        locallyTruncated: matches.length > limit,
        coverage: 'unknown',
        pagination: observation.pagination,
        warnings: [
          'Query pagination is separate from registry coverage and record freshness, which remain unknown.',
          ...(!observation.pagination.complete
            ? ['Configured page limit reached; more upstream results exist.']
            : []),
          ...(matches.length === 0
            ? ['No match in this response does not prove absence or non-compliance.']
            : []),
        ],
      },
    };
  }
  private deviceProvenance({ result, snapshot, update }: DeviceAnswer, query: DeviceQuery) {
    const returned = result.rows.length;
    const truncated = query.offset + returned < result.total;
    const provenance: Provenance = {
      sourceUrl: snapshot.sourceUrl,
      retrievedAt: snapshot.downloadedAt,
      apiVersion: this.config.apiVersion,
      // Served from the stored daily file, so retrievedAt is when that file was downloaded.
      cacheHit: true,
      returnedByApi: result.total,
      matched: result.total,
      returned,
      truncated,
      locallyTruncated: truncated,
      coverage: 'public-extract-snapshot',
      pagination: { pagesFetched: 0, complete: true, pageUrls: [] },
      warnings: [
        `Searched on this computer in the EUDAMED public daily extract${snapshot.lastModified ? ` last modified ${snapshot.lastModified}` : ''} (${snapshot.records} devices, downloaded ${snapshot.downloadedAt}). Registrations and changes after that file are not included, and EUDAMED notes that the extract does not yet carry every device attribute.`,
        ...updateWarnings(update),
        ...(truncated
          ? [
              `Showing ${query.offset + 1}-${query.offset + returned} of ${result.total} matches. Raise offset for more or narrow the search; facets summarise all matches.`,
            ]
          : []),
        ...(returned === 0 && result.total > 0
          ? [`offset ${query.offset} is past the last of ${result.total} matches.`]
          : []),
        ...(result.total === 0
          ? ['No match in this snapshot does not prove absence from EUDAMED or non-compliance.']
          : []),
      ],
      snapshot: {
        etag: snapshot.etag,
        lastModified: snapshot.lastModified,
        records: snapshot.records,
      },
      localQuery: describeQuery(query),
    };
    return provenance;
  }
  async devices(input: DeviceSearch, options: RequestOptions = {}): Promise<DeviceResult> {
    const search = searchSchema.parse(input);
    checkSignal(options.signal);
    const identifier = search.primaryDi ? parseDeviceIdentifier(search.primaryDi) : null;
    if (identifier) search.primaryDi = identifier.primaryDi;
    let filterReferenceProvenance: Provenance | null = null;
    if (typeof search.riskClass === 'string') {
      if (/^-?\d+$/.test(search.riskClass))
        search.riskClass = z.number().int().parse(Number(search.riskClass));
      else {
        const references = await this.referenceData('en', options);
        filterReferenceProvenance = references.provenance;
        if (references.provenance.truncated)
          throw new EudamedError(
            'SCHEMA',
            'Risk class reference data is incomplete; supply a verified numeric ID.',
          );
        const ids = new Set(
          references.records
            .filter(
              (r) =>
                r.CODE === 'RISK_CLASS_ID' && normalized(r.VALUE) === normalized(search.riskClass),
            )
            .map((r) => r.ID),
        );
        if (ids.size !== 1)
          throw new EudamedError(
            'SCHEMA',
            'Unknown or ambiguous risk class label; use eudamed_references with CODE=RISK_CLASS_ID and supply a numeric ID.',
          );
        search.riskClass = [...ids][0];
      }
    }
    const mode = search.exact ? 'exact' : 'contains';
    const name = (value: string | undefined) => (value === undefined ? undefined : { value, mode });
    const query: DeviceQuery = {
      equals: defined({
        PRIMARY_DI: search.primaryDi,
        BASIC_UDI: search.basicUdi,
        MF_SRN: search.manufacturerSrn,
        REFERENCE: search.reference,
      }),
      numbers: defined({
        RISK_CLASS_ID: search.riskClass as number | undefined,
        APPLICABLE_LEGISLATION_ID: search.applicableLegislationId,
        SPECIAL_DEVICE_TYPE_ID: search.specialDeviceTypeId,
      }),
      emdn: search.nomenclatureCode
        ? { code: search.nomenclatureCode, mode: search.exact ? 'exact' : 'prefix' }
        : undefined,
      names: defined({
        tradeName: name(search.tradeName),
        deviceName: name(search.deviceName),
        manufacturerName: name(search.manufacturerName),
      }),
      keywords: search.keywords
        ? { text: search.keywords, fields: search.keywordFields }
        : undefined,
      limit: search.limit,
      offset: search.offset,
    };
    for (const key of Object.keys(query) as (keyof DeviceQuery)[])
      if (query[key] === undefined) delete query[key];
    const answer = await this.dataset.query(query, options.signal);
    return {
      records: answer.result.rows as unknown as Device[],
      total: answer.result.total,
      offset: search.offset,
      facets: answer.result.facets,
      provenance: this.deviceProvenance(answer, query),
      dataset: { snapshot: answer.snapshot, update: answer.update },
      localData: answer.localData,
      identifier,
      filterReferenceProvenance,
      nextSteps: answer.result.total ? [] : emptySearchSteps,
    };
  }
  async status(options: RequestOptions = {}) {
    return checkStatus(this, options);
  }
  async discoverActors(input: z.input<typeof discoverySchema>, options: RequestOptions = {}) {
    return discoverActors(this, input, options);
  }
  async actors(input: z.input<typeof actorSchema>, options: RequestOptions = {}) {
    const { actorId } = actorSchema.parse(input);
    const result = await this.http.get('actors', { ACTOR_ID: actorId }, actorRecordSchema, options);
    return this.result(
      result,
      result.records.filter((row) => normalized(row.ACTOR_ID) === normalized(actorId)),
      20,
    );
  }
  async references(input: z.input<typeof referenceInputSchema> = {}, options: RequestOptions = {}) {
    const { language, code, id, limit } = referenceInputSchema.parse(input);
    const result = await this.http.get(
      'reference',
      { LANGUAGE: language },
      referenceSchema,
      options,
    );
    return this.result(
      result,
      result.records.filter(
        (row) =>
          row.LANGUAGE === language &&
          (code === undefined || row.CODE === code) &&
          (id === undefined || row.ID === id),
      ),
      limit,
    );
  }
  async referenceData(language = 'en', options: RequestOptions = {}) {
    const validated = referenceInputSchema.parse({ language });
    const result = await this.http.get(
      'reference',
      { LANGUAGE: validated.language },
      referenceSchema,
      options,
    );
    return this.result(
      result,
      result.records.filter((row) => row.LANGUAGE === validated.language),
      10000,
    );
  }
}

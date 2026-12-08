import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { checkSignal } from '../cancellation.js';
import { EudamedError, errorMessage } from '../errors.js';
import type { BuildResult } from './build.js';
import { SNAPSHOT_SCHEMA_VERSION } from './columns.js';
import { downloadResumable, probeRemote, type RemoteFile } from './download.js';
import { SyncLock, activeLockHolder, lockHeartbeatMs } from './lock.js';
import {
  readManifest,
  readProgress,
  writeManifest,
  writeProgress,
  type Manifest,
  type Progress,
} from './manifest.js';
import { dataFiles, displayPath, snapshotFileName } from './paths.js';
import type { DeviceQuery, QueryResult } from './query.js';
import {
  buildInWorker,
  workerQueryRunner,
  type BuildFunction,
  type OpenQueries,
  type QueryRunner,
} from './runners.js';
import { latestPublication } from './schedule.js';

export interface DatasetOptions {
  dataDir: string;
  /** Full bulk-file URL including format and api-version. */
  bulkUrl: string;
  autoSync: boolean;
  /** A new file with fewer valid records is rejected as incomplete. */
  minRecords: number;
}
export interface DatasetDependencies {
  fetch?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  build?: BuildFunction;
  openQueries?: OpenQueries;
  freeBytes?: (dir: string) => number;
}
export interface UpdateInfo {
  state:
    'current' | 'not-checked' | 'checking' | 'downloading' | 'indexing' | 'failed' | 'disabled';
  startedBy: 'this-session' | 'another-session' | null;
  percent: number | null;
  etaSeconds: number | null;
  checkedAt: string | null;
  error: string | null;
  note: string | null;
}
export interface SnapshotInfo {
  etag: string;
  lastModified: string | null;
  sourceUrl: string;
  downloadedAt: string;
  builtAt: string;
  checkedAt: string;
  records: number;
  rejected: number;
  unknownColumns: string[];
  sizeBytes: number;
}
export interface LocalData {
  path: string;
  sizeBytes: number;
}
export interface DatasetReadiness {
  state: 'preparing' | 'failed' | 'disabled';
  update: UpdateInfo;
  retryAfterSeconds: number | null;
  message: string;
}
export interface DeviceAnswer {
  result: QueryResult;
  snapshot: SnapshotInfo;
  update: UpdateInfo;
  localData: LocalData;
}

/** Device data is not available locally yet; the readiness explains why and what happens next. */
export class DatasetNotReadyError extends EudamedError {
  constructor(readonly readiness: DatasetReadiness) {
    super('DATASET', readiness.message);
    this.name = 'DatasetNotReadyError';
  }
}

const failureBackoffMs = 30 * 60 * 1000;
const checkBackoffMs = 10 * 60 * 1000;
const progressIntervalMs = 1000;
const headroomBytes = 512 * 1024 * 1024;
// Measured on the 8 December 2026 file (1.83 GB, 8.1 million records): the index, with the facts
// table and name indexes, was 3.94 times the download. 4.5 leaves room for growth.
const indexBytesPerDownloadByte = 4.5;
const downloadBytesPerRecord = 226;
const ownedFile =
  /^(?:manifest\.json|progress\.json|sync\.lock|eudamed-udi-full\.json\.gz\.part(?:\.json)?)(?:\.\d+\.tmp)?$|^udi-[0-9a-f]{16}\.sqlite(?:\.tmp)?$/;

// Close an idle index so another session's newer snapshot can replace the file it holds open.
const idleCloseMs = 10 * 60 * 1000;
const takeoverCheckMs = 5000;

const iso = (ms: number) => new Date(ms).toISOString();
/** Remove a file if possible; another process holding it open (Windows) leaves it for next time. */
function removeQuietly(path: string): boolean {
  try {
    rmSync(path, { force: true });
    return true;
  } catch {
    return false;
  }
}
/** Flush a file, and the folder entry naming it, to disk before anything depends on it. */
function flushToDisk(path: string) {
  const fd = openSync(path, 'r+');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
function flushFolder(dir: string) {
  try {
    const fd = openSync(dir, 'r');
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Windows cannot open a folder this way; renames there are flushed by the file system.
  }
}
const gigabytes = (bytes: number) => (bytes / 1024 ** 3).toFixed(1);
/** Size of the file itself; a link counts as the link, not what it points to. */
function sizeOf(path: string) {
  try {
    return lstatSync(path).size;
  } catch {
    return 0;
  }
}

export class DeviceDataset {
  private readonly fetcher: typeof fetch;
  private readonly now: () => number;
  private readonly build: BuildFunction;
  private readonly openQueries: OpenQueries;
  private readonly freeBytes: (dir: string) => number;
  private syncPromise: Promise<void> | null = null;
  private syncController: AbortController | null = null;
  private lock: SyncLock | null = null;
  private runner: { file: string; runner: QueryRunner; inFlight: Set<Promise<unknown>> } | null =
    null;
  private lastCheckFailure: { at: number; error: string } | null = null;
  /** A background update that failed before it could record progress, e.g. a refused folder. */
  private syncFailure: { at: number; error: string } | null = null;
  /** Set while the daily check runs, so parallel tool calls start at most one update. */
  private refreshing = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly options: DatasetOptions,
    private readonly deps: DatasetDependencies = {},
  ) {
    this.fetcher = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.build = deps.build ?? buildInWorker;
    this.openQueries = deps.openQueries ?? workerQueryRunner;
    this.freeBytes =
      deps.freeBytes ??
      ((dir) => {
        const stats = statfsSync(dir);
        return Number(stats.bavail) * Number(stats.bsize);
      });
  }

  private get dir() {
    return this.options.dataDir;
  }

  /** The update running in this process, if any. */
  get backgroundSync(): Promise<void> | null {
    return this.syncPromise;
  }

  private get marked() {
    return existsSync(join(this.dir, dataFiles.marker));
  }

  /**
   * Make the data folder this server's own before writing to it: create it, or adopt it if it is
   * empty. A folder already holding other files is refused, so a shared folder such as the home
   * directory never has same-named files overwritten or deleted.
   */
  private claimFolder() {
    if (this.marked) return;
    const created = !existsSync(this.dir);
    if (created) mkdirSync(this.dir, { recursive: true });
    // Another session may be claiming the same new folder at this moment: its marker is fine.
    else if (readdirSync(this.dir).some((name) => name !== dataFiles.marker))
      throw new EudamedError(
        'DATASET',
        `The data folder ${displayPath(this.dir)} already holds other files, so EUDAMED device data is not written there. Set EUDAMED_DATA_DIR to a new or empty folder.`,
      );
    try {
      writeFileSync(
        join(this.dir, dataFiles.marker),
        JSON.stringify({ createdBy: 'mcp-eudamed', createdDirectory: created }),
        { flag: 'wx' },
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }

  private usableManifest(): Manifest | null {
    if (!this.marked) return null;
    const manifest = readManifest(this.dir);
    return manifest &&
      manifest.schemaVersion === SNAPSHOT_SCHEMA_VERSION &&
      existsSync(join(this.dir, manifest.snapshotFile))
      ? manifest
      : null;
  }

  private snapshotInfo(manifest: Manifest): SnapshotInfo {
    return {
      etag: manifest.etag,
      lastModified: manifest.lastModified,
      sourceUrl: manifest.sourceUrl,
      downloadedAt: manifest.downloadedAt,
      builtAt: manifest.builtAt,
      checkedAt: manifest.checkedAt,
      records: manifest.records,
      rejected: manifest.rejected,
      unknownColumns: manifest.unknownColumns,
      sizeBytes: sizeOf(join(this.dir, manifest.snapshotFile)),
    };
  }

  /** Regular files (or links) with this server's names, in a folder this server set up. */
  private ownedFiles(): string[] {
    if (!this.marked) return [];
    return readdirSync(this.dir).filter((name) => {
      if (!ownedFile.test(name)) return false;
      try {
        const stats = lstatSync(join(this.dir, name));
        return stats.isFile() || stats.isSymbolicLink();
      } catch {
        return false;
      }
    });
  }

  localData(): LocalData {
    return {
      path: displayPath(this.dir),
      sizeBytes: this.ownedFiles().reduce((sum, name) => sum + sizeOf(join(this.dir, name)), 0),
    };
  }

  /** What is on disk right now, without any network access. */
  localState() {
    const manifest = this.usableManifest();
    return {
      present: manifest !== null,
      snapshot: manifest ? this.snapshotInfo(manifest) : null,
      update: this.update(),
      localData: this.localData(),
    };
  }

  update(): UpdateInfo {
    const manifest = this.usableManifest();
    const progress = readProgress(this.dir);
    const holder = activeLockHolder(this.dir, this.now);
    const base = {
      checkedAt: manifest?.checkedAt ?? null,
      error: null,
      note: progress?.note ?? null,
      percent: null,
      etaSeconds: null,
      startedBy: null,
    };
    const running =
      this.syncPromise !== null ||
      (holder !== null &&
        progress !== null &&
        ['checking', 'downloading', 'indexing'].includes(progress.phase));
    if (running) {
      const phase =
        progress && ['checking', 'downloading', 'indexing'].includes(progress.phase)
          ? (progress.phase as 'checking' | 'downloading' | 'indexing')
          : 'checking';
      return {
        ...base,
        state: phase,
        startedBy: this.syncPromise ? 'this-session' : 'another-session',
        ...this.estimate(phase, progress),
      };
    }
    if (
      progress?.phase === 'failed' &&
      (!manifest || Date.parse(progress.updatedAt) >= Date.parse(manifest.checkedAt))
    )
      return { ...base, state: 'failed', error: progress.error };
    if (this.syncFailure && (!manifest || this.syncFailure.at >= Date.parse(manifest.checkedAt)))
      return { ...base, state: 'failed', error: this.syncFailure.error };
    if (!this.options.autoSync) return { ...base, state: 'disabled' };
    if (
      manifest &&
      Date.parse(manifest.checkedAt) >= latestPublication(new Date(this.now())).getTime()
    )
      return { ...base, state: 'current' };
    return { ...base, state: 'not-checked', error: this.lastCheckFailure?.error ?? null };
  }

  private estimate(phase: string, progress: Progress | null) {
    if (!progress || phase === 'checking') return { percent: null, etaSeconds: null };
    const done = phase === 'downloading' ? progress.bytes : progress.records;
    const total = phase === 'downloading' ? progress.totalBytes : progress.estimatedRecords;
    if (!total) return { percent: null, etaSeconds: null };
    const percent = Math.min(99, Math.floor((done / total) * 100));
    const elapsed = (this.now() - Date.parse(progress.phaseStartedAt)) / 1000;
    const etaSeconds =
      elapsed > 5 && done > 0 ? Math.round(((total - done) * elapsed) / done) : null;
    return { percent, etaSeconds };
  }

  private readiness(): DatasetReadiness {
    const update = this.update();
    const noSearch = 'No search has been run; this is not an empty result.';
    if (!this.options.autoSync && update.state !== 'failed')
      return {
        state: 'disabled',
        update,
        retryAfterSeconds: null,
        message: `There is no local EUDAMED device data yet and automatic download is off (EUDAMED_AUTO_SYNC=false). Run "npx -y @t4dhg/mcp-eudamed sync" to download it. ${noSearch}`,
      };
    if (update.state === 'failed')
      return {
        state: 'failed',
        update,
        retryAfterSeconds: failureBackoffMs / 1000,
        message: `Preparing the local EUDAMED device data failed: ${update.error ?? 'unknown error'}. It is retried automatically after about 30 minutes. ${noSearch}`,
      };
    const percent = update.percent === null ? '' : ` (${update.state} ${update.percent}%`;
    const eta =
      update.etaSeconds === null
        ? percent
          ? ')'
          : ''
        : `, about ${Math.max(1, Math.round(update.etaSeconds / 60))} min left in this step)`;
    const who = update.startedBy === 'another-session' ? ' by another session' : '';
    return {
      state: 'preparing',
      update,
      retryAfterSeconds: 60,
      message: `EUDAMED publishes device data only as one daily file (about 1.8 GB), so it is being downloaded and indexed on this computer${who}${percent}${eta}. Retry in about a minute, or call eudamed_status to follow progress. ${noSearch}`,
    };
  }

  /** Read the published file's version and size, without downloading or changing anything. */
  probe(signal?: AbortSignal): Promise<RemoteFile> {
    return probeRemote(this.fetcher, this.options.bulkUrl, signal, 15000);
  }

  /** On the first device query after each daily publication, check for a new file. */
  private async refreshIfDue(signal?: AbortSignal) {
    if (!this.options.autoSync || this.syncPromise || this.refreshing) return;
    this.refreshing = true;
    try {
      await this.refreshOnce(signal);
    } finally {
      this.refreshing = false;
    }
  }

  private async refreshOnce(signal?: AbortSignal) {
    const now = this.now();
    if (this.syncFailure && now - this.syncFailure.at < failureBackoffMs) return;
    const manifest = this.usableManifest();
    if (manifest && Date.parse(manifest.checkedAt) >= latestPublication(new Date(now)).getTime())
      return;
    const progress = readProgress(this.dir);
    if (progress?.phase === 'failed' && now - Date.parse(progress.updatedAt) < failureBackoffMs)
      return;
    if (activeLockHolder(this.dir, this.now)) return;
    let known: RemoteFile | undefined;
    if (manifest) {
      if (this.lastCheckFailure && now - this.lastCheckFailure.at < checkBackoffMs) return;
      try {
        known = await this.probe(signal);
        this.lastCheckFailure = null;
      } catch (error) {
        checkSignal(signal);
        this.lastCheckFailure = { at: now, error: errorMessage(error) };
        return;
      }
      if (known.etag === manifest.etag) {
        writeManifest(this.dir, { ...manifest, checkedAt: iso(this.now()) });
        return;
      }
    }
    this.startBackgroundSync(known);
  }

  private startBackgroundSync(known?: RemoteFile) {
    const controller = new AbortController();
    this.syncController = controller;
    this.syncPromise = this.sync(controller.signal, known).then(
      () => {
        this.syncFailure = null;
      },
      (error: unknown) => {
        // Usually recorded in progress.json too; kept here for failures before that is possible,
        // such as a refused data folder, so update() reports them instead of "checking".
        if (!(error instanceof EudamedError && error.code === 'CANCELLED'))
          this.syncFailure = { at: this.now(), error: errorMessage(error) };
      },
    );
    void this.syncPromise.finally(() => {
      if (this.syncController === controller) {
        this.syncPromise = null;
        this.syncController = null;
      }
    });
  }

  /** Run a query on the snapshot's index, tracked so that closing the index waits for it. */
  private async runOn(file: string, query: DeviceQuery, signal?: AbortSignal) {
    this.stopIdleTimer();
    // Concurrent callers may all reach a new snapshot; exactly one opens its index.
    while (this.runner?.file !== file) {
      if (this.runner) await this.closeRunner();
      else
        this.runner = { file, runner: this.openQueries(join(this.dir, file)), inFlight: new Set() };
    }
    const { runner, inFlight } = this.runner;
    const running = runner.run(query, signal);
    inFlight.add(running);
    try {
      return await running;
    } finally {
      inFlight.delete(running);
      if (inFlight.size === 0 && this.runner?.runner === runner) this.startIdleTimer();
    }
  }

  private startIdleTimer() {
    this.stopIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.runner && this.runner.inFlight.size === 0) void this.closeRunner();
    }, idleCloseMs);
    this.idleTimer.unref();
  }

  private stopIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Close the index once its running queries have finished, e.g. before a swap or deletion. */
  private async closeRunner() {
    this.stopIdleTimer();
    const current = this.runner;
    this.runner = null;
    if (!current) return;
    await Promise.allSettled([...current.inFlight]);
    await current.runner.close();
  }

  /** Answer a device query from the local snapshot, refreshing it once per publication day. */
  async query(query: DeviceQuery, signal?: AbortSignal): Promise<DeviceAnswer> {
    await this.refreshIfDue(signal);
    const manifest = this.usableManifest();
    if (!manifest) throw new DatasetNotReadyError(this.readiness());
    const result = await this.runOn(manifest.snapshotFile, query, signal);
    return {
      result,
      snapshot: this.snapshotInfo(manifest),
      update: this.update(),
      localData: this.localData(),
    };
  }

  /** Whether the local snapshot answers a query. Never downloads or refreshes anything. */
  async checkLocal(
    signal?: AbortSignal,
  ): Promise<{ searchable: boolean | null; error: string | null }> {
    const manifest = this.usableManifest();
    if (!manifest) return { searchable: null, error: null };
    try {
      await this.runOn(
        manifest.snapshotFile,
        { equals: { PRIMARY_DI: '' }, limit: 1, offset: 0 },
        signal,
      );
      return { searchable: true, error: null };
    } catch (error) {
      checkSignal(signal);
      return { searchable: false, error: errorMessage(error) };
    }
  }

  private reporter(startedAt: string) {
    let state: Progress = {
      phase: 'checking',
      pid: process.pid,
      startedAt,
      phaseStartedAt: startedAt,
      updatedAt: startedAt,
      etag: null,
      bytes: 0,
      totalBytes: null,
      records: 0,
      estimatedRecords: null,
      error: null,
      note: null,
    };
    let lastWrite = 0;
    return (patch: Partial<Progress>, force = false) => {
      const now = this.now();
      if (patch.phase && patch.phase !== state.phase) state.phaseStartedAt = iso(now);
      state = { ...state, ...patch, updatedAt: iso(now) };
      if (force || now - lastWrite >= progressIntervalMs) {
        writeProgress(this.dir, state);
        lastWrite = now;
      }
    };
  }

  private validate(built: BuildResult, previous: Manifest | null) {
    if (built.records < this.options.minRecords)
      throw new EudamedError(
        'DATASET',
        `The new EUDAMED file holds only ${built.records} valid records, fewer than the ${this.options.minRecords} expected; the previous snapshot is kept.`,
      );
    if (previous && built.records < previous.records * 0.8)
      throw new EudamedError(
        'DATASET',
        `The new EUDAMED file holds far fewer records (${built.records}) than the previous snapshot (${previous.records}); the previous snapshot is kept.`,
      );
    if (built.rejected > Math.max(10, built.records * 0.01))
      throw new EudamedError(
        'DATASET',
        `${built.rejected} records in the new EUDAMED file failed validation; the format may have changed. The previous snapshot is kept.`,
      );
  }

  private preflight(remote: RemoteFile, previous: Manifest | null): string | null {
    const partMatches =
      readManifest(this.dir) !== null || existsSync(join(this.dir, dataFiles.partMeta));
    const partBytes = partMatches ? sizeOf(join(this.dir, dataFiles.part)) : 0;
    const needed =
      remote.totalBytes - partBytes + remote.totalBytes * indexBytesPerDownloadByte + headroomBytes;
    const free = this.freeBytes(this.dir);
    if (free >= needed) return null;
    const previousBytes = previous ? sizeOf(join(this.dir, previous.snapshotFile)) : 0;
    if (
      previous &&
      free + previousBytes >= needed &&
      removeQuietly(join(this.dir, previous.snapshotFile))
    ) {
      rmSync(join(this.dir, dataFiles.manifest), { force: true });
      return 'The previous snapshot was removed first to make room for the new one.';
    }
    throw new EudamedError(
      'DISK',
      `Not enough free disk space for the EUDAMED device data: about ${gigabytes(needed)} GB is needed in ${displayPath(this.dir)} and ${gigabytes(free)} GB is free. Free some space or set EUDAMED_DATA_DIR to a larger disk.`,
    );
  }

  /**
   * Bring the local snapshot up to date: check, download (resuming), index, validate, swap.
   * Returns 'busy' without waiting when another process is already doing it.
   */
  async sync(
    signal?: AbortSignal,
    known?: RemoteFile,
  ): Promise<{ outcome: 'current' | 'updated' | 'busy'; snapshot: SnapshotInfo | null }> {
    this.claimFolder();
    const lock = SyncLock.acquire(this.dir, this.now);
    if (!lock) return { outcome: 'busy', snapshot: null };
    this.lock = lock;
    // A process paused for over a minute (e.g. a sleeping laptop) can lose the lock to another
    // session. Then both would write the same files, so the paused one stops as soon as it sees.
    const takeover = new AbortController();
    const takenOver = () =>
      new EudamedError(
        'DATASET',
        'Another session took over the EUDAMED data update while this one was paused; its result is used instead.',
      );
    let lastHeldCheck = Date.now();
    const checkHeld = (force = false) => {
      if (!force && Date.now() - lastHeldCheck < takeoverCheckMs) return;
      lastHeldCheck = Date.now();
      if (!takeover.signal.aborted && !lock.held()) takeover.abort(takenOver());
    };
    const heartbeat = setInterval(() => {
      checkHeld(true);
      lock.heartbeat();
    }, lockHeartbeatMs);
    heartbeat.unref();
    const work = signal ? AbortSignal.any([signal, takeover.signal]) : takeover.signal;
    const report = this.reporter(iso(this.now()));
    let temporary: string | null = null;
    try {
      report({ phase: 'checking' }, true);
      const remote = known ?? (await probeRemote(this.fetcher, this.options.bulkUrl, signal));
      const previous = this.usableManifest();
      if (previous && previous.etag === remote.etag) {
        writeManifest(this.dir, { ...previous, checkedAt: iso(this.now()) });
        report({ phase: 'complete', etag: remote.etag }, true);
        return { outcome: 'current', snapshot: this.snapshotInfo(previous) };
      }
      if (previous) await this.closeRunner();
      // Leftovers of an interrupted run (an unfinished or unused index) count against free space.
      for (const name of this.ownedFiles())
        if (/^udi-/.test(name) && name !== previous?.snapshotFile)
          removeQuietly(join(this.dir, name));
      const note = this.preflight(remote, previous);
      const kept = note ? null : previous;
      report(
        { phase: 'downloading', etag: remote.etag, totalBytes: remote.totalBytes, note },
        true,
      );
      const file = await downloadResumable({
        fetch: this.fetcher,
        url: this.options.bulkUrl,
        partPath: join(this.dir, dataFiles.part),
        metaPath: join(this.dir, dataFiles.partMeta),
        signal: work,
        sleep: this.deps.sleep,
        onProgress: (bytes, totalBytes) => {
          checkHeld();
          report({ bytes, totalBytes });
        },
        expectedEtag: remote.etag,
      });
      const downloadedAt = iso(this.now());
      report(
        {
          phase: 'indexing',
          etag: file.etag,
          bytes: file.totalBytes,
          totalBytes: file.totalBytes,
          records: 0,
          estimatedRecords: kept?.records ?? Math.round(file.totalBytes / downloadBytesPerRecord),
        },
        true,
      );
      const name = snapshotFileName(file.etag);
      temporary = join(this.dir, `${name}.tmp`);
      const built = await this.build(join(this.dir, dataFiles.part), temporary, {
        signal: work,
        onProgress: (records) => {
          checkHeld();
          report({ records });
        },
      });
      this.validate(built, kept);
      checkHeld(true);
      if (takeover.signal.aborted) throw takenOver();
      // The index is written without journaling for speed: make it durable before it replaces
      // the previous snapshot, so a power cut cannot leave the manifest naming a torn file.
      flushToDisk(temporary);
      renameSync(temporary, join(this.dir, name));
      temporary = null;
      flushFolder(this.dir);
      const builtAt = iso(this.now());
      const manifest: Manifest = {
        formatVersion: 1,
        schemaVersion: SNAPSHOT_SCHEMA_VERSION,
        etag: file.etag,
        lastModified: file.lastModified,
        totalBytes: file.totalBytes,
        sourceUrl: this.options.bulkUrl,
        downloadedAt,
        builtAt,
        checkedAt: builtAt,
        records: built.records,
        rejected: built.rejected,
        unknownColumns: built.unknownColumns,
        snapshotFile: name,
      };
      await this.closeRunner();
      writeManifest(this.dir, manifest);
      flushFolder(this.dir);
      // Best effort: a file another session still has open (Windows) is removed next time.
      for (const stale of this.ownedFiles())
        if (/^udi-/.test(stale) && stale !== name) removeQuietly(join(this.dir, stale));
      removeQuietly(join(this.dir, dataFiles.part));
      removeQuietly(join(this.dir, dataFiles.partMeta));
      report({ phase: 'complete', records: built.records }, true);
      return { outcome: 'updated', snapshot: this.snapshotInfo(manifest) };
    } catch (error) {
      // After a takeover the files and progress.json belong to the other session: leave them.
      if (takeover.signal.aborted) throw takenOver();
      if (temporary) removeQuietly(temporary);
      report({ phase: 'failed', error: errorMessage(error) }, true);
      throw error;
    } finally {
      clearInterval(heartbeat);
      lock.release();
      this.lock = null;
    }
  }

  /** Remove every file this server keeps on disk. Data is downloaded again when next needed. */
  async deleteLocalData() {
    if (this.syncPromise) {
      this.syncController?.abort();
      await this.syncPromise;
    }
    await this.closeRunner();
    this.lastCheckFailure = null;
    this.syncFailure = null;
    const path = displayPath(this.dir);
    if (!this.marked) return { path, deleted: [] as string[], freedBytes: 0 };
    // Hold the update lock while deleting, so no other session starts downloading into the
    // folder halfway through and loses its files.
    const lock = SyncLock.acquire(this.dir, this.now);
    if (!lock) {
      const holder = activeLockHolder(this.dir, this.now);
      const who = holder && Number.isFinite(holder.pid) ? ` (process ${holder.pid})` : '';
      throw new EudamedError(
        'DATASET',
        `Another EUDAMED MCP session${who} is downloading the device data right now, so nothing was deleted. Call eudamed_status to follow its progress and try again when it has finished.`,
      );
    }
    const deleted: string[] = [];
    let freedBytes = 0;
    try {
      for (const name of this.ownedFiles()) {
        if (name === dataFiles.lock) continue;
        const size = sizeOf(join(this.dir, name));
        rmSync(join(this.dir, name), { force: true });
        deleted.push(name);
        freedBytes += size;
      }
    } finally {
      lock.release();
    }
    // The marker goes last: until then the folder is still recognisably this server's.
    let createdDirectory = false;
    try {
      createdDirectory =
        JSON.parse(readFileSync(join(this.dir, dataFiles.marker), 'utf8')).createdDirectory ===
        true;
    } catch {
      // An unreadable marker: keep the folder.
    }
    rmSync(join(this.dir, dataFiles.marker), { force: true });
    if (createdDirectory)
      try {
        rmdirSync(this.dir);
      } catch {
        // Not empty: files someone else put there stay, and so does the folder.
      }
    return { path, deleted, freedBytes };
  }

  /** Stop any update in this process (its partial download stays resumable) and close queries. */
  async close() {
    this.syncController?.abort();
    await this.syncPromise;
    await this.closeRunner();
  }
}

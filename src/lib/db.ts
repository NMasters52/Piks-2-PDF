// Persistence layer (IndexedDB via `idb`).
//
// Required semantics (pik-2-pdf-playbook.md, "Data and persistence"):
// - One current walk and up to three parked drafts. Image blobs in IndexedDB,
//   never localStorage.
// - Versioned schema, non-destructive migrations.
// - All mutations pass through ONE ordered save queue:
//     * enqueueing any mutation emits ('unsaved');
//     * 'saved' is emitted only when the entire queue has drained and every
//       mutation committed — a stale completion must never mark newer edits saved;
//     * a failed mutation emits ('save-failed', error) and keeps the queue
//       blocked; existing committed records are never cleared to recover.
// - appendPhoto persists the photo + walk metadata atomically in one
//   transaction and throws StorageError('quota') when committed photos
//   already equal MAX_PHOTOS. Image decoding happens OUTSIDE transactions
//   (caller's job); capacity for in-flight imports is reserved by the caller.
// - removePhoto removes data + metadata transactionally and renumbers the
//   remaining photos consecutively in the same transaction.
// - setStatus('paused') resolves only after pending saves have drained or
//   failed (pause waits for pending saves before resolving).
// - clearWalk clears walk + photos transactionally; caller confirms first;
//   visible state resets only after success.
// - switchWalk changes the current and parked walks transactionally. A failed
//   switch stays available for explicit retry without blocking later saves.
// - Exclusive writer: acquireWriterLock() uses the Web Locks API ('pik-2-pdf-writer'
//   exclusive lock). Resolves false when another tab holds it → UI goes
//   read-only. Must be tested.
// - Recovery guarantee: the most recent acknowledged 'saved' state. hydrate()
//   re-reads committed data for recovery export (no separate snapshot method).

import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import type { HydrationResult, SaveState, Walk, WalkPhoto, WalkStatus } from '../types/walk';
import { MAX_PHOTOS } from '../types/walk';

export type StorageErrorCode = 'quota' | 'transaction' | 'locked' | 'unknown';

export const MAX_PARKED_DRAFTS = 3;

export type ParkedDraft = Pick<Walk, 'id' | 'jobId' | 'updatedAt'> & { photoCount: number };

const MAX_RECENT_EXPORTS = 3;

export type ExportArtifact = { filename: string; pdf: Blob };
export type RecentExport = ExportArtifact & {
  walk: Walk;
  photos: WalkPhoto[];
  exportedAt: number;
};

export type ExportEdit = {
  previous: ExportArtifact;
  scrollY: number;
  photoId?: string;
  photoOffset?: number;
  unstartedJobId?: string;
};

type PhotoMetadata = Omit<WalkPhoto, 'blob'>;

/** v4 records omit `blob`; legacy v1–v3 records retain `blob` until migrated. */
type StoredPhoto = PhotoMetadata & {
  blob?: Blob;
};

type StoredExportArtifact = {
  filename: string;
  pdfBytes?: ArrayBuffer;
  pdf?: Blob;
};

type StoredRecentExportPhoto = PhotoMetadata & {
  bytes?: ArrayBuffer;
  blob?: Blob;
};

type StoredRecentExport = {
  filename: string;
  pdfBytes?: ArrayBuffer;
  pdf?: Blob;
  walk: Walk;
  photos: StoredRecentExportPhoto[];
  exportedAt: number;
};

type StoredExportEdit = Omit<ExportEdit, 'previous'> & {
  previous: StoredExportArtifact;
  sourceId: string;
  suspendedWalk?: Walk;
};

export type SwitchWalkOptions = {
  current: 'park' | 'discard' | 'none';
  draftId?: string;
  replaceDraftId?: string;
};

export class StorageError extends Error {
  /** Precondition misses ('No walk', 'Photo not found', walk-already-exists)
   *  are application-state races, NOT storage failures: they reject their own
   *  mutation but must never block the save queue. */
  precondition?: boolean;
  constructor(
    public code: StorageErrorCode,
    message: string,
    options?: { cause?: unknown; precondition?: boolean },
  ) {
    super(message, options);
    this.name = 'StorageError';
    this.precondition = options?.precondition ?? false;
  }
}

export interface WalkStore {
  /** Exclusive writer lock via Web Locks API. false → another tab owns
   *  writes OR cross-tab exclusion is unavailable (fail closed); the UI must
   *  go read-only. */
  acquireWriterLock(): Promise<boolean>;
  /** Release the writer lock (component unmount / StrictMode remounts). */
  releaseWriterLock(): Promise<void>;
  /** Load the current walk + photos (photos sorted by `order`). Resolves
   *  {status:'empty'} when no walk exists yet. Throws StorageError. */
  hydrate(onUpgradeBlocked?: () => void): Promise<HydrationResult>;
  /** Create the single current walk. */
  createWalk(jobId: string): Promise<Walk>;
  /** Number of committed photos (for capacity gating). */
  countPhotos(): Promise<number>;
  /** Transactionally persist one normalized photo + walk metadata.
   *  Throws StorageError('quota') at MAX_PHOTOS committed. The photo's
   *  `order` is assigned INSIDE the transaction as the committed count, so
   *  removals/retries can never create gaps — the caller's value is ignored.
   *  Resolves the persisted record after the transaction commits (save
   *  acknowledgment). */
  appendPhoto(photo: Omit<WalkPhoto, 'walkId'>): Promise<WalkPhoto>;
  /** Transactional removal + renumbering. Resolves remaining photos sorted by order. */
  removePhoto(photoId: string): Promise<WalkPhoto[]>;
  /** Queue a note update (max MAX_NOTE_CHARS enforced upstream). */
  updateNote(photoId: string, note: string): Promise<void>;
  /** Queue a job/lot ID update ('' allowed). */
  updateJobId(jobId: string): Promise<void>;
  /** Persist pause/resume. 'paused' waits for pending saves before resolving;
   *  it rejects promptly (with the storage error) if the queue is blocked on
   *  a save failure — the user must retry the save first. */
  setStatus(status: WalkStatus): Promise<void>;
  /** Transactional full clear of walk + photos. Caller confirms first. */
  clearWalk(): Promise<void>;
  listRecentExports(): Promise<RecentExport[]>;
  saveRecentExport(entry: Omit<RecentExport, 'exportedAt'>): Promise<void>;
  getExportEdit(): Promise<ExportEdit | undefined>;
  beginExportEdit(id: string, position: Omit<ExportEdit, 'previous'>): Promise<HydrationResult>;
  finishExportEdit(artifact?: ExportArtifact): Promise<HydrationResult>;
  /** Abandon the active export edit without saving a corrected PDF, dropping
   *  any autosaves parked behind a blocked save queue. Escape hatch for the
   *  'save-failed' state, where finishExportEdit cannot enqueue; the previous
   *  history entry and the suspended walk are restored untouched. */
  discardExportEdit(): Promise<HydrationResult>;
  listDrafts(): Promise<ParkedDraft[]>;
  /** Park or discard the current walk and optionally reopen a parked draft in one commit. */
  switchWalk(options: SwitchWalkOptions): Promise<HydrationResult>;
  /** Subscribe to SaveState transitions. Emits the current state immediately.
   *  Returns an unsubscribe function. */
  subscribeSaveState(
    listener: (state: SaveState, error?: StorageError) => void,
  ): () => void;
  /** After 'save-failed': retry the pending mutation(s) without duplication.
   *  Resolves when the queue drains successfully or fails again. */
  retryPendingSaves(): Promise<void>;
}

const DB_NAME = 'pik-2-pdf';
const DB_VERSION = 4;
const WRITER_LOCK = 'pik-2-pdf-writer';

interface Pik2PdfDbSchema extends DBSchema {
  walks: {
    key: string;
    value: Walk;
  };
  recentExports: {
    key: string;
    value: StoredRecentExport;
  };
  exportEdit: {
    key: string;
    value: StoredExportEdit;
  };
  drafts: {
    key: string;
    value: Walk;
  };
  photos: {
    key: string;
    value: StoredPhoto;
    indexes: { byWalkId: string };
  };
  photoBlobs: {
    key: string;
    value: ArrayBuffer;
  };
}

/** Test-only hooks for fault injection (vitest). Not part of the WalkStore contract. */
export type DbTestHooks = {
  /** Called inside appendPhoto transaction before put; throw to simulate failure. */
  beforeAppendPhotoPut?: (context: { photoId: string; committedCount: number }) => void;
  /** Called before any queued mutation runs its IDB transaction. */
  beforeQueuedTransaction?: (op: string) => void | Promise<void>;
};

let dbTestHooks: DbTestHooks = {};

/** @internal For db.test.ts fault injection only. */
export function setDbTestHooks(hooks: DbTestHooks): void {
  dbTestHooks = hooks;
}

/** @internal Reset test hooks after each test. */
export function resetDbTestHooks(): void {
  dbTestHooks = {};
}

type LockManagerLike = {
  request<T>(
    name: string,
    options: { mode: 'exclusive'; ifAvailable?: boolean },
    callback: (lock: unknown) => Promise<T> | T,
  ): Promise<T>;
};

/** Cross-tab exclusion requires the Web Locks API. When it is missing we FAIL
 *  CLOSED (read-only): a module-local memory lock cannot arbitrate between
 *  tabs and would let two writable tabs corrupt each other. Tests inject a
 *  lock manager explicitly via createWalkStore({ lockManager }). */
function getLockManager(): LockManagerLike | null {
  if (typeof navigator !== 'undefined' && navigator.locks) {
    return navigator.locks as unknown as LockManagerLike;
  }
  return null;
}

/** @deprecated No-op: lock behavior is injected via createWalkStore options. */
export function resetWriterLockForTests(): void {
  /* lock manager is now injected; kept so existing test suites keep working */
}

/** Test helper: an in-memory exclusive lock manager (jsdom tests only). */
export function createMemoryLockManager(): LockManagerLike & { _held: boolean } {
  const state = { held: false };
  return {
    _held: false,
    request<T>(
      _name: string,
      options: { mode: 'exclusive'; ifAvailable?: boolean },
      callback: (lock: unknown) => Promise<T> | T,
    ) {
      void _name;
      if (options.ifAvailable && state.held) return Promise.resolve(callback(null));
      state.held = true;
      // Web Locks releases when the callback settles; Lock has no release().
      return Promise.resolve()
        .then(() => callback({ name: _name, mode: options.mode }))
        .finally(() => { state.held = false; });
    },
  } as LockManagerLike & { _held: boolean };
}

let sharedDbPromise: Promise<IDBPDatabase<Pik2PdfDbSchema>> | null = null;
let upgradeBlocked = false;
const upgradeBlockedListeners = new Set<() => void>();
let legacyMigrationDone = false;
let legacyMigrationPromise: Promise<void> | null = null;

async function closeDatabase(): Promise<void> {
  legacyMigrationDone = false;
  legacyMigrationPromise = null;
  if (sharedDbPromise) {
    const db = await sharedDbPromise;
    db.close();
    sharedDbPromise = null;
  }
}

function openDatabase(): Promise<IDBPDatabase<Pik2PdfDbSchema>> {
  if (!sharedDbPromise) {
    sharedDbPromise = openDB<Pik2PdfDbSchema>(DB_NAME, DB_VERSION, {
      blocked() {
        upgradeBlocked = true;
        for (const listener of upgradeBlockedListeners) listener();
      },
      upgrade(db, oldVersion, _newVersion, transaction) {
        if (oldVersion < 1) {
          db.createObjectStore('walks', { keyPath: 'id' });
          const photos = db.createObjectStore('photos', { keyPath: 'id' });
          photos.createIndex('byWalkId', 'walkId');
        }
        if (oldVersion < 2) {
          db.createObjectStore('drafts', { keyPath: 'id' });
        }
        if (oldVersion < 3) {
          db.createObjectStore('recentExports', { keyPath: 'walk.id' });
          db.createObjectStore('exportEdit');
        }
        if (oldVersion < 4) {
          db.createObjectStore('photoBlobs');
        }
        // Future: non-destructive migrations only — never drop stores here.
        void transaction;
      },
    }).finally(() => {
      upgradeBlocked = false;
    });
  }
  return sharedDbPromise;
}

/** @internal Reset DB connection singleton between tests. */
export async function resetDbConnectionForTests(): Promise<void> {
  await closeDatabase();
}

function toStorageError(err: unknown): StorageError {
  if (err instanceof StorageError) return err;
  if (err instanceof DOMException) {
    if (err.name === 'QuotaExceededError') {
      return new StorageError('quota', err.message, { cause: err });
    }
    if (err.name === 'AbortError' || err.name === 'TransactionInactiveError') {
      return new StorageError('transaction', err.message, { cause: err });
    }
  }
  const message = err instanceof Error ? err.message : String(err);
  return new StorageError('unknown', message, { cause: err });
}

function sortPhotos<T extends { order: number }>(photos: T[]): T[] {
  return [...photos].sort((a, b) => a.order - b.order);
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === '[object ArrayBuffer]'
  );
}

function toStandaloneArrayBuffer(value: ArrayBuffer | ArrayBufferView): ArrayBuffer {
  if (isArrayBufferLike(value)) {
    return value;
  }
  return value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength) as ArrayBuffer;
}

function isReadableBinary(value: unknown): value is Blob | ArrayBuffer | ArrayBufferView {
  if (!value) return false;
  if (isArrayBufferLike(value) || ArrayBuffer.isView(value)) return true;
  return typeof (value as Blob).arrayBuffer === 'function';
}

async function blobToArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (!isReadableBinary(blob)) {
    throw new StorageError('transaction', 'Invalid binary data');
  }
  if (isArrayBufferLike(blob) || ArrayBuffer.isView(blob)) {
    return toStandaloneArrayBuffer(blob);
  }
  const buffer = await blob.arrayBuffer();
  return toStandaloneArrayBuffer(buffer);
}

function bytesToBlob(bytes: ArrayBuffer | ArrayBufferView, type: string): Blob {
  return new Blob([toStandaloneArrayBuffer(bytes)], { type });
}

function stripPhotoBlob(photo: PhotoMetadata): PhotoMetadata {
  return {
    id: photo.id,
    walkId: photo.walkId,
    mimeType: photo.mimeType,
    width: photo.width,
    height: photo.height,
    note: photo.note,
    createdAt: photo.createdAt,
    order: photo.order,
  };
}

function hydrateStoredPhoto(row: StoredPhoto, bytes: ArrayBuffer | undefined): WalkPhoto {
  const blob = bytes !== undefined
    ? bytesToBlob(bytes, row.mimeType)
    : row.blob;
  if (!blob) {
    throw new StorageError('transaction', `Missing image data for photo ${row.id}`);
  }
  return {
    ...stripPhotoBlob(row),
    blob,
  };
}

function hydrateRecentExport(entry: StoredRecentExport): RecentExport {
  const pdf = entry.pdfBytes !== undefined
    ? bytesToBlob(entry.pdfBytes, 'application/pdf')
    : entry.pdf;
  if (!pdf) {
    throw new StorageError('transaction', `Missing PDF data for export ${entry.walk.id}`);
  }
  return {
    filename: entry.filename,
    pdf,
    walk: entry.walk,
    photos: sortPhotos(
      entry.photos.map((photo) => {
        const blob = photo.bytes !== undefined
          ? bytesToBlob(photo.bytes, photo.mimeType)
          : photo.blob;
        if (!blob) {
          throw new StorageError('transaction', `Missing photo data in export ${entry.walk.id}`);
        }
        return {
          ...stripPhotoBlob(photo),
          blob,
        };
      }),
    ),
    exportedAt: entry.exportedAt,
  };
}

function hydrateExportEdit(stored: StoredExportEdit | undefined): ExportEdit | undefined {
  if (!stored) return undefined;
  const pdf = stored.previous.pdfBytes !== undefined
    ? bytesToBlob(stored.previous.pdfBytes, 'application/pdf')
    : stored.previous.pdf;
  if (!pdf) {
    throw new StorageError('transaction', 'Missing previous PDF data for export edit');
  }
  const { sourceId: _sourceId, suspendedWalk: _suspendedWalk, ...rest } = stored;
  void _sourceId;
  void _suspendedWalk;
  return {
    ...rest,
    previous: {
      filename: stored.previous.filename,
      pdf,
    },
  };
}

async function ensureLegacyBlobsMigrated(db: IDBPDatabase<Pik2PdfDbSchema>): Promise<void> {
  if (legacyMigrationDone) return;
  if (legacyMigrationPromise) return legacyMigrationPromise;

  legacyMigrationPromise = (async () => {
    const readTx = db.transaction(['photos', 'recentExports', 'exportEdit']);
    const [allPhotos, allExports, currentEdit] = await Promise.all([
      readTx.objectStore('photos').getAll(),
      readTx.objectStore('recentExports').getAll(),
      readTx.objectStore('exportEdit').get('current'),
    ]);
    await readTx.done;

    const legacyPhotos = allPhotos.filter((row) => isReadableBinary(row.blob));
    const legacyExports = allExports.filter(
      (entry) =>
        isReadableBinary(entry.pdf) || entry.photos.some((p) => isReadableBinary(p.blob)),
    );
    const hasLegacyEdit =
      currentEdit !== undefined && isReadableBinary(currentEdit.previous.pdf);

    if (legacyPhotos.length === 0 && legacyExports.length === 0 && !hasLegacyEdit) {
      legacyMigrationDone = true;
      return;
    }

    // Convert every legacy Blob to ArrayBuffer outside any IndexedDB transaction
    // so awaiting Blob.arrayBuffer() never auto-commits a transaction. Tolerance
    // is per-record: an already-corrupted legacy WebKit Blob must not brick
    // hydration or the save queue for the rest of the walk.
    const convertedPhotos = (
      await Promise.all(
        legacyPhotos.map(async (row) => {
          try {
            return { id: row.id, bytes: await blobToArrayBuffer(row.blob!) };
          } catch {
            return null;
          }
        }),
      )
    ).filter((item) => item !== null);

    const convertedExports = (
      await Promise.all(
        legacyExports.map(async (entry) => {
          try {
            const pdfBytes =
              entry.pdfBytes !== undefined
                ? toStandaloneArrayBuffer(entry.pdfBytes)
                : await blobToArrayBuffer(entry.pdf!);
            const photos = await Promise.all(
              entry.photos.map(async (photo) => ({
                ...stripPhotoBlob(photo),
                bytes:
                  photo.bytes !== undefined
                    ? toStandaloneArrayBuffer(photo.bytes)
                    : await blobToArrayBuffer(photo.blob!),
              })),
            );
            return {
              walkId: entry.walk.id,
              exportedAt: entry.exportedAt,
              pdfBytes,
              photos,
            };
          } catch {
            return null;
          }
        }),
      )
    ).filter((item) => item !== null);

    let convertedEditPdfBytes: ArrayBuffer | undefined;
    if (hasLegacyEdit) {
      try {
        convertedEditPdfBytes =
          currentEdit.previous.pdfBytes !== undefined
            ? toStandaloneArrayBuffer(currentEdit.previous.pdfBytes)
            : await blobToArrayBuffer(currentEdit.previous.pdf!);
      } catch {
        convertedEditPdfBytes = undefined;
      }
    }

    if (
      convertedPhotos.length === 0 &&
      convertedExports.length === 0 &&
      convertedEditPdfBytes === undefined
    ) {
      legacyMigrationDone = true;
      return;
    }

    const writeTx = db.transaction(['photos', 'photoBlobs', 'recentExports', 'exportEdit'], 'readwrite');
    const photoStore = writeTx.objectStore('photos');
    const photoBlobStore = writeTx.objectStore('photoBlobs');
    const recentExportStore = writeTx.objectStore('recentExports');
    const exportEditStore = writeTx.objectStore('exportEdit');

    try {
      for (const { id, bytes } of convertedPhotos) {
        const current = await photoStore.get(id);
        if (!current) continue;
        const existingBytes = await photoBlobStore.get(id);
        if (existingBytes === undefined) {
          await photoBlobStore.put(bytes, id);
        }
        if ('blob' in current) {
          await photoStore.put(stripPhotoBlob(current));
        }
      }

      for (const converted of convertedExports) {
        const current = await recentExportStore.get(converted.walkId);
        if (!current || current.exportedAt !== converted.exportedAt) continue;
        if (current.pdf !== undefined || current.photos.some((p) => p.blob !== undefined)) {
          await recentExportStore.put({
            filename: current.filename,
            pdfBytes: converted.pdfBytes,
            walk: current.walk,
            photos: converted.photos,
            exportedAt: current.exportedAt,
          });
        }
      }

      if (convertedEditPdfBytes !== undefined) {
        const current = await exportEditStore.get('current');
        if (current && current.previous.pdf !== undefined) {
          await exportEditStore.put(
            {
              ...current,
              previous: {
                filename: current.previous.filename,
                pdfBytes: convertedEditPdfBytes,
              },
            },
            'current',
          );
        }
      }

      await writeTx.done;
      legacyMigrationDone = true;
    } catch (err) {
      try {
        writeTx.abort();
      } catch {
        /* Already aborted. */
      }
      await writeTx.done.catch(() => undefined);
      throw err;
    }
  })().catch((err) => {
    legacyMigrationPromise = null;
    throw err;
  });

  return legacyMigrationPromise;
}

type QueueWaiter<T> = {
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

type QueueJob<T> = {
  label: string;
  notePhotoId?: string;
  updateNoteValue?: (note: string) => void;
  run: () => Promise<T>;
  waiters: QueueWaiter<T>[];
  retryOnFailure: boolean;
};

function resolveWaiters<T>(job: QueueJob<T>, value: T): void {
  for (const waiter of job.waiters) waiter.resolve(value);
}

function rejectWaiters<T>(job: QueueJob<T>, err: unknown): void {
  for (const waiter of job.waiters) waiter.reject(err);
}

class WalkStoreImpl implements WalkStore {
  private saveState: SaveState = 'saved';
  private lastError: StorageError | undefined;
  private listeners = new Set<(state: SaveState, error?: StorageError) => void>();
  private pending: QueueJob<unknown>[] = [];
  private running = false;
  private blockedJob: QueueJob<unknown> | null = null;
  private readonly lockManager: LockManagerLike | null;
  private readOnly = false;
  private releaseRequested = false;
  private releaseLock: (() => void) | null = null;
  private lockRequest: Promise<unknown> | null = null;

  constructor(lockManager: LockManagerLike | null) {
    this.lockManager = lockManager;
  }

  private emit(state: SaveState, error?: StorageError) {
    this.saveState = state;
    this.lastError = error;
    for (const listener of this.listeners) {
      listener(state, error);
    }
  }

  private emitCurrent(listener: (state: SaveState, error?: StorageError) => void) {
    listener(this.saveState, this.lastError);
  }

  private blockQueue(job: QueueJob<unknown>, error: StorageError) {
    this.blockedJob = job;
    rejectWaiters(job, error);
    this.pending = this.pending.filter((pending) => {
      if (!pending.retryOnFailure) rejectWaiters(pending, error);
      return pending.retryOnFailure;
    });
    this.emit('save-failed', error);
  }

  private enqueue<T>(
    label: string,
    run: () => Promise<T>,
    retryOnFailure = true,
    abandonPending = false,
    extra?: Pick<QueueJob<T>, 'notePhotoId' | 'updateNoteValue'>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (this.blockedJob) {
        if (abandonPending) {
          // Drop the autosaves parked behind the blocked queue — they target
          // the edit walk being discarded — and clear the failure latch so
          // this job can run and the queue drains normally afterwards. The
          // blocked job itself was already rejected when the queue stalled.
          const abandoned = this.pending;
          this.pending = [];
          this.blockedJob = null;
          const discardedErr = new StorageError('transaction', 'Pending save discarded', {
            precondition: true,
          });
          for (const parked of abandoned) {
            rejectWaiters(parked, discardedErr);
          }
        } else if (!retryOnFailure) {
          reject(this.lastError);
          return;
        }
      }
      const job: QueueJob<T> = {
        label,
        run,
        waiters: [{ resolve, reject }],
        retryOnFailure,
        ...extra,
      };
      this.pending.push(job as QueueJob<unknown>);
      // While a failure blocks the queue, the failure stays latched: emitting
      // 'unsaved' here would hide the banner, unblock additions, and stall.
      if (!this.blockedJob) {
        this.emit('unsaved');
      }
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running || this.blockedJob) return;
    this.running = true;
    try {
      while (this.pending.length > 0 && !this.blockedJob) {
        const job = this.pending.shift()!;
        try {
          const result = await job.run();
          resolveWaiters(job, result);
        } catch (err) {
          const storageErr = toStorageError(err);
          if (!job.retryOnFailure || storageErr.precondition) {
            // Only retry autosaves. Switching walks requires a fresh user action.
            rejectWaiters(job, storageErr);
            continue;
          }
          this.blockQueue(job, storageErr);
          break;
        }
      }
      if (!this.blockedJob && this.pending.length === 0) {
        this.emit('saved');
      }
    } finally {
      this.running = false;
      if (!this.blockedJob && this.pending.length > 0) {
        void this.pump();
      }
    }
  }

  async acquireWriterLock(): Promise<boolean> {
    // Fail closed: without a cross-tab exclusion mechanism this instance must
    // not write (UI goes read-only).
    this.releaseRequested = false;
    const locks = this.lockManager;
    if (!locks) {
      this.readOnly = true;
      return false;
    }
    return new Promise<boolean>((resolve) => {
      this.lockRequest = locks
        .request(WRITER_LOCK, { mode: 'exclusive', ifAvailable: true }, (lock) => {
          if (!lock || this.releaseRequested) {
            this.readOnly = true;
            resolve(false);
            return undefined;
          }
          this.readOnly = false;
          const hold = new Promise<void>((release) => {
            this.releaseLock = release;
          });
          resolve(true);
          return hold;
        })
        .catch(() => {
          this.readOnly = true;
          resolve(false);
        });
    });
  }

  async releaseWriterLock(): Promise<void> {
    // Completing the request callback releases a Web Lock. Wait for the
    // request to settle before a replacement store attempts acquisition.
    this.releaseRequested = true;
    const request = this.lockRequest;
    this.releaseLock?.();
    this.releaseLock = null;
    await request;
    if (this.lockRequest === request) this.lockRequest = null;
  }

  async hydrate(onUpgradeBlocked?: () => void): Promise<HydrationResult> {
    if (onUpgradeBlocked) upgradeBlockedListeners.add(onUpgradeBlocked);
    try {
      if (upgradeBlocked) onUpgradeBlocked?.();
      const db = await openDatabase();
      if (!this.readOnly) {
        await ensureLegacyBlobsMigrated(db);
      }
      const tx = db.transaction(['walks', 'photos', 'photoBlobs']);
      const walk = (await tx.objectStore('walks').getAll())[0];
      if (!walk) return { status: 'empty' };
      const photosMeta = sortPhotos(
        await tx.objectStore('photos').index('byWalkId').getAll(walk.id),
      );
      const photoBlobStore = tx.objectStore('photoBlobs');
      const photoBytes = await Promise.all(photosMeta.map((row) => photoBlobStore.get(row.id)));
      return {
        status: 'ok',
        walk,
        photos: photosMeta.map((row, index) => hydrateStoredPhoto(row, photoBytes[index])),
      };
    } catch (err) {
      throw toStorageError(err);
    } finally {
      if (onUpgradeBlocked) upgradeBlockedListeners.delete(onUpgradeBlocked);
    }
  }

  createWalk(jobId: string): Promise<Walk> {
    return this.enqueue('createWalk', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('createWalk');
      const db = await openDatabase();
      const existing = await this.readCurrentWalk(db);
      if (existing) {
        throw new StorageError('unknown', 'A walk already exists', { precondition: true });
      }
      const now = Date.now();
      const walk: Walk = {
        id: crypto.randomUUID(),
        jobId,
        createdAt: now,
        updatedAt: now,
        status: 'active',
      };
      const tx = db.transaction('walks', 'readwrite');
      await tx.store.put(walk);
      await tx.done;
      return walk;
    });
  }

  async countPhotos(): Promise<number> {
    const db = await openDatabase();
    const walk = await this.readCurrentWalk(db);
    if (!walk) return 0;
    return db.transaction('photos').store.index('byWalkId').count(walk.id);
  }

  appendPhoto(photo: Omit<WalkPhoto, 'walkId'>): Promise<WalkPhoto> {
    return this.enqueue('appendPhoto', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('appendPhoto');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const walk = await this.readCurrentWalk(db);
      if (!walk) {
        throw new StorageError('unknown', 'No walk to append to', { precondition: true });
      }
      // Convert Blob -> ArrayBuffer outside the IDB transaction so WebKit's
      // external .blob file mechanism is never used.
      const bytes = await blobToArrayBuffer(photo.blob);
      const tx = db.transaction(['photos', 'photoBlobs', 'walks'], 'readwrite');
      const photoStore = tx.objectStore('photos');
      const photoBlobStore = tx.objectStore('photoBlobs');
      const walkStore = tx.objectStore('walks');
      const committedCount = await photoStore.index('byWalkId').count(walk.id);
      if (committedCount >= MAX_PHOTOS) {
        await tx.done;
        throw new StorageError('quota', `Cannot exceed ${MAX_PHOTOS} photos`);
      }
      const metadata: PhotoMetadata = {
        id: photo.id,
        walkId: walk.id,
        mimeType: photo.mimeType,
        width: photo.width,
        height: photo.height,
        note: photo.note,
        createdAt: photo.createdAt,
        order: committedCount,
      };
      dbTestHooks.beforeAppendPhotoPut?.({ photoId: metadata.id, committedCount });
      await photoStore.put(metadata);
      await photoBlobStore.put(bytes, metadata.id);
      const updatedWalk: Walk = { ...walk, updatedAt: Date.now() };
      await walkStore.put(updatedWalk);
      await tx.done;
      return { ...metadata, blob: bytesToBlob(bytes, metadata.mimeType) };
    });
  }

  removePhoto(photoId: string): Promise<WalkPhoto[]> {
    return this.enqueue('removePhoto', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('removePhoto');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const walk = await this.readCurrentWalk(db);
      if (!walk) {
        throw new StorageError('unknown', 'No walk', { precondition: true });
      }
      const tx = db.transaction(['photos', 'photoBlobs', 'walks'], 'readwrite');
      const photoStore = tx.objectStore('photos');
      const photoBlobStore = tx.objectStore('photoBlobs');
      const walkStore = tx.objectStore('walks');
      const existing = await photoStore.get(photoId);
      if (!existing || existing.walkId !== walk.id) {
        await tx.done;
        return this.readPhotosForWalk(db, walk.id);
      }
      await photoStore.delete(photoId);
      await photoBlobStore.delete(photoId);
      const remainingMeta = sortPhotos(
        await photoStore.index('byWalkId').getAll(walk.id),
      );
      const remainingBytes = await Promise.all(
        remainingMeta.map((row) => photoBlobStore.get(row.id)),
      );
      for (let i = 0; i < remainingMeta.length; i++) {
        const current = remainingMeta[i]!;
        const hasMigratedBytes = remainingBytes[i] !== undefined;
        const shouldStripBlob = 'blob' in current && hasMigratedBytes;
        if (current.order !== i || shouldStripBlob) {
          const next: StoredPhoto = hasMigratedBytes
            ? { ...stripPhotoBlob(current), order: i }
            : { ...current, order: i };
          remainingMeta[i] = next;
          await photoStore.put(next);
        }
      }
      await walkStore.put({ ...walk, updatedAt: Date.now() });
      await tx.done;
      return remainingMeta.map((row, index) => hydrateStoredPhoto(row, remainingBytes[index]));
    });
  }

  updateNote(photoId: string, note: string): Promise<void> {
    // Coalesce superseded note edits for the same photo while still pending in
    // the queue (never crossing a structural mutation).
    for (let i = this.pending.length - 1; i >= 0; i--) {
      const job = this.pending[i]!;
      if (job.label !== 'updateNote' && job.label !== 'updateJobId') {
        break;
      }
      if (job.notePhotoId === photoId && job.updateNoteValue) {
        job.updateNoteValue(note);
        return new Promise<void>((resolve, reject) => {
          (job as QueueJob<void>).waiters.push({ resolve, reject });
        });
      }
    }

    let latestNote = note;
    return this.enqueue(
      'updateNote',
      async () => {
        await dbTestHooks.beforeQueuedTransaction?.('updateNote');
        const db = await openDatabase();
        await ensureLegacyBlobsMigrated(db);
        const walk = await this.readCurrentWalk(db);
        if (!walk) throw new StorageError('unknown', 'No walk', { precondition: true });
        const tx = db.transaction(['photos', 'walks'], 'readwrite');
        const photo = await tx.objectStore('photos').get(photoId);
        if (!photo || photo.walkId !== walk.id) {
          throw new StorageError('unknown', 'Photo not found', { precondition: true });
        }
        const nextPhoto: StoredPhoto = 'blob' in photo
          ? { ...photo, note: latestNote }
          : { ...stripPhotoBlob(photo), note: latestNote };
        await tx.objectStore('photos').put(nextPhoto);
        await tx.objectStore('walks').put({ ...walk, updatedAt: Date.now() });
        await tx.done;
      },
      true,
      false,
      {
        notePhotoId: photoId,
        updateNoteValue: (next) => {
          latestNote = next;
        },
      },
    );
  }

  updateJobId(jobId: string): Promise<void> {
    return this.enqueue('updateJobId', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('updateJobId');
      const db = await openDatabase();
      const walk = await this.readCurrentWalk(db);
      if (!walk) throw new StorageError('unknown', 'No walk', { precondition: true });
      const tx = db.transaction('walks', 'readwrite');
      await tx.store.put({ ...walk, jobId, updatedAt: Date.now() });
      await tx.done;
    });
  }

  setStatus(status: WalkStatus): Promise<void> {
    const waitForIdle =
      status === 'paused'
        ? new Promise<void>((resolve, reject) => {
            const check = () => {
              // A blocked queue means pending saves failed: settle pause
              // promptly instead of spinning busy until a manual retry.
              if (this.blockedJob) {
                reject(
                  this.lastError ??
                    new StorageError('unknown', 'Save failed before pause'),
                );
                return;
              }
              if (this.pending.length > 0 || this.running) {
                setTimeout(check, 0);
                return;
              }
              resolve();
            };
            check();
          })
        : Promise.resolve();
    return waitForIdle.then(() =>
      this.enqueue('setStatus', async () => {
        await dbTestHooks.beforeQueuedTransaction?.('setStatus');
        const db = await openDatabase();
        const walk = await this.readCurrentWalk(db);
        if (!walk) throw new StorageError('unknown', 'No walk', { precondition: true });
        const tx = db.transaction('walks', 'readwrite');
        await tx.store.put({ ...walk, status, updatedAt: Date.now() });
        await tx.done;
      }),
    );
  }

  clearWalk(): Promise<void> {
    return this.enqueue('clearWalk', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('clearWalk');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const walk = await this.readCurrentWalk(db);
      if (!walk) return;
      const tx = db.transaction(['photos', 'photoBlobs', 'walks'], 'readwrite');
      const photoStore = tx.objectStore('photos');
      const photoBlobStore = tx.objectStore('photoBlobs');
      const photoIds = await photoStore.index('byWalkId').getAllKeys(walk.id);
      for (const id of photoIds) {
        await photoStore.delete(id);
        await photoBlobStore.delete(id);
      }
      await tx.objectStore('walks').delete(walk.id);
      await tx.done;
    });
  }

  async listRecentExports(): Promise<RecentExport[]> {
    const db = await openDatabase();
    const entries = await db.getAll('recentExports');
    return entries.map(hydrateRecentExport).sort((a, b) => b.exportedAt - a.exportedAt);
  }

  saveRecentExport(entry: Omit<RecentExport, 'exportedAt'>): Promise<void> {
    return this.enqueue('saveRecentExport', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('saveRecentExport');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const pdfBytes = await blobToArrayBuffer(entry.pdf);
      const storedPhotos: StoredRecentExportPhoto[] = await Promise.all(
        sortPhotos(entry.photos).map(async (photo) => ({
          ...stripPhotoBlob(photo),
          bytes: await blobToArrayBuffer(photo.blob),
        })),
      );
      const tx = db.transaction('recentExports', 'readwrite');
      try {
        const entries = (await tx.store.getAll()).sort((a, b) => b.exportedAt - a.exportedAt);
        // Keep a strict ordering even if two exports share a clock tick.
        const exportedAt = Math.max(Date.now(), (entries[0]?.exportedAt ?? 0) + 1);
        const evicted = entries.filter(({ walk }) => walk.id !== entry.walk.id)
          .slice(MAX_RECENT_EXPORTS - 1);
        for (const { walk } of evicted) await tx.store.delete(walk.id);
        await tx.store.put({
          filename: entry.filename,
          pdfBytes,
          walk: entry.walk,
          photos: storedPhotos,
          exportedAt,
        });
        await tx.done;
      } catch (error) {
        try { tx.abort(); } catch { /* Already aborted. */ }
        await tx.done.catch(() => undefined);
        throw error;
      }
    }, false);
  }

  async getExportEdit(): Promise<ExportEdit | undefined> {
    const db = await openDatabase();
    return hydrateExportEdit(await db.get('exportEdit', 'current'));
  }

  beginExportEdit(id: string, position: Omit<ExportEdit, 'previous'>): Promise<HydrationResult> {
    return this.enqueue('beginExportEdit', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('beginExportEdit');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const tx = db.transaction(['recentExports', 'exportEdit', 'walks', 'photos', 'photoBlobs'], 'readwrite');
      const walks = tx.objectStore('walks');
      const session = tx.objectStore('exportEdit');
      const photoStore = tx.objectStore('photos');
      const photoBlobStore = tx.objectStore('photoBlobs');
      try {
        const [entry, edit, [suspendedWalk]] = await Promise.all([
          tx.objectStore('recentExports').get(id),
          session.get('current'),
          walks.getAll(),
        ]);
        if (!entry || edit) throw new StorageError('transaction', 'This export cannot be edited.');
        if (entry.pdfBytes === undefined) {
          throw new StorageError('transaction', 'This export is missing PDF data.');
        }
        // Use fresh keys because the same walk may still be active or parked.
        const walk: Walk = { ...entry.walk, id: crypto.randomUUID(), status: 'active' };
        const clonedPhotos = sortPhotos(entry.photos).map((photo) => {
          if (photo.bytes === undefined) {
            throw new StorageError('transaction', `Missing image data for photo ${photo.id}`);
          }
          const metadata: PhotoMetadata = {
            ...stripPhotoBlob(photo),
            id: crypto.randomUUID(),
            walkId: walk.id,
          };
          return { metadata, bytes: toStandaloneArrayBuffer(photo.bytes) };
        });
        if (suspendedWalk) await walks.delete(suspendedWalk.id);
        await walks.put(walk);
        await Promise.all(
          clonedPhotos.flatMap(({ metadata, bytes }) => [
            photoStore.put(metadata),
            photoBlobStore.put(bytes, metadata.id),
          ]),
        );
        await session.put({
          ...position,
          sourceId: id,
          suspendedWalk,
          previous: { filename: entry.filename, pdfBytes: toStandaloneArrayBuffer(entry.pdfBytes) },
        }, 'current');
        await tx.done;
        return {
          status: 'ok',
          walk,
          photos: clonedPhotos.map(({ metadata, bytes }) => ({
            ...metadata,
            blob: bytesToBlob(bytes, metadata.mimeType),
          })),
        };
      } catch (error) {
        try { tx.abort(); } catch { /* Already aborted. */ }
        await tx.done.catch(() => undefined);
        throw error;
      }
    }, false);
  }

  finishExportEdit(artifact?: ExportArtifact): Promise<HydrationResult> {
    return this.enqueue('finishExportEdit', () => this.finishEditTransaction(artifact), false);
  }

  discardExportEdit(): Promise<HydrationResult> {
    return this.enqueue('discardExportEdit', () => this.finishEditTransaction(undefined), false, true);
  }

  private async finishEditTransaction(artifact?: ExportArtifact): Promise<HydrationResult> {
    await dbTestHooks.beforeQueuedTransaction?.('finishExportEdit');
    const db = await openDatabase();
    await ensureLegacyBlobsMigrated(db);
    const artifactPdfBytes = artifact ? await blobToArrayBuffer(artifact.pdf) : undefined;
    const tx = db.transaction(['recentExports', 'exportEdit', 'walks', 'photos', 'photoBlobs'], 'readwrite');
    const walks = tx.objectStore('walks');
    const session = tx.objectStore('exportEdit');
    const photoStore = tx.objectStore('photos');
    const photoBlobStore = tx.objectStore('photoBlobs');
    const byWalk = photoStore.index('byWalkId');
    try {
      const [edit, [walk]] = await Promise.all([session.get('current'), walks.getAll()]);
      if (!edit || !walk) throw new StorageError('transaction', 'No export is being edited.');
      const photosMeta = sortPhotos(await byWalk.getAll(walk.id));
      const photoBytes = await Promise.all(photosMeta.map((p) => photoBlobStore.get(p.id)));
      if (artifact && artifactPdfBytes !== undefined) {
        const history = tx.objectStore('recentExports');
        const entries = await history.getAll();
        const latest = Math.max(0, ...entries.map((entry) => entry.exportedAt));
        const storedPhotos: StoredRecentExportPhoto[] = photosMeta.map((photo, index) => {
          const bytes = photoBytes[index];
          if (bytes === undefined) {
            throw new StorageError('transaction', `Missing image data for photo ${photo.id}`);
          }
          return {
            ...stripPhotoBlob(photo),
            walkId: edit.sourceId,
            bytes: toStandaloneArrayBuffer(bytes),
          };
        });
        await history.put({
          filename: artifact.filename,
          pdfBytes: artifactPdfBytes,
          walk: { ...walk, id: edit.sourceId },
          photos: storedPhotos,
          exportedAt: Math.max(Date.now(), latest + 1),
        });
      }
      await Promise.all(
        photosMeta.flatMap((photo) => [
          photoStore.delete(photo.id),
          photoBlobStore.delete(photo.id),
        ]),
      );
      await walks.delete(walk.id);
      await session.delete('current');
      const suspended = edit.suspendedWalk;
      const restoredMeta = suspended ? sortPhotos(await byWalk.getAll(suspended.id)) : [];
      const restoredBytes = suspended
        ? await Promise.all(restoredMeta.map((photo) => photoBlobStore.get(photo.id)))
        : [];
      if (suspended) await walks.put(suspended);
      await tx.done;
      return suspended
        ? {
            status: 'ok',
            walk: suspended,
            photos: restoredMeta.map((row, index) => hydrateStoredPhoto(row, restoredBytes[index])),
          }
        : { status: 'empty' };
    } catch (error) {
      try { tx.abort(); } catch { /* Already aborted. */ }
      await tx.done.catch(() => undefined);
      throw error;
    }
  }

  async listDrafts(): Promise<ParkedDraft[]> {
    try {
      const db = await openDatabase();
      const tx = db.transaction(['drafts', 'photos']);
      const drafts = (await tx.objectStore('drafts').getAll())
        .sort((left, right) => left.updatedAt - right.updatedAt || left.id.localeCompare(right.id));
      const photos = tx.objectStore('photos').index('byWalkId');
      return await Promise.all(
        drafts.map(async ({ id, jobId, updatedAt }) => ({
          id,
          jobId,
          updatedAt,
          photoCount: await photos.count(id),
        })),
      );
    } catch (err) {
      throw toStorageError(err);
    }
  }

  switchWalk({ current, draftId, replaceDraftId }: SwitchWalkOptions): Promise<HydrationResult> {
    return this.enqueue('switchWalk', async () => {
      await dbTestHooks.beforeQueuedTransaction?.('switchWalk');
      const db = await openDatabase();
      await ensureLegacyBlobsMigrated(db);
      const tx = db.transaction(['walks', 'drafts', 'photos', 'photoBlobs'], 'readwrite');
      const walks = tx.objectStore('walks');
      const parked = tx.objectStore('drafts');
      const photos = tx.objectStore('photos');
      const photoBlobs = tx.objectStore('photoBlobs');
      const photosByWalk = photos.index('byWalkId');

      try {
        const [activeRecords, drafts] = await Promise.all([walks.getAll(), parked.getAll()]);
        const active = activeRecords[0];
        const opening = drafts.find((draft) => draft.id === draftId);
        const replacement = drafts.find((draft) => draft.id === replaceDraftId && draft.id !== draftId);
        const replacementRequired = drafts.length - Number(Boolean(opening)) >= MAX_PARKED_DRAFTS;

        if (draftId !== undefined && !opening) {
          throw new StorageError('unknown', 'This draft is no longer available.', { precondition: true });
        }
        if ((current === 'none' && active) || (current === 'park' && !active)) {
          throw new StorageError('unknown', 'The current walk has changed.', { precondition: true });
        }
        if (replaceDraftId !== undefined && (current !== 'park' || !replacementRequired || !replacement)) {
          throw new StorageError('unknown', 'The selected draft cannot be replaced.', { precondition: true });
        }
        if (current === 'park' && replacementRequired && !replacement) {
          throw new StorageError('unknown', 'Choose a parked draft to replace.', { precondition: true });
        }

        const remove = replacement ?? (current === 'discard' ? active : undefined);
        if (remove) {
          const photoIds = await photosByWalk.getAllKeys(remove.id);
          await Promise.all(
            photoIds.flatMap((id) => [photos.delete(id), photoBlobs.delete(id)]),
          );
          await (replacement ? parked : walks).delete(remove.id);
        }
        if (current === 'park' && active) {
          await parked.put(active);
          await walks.delete(active.id);
        }
        if (!opening) {
          await tx.done;
          return { status: 'empty' };
        }

        const walk: Walk = { ...opening, status: 'active' };
        const restoredMeta = sortPhotos(await photosByWalk.getAll(walk.id));
        const restoredBytes = await Promise.all(
          restoredMeta.map((row) => photoBlobs.get(row.id)),
        );
        await walks.put(walk);
        await parked.delete(walk.id);
        await tx.done;
        return {
          status: 'ok',
          walk,
          photos: restoredMeta.map((row, index) => hydrateStoredPhoto(row, restoredBytes[index])),
        };
      } catch (err) {
        try {
          tx.abort();
        } catch {
          // The browser may have already aborted the transaction.
        }
        await tx.done.catch(() => undefined);
        throw err;
      }
    }, false);
  }

  subscribeSaveState(listener: (state: SaveState, error?: StorageError) => void): () => void {
    this.listeners.add(listener);
    this.emitCurrent(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async retryPendingSaves(): Promise<void> {
    if (!this.blockedJob) {
      if (this.pending.length === 0 && !this.running) {
        this.emit('saved');
      }
      return;
    }
    const job = this.blockedJob;
    this.blockedJob = null;
    this.emit('unsaved');
    this.running = true;
    try {
      const result = await job.run();
      resolveWaiters(job, result);
      while (this.pending.length > 0) {
        const next = this.pending.shift()!;
        try {
          const nextResult = await next.run();
          resolveWaiters(next, nextResult);
        } catch (err) {
          const storageErr = toStorageError(err);
          if (!next.retryOnFailure || storageErr.precondition) {
            rejectWaiters(next, storageErr);
            continue;
          }
          this.blockQueue(next, storageErr);
          return;
        }
      }
      this.emit('saved');
    } catch (err) {
      const storageErr = toStorageError(err);
      this.blockQueue(job, storageErr);
    } finally {
      this.running = false;
      if (!this.blockedJob && this.pending.length > 0) {
        void this.pump();
      }
    }
  }

  private async readCurrentWalk(db: IDBPDatabase<Pik2PdfDbSchema>): Promise<Walk | undefined> {
    const all = await db.transaction('walks').store.getAll();
    return all[0];
  }

  private async readPhotosForWalk(
    db: IDBPDatabase<Pik2PdfDbSchema>,
    walkId: string,
  ): Promise<WalkPhoto[]> {
    const tx = db.transaction(['photos', 'photoBlobs']);
    const meta = sortPhotos(await tx.objectStore('photos').index('byWalkId').getAll(walkId));
    const photoBlobStore = tx.objectStore('photoBlobs');
    const bytes = await Promise.all(meta.map((row) => photoBlobStore.get(row.id)));
    return meta.map((row, index) => hydrateStoredPhoto(row, bytes[index]));
  }
}

export type WalkStoreOptions = {
  /** Lock manager override (tests). Default: navigator.locks when present,
   *  otherwise null → the store fails closed as read-only. */
  lockManager?: LockManagerLike | null;
};

/** Build the app store. Without Web Locks support the store is read-only
 *  (fail closed) rather than trusting a non-cross-tab fallback. */
export function createWalkStore(options: WalkStoreOptions = {}): WalkStore {
  const lockManager =
    options.lockManager !== undefined ? options.lockManager : getLockManager();
  return new WalkStoreImpl(lockManager);
}

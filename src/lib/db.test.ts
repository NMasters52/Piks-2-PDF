import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Blob as NodeBlob } from 'node:buffer';
import { openDB } from 'idb';
import { MAX_PHOTOS } from '../types/walk';
import type { SaveState } from '../types/walk';
import {
  StorageError,
  createWalkStore,
  resetDbConnectionForTests,
  resetDbTestHooks,
  resetWriterLockForTests,
  setDbTestHooks,
  createMemoryLockManager,
} from './db';
import { makePhotoInput, makePhotoSequence } from './db.testhelpers';

const DB_NAME = 'pik-2-pdf';

async function resetDatabase(): Promise<void> {
  await resetDbConnectionForTests();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase(DB_NAME);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

async function setupWalk(jobId = 'J-1') {
  const store = createWalkStore();
  const walk = await store.createWalk(jobId);
  return { store, walk };
}

describe('WalkStore', () => {
  beforeEach(async () => {
    resetDbTestHooks();
    resetWriterLockForTests();
    await resetDatabase();
  });

  afterEach(() => {
    resetDbTestHooks();
    resetWriterLockForTests();
  });

  describe('recent exports', () => {
    const pdf = new Blob(['original'], { type: 'application/pdf' });

    it('keeps the latest three distinct walks even when all exports share a clock tick', async () => {
      const { store, walk } = await setupWalk();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(100);
      try {
        const save = (id: string, filename = `${id}.pdf`) =>
          store.saveRecentExport({ walk: { ...walk, id }, photos: [], filename, pdf });
        await save('first');
        await save('second');
        await save('third');
        await save('first', 'first-again.pdf');
        await save('fourth');

        const entries = await store.listRecentExports();
        expect(entries.map((entry) => entry.filename)).toEqual([
          'fourth.pdf', 'first-again.pdf', 'third.pdf',
        ]);
        const brokenPdf = (() => undefined) as unknown as Blob;
        await expect(store.saveRecentExport({
          walk: { ...walk, id: 'fifth' }, photos: [], filename: 'fifth.pdf', pdf: brokenPdf,
        })).rejects.toThrow();
        expect((await store.listRecentExports()).map((entry) => entry.filename)).toEqual(
          entries.map((entry) => entry.filename),
        );
      } finally {
        clock.mockRestore();
      }
    });

    it('isolates edits to an active walk and rolls back a failed replacement', async () => {
      const { store, walk } = await setupWalk();
      const photo = await store.appendPhoto(makePhotoInput({ note: 'Exported note' }));
      await store.saveRecentExport({ walk, photos: [photo], filename: 'original.pdf', pdf });
      await store.updateNote(photo.id, 'Interrupted note');
      await store.beginExportEdit(walk.id, { scrollY: 200, photoId: photo.id });
      await resetDbConnectionForTests();
      const reloaded = createWalkStore();
      const opened = await reloaded.hydrate();
      expect(opened.status).toBe('ok');
      if (opened.status !== 'ok') throw new Error('Expected the edit session');
      expect(opened.photos[0]).toMatchObject({ note: 'Exported note' });
      expect(opened.photos[0].id).not.toBe(photo.id);
      await reloaded.updateNote(opened.photos[0].id, 'Corrected note');

      const brokenPdf = (() => undefined) as unknown as Blob;
      await expect(reloaded.finishExportEdit({ filename: 'bad.pdf', pdf: brokenPdf })).rejects.toThrow();
      expect(await reloaded.getExportEdit()).toMatchObject({
        scrollY: 200, photoId: photo.id, previous: { filename: 'original.pdf' },
      });
      expect(await reloaded.listRecentExports()).toMatchObject([{ filename: 'original.pdf' }]);
      expect(await reloaded.hydrate()).toMatchObject({ photos: [{ note: 'Corrected note' }] });

      await expect(reloaded.finishExportEdit({ filename: 'corrected.pdf', pdf })).resolves.toMatchObject({
        walk: { id: walk.id }, photos: [{ id: photo.id, note: 'Interrupted note' }],
      });
      expect(await reloaded.getExportEdit()).toBeUndefined();
      expect(await reloaded.listRecentExports()).toMatchObject([{
        filename: 'corrected.pdf', walk: { id: walk.id }, photos: [{ note: 'Corrected note' }],
      }]);
      await expect(reloaded.listDrafts()).resolves.toEqual([]);
    });

    it('discards parked saves when the queue is blocked and restores the suspended walk', async () => {
      const { store, walk } = await setupWalk();
      const photo = await store.appendPhoto(makePhotoInput({ note: 'Exported note' }));
      await store.saveRecentExport({ walk, photos: [photo], filename: 'original.pdf', pdf });
      const opened = await store.beginExportEdit(walk.id, { scrollY: 200, photoId: photo.id });
      if (opened.status !== 'ok') throw new Error('Expected the edit session');

      setDbTestHooks({
        beforeQueuedTransaction(op) {
          if (op === 'updateNote') throw new StorageError('transaction', 'injected');
        },
      });
      // The failed note autosave blocks the queue: non-retry jobs reject
      // without running, so finishing the edit normally is impossible.
      await expect(store.updateNote(opened.photos[0]!.id, 'Unsavable note')).rejects.toThrow('injected');
      resetDbTestHooks();
      await expect(store.finishExportEdit()).rejects.toThrow('injected');

      await expect(store.discardExportEdit()).resolves.toMatchObject({
        walk: { id: walk.id },
        photos: [{ id: photo.id, note: 'Exported note' }],
      });
      expect(await store.getExportEdit()).toBeUndefined();
      expect(await store.listRecentExports()).toMatchObject([{ filename: 'original.pdf' }]);
      await expect(store.hydrate()).resolves.toMatchObject({
        walk: { id: walk.id },
        photos: [{ id: photo.id, note: 'Exported note' }],
      });
    });
  });

  describe('parked drafts', () => {
    it('upgrades a v1 active walk and preserves its photos and notes', async () => {
      const previous = await openDB(DB_NAME, 1, {
        upgrade(db) {
          db.createObjectStore('walks', { keyPath: 'id' });
          const photos = db.createObjectStore('photos', { keyPath: 'id' });
          photos.createIndex('byWalkId', 'walkId');
        },
      });
      const now = Date.now();
      const walk = { id: 'v1-walk', jobId: 'Lot 14', createdAt: now, updatedAt: now, status: 'active' };
      const photo = { ...makePhotoInput({ note: 'Check the left hinge' }), walkId: walk.id };
      await previous.put('walks', walk);
      await previous.put('photos', photo);
      previous.close();

      const store = createWalkStore();
      await expect(store.hydrate()).resolves.toMatchObject({
        status: 'ok',
        walk,
        photos: [{ id: photo.id, note: photo.note }],
      });
      await expect(store.listDrafts()).resolves.toEqual([]);
      await store.switchWalk({ current: 'park' });
      await expect(store.listDrafts()).resolves.toMatchObject([{ id: walk.id, photoCount: 1 }]);
      await expect(openDB(DB_NAME, 1)).rejects.toMatchObject({ name: 'VersionError' });
    });

    it('preserves the job, photo and last queued note across reopening the database', async () => {
      const { store, walk } = await setupWalk('Lot 14');
      const photo = await store.appendPhoto(makePhotoInput());
      const saveNote = store.updateNote(photo.id, 'Check the left hinge');
      const park = store.switchWalk({ current: 'park' });
      await saveNote;
      await expect(park).resolves.toEqual({ status: 'empty' });
      await resetDbConnectionForTests();

      const reloaded = createWalkStore();
      await expect(reloaded.hydrate()).resolves.toEqual({ status: 'empty' });
      await expect(reloaded.listDrafts()).resolves.toEqual([
        { id: walk.id, jobId: 'Lot 14', updatedAt: expect.any(Number), photoCount: 1 },
      ]);
      await expect(reloaded.switchWalk({ current: 'none', draftId: walk.id })).resolves.toMatchObject({
        status: 'ok',
        walk: { id: walk.id, jobId: 'Lot 14', status: 'active' },
        photos: [{ id: photo.id, note: 'Check the left hinge' }],
      });
      await expect(reloaded.listDrafts()).resolves.toEqual([]);
    });

    it('requires a replacement at capacity and uses the freed slot when reopening', async () => {
      const store = createWalkStore();
      const parkedIds: string[] = [];
      for (const jobId of ['Lot 1', 'Lot 2', 'Lot 3']) {
        const walk = await store.createWalk(jobId);
        parkedIds.push(walk.id);
        await store.appendPhoto(makePhotoInput());
        await store.switchWalk({ current: 'park' });
      }
      const active = await store.createWalk('Lot 4');
      await store.appendPhoto(makePhotoInput());

      await expect(store.switchWalk({ current: 'park' })).rejects.toThrow('Choose a parked draft');
      await expect(store.hydrate()).resolves.toMatchObject({ walk: { id: active.id } });
      await expect(store.listDrafts()).resolves.toHaveLength(3);

      await store.switchWalk({ current: 'park', replaceDraftId: parkedIds[1] });
      await expect(store.listDrafts()).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: parkedIds[0], photoCount: 1 }),
        expect.objectContaining({ id: parkedIds[2], photoCount: 1 }),
        expect.objectContaining({ id: active.id, photoCount: 1 }),
      ]));
      await expect(store.switchWalk({ current: 'none', draftId: parkedIds[1] })).rejects.toThrow(
        'no longer available',
      );

      const next = await store.createWalk('Lot 5');
      await expect(
        store.switchWalk({ current: 'park', draftId: parkedIds[0] }),
      ).resolves.toMatchObject({ walk: { id: parkedIds[0] } });
      await expect(store.listDrafts()).resolves.toEqual(expect.arrayContaining([
        expect.objectContaining({ id: next.id }),
      ]));
      await expect(store.listDrafts()).resolves.toHaveLength(3);
    });

    it('rejects a queued switch if an earlier save fails and requires explicit retry', async () => {
      const { store, walk } = await setupWalk();
      const photo = await store.appendPhoto(makePhotoInput());
      setDbTestHooks({
        beforeQueuedTransaction(op) {
          if (op === 'updateNote') throw new StorageError('transaction', 'injected');
        },
      });
      const update = store.updateNote(photo.id, 'new note');
      const switching = store.switchWalk({ current: 'park' });
      await Promise.all([
        expect(update).rejects.toThrow('injected'),
        expect(switching).rejects.toThrow('injected'),
      ]);

      resetDbTestHooks();
      await store.retryPendingSaves();
      await expect(store.listDrafts()).resolves.toEqual([]);
      await expect(store.hydrate()).resolves.toMatchObject({
        walk: { id: walk.id },
        photos: [{ note: 'new note' }],
      });
    });
  });

  describe('save queue and save state', () => {
    it('emits unsaved on enqueue and saved only after the full queue drains', async () => {
      const store = createWalkStore();
      const states: string[] = [];
      store.subscribeSaveState((s) => states.push(s));

      await store.createWalk('');
      expect(states).toContain('unsaved');
      await vi.waitFor(() => expect(states.at(-1)).toBe('saved'));

      await store.updateJobId('JOB');
      expect(states.filter((s) => s === 'unsaved').length).toBeGreaterThanOrEqual(2);
      await vi.waitFor(() => expect(states.at(-1)).toBe('saved'));
    });

    it('never emits saved from a stale completion while newer edits are still pending', async () => {
      const { store, walk } = await setupWalk();
      const slowGate = deferred<void>();
      let noteTxn = 0;
      const states: string[] = [];
      store.subscribeSaveState((s) => states.push(s));

      await store.appendPhoto(makePhotoInput({ id: 'a', order: 0 }));

      setDbTestHooks({
        beforeQueuedTransaction: async (op) => {
          if (op === 'updateNote') {
            noteTxn += 1;
            if (noteTxn === 1) await slowGate.promise;
          }
        },
      });

      const slow = store.updateNote('a', 'first');
      await Promise.resolve();
      const fast = store.updateNote('a', 'second');
      expect(states.at(-1)).toBe('unsaved');
      slowGate.resolve();
      await slow;
      await fast;
      expect(states.at(-1)).toBe('saved');

      const hydrated = await createWalkStore().hydrate();
      expect(hydrated.status).toBe('ok');
      if (hydrated.status === 'ok') {
        expect(hydrated.photos[0]?.note).toBe('second');
        expect(hydrated.walk.id).toBe(walk.id);
      }
    });

    it('emits save-failed on mutation failure and blocks the queue until retry', async () => {
      const { store } = await setupWalk();
      const photo = makePhotoInput({ id: 'p1', order: 0 });
      await store.appendPhoto(photo);

      let failOnce = true;
      setDbTestHooks({
        beforeAppendPhotoPut: () => {
          if (failOnce) {
            failOnce = false;
            throw new StorageError('transaction', 'injected');
          }
        },
      });

      const states: string[] = [];
      let lastError: StorageError | undefined;
      store.subscribeSaveState((s, e) => {
        states.push(s);
        lastError = e;
      });

      await expect(store.appendPhoto(makePhotoInput({ id: 'p2', order: 1 }))).rejects.toMatchObject({
        code: 'transaction',
      });
      expect(states).toContain('save-failed');
      expect(lastError?.code).toBe('transaction');

      await store.retryPendingSaves();
      await vi.waitFor(() => expect(states.at(-1)).toBe('saved'));
      expect(await store.countPhotos()).toBe(2);
    });
  });

  describe('appendPhoto', () => {
    it('persists photo and walk metadata atomically after commit', async () => {
      const { store, walk } = await setupWalk('LOT-9');
      const input = makePhotoInput({ id: 'pic', order: 0, note: 'hinge' });
      const persisted = await store.appendPhoto(input);
      expect(persisted.walkId).toBe(walk.id);

      const fresh = createWalkStore();
      const hydrated = await fresh.hydrate();
      expect(hydrated).toMatchObject({
        status: 'ok',
        walk: expect.objectContaining({ jobId: 'LOT-9' }),
      });
      if (hydrated.status === 'ok') {
        expect(hydrated.photos).toHaveLength(1);
        expect(hydrated.photos[0]?.id).toBe('pic');
        expect(hydrated.photos[0]?.note).toBe('hinge');
        expect(hydrated.photos[0]?.mimeType).toBe('image/jpeg');
        expect(hydrated.photos[0]?.blob).toBeTruthy();
      }
    });

    it('throws StorageError quota at MAX_PHOTOS committed photos', async () => {
      const { store } = await setupWalk();
      const batch = makePhotoSequence(MAX_PHOTOS);
      for (const p of batch) {
        await store.appendPhoto(p);
      }
      expect(await store.countPhotos()).toBe(MAX_PHOTOS);
      await expect(store.appendPhoto(makePhotoInput({ order: MAX_PHOTOS }))).rejects.toMatchObject({
        code: 'quota',
      });
      expect(await store.countPhotos()).toBe(MAX_PHOTOS);
    });
  });

  describe('removePhoto', () => {
    it('removes, renumbers consecutively, and preserves note pairings', async () => {
      const { store } = await setupWalk();
      await store.appendPhoto(makePhotoInput({ id: '0', order: 0, note: 'n0' }));
      await store.appendPhoto(makePhotoInput({ id: '1', order: 1, note: 'n1' }));
      await store.appendPhoto(makePhotoInput({ id: '2', order: 2, note: 'n2' }));

      const remaining = await store.removePhoto('1');
      expect(remaining.map((p) => p.id)).toEqual(['0', '2']);
      expect(remaining.map((p) => p.order)).toEqual([0, 1]);
      expect(remaining.map((p) => p.note)).toEqual(['n0', 'n2']);
    });
  });

  describe('metadata updates', () => {
    it('updateNote and updateJobId persist through the save queue', async () => {
      const { store } = await setupWalk('old');
      await store.appendPhoto(makePhotoInput({ id: 'p', order: 0 }));
      await store.updateNote('p', 'updated note');
      await store.updateJobId('new');

      const hydrated = await createWalkStore().hydrate();
      if (hydrated.status !== 'ok') throw new Error('expected walk');
      expect(hydrated.walk.jobId).toBe('new');
      expect(hydrated.photos[0]?.note).toBe('updated note');
    });
  });

  describe('setStatus', () => {
    it('setStatus paused resolves after pending saves drain and persists', async () => {
      const { store } = await setupWalk();
      let release: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      setDbTestHooks({
        beforeQueuedTransaction: async (op) => {
          if (op === 'updateJobId') await gate;
        },
      });

      const pending = store.updateJobId('slow');
      const pause = store.setStatus('paused');
      let pausedResolved = false;
      void pause.then(() => {
        pausedResolved = true;
      });
      await new Promise((r) => setTimeout(r, 20));
      expect(pausedResolved).toBe(false);
      release!();
      await pending;
      await pause;
      expect(pausedResolved).toBe(true);

      const hydrated = await createWalkStore().hydrate();
      if (hydrated.status !== 'ok') throw new Error('expected walk');
      expect(hydrated.walk.status).toBe('paused');
      expect(hydrated.walk.jobId).toBe('slow');
    });
  });

  describe('clearWalk', () => {
    it('transactionally removes walk and all photos', async () => {
      const { store } = await setupWalk();
      await store.appendPhoto(makePhotoInput({ order: 0 }));
      await store.clearWalk();
      expect(await store.hydrate()).toEqual({ status: 'empty' });
      expect(await store.countPhotos()).toBe(0);
    });
  });

  describe('hydrate', () => {
    it('returns empty or ok with sorted photos on a fresh store instance', async () => {
      const empty = createWalkStore();
      expect(await empty.hydrate()).toEqual({ status: 'empty' });

      const { store } = await setupWalk();
      // Caller order values are ignored: orders are assigned by commit order.
      await store.appendPhoto(makePhotoInput({ id: 'b', order: 99 }));
      await store.appendPhoto(makePhotoInput({ id: 'a', order: 99 }));

      const reopen = createWalkStore();
      const result = await reopen.hydrate();
      if (result.status !== 'ok') throw new Error('expected ok');
      expect(result.photos.map((p) => p.order)).toEqual([0, 1]);
      expect(result.photos.map((p) => p.id)).toEqual(['b', 'a']);
    });
  });

  describe('acquireWriterLock', () => {
    it('grants exclusive writer lock to first instance and false to second', async () => {
      const manager = createMemoryLockManager();
      const a = createWalkStore({ lockManager: manager });
      const b = createWalkStore({ lockManager: manager });
      expect(await a.acquireWriterLock()).toBe(true);
      expect(await b.acquireWriterLock()).toBe(false);
      // Released lock is acquirable again (StrictMode remount path).
      await a.releaseWriterLock();
      expect(await b.acquireWriterLock()).toBe(true);
    });

    it('releases an acquisition cancelled before its callback runs', async () => {
      const manager = createMemoryLockManager();
      const first = createWalkStore({ lockManager: manager });
      const acquisition = first.acquireWriterLock();
      await first.releaseWriterLock();
      expect(await acquisition).toBe(false);
      const replacement = createWalkStore({ lockManager: manager });
      expect(await replacement.acquireWriterLock()).toBe(true);
      await replacement.releaseWriterLock();
    });

    it('fails closed as read-only when no Web Locks mechanism exists', async () => {
      const store = createWalkStore({ lockManager: null });
      expect(await store.acquireWriterLock()).toBe(false);
    });
  });

  describe('StorageError codes', () => {
    it('classifies quota and transaction failures without false saved or data loss', async () => {
      const { store } = await setupWalk();
      await store.appendPhoto(makePhotoInput({ id: 'keep', order: 0 }));

      setDbTestHooks({
        beforeAppendPhotoPut: () => {
          throw new DOMException('quota', 'QuotaExceededError');
        },
      });

      const states: string[] = [];
      store.subscribeSaveState((s) => states.push(s));
      await expect(store.appendPhoto(makePhotoInput({ id: 'fail', order: 1 }))).rejects.toMatchObject({
        code: 'quota',
      });
      expect(states).toContain('save-failed');
      expect(states.at(-1)).not.toBe('saved');
      expect(await store.countPhotos()).toBe(1);

      resetDbTestHooks();
      await store.retryPendingSaves();
      expect(await store.countPhotos()).toBe(2);
      await vi.waitFor(() => expect(states.at(-1)).toBe('saved'));
    });
  });

  describe('interrupted batch import', () => {
    it('keeps committed photo A, save-failed on B, retry commits B without duplicates', async () => {
      const { store } = await setupWalk();
      let failB = true;
      setDbTestHooks({
        beforeAppendPhotoPut: ({ photoId }) => {
          if (photoId === 'B' && failB) {
            failB = false;
            throw new StorageError('transaction', 'batch interrupt');
          }
        },
      });

      const states: string[] = [];
      store.subscribeSaveState((s) => states.push(s));

      await store.appendPhoto(makePhotoInput({ id: 'A', order: 0 }));
      await expect(store.appendPhoto(makePhotoInput({ id: 'B', order: 1 }))).rejects.toBeTruthy();
      expect(await store.countPhotos()).toBe(1);
      expect(states).toContain('save-failed');

      await store.retryPendingSaves();
      expect(await store.countPhotos()).toBe(2);
      const hydrated = await createWalkStore().hydrate();
      if (hydrated.status !== 'ok') throw new Error('expected ok');
      expect(hydrated.photos.map((p) => p.id)).toEqual(['A', 'B']);
    });
  });
});

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
describe('precondition misses do not block the queue (integration regression)', () => {
  beforeEach(async () => {
    resetDbTestHooks();
    resetWriterLockForTests();
    await resetDatabase();
  });

  afterEach(() => {
    resetDbTestHooks();
    resetWriterLockForTests();
  });

  it('updateJobId before createWalk rejects without blocking later mutations', async () => {
    const store = createWalkStore();
    const states: SaveState[] = [];
    store.subscribeSaveState((s) => states.push(s));

    // UI types a job id before the first photo: updateJobId has no walk yet.
    await expect(store.updateJobId('J-77A')).rejects.toBeTruthy();
    // The queue must still drain: createWalk + appendPhoto work normally.
    const walk = await store.createWalk('J-77A');
    expect(walk.jobId).toBe('J-77A');
    await store.appendPhoto(makePhotoInput({ id: 'A', order: 0 }));
    expect(await store.countPhotos()).toBe(1);
    expect(states[states.length - 1]).toBe('saved');
    expect(states).not.toContain('save-failed');
  });

  it('updateNote for an unknown photo does not block the queue', async () => {
    const store = createWalkStore();
    await store.createWalk('');
    await expect(store.updateNote('missing-id', 'x')).rejects.toBeTruthy();
    await store.appendPhoto(makePhotoInput({ id: 'A', order: 0 }));
    expect(await store.countPhotos()).toBe(1);
  });
});

describe('failure latching and pause (review fixes)', () => {
  beforeEach(async () => {
    resetDbTestHooks();
    resetWriterLockForTests();
    await resetDatabase();
  });

  it('keeps save-failed latched while new mutations queue behind the block', async () => {
    const store = createWalkStore({ lockManager: createMemoryLockManager() });
    const states: SaveState[] = [];
    store.subscribeSaveState((s) => states.push(s));
    const { store: walkStore } = { store };
    await store.createWalk('');

    setDbTestHooks({
      beforeAppendPhotoPut: ({ photoId }) => {
        if (photoId === 'B') throw new DOMException('quota', 'QuotaExceededError');
      },
    });
    const first = store.appendPhoto(makePhotoInput({ id: 'A' }));
    await first;
    const second = store.appendPhoto(makePhotoInput({ id: 'B' }));
    await expect(second).rejects.toBeTruthy();
    const statesAfterFailure = states.length;

    // C queues behind the blocked job: failure state must NOT flip to 'unsaved'.
    const third = store.appendPhoto(makePhotoInput({ id: 'C' }));
    expect(states.slice(statesAfterFailure)).not.toContain('unsaved');
    expect(states[states.length - 1]).toBe('save-failed');

    // Pause must settle promptly (reject) instead of spinning forever.
    await expect(store.setStatus('paused')).rejects.toBeTruthy();

    // Clear the fault, retry: blocked job and queued C both commit.
    resetDbTestHooks();
    await store.retryPendingSaves();
    await third;
    expect(await store.countPhotos()).toBe(3);
    expect(states[states.length - 1]).toBe('saved');
    void walkStore;
  });
});

describe('v4 photoBlobs separation, coalescing, GC, and migration (issue #3)', () => {
  beforeEach(async () => {
    resetDbTestHooks();
    resetWriterLockForTests();
    await resetDatabase();
  });

  afterEach(() => {
    resetDbTestHooks();
    resetWriterLockForTests();
  });

  it('stores metadata without Blob in photos and raw ArrayBuffer bytes in photoBlobs, recentExports, and exportEdit', async () => {
    const { store, walk } = await setupWalk('LOT-V4');
    const photoBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const photo = await store.appendPhoto(
      makePhotoInput({ id: 'p-v4', blob: new Blob([photoBytes], { type: 'image/jpeg' }), note: 'initial' }),
    );
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 5, 6]);
    await store.saveRecentExport({
      walk,
      photos: [photo],
      filename: 'LOT-V4.pdf',
      pdf: new Blob([pdfBytes], { type: 'application/pdf' }),
    });
    await store.beginExportEdit(walk.id, { scrollY: 40 });

    const rawDb = await openDB(DB_NAME, 4);
    try {
      const rawPhotos = await rawDb.getAll('photos');
      expect(rawPhotos.length).toBeGreaterThanOrEqual(2);
      for (const row of rawPhotos) {
        expect('blob' in row).toBe(false);
        const storedBytes = await rawDb.get('photoBlobs', row.id);
        expect(Object.prototype.toString.call(storedBytes)).toBe('[object ArrayBuffer]');
        expect(Array.from(new Uint8Array(storedBytes as ArrayBuffer))).toEqual(Array.from(photoBytes));
      }

      const rawExport = await rawDb.get('recentExports', walk.id);
      expect(rawExport).toBeDefined();
      expect('pdf' in rawExport).toBe(false);
      expect(Object.prototype.toString.call(rawExport.pdfBytes)).toBe('[object ArrayBuffer]');
      expect(Array.from(new Uint8Array(rawExport.pdfBytes))).toEqual(Array.from(pdfBytes));
      expect('blob' in rawExport.photos[0]).toBe(false);
      expect(Object.prototype.toString.call(rawExport.photos[0].bytes)).toBe('[object ArrayBuffer]');

      const rawEdit = await rawDb.get('exportEdit', 'current');
      expect(rawEdit).toBeDefined();
      expect('pdf' in rawEdit.previous).toBe(false);
      expect(Object.prototype.toString.call(rawEdit.previous.pdfBytes)).toBe('[object ArrayBuffer]');
      expect(Array.from(new Uint8Array(rawEdit.previous.pdfBytes))).toEqual(Array.from(pdfBytes));
    } finally {
      rawDb.close();
    }
  });

  it('does not rewrite photoBlobs during updateNote or removePhoto, and only updates reordered photo metadata', async () => {
    const { store } = await setupWalk('LOT-IMMUTABLE');
    for (let i = 0; i < 4; i += 1) {
      await store.appendPhoto(
        makePhotoInput({
          id: `p${i}`,
          blob: new Blob([new Uint8Array([10 + i, 20 + i])], { type: 'image/jpeg' }),
          note: `n${i}`,
        }),
      );
    }

    const photoPutKeys: string[] = [];
    const blobPutKeys: string[] = [];
    const origPut = IDBObjectStore.prototype.put;
    const putSpy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
      this: IDBObjectStore,
      value: unknown,
      key?: IDBValidKey,
    ) {
      if (this.name === 'photos') {
        photoPutKeys.push((value as { id: string }).id);
      } else if (this.name === 'photoBlobs') {
        blobPutKeys.push(String(key));
      }
      return origPut.call(this, value, key);
    });

    try {
      await store.updateNote('p1', 'edited note');
      expect(photoPutKeys).toEqual(['p1']);
      expect(blobPutKeys).toEqual([]);

      photoPutKeys.length = 0;
      blobPutKeys.length = 0;

      // Removing p1 (order 1) leaves p0 (order 0) unchanged and only updates p2 and p3.
      const remaining = await store.removePhoto('p1');
      expect(remaining.map((p) => p.id)).toEqual(['p0', 'p2', 'p3']);
      expect(remaining.map((p) => p.order)).toEqual([0, 1, 2]);
      expect(photoPutKeys).toEqual(['p2', 'p3']);
      expect(blobPutKeys).toEqual([]);
    } finally {
      putSpy.mockRestore();
    }
  });

  it('coalesces superseded queued updateNote calls for the same photo without crossing structural ops', async () => {
    const { store } = await setupWalk();
    await store.appendPhoto(makePhotoInput({ id: 'a' }));
    await store.appendPhoto(makePhotoInput({ id: 'b' }));

    const gate = deferred<void>();
    let noteTxns = 0;
    setDbTestHooks({
      beforeQueuedTransaction: async (op) => {
        if (op === 'updateNote') {
          noteTxns += 1;
          if (noteTxns === 1) await gate.promise;
        }
      },
    });

    const first = store.updateNote('a', '1');
    await Promise.resolve();
    const second = store.updateNote('a', '12');
    const otherPhoto = store.updateNote('b', 'note-b');
    const third = store.updateNote('a', '123');
    const fourth = store.updateNote('a', '1234');

    gate.resolve();
    await Promise.all([first, second, otherPhoto, third, fourth]);

    // 1st ran immediately ('1'), 2nd/3rd/4th coalesced into one ('1234'), plus one for 'b'.
    expect(noteTxns).toBe(3);

    const hydrated = await createWalkStore().hydrate();
    expect(hydrated.status).toBe('ok');
    if (hydrated.status === 'ok') {
      expect(hydrated.photos.find((p) => p.id === 'a')?.note).toBe('1234');
      expect(hydrated.photos.find((p) => p.id === 'b')?.note).toBe('note-b');
    }
  });

  it('cleans up photoBlobs without orphans across removePhoto, clearWalk, switchWalk, finishExportEdit, and discardExportEdit', async () => {
    const readBlobKeys = async () => {
      const db = await openDB(DB_NAME, 4);
      try {
        return (await db.getAllKeys('photoBlobs')).map(String).sort();
      } finally {
        db.close();
      }
    };

    const { store, walk } = await setupWalk('W1');
    const p1 = await store.appendPhoto(makePhotoInput({ id: 'p1' }));
    const p2 = await store.appendPhoto(makePhotoInput({ id: 'p2' }));
    expect(await readBlobKeys()).toEqual(['p1', 'p2']);

    // removePhoto deletes only the removed photo's blob.
    await store.removePhoto('p1');
    expect(await readBlobKeys()).toEqual(['p2']);

    // Save recent export & edit it: editing creates temporary photoBlobs,
    // finishExportEdit removes temporary photoBlobs and keeps suspended walk's photoBlobs.
    const pdf = new Blob(['pdf'], { type: 'application/pdf' });
    await store.saveRecentExport({ walk, photos: [p2], filename: 'w1.pdf', pdf });
    const editOpened = await store.beginExportEdit(walk.id, { scrollY: 0 });
    expect(editOpened.status).toBe('ok');
    if (editOpened.status !== 'ok') throw new Error('expected edit session');
    expect((await readBlobKeys()).length).toBe(2);
    await store.finishExportEdit({ filename: 'w1-edited.pdf', pdf });
    expect(await readBlobKeys()).toEqual(['p2']);

    // discardExportEdit also removes temporary photoBlobs.
    await store.beginExportEdit(walk.id, { scrollY: 0 });
    expect((await readBlobKeys()).length).toBe(2);
    await store.discardExportEdit();
    expect(await readBlobKeys()).toEqual(['p2']);

    // Park W1, fill all 3 draft slots, then replace W1's draft -> p2 blob is deleted.
    await store.switchWalk({ current: 'park' });
    expect(await readBlobKeys()).toEqual(['p2']);

    await store.createWalk('W2');
    await store.appendPhoto(makePhotoInput({ id: 'p3' }));
    await store.switchWalk({ current: 'park' });

    await store.createWalk('W3');
    await store.appendPhoto(makePhotoInput({ id: 'p4' }));
    await store.switchWalk({ current: 'park' });

    await store.createWalk('W4');
    await store.appendPhoto(makePhotoInput({ id: 'p5' }));
    await store.switchWalk({ current: 'park', replaceDraftId: walk.id });
    expect(await readBlobKeys()).toEqual(['p3', 'p4', 'p5']);

    // Reopen W2 and discard it -> p3 blob is deleted.
    const drafts = await store.listDrafts();
    const w2 = drafts.find((d) => d.jobId === 'W2')!;
    await store.switchWalk({ current: 'none', draftId: w2.id });
    await store.switchWalk({ current: 'discard' });
    expect(await readBlobKeys()).toEqual(['p4', 'p5']);

    // Reopen W3 and clearWalk -> p4 blob is deleted, leaving only W4's p5.
    const w3 = drafts.find((d) => d.jobId === 'W3')!;
    await store.switchWalk({ current: 'none', draftId: w3.id });
    await store.clearWalk();
    expect(await readBlobKeys()).toEqual(['p5']);

    // Recent exports still retain their own snapshot even after active walk deletion.
    const exports = await store.listRecentExports();
    expect(exports).toHaveLength(1);
    expect(exports[0]!.photos).toHaveLength(1);
    expect(exports[0]!.photos[0]!.blob.size).toBeGreaterThan(0);
    void p1;
  });

  it('non-destructively migrates a real v3 database (active walk, draft, recent exports, exportEdit) to v4 without data loss', async () => {
    const activeImgBytes = new Uint8Array([1, 2, 3, 4, 5]);
    const draftImgBytes = new Uint8Array([6, 7, 8, 9]);
    const exportImgBytes = new Uint8Array([10, 11, 12]);
    const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);

    // Seed a real v3 database using structured-cloneable Node Blobs.
    const v3 = await openDB(DB_NAME, 3, {
      upgrade(db) {
        db.createObjectStore('walks', { keyPath: 'id' });
        const photos = db.createObjectStore('photos', { keyPath: 'id' });
        photos.createIndex('byWalkId', 'walkId');
        db.createObjectStore('drafts', { keyPath: 'id' });
        db.createObjectStore('recentExports', { keyPath: 'walk.id' });
        db.createObjectStore('exportEdit');
      },
    });
    const now = Date.now();
    const activeWalk = { id: 'w-active', jobId: 'ACTIVE-3', createdAt: now, updatedAt: now, status: 'active' };
    const draftWalk = { id: 'w-draft', jobId: 'DRAFT-3', createdAt: now - 1000, updatedAt: now - 1000, status: 'active' };
    const exportWalk = { id: 'w-export', jobId: 'EXP-3', createdAt: now - 2000, updatedAt: now - 2000, status: 'active' };

    await v3.put('walks', activeWalk);
    await v3.put('photos', {
      id: 'p-active',
      walkId: activeWalk.id,
      blob: new NodeBlob([activeImgBytes], { type: 'image/jpeg' }),
      mimeType: 'image/jpeg',
      width: 100,
      height: 100,
      note: 'Active note',
      createdAt: now,
      order: 0,
    });
    await v3.put('drafts', draftWalk);
    await v3.put('photos', {
      id: 'p-draft',
      walkId: draftWalk.id,
      blob: new NodeBlob([draftImgBytes], { type: 'image/jpeg' }),
      mimeType: 'image/jpeg',
      width: 100,
      height: 100,
      note: 'Draft note',
      createdAt: now,
      order: 0,
    });
    await v3.put('recentExports', {
      filename: 'EXP-3.pdf',
      pdf: new NodeBlob([pdfBytes], { type: 'application/pdf' }),
      walk: exportWalk,
      photos: [
        {
          id: 'p-exp',
          walkId: exportWalk.id,
          blob: new NodeBlob([exportImgBytes], { type: 'image/jpeg' }),
          mimeType: 'image/jpeg',
          width: 100,
          height: 100,
          note: 'Exported note',
          createdAt: now,
          order: 0,
        },
      ],
      exportedAt: now,
    });
    await v3.put(
      'exportEdit',
      {
        sourceId: exportWalk.id,
        scrollY: 120,
        previous: {
          filename: 'EXP-3.pdf',
          pdf: new NodeBlob([pdfBytes], { type: 'application/pdf' }),
        },
      },
      'current',
    );
    v3.close();

    const store = createWalkStore();
    const hydrated = await store.hydrate();
    expect(hydrated.status).toBe('ok');
    if (hydrated.status !== 'ok') throw new Error('expected hydrated walk');
    expect(hydrated.walk).toEqual(activeWalk);
    expect(hydrated.photos).toHaveLength(1);
    expect(hydrated.photos[0]!.note).toBe('Active note');
    expect(Array.from(new Uint8Array(await hydrated.photos[0]!.blob.arrayBuffer()))).toEqual(
      Array.from(activeImgBytes),
    );

    // Verify all legacy stores were migrated to ArrayBuffer with no Blob fields left.
    const rawDb = await openDB(DB_NAME, 4);
    try {
      const rawPhotos = await rawDb.getAll('photos');
      expect(rawPhotos).toHaveLength(2);
      for (const row of rawPhotos) {
        expect('blob' in row).toBe(false);
        expect(Object.prototype.toString.call(await rawDb.get('photoBlobs', row.id))).toBe('[object ArrayBuffer]');
      }
      const rawExport = await rawDb.get('recentExports', exportWalk.id);
      expect('pdf' in rawExport).toBe(false);
      expect(Object.prototype.toString.call(rawExport.pdfBytes)).toBe('[object ArrayBuffer]');
      expect('blob' in rawExport.photos[0]).toBe(false);
      expect(Object.prototype.toString.call(rawExport.photos[0].bytes)).toBe('[object ArrayBuffer]');

      const rawEdit = await rawDb.get('exportEdit', 'current');
      expect('pdf' in rawEdit.previous).toBe(false);
      expect(Object.prototype.toString.call(rawEdit.previous.pdfBytes)).toBe('[object ArrayBuffer]');
    } finally {
      rawDb.close();
    }

    // Verify edits, exportEdit read, recent exports read, and draft reopening all work.
    await store.updateNote('p-active', 'Updated after v4');
    const edit = await store.getExportEdit();
    expect(edit?.previous.filename).toBe('EXP-3.pdf');
    expect(Array.from(new Uint8Array(await edit!.previous.pdf.arrayBuffer()))).toEqual(
      Array.from(pdfBytes),
    );

    const recent = await store.listRecentExports();
    expect(recent).toHaveLength(1);
    expect(Array.from(new Uint8Array(await recent[0]!.photos[0]!.blob.arrayBuffer()))).toEqual(
      Array.from(exportImgBytes),
    );

    const reopened = await store.switchWalk({ current: 'discard', draftId: draftWalk.id });
    expect(reopened.status).toBe('ok');
    if (reopened.status !== 'ok') throw new Error('expected reopened draft');
    expect(reopened.photos[0]!.note).toBe('Draft note');
    expect(Array.from(new Uint8Array(await reopened.photos[0]!.blob.arrayBuffer()))).toEqual(
      Array.from(draftImgBytes),
    );
  });

  it('reproduces the 6-photo delete/edit/delete/edit sequence without losing image bytes or note integrity', async () => {
    const { store } = await setupWalk('REPRO-6');
    const originalBytes = new Map<string, number[]>();
    for (let i = 0; i < 6; i += 1) {
      const id = `photo-${i}`;
      const bytes = [0xff, 0xd8, i, i + 1, i + 2, 0xff, 0xd9];
      originalBytes.set(id, bytes);
      await store.appendPhoto(
        makePhotoInput({ id, blob: new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' }) }),
      );
    }

    // Delete Photo 1 (photo-0)
    const afterFirstDelete = await store.removePhoto('photo-0');
    expect(afterFirstDelete.map((p) => p.id)).toEqual(['photo-1', 'photo-2', 'photo-3', 'photo-4', 'photo-5']);

    // Edit note on new Photo 1 (photo-1)
    await store.updateNote('photo-1', 'Paint TU');

    // Delete Photo 2 (photo-2)
    const afterSecondDelete = await store.removePhoto('photo-2');
    expect(afterSecondDelete.map((p) => p.id)).toEqual(['photo-1', 'photo-3', 'photo-4', 'photo-5']);
    expect(afterSecondDelete.map((p) => p.order)).toEqual([0, 1, 2, 3]);

    // Edit Photo 1's note again
    await store.updateNote('photo-1', 'Paint TU!');

    // Verify both in-memory returned blobs and fresh reload hydrate exact bytes and notes.
    await resetDbConnectionForTests();
    const reloaded = await createWalkStore().hydrate();
    expect(reloaded.status).toBe('ok');
    if (reloaded.status !== 'ok') throw new Error('expected reloaded walk');
    expect(reloaded.photos.map((p) => p.id)).toEqual(['photo-1', 'photo-3', 'photo-4', 'photo-5']);
    expect(reloaded.photos[0]!.note).toBe('Paint TU!');
    for (const photo of reloaded.photos) {
      const bytes = Array.from(new Uint8Array(await photo.blob.arrayBuffer()));
      expect(bytes).toEqual(originalBytes.get(photo.id));
    }
  });

  it('tolerates an unreadable legacy v3 Blob during migration without bricking hydration or mutations (review F1)', async () => {
    const goodBytes = new Uint8Array([1, 2, 3, 4]);
    const badBytes = new Uint8Array([9, 9, 9]);

    const v3 = await openDB(DB_NAME, 3, {
      upgrade(db) {
        db.createObjectStore('walks', { keyPath: 'id' });
        const photos = db.createObjectStore('photos', { keyPath: 'id' });
        photos.createIndex('byWalkId', 'walkId');
        db.createObjectStore('drafts', { keyPath: 'id' });
        db.createObjectStore('recentExports', { keyPath: 'walk.id' });
        db.createObjectStore('exportEdit');
      },
    });
    const now = Date.now();
    await v3.put('walks', { id: 'w-legacy', jobId: 'J-BAD', createdAt: now, updatedAt: now, status: 'active' });
    await v3.put('photos', {
      id: 'p-bad',
      walkId: 'w-legacy',
      blob: new NodeBlob([badBytes], { type: 'image/jpeg' }),
      mimeType: 'image/jpeg',
      width: 10,
      height: 10,
      note: 'corrupt',
      createdAt: now,
      order: 0,
    });
    await v3.put('photos', {
      id: 'p-good',
      walkId: 'w-legacy',
      blob: new NodeBlob([goodBytes], { type: 'image/jpeg' }),
      mimeType: 'image/jpeg',
      width: 10,
      height: 10,
      note: 'healthy',
      createdAt: now,
      order: 1,
    });
    v3.close();

    // Simulate a WebKit-invalidated Blob whose arrayBuffer() rejects for the 3-byte bad blob.
    const origArrayBuffer = NodeBlob.prototype.arrayBuffer;
    const abSpy = vi.spyOn(NodeBlob.prototype, 'arrayBuffer').mockImplementation(function (this: Blob) {
      if (this.size === badBytes.byteLength) {
        return Promise.reject(new DOMException('The object can not be found here.', 'NotFoundError'));
      }
      return origArrayBuffer.call(this);
    });

    try {
      const store = createWalkStore();
      const hydrated = await store.hydrate();
      expect(hydrated.status).toBe('ok');
      if (hydrated.status !== 'ok') throw new Error('expected walk');
      expect(hydrated.photos.map((p) => p.id)).toEqual(['p-bad', 'p-good']);

      // Healthy photo migrated; bad photo stayed legacy without blocking mutations.
      const rawDb = await openDB(DB_NAME, 4);
      try {
        expect('blob' in (await rawDb.get('photos', 'p-good'))).toBe(false);
        expect(await rawDb.get('photoBlobs', 'p-good')).toBeDefined();
        expect('blob' in (await rawDb.get('photos', 'p-bad'))).toBe(true);
        expect(await rawDb.get('photoBlobs', 'p-bad')).toBeUndefined();
      } finally {
        rawDb.close();
      }

      // User can still edit healthy photo and delete the broken legacy photo.
      await store.updateNote('p-good', 'still works');
      const remaining = await store.removePhoto('p-bad');
      expect(remaining.map((p) => p.id)).toEqual(['p-good']);
      expect(remaining[0]!.note).toBe('still works');
      expect(Array.from(new Uint8Array(await remaining[0]!.blob.arrayBuffer()))).toEqual(Array.from(goodBytes));
    } finally {
      abSpy.mockRestore();
    }
  });

  it('settles parked waiters when discardExportEdit abandons pending jobs (review F2)', async () => {
    const { store, walk } = await setupWalk();
    const photo = await store.appendPhoto(makePhotoInput({ note: 'Exported' }));
    await store.saveRecentExport({ walk, photos: [photo], filename: 'orig.pdf', pdf: new Blob(['p'], { type: 'application/pdf' }) });
    const opened = await store.beginExportEdit(walk.id, { scrollY: 0 });
    if (opened.status !== 'ok') throw new Error('expected edit session');

    setDbTestHooks({
      beforeQueuedTransaction(op) {
        if (op === 'updateNote') throw new StorageError('transaction', 'injected');
      },
    });
    await expect(store.updateNote(opened.photos[0]!.id, 'first')).rejects.toThrow('injected');
    resetDbTestHooks();

    // Queue a second autosave parked behind the blocked job.
    const parked = store.updateNote(opened.photos[0]!.id, 'parked');
    const discarded = store.discardExportEdit();

    await expect(parked).rejects.toMatchObject({ precondition: true });
    await expect(discarded).resolves.toMatchObject({ status: 'ok', walk: { id: walk.id } });
  });
});

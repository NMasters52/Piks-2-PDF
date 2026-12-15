import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { deleteDB, openDB } from 'idb';
import { createFakeWalkStore, resetFakeWalkStoreIds } from './fakeWalkStore';
import { buildTestDeps, jpegFile, renderApp, DecodeError, PdfExportError } from './testUtils';
import { MAX_NOTE_CHARS, MAX_PHOTOS } from '../types/walk';

beforeEach(() => {
  resetFakeWalkStoreIds();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
});

async function waitForReady() {
  await waitFor(() =>
    expect(screen.getByRole('heading', { name: /pik-2-pdf/i })).toBeInTheDocument(),
  );
  await waitFor(() =>
    expect(screen.queryByText(/loading walk/i)).not.toBeInTheDocument(),
  );
}

function libraryInput() {
  return screen.getByLabelText(/add photos/i);
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('new walk and saved drafts', () => {
  it('keeps editing in place, parks the walk, and restores its photo and note', async () => {
    const store = createFakeWalkStore();
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();

    const jobId = () => screen.getByLabelText(/job \/ lot id/i);
    const note = () => screen.getByLabelText(/note \(optional\)/i);
    const button = (name: string) => screen.getByRole('button', { name });

    await user.type(jobId(), 'Lot 42');
    await user.upload(libraryInput(), jpegFile('cabinet.jpg'));
    await screen.findByText('1 of 50 photos');
    await user.type(note(), 'Check hinge alignment');

    await user.click(button('New walk'));
    await user.click(button('Keep editing'));
    expect(note()).toHaveValue('Check hinge alignment');

    await user.click(button('New walk'));
    await user.click(button('Save draft'));
    await screen.findByText('No photos yet');
    expect(jobId()).toHaveValue('');
    expect(await store.listDrafts()).toEqual([
      expect.objectContaining({ jobId: 'Lot 42', photoCount: 1 }),
    ]);

    await user.click(screen.getByRole('button', { name: /^drafts/i }));
    const drafts = await screen.findByRole('dialog', { name: /saved drafts/i });
    await user.click(within(drafts).getByRole('button', { name: /lot 42/i }));
    await screen.findByText('1 of 50 photos');
    expect(jobId()).toHaveValue('Lot 42');
    expect(note()).toHaveValue('Check hinge alignment');

    await user.click(button('New walk'));
    await user.click(button('Discard walk'));
    await screen.findByText('No photos yet');
    expect(await store.listDrafts()).toEqual([]);
  });
});

describe('capacity and selection rejection', () => {
  it('rejects a library selection that exceeds remaining capacity with a message', async () => {
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: {
          id: 'w1',
          jobId: '',
          createdAt: 1,
          updatedAt: 1,
          status: 'active',
        },
        photos: Array.from({ length: 45 }, (_, i) => ({
          id: `p${i}`,
          walkId: 'w1',
          blob: new Blob(),
          mimeType: 'image/jpeg' as const,
          width: 10,
          height: 10,
          note: '',
          createdAt: 1,
          order: i,
        })),
      },
    });
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByText(/45 of 50 photos/i)).toBeInTheDocument();

    const library = libraryInput();
    const batch = Array.from({ length: 10 }, (_, i) => jpegFile(`extra-${i}.jpg`));
    await user.upload(library, batch);

    expect(await screen.findByText(/only 5 spaces remain/i)).toBeInTheDocument();
    expect(store.getPhotos()).toHaveLength(45);
  });

  it('disables additions at 50 photos with an explanation', async () => {
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: {
          id: 'w1',
          jobId: '',
          createdAt: 1,
          updatedAt: 1,
          status: 'active',
        },
        photos: Array.from({ length: MAX_PHOTOS }, (_, i) => ({
          id: `p${i}`,
          walkId: 'w1',
          blob: new Blob(),
          mimeType: 'image/jpeg' as const,
          width: 10,
          height: 10,
          note: '',
          createdAt: 1,
          order: i,
        })),
      },
    });
    renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByText(`${MAX_PHOTOS} of ${MAX_PHOTOS} photos`)).toBeInTheDocument();
    expect(libraryInput()).toBeDisabled();
    expect(screen.getByText(new RegExp(`${MAX_PHOTOS}-photo limit`, 'i'))).toBeInTheDocument();
  });
});

describe('partial import with retry', () => {
  it('keeps successful imports and retries a failed file without duplicating', async () => {
    const store = createFakeWalkStore();
    const failName = 'bad.jpg';
    const failAttempts: Record<string, number> = {};
    const deps = buildTestDeps(store, {
      normalize: async (file) => {
        if (file.name === failName) {
          failAttempts[failName] = (failAttempts[failName] ?? 0) + 1;
          if (failAttempts[failName] === 1) throw new DecodeError('corrupt file');
        }
        return {
          blob: new Blob([file.name], { type: 'image/jpeg' }),
          mimeType: 'image/jpeg',
          width: 10,
          height: 10,
        };
      },
    });
    const { user } = renderApp(deps);
    await waitForReady();

    const library = libraryInput();
    await user.upload(library, [jpegFile('good.jpg'), jpegFile(failName), jpegFile('good2.jpg')]);

    await waitFor(() => expect(screen.getByText(/Photo 1/i)).toBeInTheDocument());
    await waitFor(() => expect(screen.getByText(/Photo 2/i)).toBeInTheDocument());
    expect(screen.getByText(/bad\.jpg/)).toBeInTheDocument();
    expect(store.getPhotos()).toHaveLength(2);

    const retry = screen.getByRole('button', { name: /^retry$/i });
    await user.click(retry);
    await waitFor(() => expect(screen.queryByText(/bad\.jpg/)).not.toBeInTheDocument());
    expect(store.getPhotos()).toHaveLength(3);
  });
});

describe('notes', () => {
  it('shows a note character counter capped at MAX_NOTE_CHARS', async () => {
    const store = createFakeWalkStore();
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();
    const library = libraryInput();
    await user.upload(library, [jpegFile('one.jpg')]);
    const note = await screen.findByLabelText(/note/i);
    const long = 'x'.repeat(MAX_NOTE_CHARS + 40);
    await user.type(note, long);
    expect(await screen.findByText(`${MAX_NOTE_CHARS} / ${MAX_NOTE_CHARS}`)).toBeInTheDocument();
  });
});

describe('save state and recovery', () => {
  it('shows save-failed banner with retry and recovery export', async () => {
    const store = createFakeWalkStore({ initialSaveState: 'save-failed' });
    renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByRole('alert')).toHaveTextContent(/save failed/i);
    expect(screen.getByRole('button', { name: /retry save/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /recovery export/i })).toBeInTheDocument();
    expect(screen.getByText(/unsaved work may be lost/i)).toBeInTheDocument();
    expect(libraryInput()).toBeDisabled();
  });

  it('shows Saved only when save state is saved', async () => {
    const store = createFakeWalkStore({ initialSaveState: 'saved' });
    renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByRole('status')).toHaveTextContent('Saved');
  });

  it('shows Unsaved changes while queue is pending', async () => {
    const store = createFakeWalkStore({ initialSaveState: 'unsaved' });
    renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
  });
});

describe('pause and resume', () => {
  it('pauses the walk and blocks additions until resumed', async () => {
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: { id: 'w1', jobId: '', createdAt: 1, updatedAt: 1, status: 'active' },
        photos: [
          {
            id: 'p0',
            walkId: 'w1',
            blob: new Blob(),
            mimeType: 'image/jpeg',
            width: 1,
            height: 1,
            note: '',
            createdAt: 1,
            order: 0,
          },
        ],
      },
    });
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();
    await user.click(screen.getByRole('button', { name: /pause walk/i }));
    expect(await screen.findByText(/walk paused/i)).toBeInTheDocument();
    expect(libraryInput()).toBeDisabled();

    await user.click(screen.getByRole('button', { name: /resume walk/i }));
    await waitFor(() => expect(libraryInput()).not.toBeDisabled());
  });
});

describe('clear walk confirmation', () => {
  it('cancel preserves photos; confirm clears after success', async () => {
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: { id: 'w1', jobId: 'J-1', createdAt: 1, updatedAt: 1, status: 'active' },
        photos: [
          {
            id: 'p0',
            walkId: 'w1',
            blob: new Blob(),
            mimeType: 'image/jpeg',
            width: 1,
            height: 1,
            note: 'note',
            createdAt: 1,
            order: 0,
          },
        ],
      },
    });
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();
    await user.click(screen.getByRole('button', { name: /^new walk$/i }));
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: /keep editing/i }));
    expect(screen.getByText(/Photo 1/i)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^new walk$/i }));
    await user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^discard walk$/i }));
    await waitFor(() => expect(screen.getByText(/no photos yet/i)).toBeInTheDocument());
    expect(store.getPhotos()).toHaveLength(0);
  });
});

describe('export', () => {
  it('disables export when the walk has zero photos', async () => {
    renderApp(buildTestDeps(createFakeWalkStore()));
    await waitForReady();
    expect(screen.getByRole('button', { name: /export pdf/i })).toBeDisabled();
  });

  it('shows export progress and allows retry after failure', async () => {
    let calls = 0;
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: { id: 'w1', jobId: '', createdAt: 1, updatedAt: 1, status: 'active' },
        photos: [
          {
            id: 'p0',
            walkId: 'w1',
            blob: new Blob([new Uint8Array([1])]),
            mimeType: 'image/jpeg',
            width: 1,
            height: 1,
            note: '',
            createdAt: 1,
            order: 0,
          },
        ],
      },
    });
    const deps = buildTestDeps(store, {
      renderPdf: async (_snap, onProgress) => {
        calls += 1;
        if (calls === 1) throw new PdfExportError('render', 'boom');
        onProgress?.({ photosDone: 1, totalPhotos: 1 });
        return { bytes: new Uint8Array([1]), filename: 'ok.pdf' };
      },
    });
    const { user } = renderApp(deps);
    await waitForReady();
    await user.click(screen.getByRole('button', { name: /export pdf/i }));
    expect(await screen.findByText(/boom/i)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /retry export/i }));
    expect(await screen.findByText(/PDF ready/i)).toBeInTheDocument();
    expect(store.getPhotos()).toHaveLength(1);
  });
});

describe('read-only mode', () => {
  it('shows a banner and disables mutations when writer lock is denied', async () => {
    const store = createFakeWalkStore({ writerLock: false });
    renderApp(buildTestDeps(store));
    await waitForReady();
    expect(screen.getByRole('alert')).toHaveTextContent(/another tab is editing/i);
    expect(libraryInput()).toBeDisabled();
    expect(screen.getByRole('button', { name: /export pdf/i })).toBeDisabled();
  });
});

describe('job id input', () => {
  it('queues updateJobId without blocking typing', async () => {
    const store = createFakeWalkStore({
      initialHydration: {
        status: 'ok',
        walk: { id: 'w1', jobId: '', createdAt: 1, updatedAt: 1, status: 'active' },
        photos: [],
      },
    });
    const updateSpy = vi.spyOn(store, 'updateJobId');
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();
    const field = screen.getByLabelText(/job \/ lot id/i);
    await user.type(field, 'JOB-12');
    await waitFor(() => expect(updateSpy).toHaveBeenCalled(), { timeout: 2000 });
    expect(field).toHaveValue('JOB-12');
  });
});
describe('export lifecycle regressions (review fixes)', () => {
  it('exports with the live job ID input, including when cleared', async () => {
    const store = createFakeWalkStore();
    const snapshots: Array<{ jobId: string }> = [];
    const deps = buildTestDeps(store, {
      renderPdf: async (snapshot) => {
        snapshots.push({ jobId: snapshot.jobId });
        return { bytes: new Uint8Array([1]), filename: 'x.pdf' };
      },
    });
    const { user } = renderApp(deps);
    await waitForReady();

    const jobIdField = screen.getByLabelText(/job \/ lot id/i);
    await user.type(jobIdField, 'OLD-1');
    await user.upload(libraryInput(), [jpegFile('a.jpg')]);
    await waitFor(() => expect(screen.getByText(/Photo 1/i)).toBeInTheDocument());

    await user.clear(jobIdField);
    await user.type(jobIdField, 'NEW-2');
    await user.click(screen.getByRole('button', { name: /^export pdf$/i }));
    await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
    expect(snapshots[snapshots.length - 1]?.jobId).toBe('NEW-2');
  });

  it('blocks export while importing and blocks mutations while exporting', async () => {
    const store = createFakeWalkStore();
    let slowPhase: 'none' | 'decode' | 'render' = 'none';
    let releaseDecode: (() => void) | null = null;
    const decodeGate = new Promise<void>((resolve) => {
      releaseDecode = resolve;
    });
    const deps = buildTestDeps(store, {
      normalize: async (file) => {
        if (slowPhase === 'decode') await decodeGate;
        return {
          blob: new Blob([file.name], { type: 'image/jpeg' }),
          mimeType: 'image/jpeg',
          width: 10,
          height: 10,
        };
      },
      renderPdf: async (_snapshot, onProgress) => {
        if (slowPhase === 'render') {
          await new Promise((r) => setTimeout(r, 400));
        }
        onProgress?.({ photosDone: 1, totalPhotos: 1 });
        return { bytes: new Uint8Array([1]), filename: 'x.pdf' };
      },
    });
    const { user } = renderApp(deps);
    await waitForReady();

    slowPhase = 'decode';
    await user.upload(libraryInput(), [jpegFile('slow.jpg')]);
    await waitFor(() => expect(screen.getByText(/1 importing/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^export pdf$/i })).toBeDisabled();
    releaseDecode!();

    slowPhase = 'none';
    await waitFor(() => expect(screen.getByText(/Photo 1/i)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^export pdf$/i })).toBeEnabled();

    slowPhase = 'render';
    await user.click(screen.getByRole('button', { name: /^export pdf$/i }));
    const removeButtons = await screen.findAllByRole('button', { name: /^remove photo$/i });
    expect(removeButtons[0]).toBeDisabled();
    expect(screen.getByRole('button', { name: /^new walk$/i })).toBeDisabled();

    await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
    expect(removeButtons[0]).toBeEnabled();
  });

  it('stays retryable when building the snapshot fails', async () => {
    const store = createFakeWalkStore();
    let failBlobRead = true;
    class FlakyBlob extends Blob {
      async arrayBuffer(): Promise<ArrayBuffer> {
        if (failBlobRead) {
          failBlobRead = false;
          return Promise.reject(new Error('blob read failed'));
        }
        return super.arrayBuffer();
      }
    }
    const deps = buildTestDeps(store, {
      normalize: async (file) => ({
        blob: new FlakyBlob([file.name], { type: 'image/jpeg' }),
        mimeType: 'image/jpeg',
        width: 10,
        height: 10,
      }),
    });
    const { user } = renderApp(deps);
    await waitForReady();

    await user.upload(libraryInput(), [jpegFile('a.jpg')]);
    await waitFor(() => expect(screen.getByText(/Photo 1/i)).toBeInTheDocument());
    expect(screen.getByRole('status')).toHaveTextContent('Saved');

    await user.click(screen.getByRole('button', { name: /^export pdf$/i }));
    await waitFor(() => expect(screen.getByText(/blob read failed/)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^retry export$/i })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: /^retry export$/i }));
    await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
  });
});

describe('export edit cancellation on save failure (review fix)', () => {
  it('keeps Cancel edit reachable when saving fails and restores the suspended walk', async () => {
    const store = createFakeWalkStore();
    const deps = buildTestDeps(store, {
      renderPdf: async () => ({ bytes: new Uint8Array([1]), filename: 'edited.pdf' }),
    });
    const { user } = renderApp(deps);
    await waitForReady();

    await user.type(screen.getByLabelText(/job \/ lot id/i), 'JOB-1');
    await user.upload(libraryInput(), jpegFile('a.jpg'));
    await waitFor(() => expect(screen.getByText(/Photo 1/i)).toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: /^export pdf$/i }));
    await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
    await user.click(screen.getByRole('button', { name: /dismiss/i }));

    await user.click(screen.getByRole('button', { name: /recent exports/i }));
    const history = await screen.findByRole('dialog', { name: /recent exports/i });
    await user.click(within(history).getByRole('button', { name: /edit walk/i }));
    await screen.findByText(/editing a recent export/i);

    store.injectSaveFailure();
    const note = await screen.findByLabelText(/note \(optional\)/i);
    await user.type(note, 'x');
    await screen.findByText(/save failed/i);

    // The fix: Cancel edit stays reachable despite the failed autosave, and
    // the discard path restores the interrupted walk.
    const cancel = screen.getByRole('button', { name: /^cancel edit$/i });
    expect(cancel).toBeEnabled();
    await user.click(cancel);
    const confirm = await screen.findByRole('dialog', { name: /discard edits/i });
    await user.click(within(confirm).getByRole('button', { name: /discard edits/i }));

    await waitFor(() => expect(screen.getByText(/saved on this device/i)).toBeInTheDocument());
    expect(screen.getByLabelText(/job \/ lot id/i)).toHaveValue('JOB-1');
    expect(screen.getByText(/Photo 1/i)).toBeInTheDocument();
    expect(screen.queryByText(/editing a recent export/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});

it('explains a blocked database upgrade and finishes loading when the old connection closes', async () => {
  const db = await import('../lib/db');
  await db.resetDbConnectionForTests();
  await deleteDB('pik-2-pdf');
  const previous = await openDB('pik-2-pdf', 1, {
    upgrade(database) {
      database.createObjectStore('walks', { keyPath: 'id' });
      database.createObjectStore('photos', { keyPath: 'id' }).createIndex('byWalkId', 'walkId');
    },
  });

  const store = db.createWalkStore({ lockManager: db.createMemoryLockManager() });
  renderApp(buildTestDeps(store));
  try {
    const message = 'Close or reload any other Pik-2-PDF tabs to finish loading.';
    expect(await screen.findByText(message)).toHaveAttribute('role', 'status');
    previous.close();
    await waitForReady();
    expect(screen.queryByText(message)).not.toBeInTheDocument();
  } finally {
    previous.close();
    cleanup();
    await db.resetDbConnectionForTests();
  }
});

it('removes a recovered append from failed imports after retrying save', async () => {
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovered');
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
  const db = await import('../lib/db');
  await db.resetDbConnectionForTests();
  await new Promise<void>((resolve, reject) => {
    const req = indexedDB.deleteDatabase('pik-2-pdf');
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });
  const store = db.createWalkStore({ lockManager: db.createMemoryLockManager() });
  const { user } = renderApp(buildTestDeps(store));
  try {
    await waitForReady();
    db.setDbTestHooks({ beforeAppendPhotoPut: () => { throw new DOMException('quota', 'QuotaExceededError'); } });
    await user.upload(libraryInput(), jpegFile('recover.jpg'));
    await screen.findByText(/recover\.jpg/);
    db.resetDbTestHooks();
    await user.click(screen.getByRole('button', { name: /retry save/i }));
    await screen.findByText('1 of 50 photos');
    expect(screen.queryByRole('button', { name: /^retry$/i })).not.toBeInTheDocument();
    expect(await store.countPhotos()).toBe(1);
  } finally {
    cleanup();
    db.resetDbTestHooks();
    await db.resetDbConnectionForTests();
  }
});

describe('debounced note persistence and WebKit corruption regression (issue #3)', () => {
  it('debounces rapid typing, shows Unsaved changes immediately, and flushes on blur or visibilitychange', async () => {
    const store = createFakeWalkStore();
    const updateSpy = vi.spyOn(store, 'updateNote');
    const { user } = renderApp(buildTestDeps(store));
    await waitForReady();

    await user.upload(libraryInput(), [jpegFile('a.jpg'), jpegFile('b.jpg')]);
    const notes = await screen.findAllByLabelText(/note \(optional\)/i);
    expect(notes).toHaveLength(2);

    // Rapid typing on photo 1 updates UI immediately and marks unsaved without writing per keystroke.
    fireEvent.change(notes[0]!, { target: { value: 'P' } });
    fireEvent.change(notes[0]!, { target: { value: 'Pa' } });
    fireEvent.change(notes[0]!, { target: { value: 'Paint' } });
    expect(notes[0]).toHaveValue('Paint');
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    expect(updateSpy).not.toHaveBeenCalled();

    // Blur flushes photo 1 immediately with only the latest text.
    fireEvent.blur(notes[0]!);
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(1));
    expect(updateSpy).toHaveBeenCalledWith(expect.any(String), 'Paint');
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent(/saved/i));

    // Typing on photo 2 then hiding the document flushes immediately.
    fireEvent.change(notes[1]!, { target: { value: 'Trim' } });
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    expect(updateSpy).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(updateSpy).toHaveBeenCalledTimes(2));
    expect(updateSpy).toHaveBeenLastCalledWith(expect.any(String), 'Trim');
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  it('flushes pending debounced notes when exporting immediately and cancels pending notes for deleted photos', async () => {
    const createUrlSpy = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:thumb-${Math.random()}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

    const store = createFakeWalkStore();
    const updateSpy = vi.spyOn(store, 'updateNote');
    const snapshots: Array<{ notes: string[] }> = [];
    const deps = buildTestDeps(store, {
      renderPdf: async (snapshot) => {
        snapshots.push({ notes: snapshot.photos.map((p) => p.note) });
        return { bytes: new Uint8Array([1, 2, 3]), filename: 'walk.pdf' };
      },
    });
    const { user } = renderApp(deps);
    await waitForReady();

    await user.upload(libraryInput(), [jpegFile('1.jpg'), jpegFile('2.jpg')]);
    const notes = await screen.findAllByLabelText(/note \(optional\)/i);
    const urlsBeforeDelete = createUrlSpy.mock.calls.length;

    // Type a pending note on photo 1, then delete photo 1 before debounce fires.
    fireEvent.change(notes[0]!, { target: { value: 'Doomed note' } });
    const removeButtons = screen.getAllByRole('button', { name: /^remove photo$/i });
    fireEvent.click(removeButtons[0]!);
    await waitFor(() => expect(screen.getAllByLabelText(/note \(optional\)/i)).toHaveLength(1));

    // Photo 2's thumbnail Blob reference was preserved (no extra createObjectURL call).
    expect(createUrlSpy.mock.calls.length).toBe(urlsBeforeDelete);
    expect(updateSpy).not.toHaveBeenCalled();

    // Wait past the 400ms debounce window to confirm the deleted photo's timer never fires.
    await new Promise((r) => setTimeout(r, 450));
    expect(updateSpy).not.toHaveBeenCalled();
    expect(store.getPhotos()).toHaveLength(1);

    // Type on the remaining photo and export immediately before debounce fires.
    const remainingNote = screen.getByLabelText(/note \(optional\)/i);
    fireEvent.change(remainingNote, { target: { value: 'Immediate export note' } });
    fireEvent.click(screen.getByRole('button', { name: /^export pdf$/i }));

    await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
    expect(snapshots.at(-1)?.notes).toEqual(['Immediate export note']);
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(store.getPhotos()[0]?.note).toBe('Immediate export note');
  });

  it('handles the 6-photo delete/edit/delete/edit/export reproduction sequence with real IndexedDB WalkStore', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:repro-${Math.random()}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const db = await import('../lib/db');
    await db.resetDbConnectionForTests();
    await deleteDB('pik-2-pdf');

    const store = db.createWalkStore({ lockManager: db.createMemoryLockManager() });
    const exportedSnapshots: Array<{ notes: string[]; sizes: number[] }> = [];
    const deps = buildTestDeps(store, {
      normalize: async (file) => ({
        blob: new Blob([new TextEncoder().encode(`jpeg:${file.name}`)], { type: 'image/jpeg' }),
        mimeType: 'image/jpeg',
        width: 100,
        height: 100,
      }),
      renderPdf: async (snapshot) => {
        exportedSnapshots.push({
          notes: snapshot.photos.map((p) => p.note),
          sizes: snapshot.photos.map((p) => p.jpegBytes.byteLength),
        });
        return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), filename: 'repro.pdf' };
      },
    });
    const { user } = renderApp(deps);
    try {
      await waitForReady();
      const files = Array.from({ length: 6 }, (_, i) => jpegFile(`shot-${i + 1}.jpg`));
      await user.upload(libraryInput(), files);
      await screen.findByText('6 of 50 photos');

      // Delete Photo 1
      await user.click(screen.getAllByRole('button', { name: /^remove photo$/i })[0]!);
      await screen.findByText('5 of 50 photos');

      // Enter note on new Photo 1
      const firstNote = screen.getAllByLabelText(/note \(optional\)/i)[0]!;
      await user.type(firstNote, 'Paint TU');

      // Delete Photo 2
      await user.click(screen.getAllByRole('button', { name: /^remove photo$/i })[1]!);
      await screen.findByText('4 of 50 photos');

      // Edit Photo 1's note again and immediately export
      await user.type(screen.getAllByLabelText(/note \(optional\)/i)[0]!, '!');
      await user.click(screen.getByRole('button', { name: /^export pdf$/i }));

      await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
      expect(screen.queryByText(/save failed/i)).not.toBeInTheDocument();
      expect(exportedSnapshots).toHaveLength(1);
      expect(exportedSnapshots[0]!.notes).toEqual(['Paint TU!', '', '', '']);
      expect(exportedSnapshots[0]!.sizes.every((s) => s > 0)).toBe(true);

      // Verify reload preserves the exact 4 photos and updated note.
      await screen.findByText(/saved on this device/i);
      const hydrated = await db.createWalkStore().hydrate();
      expect(hydrated.status).toBe('ok');
      if (hydrated.status === 'ok') {
        expect(hydrated.photos).toHaveLength(4);
        expect(hydrated.photos[0]!.note).toBe('Paint TU!');
      }
    } finally {
      cleanup();
      await db.resetDbConnectionForTests();
    }
  });

  it('does not hang Export PDF or Pause walk when save-failed is latched with a debouncing note (review F2)', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:f2-${Math.random()}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const db = await import('../lib/db');
    await db.resetDbConnectionForTests();
    await deleteDB('pik-2-pdf');

    const store = db.createWalkStore({ lockManager: db.createMemoryLockManager() });
    const snapshots: Array<{ notes: string[] }> = [];
    const deps = buildTestDeps(store, {
      normalize: async (file) => ({
        blob: new Blob([new TextEncoder().encode(file.name)], { type: 'image/jpeg' }),
        mimeType: 'image/jpeg',
        width: 10,
        height: 10,
      }),
      renderPdf: async (snapshot) => {
        snapshots.push({ notes: snapshot.photos.map((p) => p.note) });
        return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), filename: 'f2.pdf' };
      },
    });
    const { user } = renderApp(deps);
    try {
      await waitForReady();
      await user.upload(libraryInput(), [jpegFile('a.jpg')]);
      await screen.findByText('1 of 50 photos');

      // Latch the store queue into save-failed via a failing jobId write.
      db.setDbTestHooks({
        beforeQueuedTransaction(op) {
          if (op === 'updateJobId') throw new db.StorageError('transaction', 'latched');
        },
      });
      await user.type(screen.getByLabelText(/job \/ lot id/i), 'X');
      await screen.findByText(/save failed/i);
      db.resetDbTestHooks();

      // Type a note (stays in debounce) and immediately click Pause walk: must settle promptly without hanging.
      const note = screen.getByLabelText(/note \(optional\)/i);
      fireEvent.change(note, { target: { value: 'Unsaved while blocked' } });
      fireEvent.click(screen.getByRole('button', { name: /pause walk/i }));
      await waitFor(() => expect(screen.getByRole('button', { name: /pause walk/i })).toBeEnabled());

      // Type again and immediately click Export PDF: must complete with the latest note without hanging.
      fireEvent.change(note, { target: { value: 'Exported while blocked' } });
      fireEvent.click(screen.getByRole('button', { name: /^export pdf$/i }));
      await waitFor(() => expect(screen.getByText(/PDF ready/i)).toBeInTheDocument());
      expect(snapshots.at(-1)?.notes).toEqual(['Exported while blocked']);
    } finally {
      cleanup();
      db.resetDbTestHooks();
      await db.resetDbConnectionForTests();
    }
  });

  it('unblocks Export PDF, Pause walk, Save draft, and Edit walk when an earlier in-flight autosave fails mid-flush', async () => {
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:midflight-${Math.random()}`);
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const db = await import('../lib/db');

    const runScenario = async (
      action: 'export' | 'pause' | 'park' | 'edit',
    ) => {
      await db.resetDbConnectionForTests();
      await deleteDB('pik-2-pdf');
      const store = db.createWalkStore({ lockManager: db.createMemoryLockManager() });
      const snapshots: Array<{ notes: string[] }> = [];
      const deps = buildTestDeps(store, {
        normalize: async (file) => ({
          blob: new Blob([new TextEncoder().encode(file.name)], { type: 'image/jpeg' }),
          mimeType: 'image/jpeg',
          width: 10,
          height: 10,
        }),
        renderPdf: async (snapshot) => {
          snapshots.push({ notes: snapshot.photos.map((p) => p.note) });
          return { bytes: new Uint8Array([0x25, 0x50, 0x44, 0x46]), filename: 'midflight.pdf' };
        },
      });
      const { user } = renderApp(deps);
      try {
        await waitForReady();
        await user.upload(libraryInput(), [jpegFile('a.jpg')]);
        await screen.findByText('1 of 50 photos');

        if (action === 'edit') {
          await user.click(screen.getByRole('button', { name: /^export pdf$/i }));
          await screen.findByText(/PDF ready/i);
          await user.click(screen.getByRole('button', { name: /dismiss/i }));
        }

        // Hold an earlier autosave (updateJobId) in flight so the queue is 'unsaved'
        // when the action starts, then fail it mid-flush so blockQueue parks the note.
        const { promise: jobStartedPromise, resolve: jobStarted } = deferred();
        const { promise: jobGate, reject: rejectJobGate } = deferred();
        const failJob = () => rejectJobGate(new db.StorageError('transaction', 'mid-flight failure'));
        db.setDbTestHooks({
          beforeQueuedTransaction: async (op) => {
            if (op === 'updateJobId') {
              jobStarted();
              await jobGate;
            }
          },
        });

        fireEvent.change(screen.getByLabelText(/job \/ lot id/i), { target: { value: 'J-RACE' } });
        await jobStartedPromise;

        // Queue a debounced note edit (still in pendingNotesRef while queue is 'unsaved').
        const note = screen.getByLabelText(/note \(optional\)/i);
        fireEvent.change(note, { target: { value: 'Mid-flight note' } });

        if (action === 'export') {
          fireEvent.click(screen.getByRole('button', { name: /^export pdf$/i }));
          failJob();
          await screen.findByText(/PDF ready/i);
          expect(snapshots.at(-1)?.notes).toEqual(['Mid-flight note']);
        } else if (action === 'pause') {
          fireEvent.click(screen.getByRole('button', { name: /pause walk/i }));
          failJob();
          await screen.findByText(/save failed/i);
          await waitFor(() =>
            expect(screen.getByRole('button', { name: /pause walk/i })).toBeEnabled(),
          );
        } else if (action === 'park') {
          fireEvent.click(screen.getByRole('button', { name: /^new walk$/i }));
          const dialog = await screen.findByRole('dialog');
          fireEvent.click(within(dialog).getByRole('button', { name: /save draft/i }));
          failJob();
          await within(dialog).findByText(/could not switch walks/i);
          expect(within(dialog).getByRole('button', { name: /keep editing/i })).toBeEnabled();
        } else {
          fireEvent.click(screen.getByRole('button', { name: /recent exports/i }));
          const dialog = await screen.findByRole('dialog', { name: /recent exports/i });
          const editBtn = await within(dialog).findByRole('button', { name: /edit walk/i });
          fireEvent.click(editBtn);
          failJob();
          await within(dialog).findByText(/could not open the export for editing/i);
          expect(within(dialog).getByRole('button', { name: /^close$/i })).toBeEnabled();
        }
      } finally {
        cleanup();
        db.resetDbTestHooks();
        await db.resetDbConnectionForTests();
      }
    };

    await runScenario('export');
    await runScenario('pause');
    await runScenario('park');
    await runScenario('edit');
  });
});

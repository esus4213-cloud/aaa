export interface IndexedDbRecoverySnapshot {
  jobId: string;
  bookId: string;
  title: string;
  author: string;
  language: string;
  status: string;
  providerId: string;
  voiceId: string;
  voiceName: string;
  totalSegments: number;
  completedSegments: number;
  pendingSegments: number;
  failedSegments: number;
  lastSavedAt: string | null;
  lastSavedSegmentIndex: number | null;
  lastCheckpointChapter: string | null;
  nextPendingSegmentIndex: number | null;
  checkpointSource: 'primary' | 'backup' | 'db_only';
  checkpointBackupAvailable: boolean;
  integrityState: 'ok' | 'needs_check' | 'degraded';
  storageLocation: 'external' | 'internal';
  mirroredAt: string;
  fromLocalMirror?: boolean;
}

const DB_NAME = 'voz_de_epona_recovery';
const DB_VERSION = 1;
const STORE_NAME = 'checkpoints';

function canUseIndexedDb(): boolean {
  return typeof window !== 'undefined' && typeof window.indexedDB !== 'undefined';
}

function openRecoveryDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = window.indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const database = req.result;
      if (!database.objectStoreNames.contains(STORE_NAME)) {
        database.createObjectStore(STORE_NAME, { keyPath: 'jobId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB unavailable'));
  });
}

/**
 * Mirrors verified server checkpoint summaries into browser IndexedDB as a
 * complementary safeguard (never replaces server durable storage or SQLite).
 */
export async function syncCheckpointsToIndexedDb(
  snapshots: Array<Omit<IndexedDbRecoverySnapshot, 'mirroredAt' | 'fromLocalMirror'>>
): Promise<boolean> {
  if (!canUseIndexedDb()) return false;
  let database: IDBDatabase | null = null;
  try {
    database = await openRecoveryDb();
    const mirroredAt = new Date().toISOString();
    await new Promise<void>((resolve, reject) => {
      const tx = database!.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const serverIds = new Set(snapshots.map((s) => s.jobId));

      for (const item of snapshots) {
        store.put({
          ...item,
          mirroredAt,
        } satisfies IndexedDbRecoverySnapshot);
      }

      // Remove completed/deleted entries only when server returned an authoritative list
      const keysReq = store.getAllKeys();
      keysReq.onsuccess = () => {
        for (const k of keysReq.result) {
          if (typeof k === 'string' && !serverIds.has(k)) {
            store.delete(k);
          }
        }
      };

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
    });
    return true;
  } catch {
    return false;
  } finally {
    database?.close();
  }
}

export async function loadCheckpointsFromIndexedDb(): Promise<IndexedDbRecoverySnapshot[]> {
  if (!canUseIndexedDb()) return [];
  let database: IDBDatabase | null = null;
  try {
    database = await openRecoveryDb();
    return await new Promise<IndexedDbRecoverySnapshot[]>((resolve, reject) => {
      const tx = database!.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const list = (req.result || []) as IndexedDbRecoverySnapshot[];
        list.sort((a, b) => (b.lastSavedAt || b.mirroredAt).localeCompare(a.lastSavedAt || a.mirroredAt));
        resolve(list);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB read failed'));
    });
  } catch {
    return [];
  } finally {
    database?.close();
  }
}

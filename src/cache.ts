// Map tiles are cached in IndexedDB so a second sortie over the same airspace
// starts without waiting on the network. Every operation is best-effort: the
// game falls back to live requests when storage is unavailable. Entries are
// LRU-trimmed against the soft tile-budget cache ceiling.

import { tileBudgetLimits } from './tile-budget';

const DB_NAME = 'red-baron-skies';
const STORE = 'tiles';
const META = 'tile-meta';
const VERSION = 2;

interface TileMeta {
  key: string;
  bytes: number;
  at: number;
}

let dbPromise: Promise<IDBDatabase | null> | null = null;
let trimRunning = false;
let trimQueued = false;

function openDb(): Promise<IDBDatabase | null> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    if (typeof indexedDB === 'undefined') return resolve(null);
    const request = indexedDB.open(DB_NAME, VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: 'key' });
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => resolve(null);
  });
  return dbPromise;
}

function valueBytes(value: ArrayBuffer | Blob): number {
  return value instanceof Blob ? value.size : value.byteLength;
}

function touchMeta(db: IDBDatabase, key: string, bytes: number): void {
  try {
    const tx = db.transaction(META, 'readwrite');
    tx.objectStore(META).put({ key, bytes, at: Date.now() } satisfies TileMeta);
  } catch {
    /* ignore */
  }
}

export async function cacheGet(key: string): Promise<ArrayBuffer | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => {
        const value = req.result;
        if (value instanceof ArrayBuffer) {
          touchMeta(db, key, value.byteLength);
          resolve(value);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function cacheGetBlob(key: string): Promise<Blob | null> {
  const db = await openDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => {
        const value = req.result;
        if (value instanceof Blob) {
          touchMeta(db, key, value.size);
          resolve(value);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function cachePut(key: string, value: ArrayBuffer | Blob): Promise<void> {
  const db = await openDb();
  if (!db) return;
  const bytes = valueBytes(value);
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction([STORE, META], 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.objectStore(META).put({ key, bytes, at: Date.now() } satisfies TileMeta);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
  void trimCacheToBudget();
}

/** Drop oldest tiles until IndexedDB usage is under the soft ceiling. */
export async function trimCacheToBudget(): Promise<void> {
  // Serialize trims and queue one more pass for writes made while trimming.
  if (trimRunning) {
    trimQueued = true;
    return;
  }
  trimRunning = true;
  try {
    do {
      trimQueued = false;
      const db = await openDb();
      if (!db || !db.objectStoreNames.contains(META)) return;
      const cap = tileBudgetLimits().cacheBytes;
      const entries = await readAllMeta(db);
      let total = entries.reduce((sum, e) => sum + e.bytes, 0);
      if (total <= cap) continue;
      entries.sort((a, b) => a.at - b.at);
      for (const entry of entries) {
        if (total <= cap) break;
        await deleteEntry(db, entry.key);
        total -= entry.bytes;
      }
    } while (trimQueued);
  } finally {
    trimRunning = false;
  }
}

function readAllMeta(db: IDBDatabase): Promise<TileMeta[]> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(META, 'readonly');
      const req = tx.objectStore(META).getAll();
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? req.result : [];
        resolve(rows.filter((r): r is TileMeta => !!r && typeof r.key === 'string'));
      };
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
}

function deleteEntry(db: IDBDatabase, key: string): Promise<void> {
  return new Promise((resolve) => {
    try {
      const tx = db.transaction([STORE, META], 'readwrite');
      tx.objectStore(STORE).delete(key);
      tx.objectStore(META).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

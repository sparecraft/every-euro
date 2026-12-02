// The phone's own store (IndexedDB), for two things only: the transactions added while offline
// (queue.ts, store "queue", one record per add, keyed by its client id) and the snapshot of the
// screens the app opens with when it starts without a connection (persist.ts, store "cache").
// IndexedDB can be missing or refuse (a private window, storage turned off): every call then
// rejects with StorageUnavailable, and the app keeps nothing and behaves as it did before.
const NAME = 'every-euro'
const VERSION = 1

export type StoreName = 'queue' | 'cache'

export class StorageUnavailable extends Error {
  constructor() {
    super('This phone does not let the app keep anything.')
    this.name = 'StorageUnavailable'
  }
}

let opening: Promise<IDBDatabase | null> | null = null

function open(): Promise<IDBDatabase | null> {
  if (opening) return opening
  opening = new Promise<IDBDatabase | null>((resolve) => {
    let req: IDBOpenDBRequest
    try {
      if (typeof indexedDB === 'undefined') return resolve(null)
      req = indexedDB.open(NAME, VERSION)
    } catch {
      return resolve(null)
    }
    req.onupgradeneeded = () => {
      const db = req.result
      if (!db.objectStoreNames.contains('queue')) db.createObjectStore('queue', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('cache')) db.createObjectStore('cache')
    }
    req.onsuccess = () => {
      const db = req.result
      // a newer build upgrading the database in another tab: let it, and open again next time
      db.onversionchange = () => { db.close(); opening = null }
      resolve(db)
    }
    req.onerror = () => resolve(null)
    req.onblocked = () => resolve(null)
  })
  // a refusal is not final (storage may come back): the next call tries again
  void opening.then((db) => { if (!db) opening = null })
  return opening
}

function run<T>(store: StoreName, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T> {
  return open().then((db) => {
    if (!db) throw new StorageUnavailable()
    return new Promise<T>((resolve, reject) => {
      let req: IDBRequest<T> | void
      try {
        const tx = db.transaction(store, mode)
        req = fn(tx.objectStore(store))
        // resolved on commit, so a write the caller awaits is on disk
        tx.oncomplete = () => resolve((req ? req.result : undefined) as T)
        tx.onerror = () => reject(tx.error ?? new StorageUnavailable())
        tx.onabort = () => reject(tx.error ?? new StorageUnavailable())
      } catch (e) {
        reject(e)
      }
    })
  })
}

export const idbAll = <T>(store: StoreName) => run<T[]>(store, 'readonly', (s) => s.getAll() as IDBRequest<T[]>)
export const idbGet = <T>(store: StoreName, key: string) => run<T | undefined>(store, 'readonly', (s) => s.get(key) as IDBRequest<T | undefined>)
/** A record of "queue" carries its key (id); one of "cache" is stored under `key`. */
export const idbPut = (store: StoreName, value: unknown, key?: string) =>
  run<IDBValidKey>(store, 'readwrite', (s) => (key === undefined ? s.put(value) : s.put(value, key))).then(() => undefined)
export const idbDelete = (store: StoreName, key: string) => run<undefined>(store, 'readwrite', (s) => s.delete(key)).then(() => undefined)

/** Tests only: forget the open connection (a fresh fake IndexedDB per test). */
export async function resetIdbForTests(): Promise<void> {
  const db = await opening
  db?.close()
  opening = null
}

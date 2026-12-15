import type { PelicanBatch } from './types'

type StoredBatch = {
  scope: string
  id: string
  batch: PelicanBatch
}

let database: Promise<IDBDatabase> | undefined

function openDatabase(): Promise<IDBDatabase> {
  database ??= new Promise((resolve, reject) => {
    const request = indexedDB.open('vm2api-pelican', 1)
    request.onupgradeneeded = () => {
      const store = request.result.createObjectStore('batches', {
        keyPath: ['scope', 'id'],
      })
      store.createIndex('scope', 'scope')
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
  return database
}

async function transact<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>
): Promise<T> {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction('batches', mode)
    const request = operation(transaction.objectStore('batches'))
    transaction.oncomplete = () => resolve(request.result)
    transaction.onabort = () => reject(transaction.error)
  })
}

export async function loadPelicanBatches(
  scope: string
): Promise<PelicanBatch[]> {
  const rows = await transact<StoredBatch[]>('readonly', (store) =>
    store.index('scope').getAll(scope)
  )
  return rows.map((row) => row.batch).sort((a, b) => b.createdAt - a.createdAt)
}

export async function savePelicanBatch(
  scope: string,
  batch: PelicanBatch
): Promise<void> {
  await transact('readwrite', (store) =>
    store.put({ scope, id: batch.id, batch } satisfies StoredBatch)
  )
}

export async function clearPelicanBatches(scope: string): Promise<void> {
  // [scope, id] sorts after [scope] and before the next possible scope string.
  const range = IDBKeyRange.bound([scope], [scope + '\0'], false, true)
  await transact('readwrite', (store) => store.delete(range))
}

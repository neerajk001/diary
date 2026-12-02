import type { EncryptedRecord, KdfConfig } from './crypto'

const DB_NAME = 'private-notes'
const DB_VERSION = 1
const CONFIG_KEY = 'kdf'

export type Backup = {
  version: 1 | 2
  config: KdfConfig
  entries: EncryptedRecord[]
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)
    request.onupgradeneeded = () => {
      const database = request.result
      database.createObjectStore('entries', { keyPath: 'id' })
      database.createObjectStore('meta', { keyPath: 'key' })
    }
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Could not open journal storage.'))
  })
}

function requestResult<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('Journal storage request failed.'))
  })
}

export async function getConfig(): Promise<KdfConfig | undefined> {
  const database = await openDatabase()
  try {
    const result = await requestResult<{ key: string; value: KdfConfig } | undefined>(
      database.transaction('meta').objectStore('meta').get(CONFIG_KEY),
    )
    return result?.value
  } finally {
    database.close()
  }
}

export async function getRecords(): Promise<EncryptedRecord[]> {
  const database = await openDatabase()
  try {
    return await requestResult(database.transaction('entries').objectStore('entries').getAll())
  } finally {
    database.close()
  }
}

export async function saveRecord(record: EncryptedRecord): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction('entries', 'readwrite')
    transaction.objectStore('entries').put(record)
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save entry.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Could not save entry.'))
    })
  } finally {
    database.close()
  }
}

export async function saveConfig(config: KdfConfig): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction('meta', 'readwrite')
    transaction.objectStore('meta').put({ key: CONFIG_KEY, value: config })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not save journal settings.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Could not save journal settings.'))
    })
  } finally {
    database.close()
  }
}

export async function replaceBackup(backup: Backup): Promise<void> {
  const database = await openDatabase()
  try {
    const transaction = database.transaction(['entries', 'meta'], 'readwrite')
    const entries = transaction.objectStore('entries')
    entries.clear()
    backup.entries.forEach((record) => entries.put(record))
    transaction.objectStore('meta').put({ key: CONFIG_KEY, value: backup.config })
    await new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve()
      transaction.onerror = () => reject(transaction.error ?? new Error('Could not restore backup.'))
      transaction.onabort = () => reject(transaction.error ?? new Error('Could not restore backup.'))
    })
  } finally {
    database.close()
  }
}

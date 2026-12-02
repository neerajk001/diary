export const PBKDF2_ITERATIONS = 310_000
const CHECK_TEXT = 'private-notes-key-check-v1'

export type KdfConfig = {
  salt: string
  iterations: number
  check: { iv: string; ciphertext: string }
}

export type EncryptedRecord = {
  id: string
  iv: string
  ciphertext: string
}

export type Moment = {
  id: string
  time: string | null
  text: string
}

export type Entry = {
  id: string
  date: string
  moments: Moment[]
}

function toBase64(bytes: Uint8Array): string {
  let binary = ''
  bytes.forEach((byte) => { binary += String.fromCharCode(byte) })
  return btoa(binary)
}

function fromBase64(value: string): Uint8Array {
  const binary = atob(value)
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length))
}

export async function deriveKey(passphrase: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey(
    'raw',
    toArrayBuffer(new TextEncoder().encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  )
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: toArrayBuffer(salt), iterations },
    material,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
}

async function encryptBytes(key: CryptoKey, plaintext: Uint8Array, additionalData?: Uint8Array) {
  const iv = randomBytes(12)
  const algorithm: AesGcmParams = {
    name: 'AES-GCM',
    iv: toArrayBuffer(iv),
  }
  if (additionalData) algorithm.additionalData = toArrayBuffer(additionalData)
  const ciphertext = await crypto.subtle.encrypt(
    algorithm,
    key,
    toArrayBuffer(plaintext),
  )
  return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) }
}

async function decryptBytes(
  key: CryptoKey,
  encrypted: { iv: string; ciphertext: string },
  additionalData?: Uint8Array,
): Promise<Uint8Array> {
  const algorithm: AesGcmParams = {
    name: 'AES-GCM',
    iv: toArrayBuffer(fromBase64(encrypted.iv)),
  }
  if (additionalData) algorithm.additionalData = toArrayBuffer(additionalData)
  const plaintext = await crypto.subtle.decrypt(
    algorithm,
    key,
    toArrayBuffer(fromBase64(encrypted.ciphertext)),
  )
  return new Uint8Array(plaintext)
}

export async function createKdfConfig(passphrase: string): Promise<{ config: KdfConfig; key: CryptoKey }> {
  const salt = randomBytes(16)
  const key = await deriveKey(passphrase, salt, PBKDF2_ITERATIONS)
  const check = await encryptBytes(key, new TextEncoder().encode(CHECK_TEXT))
  return {
    key,
    config: { salt: toBase64(salt), iterations: PBKDF2_ITERATIONS, check },
  }
}

export async function unlockKey(passphrase: string, config: KdfConfig): Promise<CryptoKey> {
  if (
    typeof config.salt !== 'string' ||
    !Number.isInteger(config.iterations) ||
    config.iterations < 100_000 ||
    config.iterations > 1_000_000 ||
    typeof config.check?.iv !== 'string' ||
    typeof config.check?.ciphertext !== 'string'
  ) {
    throw new Error('Invalid journal encryption settings.')
  }
  const salt = fromBase64(config.salt)
  if (salt.byteLength !== 16) throw new Error('Invalid journal encryption settings.')
  const key = await deriveKey(passphrase, salt, config.iterations)
  let check: string
  try {
    check = new TextDecoder().decode(await decryptBytes(key, config.check))
  } catch {
    throw new Error('Incorrect passphrase or damaged journal.')
  }
  if (check !== CHECK_TEXT) throw new Error('Incorrect passphrase.')
  return key
}

function isLocalTime(value: unknown): value is string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return false
  return true
}

function isMoment(value: unknown): value is Moment {
  if (!value || typeof value !== 'object') return false
  const moment = value as Partial<Moment>
  return typeof moment.id === 'string' &&
    moment.id.length > 0 &&
    (moment.time === null || isLocalTime(moment.time)) &&
    typeof moment.text === 'string'
}

export async function encryptEntry(key: CryptoKey, entry: Entry): Promise<EncryptedRecord> {
  const additionalData = new TextEncoder().encode(entry.id)
  const encrypted = await encryptBytes(key, new TextEncoder().encode(JSON.stringify({
    date: entry.date,
    moments: entry.moments,
  })), additionalData)
  return { id: entry.id, ...encrypted }
}

export async function decryptEntry(key: CryptoKey, record: EncryptedRecord): Promise<Entry> {
  const additionalData = new TextEncoder().encode(record.id)
  const content = JSON.parse(new TextDecoder().decode(await decryptBytes(key, record, additionalData)))
  if (typeof content.date !== 'string') {
    throw new Error('Backup contains an invalid entry.')
  }
  if (Array.isArray(content.moments)) {
    if (content.moments.length === 0 || !content.moments.every(isMoment)) {
      throw new Error('Backup contains an invalid entry.')
    }
    return { id: record.id, date: content.date, moments: content.moments }
  }
  if (typeof content.text !== 'string') throw new Error('Backup contains an invalid entry.')
  return {
    id: record.id,
    date: content.date,
    moments: [{ id: crypto.randomUUID(), time: null, text: content.text }],
  }
}

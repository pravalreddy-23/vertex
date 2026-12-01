import { HttpError } from './http.ts'

const NONCE_BYTES = 12
const ENVELOPE_VERSION = 1
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function decodeBase64(value: string): Uint8Array {
  let binary: string
  try {
    binary = atob(value)
  } catch {
    throw new HttpError(500, 'server_configuration_error', 'The QR encryption key is invalid.')
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0))
}

export function decodeBase64Bytes(value: string): Uint8Array {
  return decodeBase64(value)
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function decodeHex(value: string): Uint8Array {
  if (!/^(?:[0-9a-f]{2})+$/i.test(value)) {
    throw new HttpError(500, 'ciphertext_invalid', 'Stored ticket encryption data is invalid.')
  }
  const bytes = new Uint8Array(value.length / 2)
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16)
  }
  return bytes
}

export async function loadEncryptionKey(): Promise<CryptoKey> {
  const configured = Deno.env.get('QR_ENCRYPTION_KEY_B64')
  if (!configured) {
    throw new HttpError(503, 'server_configuration_error', 'Ticket encryption is not configured.')
  }
  const rawKey = decodeBase64(configured)
  if (rawKey.byteLength !== 32) {
    throw new HttpError(500, 'server_configuration_error', 'The QR encryption key must contain 32 bytes.')
  }
  return crypto.subtle.importKey('raw', rawKey, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt'])
}

function associatedData(eventId: string, publicTicketId: string): Uint8Array {
  return encoder.encode(`vertex-events:qr:v1:${eventId}:${publicTicketId}`)
}

async function hashPayload(payload: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(payload)))
}

export async function prepareQrCredential(
  payload: string,
  eventId: string,
  publicTicketId: string,
  key: CryptoKey,
  usedNonces: Set<string>,
) {
  let nonce: Uint8Array
  let nonceId: string
  do {
    nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES))
    nonceId = encodeBase64(nonce)
  } while (usedNonces.has(nonceId))
  usedNonces.add(nonceId)

  const encrypted = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: associatedData(eventId, publicTicketId) },
    key,
    encoder.encode(payload),
  ))
  const envelope = new Uint8Array(1 + nonce.byteLength + encrypted.byteLength)
  envelope[0] = ENVELOPE_VERSION
  envelope.set(nonce, 1)
  envelope.set(encrypted, 1 + nonce.byteLength)

  return {
    ciphertextBase64: encodeBase64(envelope),
    hashHex: Array.from(await hashPayload(payload), (byte) => byte.toString(16).padStart(2, '0')).join(''),
  }
}

export function decodePostgresBytea(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !value.startsWith('\\x')) {
    throw new HttpError(500, 'ciphertext_invalid', 'Stored ticket encryption data is invalid.')
  }
  return decodeHex(value.slice(2))
}

export async function decryptQrCredential(
  ciphertext: Uint8Array,
  eventId: string,
  publicTicketId: string,
  key: CryptoKey,
): Promise<string> {
  const envelopeMinimumLength = 1 + NONCE_BYTES + 16
  if (ciphertext.byteLength < envelopeMinimumLength || ciphertext[0] !== ENVELOPE_VERSION) {
    throw new HttpError(500, 'ciphertext_invalid', 'Stored ticket encryption data is invalid.')
  }

  const nonce = ciphertext.slice(1, 1 + NONCE_BYTES)
  const encrypted = ciphertext.slice(1 + NONCE_BYTES)
  try {
    const plaintext = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: associatedData(eventId, publicTicketId) },
      key,
      encrypted,
    )
    return decoder.decode(plaintext)
  } catch {
    throw new HttpError(500, 'ciphertext_invalid', 'Stored ticket encryption data failed authentication.')
  }
}

export async function hashQrCredential(payload: string): Promise<string> {
  return Array.from(await hashPayload(payload), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

import { requireOrganizer } from '../_shared/organizer.ts'
import { decodeBase64Bytes, decryptQrCredential, hashQrCredential, loadEncryptionKey, prepareQrCredential } from '../_shared/crypto.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

function randomHex(byteLength: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(byteLength))
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()

  try {
    requireMethod(request, 'POST')
    const { eventId, db, sessionHash } = await requireOrganizer(request)
    const body = await readJson(request, 8 * 1024)
    const quantity = body.quantity
    if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 1 || quantity > 500) {
      throw new HttpError(422, 'invalid_quantity', 'Ticket quantity must be an integer from 1 to 500.')
    }
    if (typeof body.requestId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.requestId)) {
      throw new HttpError(422, 'invalid_request_id', 'The batch request could not be verified.')
    }

    const key = await loadEncryptionKey()
    const usedIds = new Set<string>()
    const usedPayloads = new Set<string>()
    const usedNonces = new Set<string>()
    const prepared: Array<{
      public_ticket_id: string
      qr_payload_ciphertext: string
      qr_token_hash: string
    }> = []

    for (let index = 0; index < quantity; index += 1) {
      let id = ''
      do {
        id = `VTX-${new Date().getFullYear()}-${randomHex(5).toUpperCase()}`
      } while (usedIds.has(id))
      usedIds.add(id)

      let qrPayload = ''
      do {
        qrPayload = `vertex-events://entry/${randomHex(24)}`
      } while (usedPayloads.has(qrPayload))
      usedPayloads.add(qrPayload)

      const credential = await prepareQrCredential(qrPayload, eventId, id, key, usedNonces)
      const roundTrip = await decryptQrCredential(decodeBase64Bytes(credential.ciphertextBase64), eventId, id, key)
      if (roundTrip !== qrPayload || await hashQrCredential(roundTrip) !== credential.hashHex) {
        throw new HttpError(500, 'credential_integrity_failed', 'Ticket QR integrity verification failed.')
      }

      prepared.push({
        public_ticket_id: id,
        qr_payload_ciphertext: credential.ciphertextBase64,
        qr_token_hash: credential.hashHex,
      })
    }

    const { data, error } = await db.rpc('organizer_generate_ticket_batch_atomic', {
      p_event_id: eventId,
      p_session_hash: `\\x${sessionHash}`,
      p_request_id: body.requestId,
      p_tickets: prepared,
    })
    if (error) {
      if (error.code === '28000') {
        throw new HttpError(401, 'organizer_session_expired', 'Organizer access has expired. Open your private link again.')
      }
      if (error.code === '23505') {
        throw new HttpError(409, 'ticket_conflict', 'A generated ticket ID or QR hash conflicts with existing data. No tickets were added.')
      }
      if (error.code === '22023') {
        throw new HttpError(422, 'invalid_batch', 'The generated batch does not satisfy the deployed ticket schema.')
      }
      throw new HttpError(500, 'generation_failed', 'The ticket batch could not be committed.')
    }

    const batch = Array.isArray(data) ? data[0] : data
    if (!batch?.batch_id || !Number.isInteger(batch.batch_number) || !batch.generated_at) {
      throw new HttpError(500, 'generation_verification_failed', 'The generated batch could not be verified.')
    }

    return jsonResponse({
      batchId: batch.batch_id,
      batchNumber: batch.batch_number,
      generatedAt: batch.generated_at,
      quantity,
    })
  } catch (error) {
    return errorResponse(error)
  }
})

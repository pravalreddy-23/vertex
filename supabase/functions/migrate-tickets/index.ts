import { requireAdmin } from '../_shared/auth.ts'
import { decodeBase64Bytes, decodePostgresBytea, decryptQrCredential, hashQrCredential, loadEncryptionKey, prepareQrCredential } from '../_shared/crypto.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

interface ImportTicket {
  public_ticket_id: string
  batch_number: number
  status: 'GENERATED' | 'REVOKED'
  generated_at: string
  revoked_at: string | null
  revocation_timestamp_known: boolean
  qrPayload: string
}

interface PreparedTicket {
  public_ticket_id: string
  batch_number: number
  status: 'GENERATED' | 'REVOKED'
  generated_at: string
  revoked_at: string | null
  revocation_timestamp_known: boolean
  qr_payload_ciphertext: string
  qr_token_hash: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()

  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireAdmin(request)
    const body = await readJson(request, 5 * 1024 * 1024)
    if (!Array.isArray(body.tickets) || body.tickets.length === 0 || body.tickets.length > 5000) {
      throw new HttpError(422, 'invalid_inventory', 'Provide between 1 and 5,000 local ticket records.')
    }

    const ticketIds = new Set<string>()
    const payloads = new Set<string>()
    const hashes = new Set<string>()
    const batchCounts = new Map<number, number>()
    const importTimestamp = new Date().toISOString()
    const importTimestampMs = Date.parse(importTimestamp)
    const tickets: ImportTicket[] = []

    for (let index = 0; index < body.tickets.length; index += 1) {
      const source = body.tickets[index]
      if (!isRecord(source)) throw new HttpError(422, 'invalid_ticket', `Ticket record ${index + 1} is invalid.`)

      const ticketId = source.id
      const batch = source.batch
      const qrPayload = source.qrPayload
      const generatedAtValue = source.generatedAt
      const statusValue = source.status
      if (typeof ticketId !== 'string' || !ticketId.trim() || ticketId.length > 256) {
        throw new HttpError(422, 'invalid_ticket', `Ticket record ${index + 1} has an invalid ID.`)
      }
      if (ticketIds.has(ticketId)) throw new HttpError(409, 'duplicate_ticket_id', 'The import contains duplicate ticket IDs.')
      ticketIds.add(ticketId)

      if (typeof batch !== 'number' || !Number.isSafeInteger(batch) || batch < 1) {
        throw new HttpError(422, 'invalid_batch', `Ticket record ${index + 1} has an invalid batch number.`)
      }
      if (typeof qrPayload !== 'string' || !qrPayload.trim() || qrPayload.length > 4096) {
        throw new HttpError(422, 'invalid_qr_payload', `Ticket record ${index + 1} has an invalid QR payload.`)
      }
      if (payloads.has(qrPayload)) {
        throw new HttpError(409, 'duplicate_qr_payload', 'The import contains duplicate QR payloads.')
      }
      payloads.add(qrPayload)

      const generatedAt = typeof generatedAtValue === 'string' ? Date.parse(generatedAtValue) : Number.NaN
      if (!Number.isFinite(generatedAt) || generatedAt > Date.now()) {
        throw new HttpError(422, 'invalid_generated_at', `Ticket record ${index + 1} has an invalid generated timestamp.`)
      }

      let status: 'GENERATED' | 'REVOKED'
      let revokedAt: string | null = null
      let revocationTimestampKnown = false
      if (statusValue === 'Available') {
        status = 'GENERATED'
      } else if (statusValue === 'Revoked') {
        status = 'REVOKED'
        const sourceRevokedAt = typeof source.revokedAt === 'string' ? Date.parse(source.revokedAt) : Number.NaN
        revocationTimestampKnown = Number.isFinite(sourceRevokedAt)
          && sourceRevokedAt >= generatedAt
          && sourceRevokedAt <= importTimestampMs
        // The schema requires a timestamp for revoked tickets; this fallback is not source data.
        revokedAt = revocationTimestampKnown
          ? new Date(sourceRevokedAt).toISOString()
          : new Date(Math.max(importTimestampMs, generatedAt)).toISOString()
      } else {
        throw new HttpError(422, 'unsupported_ticket_status', 'Only Available and Revoked local tickets can be imported safely.')
      }

      batchCounts.set(batch, (batchCounts.get(batch) || 0) + 1)
      tickets.push({
        public_ticket_id: ticketId,
        batch_number: batch,
        status,
        generated_at: new Date(generatedAt).toISOString(),
        revoked_at: revokedAt,
        revocation_timestamp_known: revocationTimestampKnown,
        qrPayload,
      })
    }

    const key = await loadEncryptionKey()
    const usedNonces = new Set<string>()
    const preparedTickets: PreparedTicket[] = []
    for (const ticket of tickets) {
      const payload = ticket.qrPayload
      const publicTicketId = ticket.public_ticket_id
      const credential = await prepareQrCredential(payload, eventId, publicTicketId, key, usedNonces)
      if (hashes.has(credential.hashHex)) {
        throw new HttpError(409, 'duplicate_qr_hash', 'The import contains duplicate QR token hashes.')
      }
      hashes.add(credential.hashHex)

      const envelope = decodeBase64Bytes(credential.ciphertextBase64)
      const roundTrip = await decryptQrCredential(envelope, eventId, publicTicketId, key)
      if (roundTrip !== payload || await hashQrCredential(roundTrip) !== credential.hashHex) {
        throw new HttpError(500, 'credential_integrity_failed', 'Ticket QR integrity verification failed.')
      }

      preparedTickets.push({
        public_ticket_id: ticket.public_ticket_id,
        batch_number: ticket.batch_number,
        status: ticket.status,
        generated_at: ticket.generated_at,
        revoked_at: ticket.revoked_at,
        revocation_timestamp_known: ticket.revocation_timestamp_known,
        qr_payload_ciphertext: credential.ciphertextBase64,
        qr_token_hash: credential.hashHex,
      })
      ticket.qrPayload = ''
    }
    payloads.clear()

    const preparedById = new Map(preparedTickets.map((ticket) => [ticket.public_ticket_id, ticket]))
    const candidateIds = tickets.map((ticket) => ticket.public_ticket_id)
    async function verifyCandidateIntegrity(requireAll: boolean) {
      const { data: candidates, error: candidateError } = await db.rpc('admin_get_import_ticket_candidates', {
        p_event_id: eventId,
        p_public_ticket_ids: candidateIds,
      })
      if (candidateError || !Array.isArray(candidates)) {
        throw new HttpError(500, 'import_preflight_failed', 'Existing ticket integrity could not be verified.')
      }

      const seen = new Set<string>()
      for (const candidate of candidates) {
        if (!isRecord(candidate) || typeof candidate.public_ticket_id !== 'string') {
          throw new HttpError(500, 'import_preflight_failed', 'Existing ticket integrity could not be verified.')
        }

        const ticketId = candidate.public_ticket_id
        const expected = preparedById.get(ticketId)
        if (!expected || seen.has(ticketId)) {
          throw new HttpError(500, 'import_preflight_failed', 'Existing ticket integrity could not be verified.')
        }
        seen.add(ticketId)

        const generatedAt = typeof candidate.generated_at === 'string'
          ? Date.parse(candidate.generated_at)
          : Number.NaN
        const revokedAt = typeof candidate.revoked_at === 'string'
          ? Date.parse(candidate.revoked_at)
          : Number.NaN
        if (candidate.event_id !== eventId
          || candidate.batch_number !== expected.batch_number
          || generatedAt !== Date.parse(expected.generated_at)
          || candidate.status !== expected.status
          || (expected.revocation_timestamp_known && revokedAt !== Date.parse(String(expected.revoked_at)))
          || candidate.qr_token_hash_hex !== expected.qr_token_hash) {
          throw new HttpError(409, 'conflicting_import', 'An existing ticket has conflicting identity, batch, state, timestamp, or QR hash. No records were overwritten.')
        }

        const existingPayload = await decryptQrCredential(
          decodePostgresBytea(candidate.qr_payload_ciphertext),
          eventId,
          ticketId,
          key,
        )
        const existingPayloadHash = await hashQrCredential(existingPayload)
        if (existingPayloadHash !== candidate.qr_token_hash_hex
          || existingPayloadHash !== expected.qr_token_hash) {
          throw new HttpError(500, 'existing_ticket_integrity_failed', 'An existing ticket failed encrypted-payload integrity verification.')
        }
      }

      if (requireAll && seen.size !== preparedById.size) {
        throw new HttpError(500, 'import_verification_failed', 'Imported ticket records could not all be verified.')
      }
    }

    await verifyCandidateIntegrity(false)

    const batches = [...batchCounts.entries()]
      .sort(([left], [right]) => left - right)
      .map(([batch_number, quantity]) => ({ batch_number, quantity }))
    const { data, error } = await db.rpc('admin_import_tickets_atomic', {
      p_event_id: eventId,
      p_batches: batches,
      p_tickets: preparedTickets,
    })
    if (error) {
      if (error.code === '23505') {
        throw new HttpError(409, 'conflicting_import', 'The database contains conflicting ticket IDs, QR hashes, ticket states, timestamps, or batch data. No records were overwritten.')
      }
      if (error.code === '22023') {
        throw new HttpError(422, 'invalid_import', 'The import does not satisfy the deployed ticket schema.')
      }
      throw new HttpError(500, 'import_failed', 'The atomic ticket import failed. No partial import was committed.')
    }

    const result = Array.isArray(data) ? data[0] : data
    if (!result
      || result.total_count !== preparedTickets.length
      || result.inserted_count + result.already_present_count !== preparedTickets.length) {
      throw new HttpError(500, 'import_verification_failed', 'The database import count could not be verified.')
    }

    await verifyCandidateIntegrity(true)

    return jsonResponse({
      event: 'christmas-after-dark',
      importedCount: result.inserted_count,
      alreadyPresentCount: result.already_present_count,
      verifiedCount: result.total_count,
      batchCount: result.batch_count,
    })
  } catch (error) {
    return errorResponse(error)
  }
})

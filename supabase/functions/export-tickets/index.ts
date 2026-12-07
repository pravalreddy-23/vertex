import { requireOrganizer } from '../_shared/organizer.ts'
import { decodePostgresBytea, decryptQrCredential, hashQrCredential, loadEncryptionKey } from '../_shared/crypto.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()

  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const body = await readJson(request, 128 * 1024)
    if (!Array.isArray(body.ticketIds) || body.ticketIds.length < 1 || body.ticketIds.length > 500) {
      throw new HttpError(422, 'invalid_ticket_selection', 'Select between 1 and 500 tickets to export.')
    }

    const requestedIds: string[] = []
    const uniqueIds = new Set<string>()
    for (const value of body.ticketIds) {
      if (typeof value !== 'string' || !value.trim() || value.length > 256) {
        throw new HttpError(422, 'invalid_ticket_selection', 'The selection contains an invalid ticket ID.')
      }
      if (uniqueIds.has(value)) throw new HttpError(422, 'duplicate_ticket_selection', 'The selection contains duplicate ticket IDs.')
      uniqueIds.add(value)
      requestedIds.push(value)
    }

    const { data: records, error: ticketError } = await db
      .from('tickets')
      .select('public_ticket_id,serial_number,event_id,batch_id,status,generated_at,used_at,revoked_at,qr_payload_ciphertext,qr_token_hash')
      .eq('event_id', eventId)
      .is('deleted_at', null)
      .in('public_ticket_id', requestedIds)
    if (ticketError) throw new HttpError(500, 'ticket_export_failed', 'The selected tickets could not be retrieved.')
    if (!records || records.length !== requestedIds.length) {
      throw new HttpError(404, 'ticket_not_found', 'One or more selected tickets are unavailable for export.')
    }
    if (records.some((record) => record.status === 'REVOKED')) {
      throw new HttpError(409, 'ticket_revoked', 'Revoked tickets cannot be exported.')
    }

    const batchIds = [...new Set(records.map((record) => record.batch_id))]
    const { data: batches, error: batchError } = await db
      .from('ticket_batches')
      .select('id,batch_number')
      .eq('event_id', eventId)
      .in('id', batchIds)
    if (batchError || !batches) {
      throw new HttpError(500, 'ticket_export_failed', 'Ticket batch information could not be retrieved.')
    }

    const batchNumbers = new Map(batches.map((batch) => [batch.id, batch.batch_number]))
    const encryptionKey = await loadEncryptionKey()
    const byId = new Map(records.map((record) => [record.public_ticket_id, record]))
    const exported = []

    for (const ticketId of requestedIds) {
      const record = byId.get(ticketId)
      if (!record || record.event_id !== eventId || !batchNumbers.has(record.batch_id)) {
        throw new HttpError(500, 'ticket_export_failed', 'Ticket inventory integrity could not be verified.')
      }

      const payload = await decryptQrCredential(
        decodePostgresBytea(record.qr_payload_ciphertext),
        eventId,
        record.public_ticket_id,
        encryptionKey,
      )
      const computedHash = await hashQrCredential(payload)
      const storedHash = Array.from(decodePostgresBytea(record.qr_token_hash), (byte) => byte.toString(16).padStart(2, '0')).join('')
      if (computedHash !== storedHash) {
        throw new HttpError(500, 'ticket_export_failed', 'Ticket QR integrity verification failed.')
      }

      exported.push({
        id: record.public_ticket_id,
        serialNumber: record.serial_number,
        batch: batchNumbers.get(record.batch_id),
        status: record.status === 'GENERATED'
          ? 'AVAILABLE'
          : record.status,
        generatedAt: record.generated_at,
        scannedAt: record.used_at,
        revokedAt: record.revoked_at,
        eventName: 'Christmas After Dark',
        eventDate: '2026-12-26',
        qrPayload: payload,
      })
    }

    return jsonResponse({ event: 'christmas-after-dark', tickets: exported })
  } catch (error) {
    return errorResponse(error)
  }
})

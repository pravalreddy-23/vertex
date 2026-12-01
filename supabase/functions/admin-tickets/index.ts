import { requireOrganizer } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()

  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const body = await readJson(request, 8 * 1024)
    const page = body.page ?? 0
    const limit = body.limit ?? 200
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 0
      || typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 200) {
      throw new HttpError(400, 'invalid_pagination', 'Use a non-negative page and a limit from 1 to 200.')
    }

    const start = page * limit
    if (!Number.isSafeInteger(start)) {
      throw new HttpError(400, 'invalid_pagination', 'The requested page is outside the supported range.')
    }
    const { data, error, count } = await db
      .from('tickets')
      .select(
        'public_ticket_id,serial_number,batch_id,status,generated_at,used_at',
        { count: 'exact' },
      )
      .eq('event_id', eventId)
      .order('generated_at', { ascending: true })
      .order('public_ticket_id', { ascending: true })
      .range(start, start + limit - 1)

    if (error) throw new HttpError(500, 'ticket_read_failed', 'Ticket inventory could not be retrieved.')
    const batchIds = [...new Set((data || []).map((ticket) => ticket.batch_id))]
    const { data: batches, error: batchError } = batchIds.length
      ? await db
        .from('ticket_batches')
        .select('id,batch_number')
        .eq('event_id', eventId)
        .in('id', batchIds)
      : { data: [], error: null }
    if (batchError || !batches) {
      throw new HttpError(500, 'ticket_read_failed', 'Ticket batch information could not be retrieved.')
    }

    const batchNumbers = new Map(batches.map((batch) => [batch.id, batch.batch_number]))
    if ((data || []).some((ticket) => !batchNumbers.has(ticket.batch_id))) {
      throw new HttpError(500, 'ticket_read_failed', 'Ticket batch information could not be verified.')
    }
    return jsonResponse({
      page,
      limit,
      totalCount: count || 0,
      tickets: (data || []).map((ticket) => ({
        id: ticket.public_ticket_id,
        serialNumber: ticket.serial_number,
        batch: batchNumbers.get(ticket.batch_id),
        status: ticket.status === 'GENERATED' || ticket.status === 'SOLD'
          ? 'Available'
          : ticket.status === 'USED' ? 'Used' : 'Revoked',
        generatedAt: ticket.generated_at,
        scannedAt: ticket.used_at,
        eventName: 'Christmas After Dark',
        eventDate: '2026-12-26',
      })),
    })
  } catch (error) {
    return errorResponse(error)
  }
})

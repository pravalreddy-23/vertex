import { requireAdmin } from '../_shared/auth.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()

  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireAdmin(request)
    const body = await readJson(request, 8 * 1024)
    if (typeof body.ticketId !== 'string' || !body.ticketId.trim() || body.ticketId.length > 256) {
      throw new HttpError(422, 'invalid_ticket_id', 'A valid public ticket ID is required.')
    }

    const { data, error } = await db.rpc('admin_mark_ticket_sold_atomic', {
      p_event_id: eventId,
      p_public_ticket_id: body.ticketId,
    })
    if (error?.code === 'P0002') throw new HttpError(404, 'ticket_not_found', 'The ticket was not found.')
    if (error?.code === '55000') throw new HttpError(409, 'ticket_state_conflict', 'The ticket cannot be marked sold in its current state.')
    if (error) throw new HttpError(500, 'ticket_update_failed', 'The ticket sale status could not be updated.')

    const ticket = Array.isArray(data) ? data[0] : data
    if (!ticket || ticket.status !== 'SOLD' || !ticket.sold_at) {
      throw new HttpError(500, 'ticket_update_verification_failed', 'The ticket sale update could not be verified.')
    }
    return jsonResponse({ ticketId: ticket.public_ticket_id, status: ticket.status, soldAt: ticket.sold_at })
  } catch (error) {
    return errorResponse(error)
  }
})

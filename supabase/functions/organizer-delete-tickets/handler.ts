import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

interface RpcResponse {
  data: unknown
  error: { code?: string } | null
}

interface DeletedTicket {
  public_ticket_id: string
  serial_number: number
  status_before: string
  deleted_at: string
}

interface OrganizerDeleteAccess {
  deleteTickets(ticketIds: string[]): PromiseLike<RpcResponse>
}

type RequireOrganizerDeleteAccess = (request: Request) => Promise<OrganizerDeleteAccess>

function isDeletedTicket(value: unknown): value is DeletedTicket {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && 'public_ticket_id' in value
    && typeof value.public_ticket_id === 'string'
    && 'serial_number' in value
    && typeof value.serial_number === 'number'
    && Number.isSafeInteger(value.serial_number)
    && 'status_before' in value
    && ['GENERATED', 'SOLD', 'USED', 'REVOKED'].includes(String(value.status_before))
    && 'deleted_at' in value
    && typeof value.deleted_at === 'string'
    && Boolean(value.deleted_at)
}

export function createOrganizerDeleteTicketsHandler(
  requireOrganizerDeleteAccess: RequireOrganizerDeleteAccess,
) {
  return async (request: Request) => {
    if (request.method === 'OPTIONS') return optionsResponse()

    try {
      requireMethod(request, 'POST')
      const organizer = await requireOrganizerDeleteAccess(request)
      const body = await readJson(request, 1_500_000)
      if (Object.keys(body).some((key) => key !== 'ticketIds')
        || !Array.isArray(body.ticketIds)
        || body.ticketIds.length < 1
        || body.ticketIds.length > 5000
        || body.ticketIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256)
        || new Set(body.ticketIds).size !== body.ticketIds.length) {
        throw new HttpError(422, 'invalid_ticket_selection', 'Select between 1 and 5000 unique tickets.')
      }

      const { data, error } = await organizer.deleteTickets(body.ticketIds)
      if (error?.code === 'P0002') {
        throw new HttpError(404, 'ticket_not_found', 'One or more tickets were not found or are no longer active.')
      }
      if (error?.code === '40001' || error?.code === '55000') {
        throw new HttpError(409, 'ticket_state_conflict', 'Ticket state changed during deletion. Refresh inventory and try again.')
      }
      if (error?.code === '22023') {
        throw new HttpError(422, 'invalid_ticket_selection', 'The ticket selection is invalid.')
      }
      if (error) throw new HttpError(500, 'ticket_deletion_failed', 'The selected tickets could not be deleted.')

      const tickets = Array.isArray(data) ? data : data ? [data] : []
      if (tickets.length !== body.ticketIds.length || !tickets.every(isDeletedTicket)) {
        throw new HttpError(500, 'ticket_deletion_verification_failed', 'The ticket deletion could not be verified.')
      }
      const ticketIds = new Set(tickets.map((ticket) => ticket.public_ticket_id))
      if (ticketIds.size !== body.ticketIds.length || body.ticketIds.some((id) => !ticketIds.has(id))) {
        throw new HttpError(500, 'ticket_deletion_verification_failed', 'The ticket deletion could not be verified.')
      }

      return jsonResponse({
        deletedTickets: tickets.map((ticket) => ({
          ticketId: ticket.public_ticket_id,
          serialNumber: ticket.serial_number,
          status: ticket.status_before,
          deletedAt: ticket.deleted_at,
        })),
      })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

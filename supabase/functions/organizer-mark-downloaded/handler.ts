import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

interface RpcResponse {
  data: unknown
  error: { code?: string } | null
}

interface OrganizerDownloadAccess {
  markDownloaded(ticketIds: string[]): PromiseLike<RpcResponse>
}

type RequireOrganizerDownloadAccess = (request: Request) => Promise<OrganizerDownloadAccess>

function isDownloadedTicket(value: unknown): value is {
  public_ticket_id: string
  status: 'SOLD' | 'USED'
  sold_at: string | null
} {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && 'public_ticket_id' in value
    && typeof value.public_ticket_id === 'string'
    && 'status' in value
    && (value.status === 'SOLD' || value.status === 'USED')
    && 'sold_at' in value
    && (typeof value.sold_at === 'string' || value.sold_at === null)
}

export function createOrganizerMarkDownloadedHandler(
  requireOrganizerDownloadAccess: RequireOrganizerDownloadAccess,
) {
  return async (request: Request) => {
    if (request.method === 'OPTIONS') return optionsResponse()

    try {
      requireMethod(request, 'POST')
      const organizer = await requireOrganizerDownloadAccess(request)
      const body = await readJson(request, 1_500_000)
      if (Object.keys(body).some((key) => key !== 'ticketIds')
        || !Array.isArray(body.ticketIds)
        || body.ticketIds.length < 1
        || body.ticketIds.length > 5000
        || body.ticketIds.some((id) => typeof id !== 'string' || !id.trim() || id.length > 256)
        || new Set(body.ticketIds).size !== body.ticketIds.length) {
        throw new HttpError(422, 'invalid_ticket_selection', 'Select between 1 and 5000 unique tickets.')
      }

      const { data, error } = await organizer.markDownloaded(body.ticketIds)
      if (error?.code === 'P0002') {
        throw new HttpError(404, 'ticket_not_found', 'One or more tickets were not found.')
      }
      if (error?.code === '55000' || error?.code === '40001') {
        throw new HttpError(409, 'ticket_state_conflict', 'One or more tickets can no longer be downloaded. Refresh inventory and try again.')
      }
      if (error) throw new HttpError(500, 'ticket_update_failed', 'Ticket download status could not be updated.')

      const tickets = Array.isArray(data) ? data : data ? [data] : []
      if (tickets.length !== body.ticketIds.length || !tickets.every(isDownloadedTicket)) {
        throw new HttpError(500, 'ticket_update_verification_failed', 'Ticket download status could not be verified.')
      }
      const ticketIds = new Set(tickets.map((ticket) => ticket.public_ticket_id))
      if (ticketIds.size !== body.ticketIds.length || body.ticketIds.some((id) => !ticketIds.has(id))) {
        throw new HttpError(500, 'ticket_update_verification_failed', 'Ticket download status could not be verified.')
      }

      return jsonResponse({
        tickets: tickets.map((ticket) => ({
          ticketId: ticket.public_ticket_id,
          status: ticket.status,
          soldAt: ticket.sold_at,
        })),
      })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

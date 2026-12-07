import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

interface RpcResponse {
  data: unknown
  error: { code?: string } | null
}

interface OrganizerTicketAccess {
  revokeTicket(ticketId: string): PromiseLike<RpcResponse>
}

type RequireOrganizerTicketAccess = (request: Request) => Promise<OrganizerTicketAccess>

function isRevokedTicket(value: unknown): value is {
  public_ticket_id: string
  status: 'REVOKED'
  revoked_at: string
} {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && 'public_ticket_id' in value
    && typeof value.public_ticket_id === 'string'
    && 'status' in value
    && value.status === 'REVOKED'
    && 'revoked_at' in value
    && typeof value.revoked_at === 'string'
    && Boolean(value.revoked_at)
}

export function createOrganizerRevokeHandler(requireOrganizerTicketAccess: RequireOrganizerTicketAccess) {
  return async (request: Request) => {
    if (request.method === 'OPTIONS') return optionsResponse()

    try {
      requireMethod(request, 'POST')
      const organizer = await requireOrganizerTicketAccess(request)
      const body = await readJson(request, 8 * 1024)
      if (Object.keys(body).some((key) => key !== 'ticketId')
        || typeof body.ticketId !== 'string'
        || !body.ticketId.trim()
        || body.ticketId.length > 256) {
        throw new HttpError(422, 'invalid_ticket_id', 'A valid public ticket ID is required.')
      }

      const { data, error } = await organizer.revokeTicket(body.ticketId)
      if (error?.code === 'P0002') throw new HttpError(404, 'ticket_not_found', 'The ticket was not found.')
      if (error?.code === '55000') {
        throw new HttpError(409, 'ticket_state_conflict', 'The ticket is not in a cancellable state.')
      }
      if (error?.code === '40001') {
        throw new HttpError(409, 'ticket_state_conflict', 'The ticket state changed. Refresh inventory and try again.')
      }
      if (error) throw new HttpError(500, 'ticket_update_failed', 'The ticket could not be revoked.')

      const ticketData = Array.isArray(data) ? data[0] : data
      if (!isRevokedTicket(ticketData)) {
        throw new HttpError(500, 'ticket_update_verification_failed', 'The ticket revocation could not be verified.')
      }
      return jsonResponse({ ticketId: ticketData.public_ticket_id, status: ticketData.status, revokedAt: ticketData.revoked_at })
    } catch (error) {
      return errorResponse(error)
    }
  }
}

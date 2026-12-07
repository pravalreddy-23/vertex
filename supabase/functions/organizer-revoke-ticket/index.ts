import { requireOrganizer } from '../_shared/organizer.ts'
import { createOrganizerRevokeHandler } from './handler.ts'

const handleRequest = createOrganizerRevokeHandler(async (request) => {
  const { eventId, db } = await requireOrganizer(request)
  return {
    revokeTicket: (ticketId: string) => db.rpc('admin_revoke_ticket_atomic', {
      p_event_id: eventId,
      p_public_ticket_id: ticketId,
    }),
  }
})

Deno.serve(handleRequest)

import { requireOrganizer } from '../_shared/organizer.ts'
import { createOrganizerDeleteTicketsHandler } from './handler.ts'

const handleRequest = createOrganizerDeleteTicketsHandler(async (request) => {
  const { sessionHash, db } = await requireOrganizer(request)
  return {
    deleteTickets: (ticketIds: string[]) => db.rpc('organizer_delete_tickets_atomic', {
      p_session_hash: `\\x${sessionHash}`,
      p_public_ticket_ids: ticketIds,
    }),
  }
})

Deno.serve(handleRequest)

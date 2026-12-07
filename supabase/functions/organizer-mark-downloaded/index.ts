import { requireOrganizer } from '../_shared/organizer.ts'
import { createOrganizerMarkDownloadedHandler } from './handler.ts'

const handleRequest = createOrganizerMarkDownloadedHandler(async (request) => {
  const { sessionHash, db } = await requireOrganizer(request)
  return {
    markDownloaded: (ticketIds: string[]) => db.rpc('organizer_mark_tickets_downloaded_atomic', {
      p_session_hash: `\\x${sessionHash}`,
      p_public_ticket_ids: ticketIds,
    }),
  }
})

Deno.serve(handleRequest)

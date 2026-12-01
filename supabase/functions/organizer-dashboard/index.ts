import { errorResponse, HttpError, jsonResponse, optionsResponse, requireMethod } from '../_shared/http.ts'
import { requireOrganizer } from '../_shared/organizer.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const organizer = await requireOrganizer(request)
    const [statsResult, batchesResult] = await Promise.all([
      organizer.db.rpc('get_organizer_dashboard_stats', {
        p_session_hash: `\\x${organizer.sessionHash}`,
      }),
      organizer.db
        .from('ticket_batches')
        .select('id,batch_number,quantity,created_at')
        .eq('event_id', organizer.eventId)
        .order('batch_number', { ascending: false }),
    ])
    if (statsResult.error) throw new HttpError(503, 'dashboard_stats_unavailable', 'Ticket statistics could not be loaded.')
    if (batchesResult.error) throw new HttpError(503, 'dashboard_batches_unavailable', 'Ticket batches could not be loaded.')
    const stats = Array.isArray(statsResult.data) ? statsResult.data[0] : statsResult.data
    if (!stats) throw new HttpError(503, 'dashboard_stats_unavailable', 'Ticket statistics could not be verified.')

    return jsonResponse({
      eventId: organizer.eventId,
      stats,
      batches: batchesResult.data || [],
    })
  } catch (error) {
    return errorResponse(error)
  }
})

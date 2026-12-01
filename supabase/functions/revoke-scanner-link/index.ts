import { requireOrganizer } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const body = await readJson(request, 4 * 1024)
    if (typeof body.linkId !== 'string' || body.linkId.length > 128) {
      throw new HttpError(422, 'invalid_scanner_link', 'The scanner link is invalid.')
    }
    const revokedAt = new Date().toISOString()
    const { data, error } = await db
      .from('scanner_links')
      .update({ revoked_at: revokedAt })
      .eq('id', body.linkId)
      .eq('event_id', eventId)
      .is('revoked_at', null)
      .select('id')
      .maybeSingle()
    if (error) throw new HttpError(500, 'scanner_link_revoke_failed', 'Scanner link could not be revoked.')
    if (!data) throw new HttpError(404, 'scanner_link_not_found', 'Scanner link was not found or is already revoked.')
    return jsonResponse({ linkId: body.linkId, revokedAt })
  } catch (error) {
    return errorResponse(error)
  }
})

import { requireOrganizer } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, requireMethod } from '../_shared/http.ts'

const ARTWORK_BUCKET = 'vertex-ticket-artwork'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const { data: template, error } = await db
      .from('ticket_templates')
      .select('artwork_path,artwork_width,artwork_height,artwork_fit,export_resolution,qr_placement,serial_placement,updated_at')
      .eq('event_id', eventId)
      .maybeSingle()
    if (error) throw new HttpError(503, 'template_load_failed', 'The shared ticket template could not be loaded.')
    if (!template) return jsonResponse({ template: null })

    let artworkUrl: string | null = null
    if (template.artwork_path) {
      const { data, error: storageError } = await db.storage
        .from(ARTWORK_BUCKET)
        .createSignedUrl(template.artwork_path, 300)
      if (storageError || !data?.signedUrl) {
        throw new HttpError(503, 'template_artwork_unavailable', 'The saved ticket artwork could not be loaded.')
      }
      artworkUrl = data.signedUrl
    }

    return jsonResponse({
      template: {
        artworkPath: template.artwork_path,
        artworkWidth: template.artwork_width,
        artworkHeight: template.artwork_height,
        artworkFit: template.artwork_fit,
        exportResolution: template.export_resolution,
        qrPlacement: template.qr_placement,
        serialPlacement: template.serial_placement,
        artworkUrl,
        updatedAt: template.updated_at,
      },
    })
  } catch (error) {
    return errorResponse(error)
  }
})

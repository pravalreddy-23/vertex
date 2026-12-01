import { requireOrganizer } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

const ARTWORK_BUCKET = 'vertex-ticket-artwork'
const MAX_ARTWORK_DIMENSION = 16384

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function numberInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const body = await readJson(request, 16 * 1024)
    const qr = body.qrPlacement
    const serial = body.serialPlacement
    const artworkPath = body.artworkPath
    const artworkWidth = body.artworkWidth
    const artworkHeight = body.artworkHeight

    if (!isRecord(qr) || !isRecord(serial)
      || !numberInRange(qr.size, 0.2, 0.45)
      || !numberInRange(qr.x, qr.size * 0.28125, 1 - qr.size * 0.28125)
      || !numberInRange(qr.y, qr.size * 0.5, 1 - qr.size * 0.5)
      || !numberInRange(serial.x, 0, 1)
      || !numberInRange(serial.y, 0, 1)
      || !numberInRange(serial.fontSizeRatio, 0.015, 0.08)
      || typeof serial.color !== 'string'
      || !/^#[0-9a-f]{6}$/i.test(serial.color)
      || (body.artworkFit !== 'contain' && body.artworkFit !== 'cover')
      || (body.exportResolution !== 1920 && body.exportResolution !== 3840)) {
      throw new HttpError(422, 'invalid_template', 'The ticket template contains invalid positions or settings.')
    }

    let normalizedArtworkPath: string | null = null
    let normalizedWidth: number | null = null
    let normalizedHeight: number | null = null
    if (artworkPath !== null) {
      if (typeof artworkPath !== 'string'
        || !numberInRange(artworkWidth, 1, MAX_ARTWORK_DIMENSION)
        || !Number.isInteger(artworkWidth)
        || !numberInRange(artworkHeight, 1, MAX_ARTWORK_DIMENSION)
        || !Number.isInteger(artworkHeight)) {
        throw new HttpError(422, 'invalid_artwork', 'The uploaded artwork reference is invalid.')
      }
      const pathMatch = new RegExp(
        `^${eventId}/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.(png|jpe?g|webp)$`,
        'i',
      ).exec(artworkPath)
      if (!pathMatch) throw new HttpError(422, 'invalid_artwork_path', 'Artwork must belong to this event.')
      if (body.exportResolution === 3840 && (artworkWidth < 3840 || artworkHeight < 2160)) {
        throw new HttpError(422, 'artwork_resolution_too_low', 'The uploaded artwork does not support 3840 × 2160 output.')
      }

      const { data: files, error: storageError } = await db.storage
        .from(ARTWORK_BUCKET)
        .list(eventId, { limit: 100, search: artworkPath.slice(eventId.length + 1) })
      if (storageError) throw new HttpError(503, 'artwork_lookup_failed', 'Uploaded artwork could not be verified.')
      const uploaded = files?.find((file) => file.name === artworkPath.slice(eventId.length + 1))
      if (!uploaded) throw new HttpError(422, 'artwork_not_found', 'Upload the artwork before saving the template.')
      const mimeType = uploaded.metadata?.mimetype
      if (mimeType && !['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) {
        throw new HttpError(422, 'invalid_artwork_type', 'Only PNG, JPG and WEBP artwork is supported.')
      }
      normalizedArtworkPath = artworkPath
      normalizedWidth = artworkWidth
      normalizedHeight = artworkHeight
    } else if (artworkWidth !== null || artworkHeight !== null) {
      throw new HttpError(422, 'invalid_artwork', 'Artwork dimensions must be empty when no artwork is selected.')
    }

    const { data: template, error } = await db
      .from('ticket_templates')
      .upsert({
        event_id: eventId,
        artwork_path: normalizedArtworkPath,
        artwork_width: normalizedWidth,
        artwork_height: normalizedHeight,
        artwork_fit: body.artworkFit,
        export_resolution: body.exportResolution,
        qr_placement: { x: qr.x, y: qr.y, size: qr.size, background: true },
        serial_placement: {
          x: serial.x,
          y: serial.y,
          color: serial.color.toLowerCase(),
          fontSizeRatio: serial.fontSizeRatio,
        },
        updated_at: new Date().toISOString(),
      }, { onConflict: 'event_id' })
      .select('event_id,artwork_path,artwork_width,artwork_height,artwork_fit,export_resolution,qr_placement,serial_placement,updated_at')
      .single()
    if (error || !template) throw new HttpError(503, 'template_save_failed', 'The shared ticket template could not be saved.')
    return jsonResponse({ saved: true, template })
  } catch (error) {
    return errorResponse(error)
  }
})

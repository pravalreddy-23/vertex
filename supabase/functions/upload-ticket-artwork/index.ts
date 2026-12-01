import { errorResponse, HttpError, jsonResponse, optionsResponse, requireMethod } from '../_shared/http.ts'
import { requireOrganizer } from '../_shared/organizer.ts'

const ARTWORK_BUCKET = 'vertex-ticket-artwork'
const MAX_FILE_BYTES = 10 * 1024 * 1024
const EXTENSION_BY_TYPE: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const organizer = await requireOrganizer(request)
    const declaredLength = Number(request.headers.get('content-length') || 0)
    if (declaredLength > MAX_FILE_BYTES + 64 * 1024) {
      throw new HttpError(413, 'artwork_too_large', 'Choose artwork no larger than 10 MB.')
    }

    let form: FormData
    try {
      form = await request.formData()
    } catch {
      throw new HttpError(400, 'invalid_artwork_upload', 'Upload a PNG, JPG or WEBP image.')
    }
    const file = form.get('file')
    if (!(file instanceof File) || file.size < 1 || file.size > MAX_FILE_BYTES) {
      throw new HttpError(422, 'invalid_artwork_upload', 'Choose artwork no larger than 10 MB.')
    }
    const extension = EXTENSION_BY_TYPE[file.type]
    if (!extension) {
      throw new HttpError(422, 'invalid_artwork_type', 'Only PNG, JPG and WEBP artwork is supported.')
    }

    const path = `${organizer.eventId}/${crypto.randomUUID()}.${extension}`
    const { error } = await organizer.db.storage
      .from(ARTWORK_BUCKET)
      .upload(path, file, { cacheControl: '3600', contentType: file.type, upsert: false })
    if (error) throw new HttpError(503, 'artwork_upload_failed', 'Ticket artwork could not be uploaded.')
    return jsonResponse({ path })
  } catch (error) {
    return errorResponse(error)
  }
})

import { requireOrganizer } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const { eventId, db } = await requireOrganizer(request)
    const body = await readJson(request, 4 * 1024)
    const label = typeof body.label === 'string' ? body.label.trim().slice(0, 80) : null
    const expiresAtInput = body.expiresAt
    if (expiresAtInput != null && typeof expiresAtInput !== 'string') {
      throw new HttpError(422, 'invalid_expiration', 'Expiration must be a valid future timestamp.')
    }
    const now = Date.now()
    const defaultExpiry = now + 12 * 60 * 60 * 1000
    const maximumExpiry = now + 30 * 24 * 60 * 60 * 1000
    const expiresAt = expiresAtInput == null ? new Date(defaultExpiry) : new Date(expiresAtInput)
    if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= now
      || expiresAt.getTime() > maximumExpiry) {
      throw new HttpError(422, 'invalid_expiration', 'Expiration must be in the future and no more than 30 days away.')
    }
    const configuredAppUrl = Deno.env.get('APP_BASE_URL')
    if (!configuredAppUrl) throw new HttpError(503, 'app_url_not_configured', 'Scanner links are not configured.')
    const appUrl = new URL(configuredAppUrl)
    if (appUrl.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(appUrl.hostname)) {
      throw new HttpError(503, 'app_url_not_configured', 'Scanner links are not configured.')
    }
    if (appUrl.search || appUrl.hash || appUrl.username || appUrl.password) {
      throw new HttpError(503, 'app_url_not_configured', 'Scanner links are not configured.')
    }
    const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
    const hashHex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const { data, error } = await db.from('scanner_links').insert({
      event_id: eventId,
      label: label || null,
      token_hash: `\\x${hashHex}`,
      expires_at: expiresAt.toISOString(),
      created_by: null,
    }).select('id,label,expires_at,revoked_at,created_at').single()
    if (error) throw new HttpError(500, 'scanner_link_create_failed', 'Scanner link could not be created.')
    const scannerUrl = new URL('/scan', appUrl)
    scannerUrl.hash = new URLSearchParams({ t: token }).toString()
    return jsonResponse({ link: data, scannerUrl: scannerUrl.toString() })
  } catch (error) {
    return errorResponse(error)
  }
})

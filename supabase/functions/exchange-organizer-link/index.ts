import { createServiceClient } from '../_shared/organizer.ts'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function randomHex(byteLength: number) {
  return Array.from(crypto.getRandomValues(new Uint8Array(byteLength)), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const body = await readJson(request, 4 * 1024)
    if (typeof body.token !== 'string' || !/^[0-9a-f]{64}$/.test(body.token)) {
      throw new HttpError(403, 'organizer_link_unavailable', 'Organizer access unavailable.')
    }

    const db = await createServiceClient()
    const sessionToken = randomHex(32)
    const [linkHash, sessionHash] = await Promise.all([
      sha256Hex(body.token),
      sha256Hex(sessionToken),
    ])
    const { data, error } = await db.rpc('exchange_organizer_link_session', {
      p_link_token_hash: `\\x${linkHash}`,
      p_session_hash: `\\x${sessionHash}`,
    })
    if (error) {
      if (error.code === '28000') {
        throw new HttpError(403, 'organizer_link_unavailable', 'Organizer access unavailable.')
      }
      throw new HttpError(503, 'organizer_exchange_failed', 'Organizer access could not be verified.')
    }

    const exchange = Array.isArray(data) ? data[0] : data
    if (exchange?.rate_limited) {
      throw new HttpError(429, 'organizer_exchange_rate_limited', 'Too many organizer link exchanges. Try again later.')
    }
    if (!exchange?.expires_at) {
      throw new HttpError(503, 'organizer_exchange_failed', 'Organizer session could not be verified.')
    }

    return jsonResponse({ sessionToken, expiresAt: exchange.expires_at })
  } catch (error) {
    return errorResponse(error)
  }
})

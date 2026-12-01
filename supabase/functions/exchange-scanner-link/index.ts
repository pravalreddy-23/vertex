import { createClient } from 'npm:@supabase/supabase-js@2.120.0'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const body = await readJson(request, 4 * 1024)
    if (typeof body.token !== 'string' || !/^[0-9a-f]{64}$/.test(body.token)) {
      throw new HttpError(422, 'invalid_scanner_link', 'Scanner access unavailable.')
    }

    const url = Deno.env.get('SUPABASE_URL')
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
    if (!url || !serviceKey) throw new HttpError(500, 'server_configuration', 'Scanner service unavailable.')
    const db = createClient(url, serviceKey)
    const tokenHashHex = await sha256Hex(body.token)
    const sessionToken = Array.from(crypto.getRandomValues(new Uint8Array(32)), (byte) => byte.toString(16).padStart(2, '0')).join('')
    const sessionHashHex = await sha256Hex(sessionToken)
    const { data, error } = await db.rpc('exchange_scanner_link_session', {
      p_link_token_hash: `\\x${tokenHashHex}`,
      p_session_hash: `\\x${sessionHashHex}`,
    })
    if (error) {
      if (error.code === '28000') throw new HttpError(403, 'scanner_unavailable', 'Scanner access unavailable.')
      throw new HttpError(503, 'scanner_exchange_failed', 'Scanner access could not be verified.')
    }
    const exchange = Array.isArray(data) ? data[0] : data
    if (!exchange) {
      throw new HttpError(503, 'scanner_exchange_failed', 'Scanner session could not be verified.')
    }
    if (exchange.rate_limited) {
      throw new HttpError(429, 'scanner_exchange_rate_limited', 'Too many scanner link exchanges. Try again later.')
    }
    if (!exchange.expires_at) {
      throw new HttpError(503, 'scanner_exchange_failed', 'Scanner session could not be verified.')
    }

    return jsonResponse({ sessionToken, expiresAt: exchange.expires_at })
  } catch (error) {
    return errorResponse(error)
  }
})

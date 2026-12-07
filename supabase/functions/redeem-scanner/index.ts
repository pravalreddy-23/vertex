import { createClient } from 'npm:@supabase/supabase-js@2.120.0'
import { errorResponse, HttpError, jsonResponse, optionsResponse, readJson, requireMethod } from '../_shared/http.ts'

const supabaseUrl = Deno.env.get('SUPABASE_URL')
const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
const db = supabaseUrl && serviceKey ? createClient(supabaseUrl, serviceKey) : null

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return optionsResponse()
  try {
    requireMethod(request, 'POST')
    const body = await readJson(request, 16 * 1024)
    if (typeof body.sessionToken !== 'string' || !/^[0-9a-f]{64}$/.test(body.sessionToken)
      || typeof body.qrTokenHashHex !== 'string' || !/^[0-9a-f]{64}$/.test(body.qrTokenHashHex)) {
      throw new HttpError(422, 'invalid_scan_request', 'Ticket validation failed.')
    }

    if (!db) throw new HttpError(500, 'server_configuration', 'Scanner service unavailable.')
    const sessionHashHex = await sha256Hex(body.sessionToken)
    const rpcStartedAt = performance.now()
    const { data, error } = await db.rpc('redeem_ticket_with_scanner_session', {
      p_session_hash: `\\x${sessionHashHex}`,
      p_qr_token_hash: `\\x${body.qrTokenHashHex}`,
    })
    const rpcMs = Math.round(performance.now() - rpcStartedAt)
    if (error) {
      if (error.code === '28000') throw new HttpError(403, 'scanner_unavailable', 'Scanner access unavailable.')
      throw new HttpError(503, 'redemption_unavailable', 'Ticket could not be verified.')
    }
    const scan = Array.isArray(data) ? data[0] : data
    if (!scan?.result || !scan.scanned_at) {
      throw new HttpError(503, 'redemption_unavailable', 'Ticket could not be verified.')
    }
    if (scan.result === 'RATE_LIMITED') {
      throw new HttpError(429, 'scanner_rate_limited', 'Too many scans from this scanner. Wait briefly before scanning again.')
    }
    return jsonResponse({ result: scan, timings: { rpcMs } })
  } catch (error) {
    return errorResponse(error)
  }
})

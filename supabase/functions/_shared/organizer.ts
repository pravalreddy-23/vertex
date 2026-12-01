import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2.120.0'
import { HttpError } from './http.ts'

export interface OrganizerContext {
  eventId: string
  linkId: string
  sessionId: string
  sessionHash: string
  db: SupabaseClient
}

async function sha256Hex(value: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

export async function createServiceClient() {
  const projectUrl = Deno.env.get('SUPABASE_URL')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!projectUrl || !serviceRoleKey) {
    throw new HttpError(503, 'server_configuration_error', 'The private organizer service is not configured.')
  }
  return createClient(projectUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  })
}

export async function requireOrganizer(request: Request): Promise<OrganizerContext> {
  const match = /^Bearer\s+([0-9a-f]{64})$/i.exec(request.headers.get('authorization') || '')
  if (!match) {
    throw new HttpError(401, 'organizer_access_required', 'Open your private organizer link to continue.')
  }

  const db = await createServiceClient()
  const sessionHash = await sha256Hex(match[1].toLowerCase())
  const { data, error } = await db.rpc('get_organizer_session_context', {
    p_session_hash: `\\x${sessionHash}`,
  })
  if (error) {
    if (error.code === '28000') {
      throw new HttpError(401, 'organizer_session_expired', 'Organizer access has expired. Open your private link again.')
    }
    throw new HttpError(503, 'organizer_access_unavailable', 'Organizer access could not be verified.')
  }

  const context = Array.isArray(data) ? data[0] : data
  if (!context?.event_id || !context.organizer_link_id || !context.session_id) {
    throw new HttpError(503, 'organizer_access_unavailable', 'Organizer access could not be verified.')
  }

  return {
    eventId: context.event_id,
    linkId: context.organizer_link_id,
    sessionId: context.session_id,
    sessionHash,
    db,
  }
}

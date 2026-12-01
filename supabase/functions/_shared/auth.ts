import { createClient, type SupabaseClient, type User } from 'npm:@supabase/supabase-js@2.120.0'
import { HttpError } from './http.ts'

const EVENT_SLUG = 'christmas-after-dark'

export interface AdminContext {
  user: User
  eventId: string
  db: SupabaseClient
}

export async function requireAdmin(request: Request): Promise<AdminContext> {
  const authorization = request.headers.get('authorization') || ''
  const match = /^Bearer\s+([^\s]+)$/i.exec(authorization)
  if (!match) throw new HttpError(401, 'authentication_required', 'A valid sign-in session is required.')

  const projectUrl = Deno.env.get('SUPABASE_URL')
  const publishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY') || Deno.env.get('SUPABASE_ANON_KEY')
  const serviceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')
  if (!projectUrl || !publishableKey || !serviceRoleKey) {
    throw new HttpError(503, 'server_configuration_error', 'The server-side ticket service is not configured.')
  }

  const authClient = createClient(projectUrl, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  })

  const { data: userData, error: userError } = await authClient.auth.getUser(match[1])
  if (userError || !userData.user) {
    throw new HttpError(401, 'invalid_session', 'Your sign-in session is invalid or expired.')
  }

  const { data: claimsData, error: claimsError } = await authClient.auth.getClaims(match[1])
  if (claimsError || !claimsData?.claims || claimsData.claims.sub !== userData.user.id) {
    throw new HttpError(401, 'invalid_session', 'Your sign-in session could not be verified.')
  }
  if (claimsData.claims.aal !== 'aal2') {
    throw new HttpError(403, 'aal2_required', 'Complete administrator multi-factor verification before continuing.')
  }

  const db = createClient(projectUrl, serviceRoleKey, {
    auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
  })
  const { data: event, error: eventError } = await db
    .from('events')
    .select('id')
    .eq('slug', EVENT_SLUG)
    .maybeSingle()
  if (eventError) throw new HttpError(503, 'event_lookup_failed', 'Event authorization could not be checked.')
  if (!event) throw new HttpError(403, 'event_unavailable', 'The configured event is unavailable.')

  const { data: membership, error: membershipError } = await db
    .from('event_memberships')
    .select('role')
    .eq('event_id', event.id)
    .eq('user_id', userData.user.id)
    .maybeSingle()
  if (membershipError) throw new HttpError(503, 'membership_lookup_failed', 'Event authorization could not be checked.')
  if (membership?.role !== 'ADMIN') {
    throw new HttpError(403, 'admin_membership_required', 'An ADMIN membership for this event is required.')
  }

  return { user: userData.user, eventId: event.id, db }
}

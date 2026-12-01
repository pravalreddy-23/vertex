import { createClient } from '@supabase/supabase-js'

const config = import.meta.env ?? {}
const supabaseUrl = config.VITE_SUPABASE_URL?.trim()
const publishableKey = config.VITE_SUPABASE_PUBLISHABLE_KEY?.trim()

function validateUrl(value) {
  if (!value) return 'Supabase is not configured: VITE_SUPABASE_URL is missing.'

  let url
  try {
    url = new URL(value)
  } catch {
    return 'Supabase is not configured: VITE_SUPABASE_URL must be a valid URL.'
  }

  const isLocalHttp = url.protocol === 'http:' &&
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !isLocalHttp) {
    return 'Supabase is not configured: use HTTPS (HTTP is allowed for localhost only).'
  }
  if (url.username || url.password || url.search || url.hash) {
    return 'Supabase is not configured: VITE_SUPABASE_URL must not include credentials, a query, or a fragment.'
  }

  return ''
}

function validatePublishableKey(value) {
  if (!value) return 'Supabase is not configured: VITE_SUPABASE_PUBLISHABLE_KEY is missing.'

  const isPublishableKey = /^sb_publishable_[A-Za-z0-9_-]+$/.test(value)
  const isLegacyAnonKey = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value)
  if (!isPublishableKey && !isLegacyAnonKey) {
    return 'Supabase is not configured: VITE_SUPABASE_PUBLISHABLE_KEY has an unsupported format.'
  }

  return ''
}

let supabase = null
let supabaseConfigError = validateUrl(supabaseUrl) || validatePublishableKey(publishableKey)

if (!supabaseConfigError) {
  try {
    supabase = createClient(supabaseUrl, publishableKey, {
      auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
    })
  } catch {
    supabaseConfigError = 'Supabase is not configured: the client could not be initialized with the supplied settings.'
  }
}

export { supabase, supabaseConfigError }
export const isSupabaseConfigured = supabase !== null

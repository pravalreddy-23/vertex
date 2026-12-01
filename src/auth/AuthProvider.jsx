import { useCallback, useEffect, useMemo, useState } from 'react'
import { AuthContext } from './authContext'
import { isSupabaseConfigured, supabase, supabaseConfigError } from '../lib/supabase'

const EVENT_SLUG = 'christmas-after-dark'

const signedOutState = { phase: 'signed-out', session: null, user: null, role: null, eventId: null, factorId: null, error: '' }

export function AuthProvider({ children }) {
  const [access, setAccess] = useState(() => isSupabaseConfigured
    ? { ...signedOutState, phase: 'loading' }
    : { ...signedOutState, phase: 'error', error: supabaseConfigError || 'Authentication is unavailable.' })
  const [retryKey, setRetryKey] = useState(0)

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      return undefined
    }

    let active = true
    let revision = 0

    function updateIfCurrent(requestRevision, nextState) {
      if (active && requestRevision === revision) setAccess(nextState)
    }

    async function resolveAccess(session, requestRevision) {
      try {
        const { data: event, error: eventError } = await supabase
          .from('events')
          .select('id')
          .eq('slug', EVENT_SLUG)
          .maybeSingle()

        if (eventError) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'error',
            session,
            user: session.user,
            error: 'Could not verify access to the event. Check your connection and try again.',
          })
          return
        }

        if (!event) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'denied',
            session,
            user: session.user,
            error: 'You do not have a membership for Christmas After Dark.',
          })
          return
        }

        const { data: membership, error: membershipError } = await supabase
          .from('event_memberships')
          .select('role')
          .eq('event_id', event.id)
          .eq('user_id', session.user.id)
          .maybeSingle()

        if (membershipError) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'error',
            session,
            user: session.user,
            error: 'Could not verify your event membership. Check your connection and try again.',
          })
          return
        }

        if (!membership || !['ADMIN', 'SCANNER'].includes(membership.role)) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'denied',
            session,
            user: session.user,
            error: 'Your account does not have an active ADMIN or SCANNER membership.',
          })
          return
        }

        const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
        if (assuranceError) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'error',
            session,
            user: session.user,
            role: membership.role,
            eventId: event.id,
            error: 'Could not verify your multi-factor authentication level.',
          })
          return
        }

        const { data: factors, error: factorsError } = await supabase.auth.mfa.listFactors()
        if (factorsError) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'error',
            session,
            user: session.user,
            role: membership.role,
            eventId: event.id,
            error: 'Could not verify your registered multi-factor methods.',
          })
          return
        }

        const verifiedFactor = factors?.totp?.find((factor) => factor.status === 'verified')
        if (!verifiedFactor) {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'mfa-enrollment-required',
            session,
            user: session.user,
            role: membership.role,
            eventId: event.id,
            error: '',
          })
          return
        }

        if (assurance.currentLevel !== 'aal2') {
          updateIfCurrent(requestRevision, {
            ...signedOutState,
            phase: 'mfa-required',
            session,
            user: session.user,
            role: membership.role,
            eventId: event.id,
            factorId: verifiedFactor.id,
            error: '',
          })
          return
        }

        updateIfCurrent(requestRevision, {
          ...signedOutState,
          phase: 'authorized',
          session,
          user: session.user,
          role: membership.role,
          eventId: event.id,
          error: '',
        })
      } catch {
        updateIfCurrent(requestRevision, {
          ...signedOutState,
          phase: 'error',
          session,
          user: session.user,
          error: 'Could not verify access. Check your connection and try again.',
        })
      }
    }

    function acceptSession(session) {
      const requestRevision = ++revision
      if (!session) {
        setAccess(signedOutState)
        return
      }

      setAccess({
        ...signedOutState,
        phase: 'checking',
        session,
        user: session.user,
      })

      window.setTimeout(() => {
        void resolveAccess(session, requestRevision)
      }, 0)
    }

    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' || event === 'SIGNED_OUT' || event === 'INITIAL_SESSION') {
        acceptSession(session)
      }
    })

    supabase.auth.getSession().then(({ data, error }) => {
      if (!active || revision !== 0) return
      if (error) {
        setAccess({
          ...signedOutState,
          phase: 'error',
          error: 'Could not restore your sign-in session. Check your connection and try again.',
        })
        return
      }
      acceptSession(data.session)
    }).catch(() => {
      if (active && revision === 0) {
        setAccess({
          ...signedOutState,
          phase: 'error',
          error: 'Could not restore your sign-in session. Check your connection and try again.',
        })
      }
    })

    return () => {
      active = false
      revision += 1
      subscription.unsubscribe()
    }
  }, [retryKey])

  const signIn = useCallback(async (email, password) => {
    if (!supabase) return { error: new Error(supabaseConfigError || 'Authentication is unavailable.') }
    return supabase.auth.signInWithPassword({ email, password })
  }, [])

  const signOut = useCallback(async () => {
    if (!supabase) return { error: new Error('Authentication is unavailable.') }
    return supabase.auth.signOut({ scope: 'local' })
  }, [])

  const retryAccess = useCallback(() => {
    if (!isSupabaseConfigured || !supabase) return
    setAccess({ ...signedOutState, phase: 'loading' })
    setRetryKey((current) => current + 1)
  }, [])

  const value = useMemo(() => ({
    ...access,
    signIn,
    signOut,
    retryAccess,
  }), [access, signIn, signOut, retryAccess])

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

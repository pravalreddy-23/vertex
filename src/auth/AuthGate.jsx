import { useState } from 'react'
import { AlertCircle, CheckCircle2, LogOut, Moon, ShieldCheck, Sun } from 'lucide-react'
import { useAuth } from './useAuth'
import { supabase } from '../lib/supabase'
import Login from '../pages/Login'
import MfaSettingsPanel from '../components/MfaSettingsPanel'
import EntryScanner from '../components/EntryScanner'

function ThemeButton({ theme, onThemeChange }) {
  return (
    <button
      className="auth-theme-toggle"
      onClick={() => onThemeChange(theme === 'dark' ? 'light' : 'dark')}
      aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
    >
      {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
      <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
    </button>
  )
}

function AuthFrame({ theme, onThemeChange, children }) {
  return (
    <main className={`auth-page theme-${theme} auth-status-page`}>
      <header className="auth-page-header">
        <a className="auth-brand" href="/" aria-label="VERTEX Events home">
          <img src="/vertex-logo.jpeg" alt="" />
          <span><strong>VERTEX</strong><small>EVENTS PLATFORM</small></span>
        </a>
        <ThemeButton theme={theme} onThemeChange={onThemeChange} />
      </header>
      {children}
      <footer className="auth-footer"><span>VERTEX EVENTS <i>·</i> 2026</span><span>Private event workspace</span></footer>
    </main>
  )
}

function SignedOutAction({ onSignOut, pending }) {
  return (
    <button className="auth-secondary-button" onClick={onSignOut} disabled={pending}>
      <LogOut size={15} /> Sign out
    </button>
  )
}

function MfaChallenge({ theme, onThemeChange }) {
  const { factorId, retryAccess, signOut } = useAuth()
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [signOutPending, setSignOutPending] = useState(false)

  async function verify(event) {
    event.preventDefault()
    if (!supabase || !factorId) {
      setError('Multi-factor verification is unavailable. Sign in again or contact your administrator.')
      return
    }

    setPending(true)
    setError('')
    try {
      const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId })
      if (challengeError || !challenge) {
        setError('Could not start the verification challenge. Check your connection and try again.')
        return
      }

      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId,
        challengeId: challenge.id,
        code: code.trim(),
      })
      if (verifyError) {
        setError('That verification code was not accepted. Check the code and try again.')
        return
      }

      retryAccess()
    } catch {
      setError('Could not complete verification. Check your connection and try again.')
    } finally {
      setPending(false)
    }
  }

  async function handleSignOut() {
    setSignOutPending(true)
    try {
      const { error: signOutError } = await signOut()
      if (signOutError) throw signOutError
    } catch {
      setError('Sign-out could not be completed. Please try again.')
      setSignOutPending(false)
    }
  }

  return (
    <AuthFrame theme={theme} onThemeChange={onThemeChange}>
      <section className="auth-status-card" aria-labelledby="mfa-title">
        <div className="auth-status-icon"><ShieldCheck size={23} /></div>
        <span className="auth-eyebrow">ADDITIONAL VERIFICATION</span>
        <h1 id="mfa-title">Verify it’s you</h1>
        <p>Enter the current 6-digit code from your authenticator app to continue to the event workspace.</p>
        <form className="mfa-challenge-form" onSubmit={verify}>
          <label htmlFor="mfa-code">AUTHENTICATION CODE</label>
          <input
            id="mfa-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="[0-9]{6}"
            maxLength={6}
            value={code}
            onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
            placeholder="000000"
            required
            disabled={pending}
          />
          {error && <div className="login-error" role="alert">{error}</div>}
          <button className="login-submit" type="submit" disabled={pending || code.length !== 6}>
            {pending ? <><span className="login-spinner" /> Verifying…</> : 'Verify and continue'}
          </button>
        </form>
        <button className="auth-text-button" onClick={handleSignOut} disabled={signOutPending}>
          {signOutPending ? 'Signing out…' : 'Sign out instead'}
        </button>
      </section>
    </AuthFrame>
  )
}

function MfaEnrollmentRequired({ theme, onThemeChange }) {
  const { role, retryAccess, signOut } = useAuth()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  async function handleSignOut() {
    setPending(true)
    setError('')
    try {
      const { error: signOutError } = await signOut()
      if (signOutError) throw signOutError
    } catch {
      setError('Sign-out could not be completed. Please try again.')
      setPending(false)
    }
  }

  return (
    <AuthFrame theme={theme} onThemeChange={onThemeChange}>
      <section className="auth-status-card" aria-labelledby="mfa-enrollment-title">
        <div className="auth-status-icon"><ShieldCheck size={23} /></div>
        <span className="auth-eyebrow">ADDITIONAL VERIFICATION</span>
        <h1 id="mfa-enrollment-title">Set up an authenticator</h1>
        <p>A verified TOTP authenticator is required for {role === 'SCANNER' ? 'scanner access' : 'administrator access'}.</p>
        <MfaSettingsPanel role={role} onVerified={retryAccess} />
        {error && <div className="login-error" role="alert">{error}</div>}
        <button className="auth-text-button" onClick={handleSignOut} disabled={pending}>
          {pending ? 'Signing out…' : 'Sign out instead'}
        </button>
      </section>
    </AuthFrame>
  )
}

function ScannerWorkspace({ theme, onThemeChange, themeError }) {
  const { user, signOut } = useAuth()
  const [error, setError] = useState('')
  const [pending, setPending] = useState(false)

  async function handleSignOut() {
    setPending(true)
    try {
      const { error: signOutError } = await signOut()
      if (signOutError) throw signOutError
    } catch {
      setError('Sign-out could not be completed. Please try again.')
      setPending(false)
    }
  }

  return (
    <main className={`app-shell theme-${theme} scanner-workspace`}>
      <header className="scanner-workspace-header">
        <a className="auth-brand" href="/" aria-label="VERTEX Events">
          <img src="/vertex-logo.jpeg" alt="" />
          <span><strong>VERTEX</strong><small>EVENTS PLATFORM</small></span>
        </a>
        <div className="scanner-header-actions">
          <div className="scanner-user-identity"><span>{user?.email}</span><small>SCANNER</small></div>
          <ThemeButton theme={theme} onThemeChange={onThemeChange} />
          <button className="scanner-signout" onClick={handleSignOut} disabled={pending} aria-label="Sign out">
            <LogOut size={16} /><span>{pending ? 'Signing out…' : 'Sign out'}</span>
          </button>
        </div>
      </header>
      <section className="scanner-workspace-content">
        <EntryScanner />
        {(error || themeError) && <div className="login-error scanner-signout-error" role="alert">{error || themeError}</div>}
      </section>
    </main>
  )
}

export default function AuthGate({ theme, onThemeChange, themeError, children }) {
  const { phase, role, error, retryAccess, signOut } = useAuth()
  const [pending, setPending] = useState(false)
  const [signOutError, setSignOutError] = useState('')

  async function handleSignOut() {
    setPending(true)
    setSignOutError('')
    try {
      const { error: result } = await signOut()
      if (result) throw result
    } catch {
      setSignOutError('Sign-out could not be completed. Please try again.')
      setPending(false)
    }
  }

  if (phase === 'loading' || phase === 'checking') {
    return (
      <AuthFrame theme={theme} onThemeChange={onThemeChange}>
        <section className="auth-status-card auth-loading-card" aria-live="polite">
          <span className="auth-loading-spinner" />
          <span className="auth-eyebrow">SECURE WORKSPACE</span>
          <h1>Checking your access</h1>
          <p>Verifying your sign-in and event membership…</p>
        </section>
      </AuthFrame>
    )
  }

  if (phase === 'signed-out') return <Login theme={theme} onThemeChange={onThemeChange} themeError={themeError} />
  if (phase === 'mfa-enrollment-required') return <MfaEnrollmentRequired theme={theme} onThemeChange={onThemeChange} />
  if (phase === 'mfa-required') return <MfaChallenge theme={theme} onThemeChange={onThemeChange} />
  if (phase === 'authorized' && role === 'ADMIN') return children
  if (phase === 'authorized' && role === 'SCANNER') return <ScannerWorkspace theme={theme} onThemeChange={onThemeChange} themeError={themeError} />

  const denied = phase === 'denied'
  return (
    <AuthFrame theme={theme} onThemeChange={onThemeChange}>
      <section className="auth-status-card" aria-labelledby="access-status-title">
        <div className={`auth-status-icon ${denied ? 'is-denied' : ''}`}>
          {denied ? <AlertCircle size={23} /> : <ShieldCheck size={23} />}
        </div>
        <span className="auth-eyebrow">{denied ? 'ACCESS RESTRICTED' : 'ACCESS CHECK'}</span>
        <h1 id="access-status-title">{denied ? 'Access denied' : 'We could not verify access'}</h1>
        <p>{error || 'Your account does not have permission to open this event workspace.'}</p>
        {phase === 'error' && supabase && (
          <button className="login-submit auth-retry-button" onClick={retryAccess}>
            <CheckCircle2 size={16} /> Retry access check
          </button>
        )}
        {signOutError && <div className="login-error" role="alert">{signOutError}</div>}
        <SignedOutAction onSignOut={handleSignOut} pending={pending} />
      </section>
    </AuthFrame>
  )
}

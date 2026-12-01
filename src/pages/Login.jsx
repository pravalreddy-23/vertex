import { useState } from 'react'
import { Eye, EyeOff, LockKeyhole, Moon, Sun } from 'lucide-react'
import { useAuth } from '../auth/useAuth'

function getLoginErrorMessage(error) {
  if (error?.code === 'invalid_credentials' || error?.code === 'user_not_found' || error?.status === 400) {
    return 'The email or password is incorrect. Please try again.'
  }
  if (error?.code === 'email_not_confirmed') {
    return 'This email address has not been confirmed. Contact your event administrator.'
  }
  if (error?.status === 429 || error?.code === 'over_request_rate_limit') {
    return 'Too many sign-in attempts. Wait a moment and try again.'
  }
  if (error instanceof TypeError || error?.name === 'AuthRetryableFetchError') {
    return 'Unable to reach the sign-in service. Check your connection and try again.'
  }
  return 'Sign-in could not be completed. Check your details or contact your event administrator.'
}

export default function Login({ theme, onThemeChange, themeError }) {
  const { signIn } = useAuth()
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')

  async function submit(event) {
    event.preventDefault()
    setError('')
    setSubmitting(true)
    try {
      const { error: signInError } = await signIn(email.trim(), password)
      if (signInError) setError(getLoginErrorMessage(signInError))
    } catch (signInError) {
      setError(getLoginErrorMessage(signInError))
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <main className={`auth-page theme-${theme}`}>
      <header className="auth-page-header">
        <a className="auth-brand" href="/" aria-label="VERTEX Events home">
          <img src="/vertex-logo.jpeg" alt="" />
          <span><strong>VERTEX</strong><small>EVENTS PLATFORM</small></span>
        </a>
        <button
          className="auth-theme-toggle"
          onClick={() => onThemeChange(theme === 'dark' ? 'light' : 'dark')}
          aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}
        >
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
        </button>
      </header>

      <div className="auth-login-layout">
        <section className="auth-story" aria-label="VERTEX Events">
          <div className="auth-story-orbit auth-orbit-one" />
          <div className="auth-story-orbit auth-orbit-two" />
          <span className="auth-eyebrow"><span /> PRIVATE EVENT WORKSPACE</span>
          <h1>Every detail.<br /><em>In its place.</em></h1>
          <p>One considered space for your event, your guests, and every moment at the door.</p>
          <div className="auth-event-mark">
            <span className="auth-event-line" />
            <span>CHRISTMAS AFTER DARK</span>
            <span>26 DECEMBER 2026</span>
          </div>
          <div className="auth-story-footer">A NIGHT WORTH REMEMBERING</div>
        </section>

        <section className="login-card" aria-labelledby="login-title">
          <div className="login-card-mark"><LockKeyhole size={17} /></div>
          <span className="auth-eyebrow">WELCOME BACK</span>
          <h2 id="login-title">Sign in to your workspace</h2>
          <p className="login-intro">Use the administrator or staff account invited to your event.</p>

          <form className="login-form" onSubmit={submit}>
            {themeError && <div className="login-error" role="status">{themeError}</div>}
            <label htmlFor="login-email">EMAIL ADDRESS</label>
            <input
              id="login-email"
              type="email"
              autoComplete="username"
              placeholder="you@example.com"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              required
              disabled={submitting}
            />

            <label htmlFor="login-password">PASSWORD</label>
            <div className="password-input-wrap">
              <input
                id="login-password"
                type={showPassword ? 'text' : 'password'}
                autoComplete="current-password"
                placeholder="Enter your password"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                required
                disabled={submitting}
              />
              <button
                type="button"
                className="password-visibility"
                onClick={() => setShowPassword((visible) => !visible)}
                aria-label={showPassword ? 'Hide password' : 'Show password'}
                aria-pressed={showPassword}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>

            {error && <div className="login-error" role="alert">{error}</div>}

            <button className="login-submit" type="submit" disabled={submitting || !email.trim() || !password}>
              {submitting ? <><span className="login-spinner" /> Signing in…</> : 'Sign in securely'}
            </button>
          </form>

          <div className="login-security-note"><LockKeyhole size={13} /><span>Private access · No public registration</span></div>
          <div className="login-help">Need access? Contact your event administrator.</div>
        </section>
      </div>
      <footer className="auth-footer"><span>VERTEX EVENTS <i>·</i> 2026</span><span>Crafted for a night worth remembering.</span></footer>
    </main>
  )
}

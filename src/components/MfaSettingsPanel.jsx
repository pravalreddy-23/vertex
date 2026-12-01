import { useCallback, useEffect, useState } from 'react'
import { CheckCircle2, KeyRound, ShieldCheck } from 'lucide-react'
import { supabase } from '../lib/supabase'

export default function MfaSettingsPanel({ role = 'ADMIN', onVerified }) {
  const [verified, setVerified] = useState(false)
  const [loading, setLoading] = useState(Boolean(supabase))
  const [enrollment, setEnrollment] = useState(null)
  const [code, setCode] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState(supabase ? '' : 'Supabase authentication is not configured.')
  const [notice, setNotice] = useState('')

  const loadFactors = useCallback(async () => {
    if (!supabase) return
    try {
      const { data, error: factorError } = await supabase.auth.mfa.listFactors()
      if (factorError) {
        setError('Could not check multi-factor authentication status. Try again later.')
        return
      }
      setVerified(Boolean(data?.totp?.some((factor) => factor.status === 'verified')))
      setError('')
    } catch {
      setError('Could not check multi-factor authentication status. Try again later.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!supabase) return undefined

    let active = true
    supabase.auth.mfa.listFactors().then(({ data, error: factorError }) => {
      if (!active) return
      if (factorError) {
        setError('Could not check multi-factor authentication status. Try again later.')
      } else {
        setVerified(Boolean(data?.totp?.some((factor) => factor.status === 'verified')))
        setError('')
      }
      setLoading(false)
    }).catch(() => {
      if (!active) return
      setError('Could not check multi-factor authentication status. Try again later.')
      setLoading(false)
    })

    return () => { active = false }
  }, [])

  async function beginEnrollment() {
    if (!supabase) return
    setPending(true)
    setError('')
    setNotice('')
    try {
      const { data, error: enrollError } = await supabase.auth.mfa.enroll({
        factorType: 'totp',
        friendlyName: `VERTEX Events ${role === 'SCANNER' ? 'scanner' : 'administrator'}`,
      })
      if (enrollError || !data?.totp?.qr_code) {
        setError('Could not start TOTP enrollment. Try again or contact your project administrator.')
        return
      }
      setEnrollment({ id: data.id, qrCode: data.totp.qr_code })
    } catch {
      setError('Could not start TOTP enrollment. Check your connection and try again.')
    } finally {
      setPending(false)
    }
  }

  async function verifyEnrollment(event) {
    event.preventDefault()
    if (!supabase || !enrollment) return
    setPending(true)
    setError('')
    try {
      const { data: challenge, error: challengeError } = await supabase.auth.mfa.challenge({ factorId: enrollment.id })
      if (challengeError || !challenge) {
        setError('Could not start the TOTP verification. Try again.')
        return
      }
      const { error: verifyError } = await supabase.auth.mfa.verify({
        factorId: enrollment.id,
        challengeId: challenge.id,
        code: code.trim(),
      })
      if (verifyError) {
        setError('That code was not accepted. Check your authenticator app and try again.')
        return
      }
      setEnrollment(null)
      setCode('')
      setNotice('TOTP enrollment verified for this account.')
      setLoading(true)
      await loadFactors()
      onVerified?.()
    } catch {
      setError('Could not complete TOTP enrollment. Check your connection and try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="mfa-settings-content">
      <div className="account-lock"><ShieldCheck size={19} /></div>
      <strong>{role === 'SCANNER' ? 'Scanner TOTP' : 'Administrator TOTP'}</strong>
      <p>Enroll an authenticator app and verify its current code. A verified factor is required before entering the event workspace.</p>
      <div className={`mfa-status ${verified ? 'mfa-status-verified' : ''}`}>
        {verified ? <CheckCircle2 size={14} /> : <KeyRound size={14} />}
        <span>{loading ? 'Checking status…' : verified ? 'TOTP factor verified' : 'No verified TOTP factor'}</span>
      </div>
      {enrollment ? (
        <div className="mfa-enrollment">
          <p>Scan this code using your authenticator app, then enter its 6-digit code. Keep the QR private.</p>
          <img src={enrollment.qrCode} alt="TOTP enrollment QR code" />
          <form onSubmit={verifyEnrollment}>
            <label htmlFor="mfa-enrollment-code">AUTHENTICATION CODE</label>
            <input
              id="mfa-enrollment-code"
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
            <button className="auth-secondary-button" type="submit" disabled={pending || code.length !== 6}>
              {pending ? 'Verifying…' : 'Verify and finish setup'}
            </button>
          </form>
        </div>
      ) : !verified && (
        <button className="auth-secondary-button" onClick={beginEnrollment} disabled={loading || pending}>
          {pending ? 'Starting enrollment…' : 'Enroll authenticator'}
        </button>
      )}
      {error && <div className="login-error mfa-settings-message" role="alert">{error}</div>}
      {notice && <div className="mfa-success mfa-settings-message" role="status">{notice}</div>}
      <div className="mfa-backend-note">Pending database migrations require AAL2 for ticket redemption and event entry control. Scanning remains disabled until its backend is deployed.</div>
    </div>
  )
}

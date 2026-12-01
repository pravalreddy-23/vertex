import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Camera, CircleCheck, CircleX, LoaderCircle, LockKeyhole, QrCode, Signal, SignalZero } from 'lucide-react'
import { useAuth } from '../auth/useAuth'
import { Button } from './UI'
import { fetchEventStats } from '../data/eventApi'
import { supabase } from '../lib/supabase'

const scannerFeatureEnabled = import.meta.env.VITE_ENABLE_LIVE_SCANNER === 'true'

function hashAsPostgresBytea(payload) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload))
    .then((digest) => {
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
      return `\\x${hex}`
    })
}

function feedback(kind, audioContext) {
  try {
    if (typeof navigator.vibrate === 'function') {
      navigator.vibrate(kind === 'APPROVED' ? [90, 50, 90] : [220])
    }
    if (!audioContext || audioContext.state === 'closed') return

    const frequencies = kind === 'APPROVED' ? [880, 1175] : kind === 'ALREADY_USED' ? [540] : [310]
    frequencies.forEach((frequency, index) => {
      const oscillator = audioContext.createOscillator()
      const gain = audioContext.createGain()
      oscillator.frequency.value = frequency
      oscillator.type = 'sine'
      gain.gain.setValueAtTime(0.0001, audioContext.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.12, audioContext.currentTime + 0.015)
      gain.gain.exponentialRampToValueAtTime(0.0001, audioContext.currentTime + 0.16)
      oscillator.connect(gain)
      gain.connect(audioContext.destination)
      oscillator.start(audioContext.currentTime + index * 0.13)
      oscillator.stop(audioContext.currentTime + index * 0.13 + 0.18)
    })
  } catch {
    // Audio and vibration are optional device capabilities; the server result remains authoritative.
  }
}

const resultPresentation = {
  APPROVED: { title: 'VALID ENTRY', tone: 'approved', icon: CircleCheck, detail: 'Entry approved by the event server.' },
  ALREADY_USED: { title: 'ALREADY USED', tone: 'used', icon: AlertTriangle, detail: 'This ticket has already been redeemed.' },
  INVALID: { title: 'INVALID TICKET', tone: 'invalid', icon: CircleX, detail: 'No matching ticket was found.' },
  REVOKED: { title: 'REVOKED TICKET', tone: 'invalid', icon: CircleX, detail: 'This ticket has been revoked.' },
}

export default function EntryScanner({ onBackendError }) {
  const { eventId, role, user } = useAuth()
  const videoRef = useRef(null)
  const controlsRef = useRef(null)
  const inFlightRef = useRef(false)
  const lastPayloadRef = useRef('')
  const audioContextRef = useRef(null)
  const [cameraRequested, setCameraRequested] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [cameraReady, setCameraReady] = useState(false)
  const [online, setOnline] = useState(() => navigator.onLine)
  const [entryEnabled, setEntryEnabled] = useState(false)
  const [attendance, setAttendance] = useState(null)
  const [pending, setPending] = useState(false)
  const [scanResult, setScanResult] = useState(null)

  useEffect(() => {
    let active = true
    async function pollStats() {
      try {
        const stats = await fetchEventStats(eventId)
        if (active) {
          setEntryEnabled(stats.entry_enabled === true)
          setAttendance(Number(stats.attendance_count))
          onBackendError?.('')
        }
      } catch (error) {
        if (active) {
          onBackendError?.(`Could not verify scanner availability: ${error.message}`)
          setEntryEnabled(false)
        }
      }
    }

    pollStats()
    const poll = window.setInterval(pollStats, 5000)
    return () => {
      active = false
      window.clearInterval(poll)
    }
  }, [eventId, onBackendError])

  useEffect(() => {
    const updateOnline = () => setOnline(navigator.onLine)
    window.addEventListener('online', updateOnline)
    window.addEventListener('offline', updateOnline)
    return () => {
      window.removeEventListener('online', updateOnline)
      window.removeEventListener('offline', updateOnline)
    }
  }, [])

  const processPayload = useCallback(async (payload) => {
    if (inFlightRef.current || payload === lastPayloadRef.current) return
    inFlightRef.current = true
    lastPayloadRef.current = payload
    setPending(true)
    setScanResult(null)

    try {
      if (!supabase || !online) throw new Error('The scanner is offline. No entry was approved.')
      const pQrTokenHash = await hashAsPostgresBytea(payload)
      const { data, error } = await supabase.rpc('redeem_ticket_aal2', {
        p_event_id: eventId,
        p_qr_token_hash: pQrTokenHash,
      })
      if (error) throw new Error(error.message || 'The server could not validate this ticket.')

      const result = Array.isArray(data) ? data[0] : data
      if (!result || !result.result || !result.scanned_at) {
        throw new Error('The server returned an incomplete scan result.')
      }
      setScanResult({
        ...result,
        result: result.result,
      })
      feedback(result.result, audioContextRef.current)
    } catch (error) {
      setScanResult({ result: 'NETWORK_ERROR', message: error.message || 'Ticket validation failed. No entry was approved.' })
      feedback('INVALID', audioContextRef.current)
    } finally {
      inFlightRef.current = false
      setPending(false)
    }
  }, [eventId, online])

  useEffect(() => {
    if (!cameraRequested || !scannerFeatureEnabled || !entryEnabled || !online || !videoRef.current) return undefined
    let active = true
    setCameraError('')
    setCameraReady(false)

    async function startReader() {
      try {
        const { BrowserQRCodeReader } = await import('@zxing/browser')
        if (!active || !videoRef.current) return
        const reader = new BrowserQRCodeReader()
        const controls = await reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' } } },
          videoRef.current,
          (result) => {
            if (active && result) processPayload(result.getText())
          },
        )
        if (!active) {
          controls.stop()
          return
        }
        controlsRef.current = controls
        setCameraReady(true)
      } catch (error) {
        if (!active) return
        setCameraError(error.message || 'Camera access failed. Check browser permissions and try again.')
        setCameraReady(false)
      }
    }

    startReader()

    return () => {
      active = false
      controlsRef.current?.stop()
      controlsRef.current = null
      setCameraReady(false)
    }
  }, [cameraRequested, entryEnabled, online, processPayload])

  function startCamera() {
    if (!scannerFeatureEnabled || !entryEnabled || !online || !eventId || !['ADMIN', 'SCANNER'].includes(role)) return
    setCameraError('')
    if (!audioContextRef.current) {
      const AudioContextConstructor = window.AudioContext || window.webkitAudioContext
      if (AudioContextConstructor) audioContextRef.current = new AudioContextConstructor()
    }
    audioContextRef.current?.resume().catch(() => {})
    setCameraRequested(true)
  }

  function stopCamera() {
    setCameraRequested(false)
    controlsRef.current?.stop()
    controlsRef.current = null
    setCameraReady(false)
  }

  function retrySameTicket() {
    lastPayloadRef.current = ''
    setScanResult(null)
  }

  const presentation = scanResult ? resultPresentation[scanResult.result] : null
  const ResultIcon = presentation?.icon
  const scannerCanRun = scannerFeatureEnabled && entryEnabled && online
  const screenTone = presentation ? `result-screen-${presentation.tone}` : scanResult?.result === 'NETWORK_ERROR' ? 'result-screen-network-error' : ''

  return (
    <div className={`entry-scanner-layout ${screenTone}`}>
      <div className="entry-scanner-title">
        <div><div className="page-kicker"><span className="kicker-line" /> ENTRY CONTROL</div><h1>Entry scanner</h1><p>Christmas After Dark · 26 December 2026</p></div>
        <span className={`scanner-connection ${online ? 'is-connected' : 'is-disconnected'}`}>{online ? <Signal size={14} /> : <SignalZero size={14} />}{online ? 'ONLINE' : 'OFFLINE'}</span>
      </div>

      {!scannerFeatureEnabled && <div className="scanner-lock-notice"><LockKeyhole size={17} /><span>Live scanning is disabled by configuration until backend migrations and security testing are complete.</span></div>}
      {!entryEnabled && scannerFeatureEnabled && <div className="scanner-lock-notice"><LockKeyhole size={17} /><span>Event entry is closed or the server has not confirmed that scanning is enabled.</span></div>}
      {!online && <div className="scanner-network-error" role="alert"><SignalZero size={16} />Network connection lost. Tickets cannot be validated offline.</div>}

      <div className="entry-scanner-grid">
        <section className="entry-camera-panel">
          <div className={`entry-video-frame ${scanResult && presentation ? `result-${presentation.tone}` : ''}`}>
            <video ref={videoRef} className={cameraReady ? 'is-visible' : ''} muted playsInline aria-label="Rear camera QR scanner" />
            {!cameraReady && <div className="entry-camera-placeholder"><Camera size={28} /><strong>{scannerCanRun ? 'Camera ready' : 'Scanner locked'}</strong><span>{scannerCanRun ? 'Start the rear camera to scan QR passes.' : 'The scanner only runs after the secure service is confirmed active.'}</span></div>}
            <div className="entry-scan-frame" aria-hidden="true"><i /><i /><i /><i /></div>
            {pending && <div className="entry-camera-pending"><LoaderCircle size={16} /> Checking with server…</div>}
          </div>
          <div className="entry-camera-actions">
            {!cameraRequested
              ? <Button icon={Camera} disabled={!scannerCanRun || !eventId || !['ADMIN', 'SCANNER'].includes(role)} onClick={startCamera}>Start rear camera</Button>
              : <Button variant="secondary" icon={LockKeyhole} onClick={stopCamera}>Stop camera</Button>}
            <span className="entry-scanner-staff">{user?.email || 'Authenticated scanner'} · {role}</span>
          </div>
          {cameraError && <div className="scanner-network-error" role="alert"><AlertTriangle size={16} />{cameraError}</div>}
          {!window.isSecureContext && <div className="scanner-network-error" role="status">Camera access requires HTTPS or localhost.</div>}
          <p className="scanner-camera-note">Keep the QR code centered. The camera processes codes continuously; repeated callbacks are ignored while the server is checking.</p>
        </section>

        <aside className="entry-scanner-side">
          <section className={`entry-result-card ${presentation ? `result-${presentation.tone}` : ''} ${scanResult?.result === 'NETWORK_ERROR' ? 'result-network-error' : ''}`} aria-live="polite">
            <div className="entry-result-icon">{ResultIcon ? <ResultIcon size={28} /> : scanResult?.result === 'NETWORK_ERROR' ? <AlertTriangle size={27} /> : <QrCode size={25} />}</div>
            <span className="entry-result-eyebrow">{pending ? 'SERVER VALIDATION' : scanResult ? 'LATEST RESULT' : 'READY TO SCAN'}</span>
            <h2>{pending ? 'Checking ticket…' : presentation?.title || (scanResult?.result === 'NETWORK_ERROR' ? 'NOT VERIFIED' : 'Waiting for a QR pass')}</h2>
            <p>{pending ? 'No entry is approved until the server confirms the result.' : presentation?.detail || scanResult?.message || 'Place a ticket QR code in the camera frame.'}</p>
            {scanResult?.public_ticket_id && <div className="entry-result-ticket"><span>TICKET ID</span><strong>{scanResult.public_ticket_id}</strong></div>}
            {scanResult?.serial_number != null && <div className="entry-result-ticket"><span>SERIAL NUMBER</span><strong>SL. NO. {String(scanResult.serial_number).padStart(4, '0')}</strong></div>}
            {scanResult?.scanned_at && <div className="entry-result-time"><span>SCAN TIME</span><strong>{new Date(scanResult.scanned_at).toLocaleTimeString()}</strong></div>}
            {scanResult?.result === 'NETWORK_ERROR' && <Button variant="secondary" icon={QrCode} onClick={retrySameTicket}>Retry this ticket</Button>}
          </section>

          <section className="entry-attendance-card">
            <span className="entry-result-eyebrow">LIVE ATTENDANCE</span>
            <strong>{attendance == null ? '—' : attendance.toLocaleString()}</strong>
            <span>approved entries</span>
            <small>Updates every 5 seconds from the event server.</small>
          </section>
          <div className="entry-security-note"><LockKeyhole size={16} /><span>Ticket tokens are hashed on-device. Only the authenticated atomic redemption RPC can approve entry.</span></div>
        </aside>
      </div>
    </div>
  )
}

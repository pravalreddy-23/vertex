import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Camera, CircleCheck, CircleX, Flashlight, LoaderCircle, Signal, SignalZero } from 'lucide-react'
import { supabase } from '../lib/supabase'

const unavailableMessage = 'Scanner access unavailable. Contact the event organizer.'

function sha256Hex(value) {
  return crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
    .then((digest) => Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join(''))
}

export default function StandaloneScanner({ theme }) {
  const videoRef = useRef(null)
  const controlsRef = useRef(null)
  const inFlightRef = useRef(false)
  const lastPayloadRef = useRef('')
  const sessionRef = useRef('')
  const resultTimerRef = useRef(null)
  const [authorized, setAuthorized] = useState(false)
  const [cameraRequested, setCameraRequested] = useState(false)
  const [cameraReady, setCameraReady] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState(null)
  const [online, setOnline] = useState(navigator.onLine)

  useEffect(() => {
    const params = new URLSearchParams(window.location.hash.slice(1))
    const token = params.get('t')
    if (window.location.hash) window.history.replaceState({}, '', '/scan')
    if (!token) {
      window.setTimeout(() => setConnectionError(unavailableMessage), 0)
      return
    }
    let active = true
    async function exchange() {
      try {
        if (!supabase) throw new Error(unavailableMessage)
        const { data, error } = await supabase.functions.invoke('exchange-scanner-link', { body: { token } })
        if (error || !data?.sessionToken) throw new Error(error?.message || unavailableMessage)
        if (!active) return
        sessionRef.current = data.sessionToken
        setAuthorized(true)
        setCameraRequested(true)
      } catch {
        if (active) setConnectionError(unavailableMessage)
      }
    }
    exchange()
    return () => { active = false }
  }, [])

  useEffect(() => {
    const update = () => setOnline(navigator.onLine)
    window.addEventListener('online', update)
    window.addEventListener('offline', update)
    return () => {
      window.removeEventListener('online', update)
      window.removeEventListener('offline', update)
    }
  }, [])

  useEffect(() => {
    function pauseOnHidden() {
      if (document.hidden) {
        controlsRef.current?.stop()
      } else if (cameraRequested && authorized) {
        setCameraRequested(false)
        window.setTimeout(() => setCameraRequested(true), 0)
      }
    }
    document.addEventListener('visibilitychange', pauseOnHidden)
    return () => document.removeEventListener('visibilitychange', pauseOnHidden)
  }, [cameraRequested, authorized])

  const processPayload = useCallback(async (payload) => {
    if (!authorized || inFlightRef.current || payload === lastPayloadRef.current) return
    inFlightRef.current = true
    lastPayloadRef.current = payload
    setPending(true)
    setResult(null)
    window.clearTimeout(resultTimerRef.current)
    try {
      if (!navigator.onLine) throw new Error('CONNECTION_ERROR')
      const qrHash = await sha256Hex(payload)
      const { data, error } = await supabase.functions.invoke('redeem-scanner', {
        body: { sessionToken: sessionRef.current, qrTokenHashHex: qrHash },
      })
      if (error) throw new Error(error.context?.status === 429 ? 'RATE_LIMITED' : 'CONNECTION_ERROR')
      const scan = Array.isArray(data?.result) ? data.result[0] : data?.result
      if (!scan?.result) throw new Error('CONNECTION_ERROR')
      setResult(scan)
      if (scan.result === 'APPROVED') navigator.vibrate?.([90, 50, 90])
      else navigator.vibrate?.([220])
      resultTimerRef.current = window.setTimeout(() => setResult(null), 2500)
    } catch (error) {
      setResult({ result: error.message === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'CONNECTION_ERROR' })
    } finally {
      inFlightRef.current = false
      setPending(false)
    }
  }, [authorized])

  function retryTicket() {
    lastPayloadRef.current = ''
    setResult(null)
  }

  useEffect(() => {
    if (!cameraRequested || !authorized || !online || !videoRef.current) return undefined
    let active = true
    async function start() {
      try {
        const { BrowserQRCodeReader } = await import('@zxing/browser')
        if (!active) return
        const reader = new BrowserQRCodeReader()
        const controls = await reader.decodeFromConstraints(
          { audio: false, video: { facingMode: { ideal: 'environment' } } },
          videoRef.current,
          (decoded) => decoded && processPayload(decoded.getText()),
        )
        if (!active) controls.stop()
        else {
          controlsRef.current = controls
          const track = videoRef.current?.srcObject?.getVideoTracks?.()[0]
          setTorchAvailable(Boolean(track?.getCapabilities?.().torch))
          setCameraReady(true)
        }
      } catch (error) {
        if (active) setCameraError(error.message || 'Camera access failed.')
      }
    }
    start()
    return () => {
      active = false
      controlsRef.current?.stop()
      controlsRef.current = null
      setCameraReady(false)
    }
  }, [cameraRequested, authorized, online, processPayload])

  async function toggleTorch() {
    const track = videoRef.current?.srcObject?.getVideoTracks?.()[0]
    if (!track || !torchAvailable) return
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] })
      setTorchOn((value) => !value)
    } catch {
      setCameraError('The flashlight could not be changed on this device.')
    }
  }

  const presentation = result?.result === 'APPROVED'
    ? { title: 'ENTRY APPROVED', icon: CircleCheck, serial: result.serial_number, detail: 'Successful entry confirmation.' }
      : result?.result === 'ALREADY_USED'
      ? { title: 'ALREADY SCANNED', icon: AlertTriangle, serial: result.serial_number, detail: result.original_scan_at ? `Previously scanned ${new Date(result.original_scan_at).toLocaleTimeString()}.` : 'This ticket has already been scanned.' }
      : result?.result === 'REVOKED'
        ? { title: 'REVOKED TICKET', icon: CircleX, serial: result.serial_number, detail: 'Entry denied.' }
        : result?.result === 'INVALID'
          ? { title: 'INVALID TICKET', icon: CircleX, serial: null, detail: 'Entry denied.' }
          : result?.result === 'ENTRY_CLOSED'
            ? { title: 'ENTRY CLOSED', icon: AlertTriangle, serial: null, detail: 'Entry has not been enabled.' }
                : result?.result === 'RATE_LIMITED'
                  ? { title: 'SLOW DOWN', icon: AlertTriangle, serial: null, detail: 'This scanner has reached its short-term request limit. Wait briefly before scanning again.' }
            : result?.result === 'CONNECTION_ERROR'
              ? { title: 'CONNECTION ERROR', icon: AlertTriangle, serial: null, detail: 'Ticket could not be verified. No entry was approved.' }
              : null
  const Icon = presentation?.icon

  if (connectionError) {
    return <main className={`standalone-scanner theme-${theme}`}><div className="standalone-unavailable"><AlertTriangle size={28} /><p>{connectionError}</p></div></main>
  }

  return (
    <main className={`standalone-scanner theme-${theme}`}>
      <header className="standalone-header">
        <img src="/vertex-logo.jpeg" alt="" />
        <span className={online ? 'is-online' : 'is-offline'}>{online ? <Signal size={13} /> : <SignalZero size={13} />} {online ? 'CONNECTED' : 'OFFLINE'}</span>
      </header>
      <section className="standalone-camera">
        <video ref={videoRef} muted playsInline aria-label="Rear camera scanner" />
        <div className="standalone-frame" aria-hidden="true"><i /><i /><i /><i /></div>
        {pending && <div className="standalone-pending"><LoaderCircle size={18} /> Checking server</div>}
        {!cameraReady && <button className="standalone-start" onClick={() => setCameraRequested(true)}><Camera size={20} /> Start Camera</button>}
        {cameraReady && torchAvailable && <button className={`standalone-flash ${torchOn ? 'is-on' : ''}`} onClick={toggleTorch} aria-label="Toggle flashlight"><Flashlight size={20} /></button>}
      </section>
      {cameraError && <p className="standalone-error">{cameraError}</p>}
      {presentation && (
        <section className={`standalone-result result-${result.result.toLowerCase()}`} aria-live="polite">
          {Icon && <Icon size={32} />}
          <strong>{presentation.title}</strong>
          {presentation.serial != null && <span>Serial {String(presentation.serial).padStart(4, '0')}</span>}
          <p>{presentation.detail}</p>
          {result.result === 'CONNECTION_ERROR' && <button className="standalone-retry" onClick={retryTicket}>Retry verification</button>}
        </section>
      )}
    </main>
  )
}

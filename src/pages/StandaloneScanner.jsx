import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, Camera, CircleCheck, CircleX, Flashlight, LoaderCircle, Signal, SignalZero } from 'lucide-react'
import { supabase } from '../lib/supabase'

const unavailableMessage = 'Scanner access unavailable. Contact the event organizer.'
const scanIntervalMs = 75
const scanRegionRatio = 0.72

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
  const [cameraRequested, setCameraRequested] = useState(() => Boolean(new URLSearchParams(window.location.hash.slice(1)).get('t')))
  const [cameraReady, setCameraReady] = useState(false)
  const [torchAvailable, setTorchAvailable] = useState(false)
  const [torchOn, setTorchOn] = useState(false)
  const [cameraError, setCameraError] = useState('')
  const [connectionError, setConnectionError] = useState('')
  const [pending, setPending] = useState(false)
  const [result, setResult] = useState(null)
  const [scanMetrics, setScanMetrics] = useState(null)
  const [startupMetrics, setStartupMetrics] = useState({})
  const [online, setOnline] = useState(navigator.onLine)
  const firstQrDetectedRef = useRef(false)
  const navigationStartedAtRef = useRef(window.performance.getEntriesByType('navigation')[0]?.startTime ?? 0)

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
      const exchangeStartedAt = window.performance.now()
      try {
        if (!supabase) throw new Error(unavailableMessage)
        const { data, error } = await supabase.functions.invoke('exchange-scanner-link', { body: { token } })
        if (error || !data?.sessionToken) throw new Error(error?.message || unavailableMessage)
        if (!active) return
        sessionRef.current = data.sessionToken
      } catch {
        if (active) {
          setConnectionError(unavailableMessage)
          setCameraRequested(false)
        }
      } finally {
        if (active) {
          setStartupMetrics((previous) => ({ ...previous, linkExchangeMs: Math.round(window.performance.now() - exchangeStartedAt) }))
        }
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
      } else if (cameraRequested) {
        setCameraRequested(false)
        window.setTimeout(() => setCameraRequested(true), 0)
      }
    }
    document.addEventListener('visibilitychange', pauseOnHidden)
    return () => document.removeEventListener('visibilitychange', pauseOnHidden)
  }, [cameraRequested])

  const processPayload = useCallback(async (payload, detectionMs) => {
    if (!sessionRef.current || inFlightRef.current || payload === lastPayloadRef.current) return
    inFlightRef.current = true
    lastPayloadRef.current = payload
    setScanMetrics((previous) => ({ ...previous, detectionMs: Math.round(detectionMs), verificationMs: null }))
    setPending(true)
    setResult(null)
    window.clearTimeout(resultTimerRef.current)
    try {
      if (!navigator.onLine) throw new Error('CONNECTION_ERROR')
      const qrHash = await sha256Hex(payload)
      const verificationStartedAt = window.performance.now()
      let response
      try {
        response = await supabase.functions.invoke('redeem-scanner', {
          body: { sessionToken: sessionRef.current, qrTokenHashHex: qrHash },
        })
      } finally {
        setScanMetrics((previous) => ({ ...previous, verificationMs: Math.round(window.performance.now() - verificationStartedAt) }))
      }
      const { data, error } = response
      if (error) throw new Error(error.context?.status === 429 ? 'RATE_LIMITED' : 'CONNECTION_ERROR')
      setScanMetrics((previous) => ({
        ...previous,
        rpcMs: Number.isFinite(data?.timings?.rpcMs) ? Math.round(data.timings.rpcMs) : null,
      }))
      const scan = Array.isArray(data?.result) ? data.result[0] : data?.result
      if (!scan?.result) throw new Error('CONNECTION_ERROR')
      setResult(scan)
      if (scan.result === 'APPROVED' && 'BroadcastChannel' in window) {
        const channel = new BroadcastChannel('vertex-event-inventory')
        channel.postMessage({ type: 'ticket-scan' })
        channel.close()
      }
      if (scan.result === 'APPROVED') navigator.vibrate?.([90, 50, 90])
      else navigator.vibrate?.([220])
      resultTimerRef.current = window.setTimeout(() => setResult(null), 2500)
    } catch (error) {
      setResult({ result: error.message === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'CONNECTION_ERROR' })
    } finally {
      inFlightRef.current = false
      setPending(false)
    }
  }, [])

  function retryTicket() {
    lastPayloadRef.current = ''
    setResult(null)
  }

  useEffect(() => {
    if (!cameraRequested || !online || !videoRef.current) return undefined
    let active = true
    let timerId
    let stream
    let detector
    let reader
    async function start() {
      try {
        async function loadZxingReader() {
          const { BrowserQRCodeReader } = await import('@zxing/browser')
          reader = new BrowserQRCodeReader()
        }

        const engineStartedAt = window.performance.now()
        const engineReady = (async () => {
          let supportedFormats = []
          if (typeof window.BarcodeDetector?.getSupportedFormats === 'function') {
            try {
              supportedFormats = await window.BarcodeDetector.getSupportedFormats()
            } catch {
              supportedFormats = []
            }
          }
          if (supportedFormats.includes('qr_code')) {
            try {
              detector = new window.BarcodeDetector({ formats: ['qr_code'] })
            } catch {
              detector = null
            }
          }

          if (!detector) await loadZxingReader()
          setStartupMetrics((previous) => ({
            ...previous,
            engine: detector ? 'BarcodeDetector' : 'ZXing',
            engineSetupMs: Math.round(window.performance.now() - engineStartedAt),
          }))
        })()

        const cameraStartedAt = window.performance.now()
        const cameraReadyPromise = navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: 'environment' },
            width: { ideal: 1280 },
            height: { ideal: 720 },
            frameRate: { ideal: 30, max: 30 },
          },
        }).then((openedStream) => {
          stream = openedStream
          setStartupMetrics((previous) => ({ ...previous, cameraAccessMs: Math.round(window.performance.now() - cameraStartedAt) }))
          if (!active) openedStream.getTracks().forEach((track) => track.stop())
          return openedStream
        })
        const [openedStream] = await Promise.all([cameraReadyPromise, engineReady])
        stream = openedStream
        if (!active) {
          stream.getTracks().forEach((track) => track.stop())
          return
        }
        const video = videoRef.current
        video.srcObject = stream
        const videoStartedAt = window.performance.now()
        await video.play()
        setStartupMetrics((previous) => ({ ...previous, videoStartupMs: Math.round(window.performance.now() - videoStartedAt) }))
        const track = stream.getVideoTracks()[0]
        const capabilities = track.getCapabilities?.()
        if (capabilities?.focusMode?.includes('continuous')) {
          const focusStartedAt = window.performance.now()
          try {
            track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] })
              .then(() => setStartupMetrics((previous) => ({ ...previous, focusSetupMs: Math.round(window.performance.now() - focusStartedAt) })))
              .catch(() => setStartupMetrics((previous) => ({ ...previous, focusSetupMs: null })))
          } catch {
            setStartupMetrics((previous) => ({ ...previous, focusSetupMs: null }))
          }
        } else {
          setStartupMetrics((previous) => ({ ...previous, focusSetupMs: null }))
        }
        setTorchAvailable(Boolean(capabilities?.torch))

        const canvas = document.createElement('canvas')
        canvas.width = 512
        canvas.height = 512
        const context = canvas.getContext('2d', { willReadFrequently: true })
        if (!context) throw new Error('QR scanner could not initialize.')
        setCameraReady(true)

        async function scanFrame() {
          if (!active) return
          if (video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA && video.videoWidth && video.videoHeight) {
            const side = Math.min(video.videoWidth, video.videoHeight) * scanRegionRatio
            const left = (video.videoWidth - side) / 2
            const top = (video.videoHeight - side) / 2
            const detectionStartedAt = window.performance.now()
            let payload
            try {
              context.drawImage(video, left, top, side, side, 0, 0, canvas.width, canvas.height)
              if (detector) {
                try {
                  const codes = await detector.detect(canvas)
                  payload = codes.find((code) => code.rawValue)?.rawValue
                } catch {
                  detector = null
                  await loadZxingReader()
                  setStartupMetrics((previous) => ({ ...previous, engine: 'ZXing fallback' }))
                }
              }
              if (!detector && reader) {
                try {
                  payload = reader.decodeFromCanvas(canvas).getText()
                } catch (error) {
                  if (!['NotFoundException', 'ChecksumException', 'FormatException'].includes(error?.name)) throw error
                }
              }
              if (payload) {
                const detectionMs = window.performance.now() - detectionStartedAt
                if (!firstQrDetectedRef.current) {
                  firstQrDetectedRef.current = true
                  setStartupMetrics((previous) => ({
                    ...previous,
                    firstQrFromOpenMs: Math.round(window.performance.now() - navigationStartedAtRef.current),
                  }))
                }
                processPayload(payload, detectionMs)
              }
            } catch (error) {
              if (active) setCameraError(error.message || 'QR scanning failed.')
            }
          }
          if (active) timerId = window.setTimeout(scanFrame, scanIntervalMs)
        }
        scanFrame()
        controlsRef.current = {
          stop() {
            active = false
            window.clearTimeout(timerId)
            stream?.getTracks().forEach((track) => track.stop())
            if (videoRef.current) videoRef.current.srcObject = null
          },
        }
      } catch (error) {
        const shouldReportError = active
        active = false
        stream?.getTracks().forEach((track) => track.stop())
        if (shouldReportError) {
          setCameraRequested(false)
          setCameraReady(false)
          setCameraError(error.message || 'Camera access failed.')
        }
      }
    }
    start()
    return () => {
      active = false
      window.clearTimeout(timerId)
      controlsRef.current?.stop()
      controlsRef.current = null
      stream?.getTracks().forEach((track) => track.stop())
      setCameraReady(false)
    }
  }, [cameraRequested, online, processPayload])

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
        {pending && <div className="standalone-pending"><LoaderCircle size={18} /> Verifying ticket</div>}
        {!cameraReady && (cameraRequested
          ? <div className="standalone-pending"><LoaderCircle size={18} /> Starting camera</div>
          : <button className="standalone-start" onClick={() => setCameraRequested(true)}><Camera size={20} /> Start Camera</button>)}
        {cameraReady && torchAvailable && <button className={`standalone-flash ${torchOn ? 'is-on' : ''}`} onClick={toggleTorch} aria-label="Toggle flashlight"><Flashlight size={20} /></button>}
      </section>
      {scanMetrics && (
        <p className="standalone-performance" aria-live="polite">
          QR detection {scanMetrics.detectionMs} ms
          {scanMetrics.verificationMs != null && ` · Round trip ${scanMetrics.verificationMs} ms`}
          {scanMetrics.rpcMs != null && ` · Database RPC ${scanMetrics.rpcMs} ms`}
        </p>
      )}
      {Object.keys(startupMetrics).length > 0 && (
        <p className="standalone-performance" aria-live="polite">
          Startup: link {startupMetrics.linkExchangeMs ?? '…'} ms · engine {startupMetrics.engine ?? '…'} ({startupMetrics.engineSetupMs ?? '…'} ms) · camera {startupMetrics.cameraAccessMs ?? '…'} ms · video {startupMetrics.videoStartupMs ?? '…'} ms · focus setup {startupMetrics.focusSetupMs === null ? 'n/a' : startupMetrics.focusSetupMs ?? '…'} ms · first QR from open {startupMetrics.firstQrFromOpenMs ?? '…'} ms
        </p>
      )}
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

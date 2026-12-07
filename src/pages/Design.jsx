import { useEffect, useRef, useState } from 'react'
import { ImagePlus, Move, RotateCcw, Upload, X } from 'lucide-react'
import QRCode from 'qrcode'
import { Button, Notice, Panel } from '../components/UI'
import { saveCloudTicketTemplate, uploadTicketArtwork } from '../data/eventApi'
import {
  getRenderedTicketPosition,
  getSerialLayout,
  getTemplatePositionFromRendered,
  getTicketAspectRatio,
  saveTicketTemplate,
} from '../utils/ticketExport'

const defaultPositions = {
  qr: { x: 78, y: 58 },
  serial: { x: 8, y: 56 },
}
const elements = [
  { key: 'qr', label: 'QR code' },
  { key: 'serial', label: 'Serial number' },
]
const resizeCorners = [
  { name: 'top-left', x: -1, y: -1 },
  { name: 'top-right', x: 1, y: -1 },
  { name: 'bottom-left', x: -1, y: 1 },
  { name: 'bottom-right', x: 1, y: 1 },
]
const previewQrPayload = 'vertex-events://preview/not-a-ticket'
const HEX_COLOR_PATTERN = /^#[0-9a-f]{6}$/i

function readImageDimensions(source) {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight })
    image.onerror = () => reject(new Error('The uploaded artwork could not be decoded.'))
    image.src = source
  })
}

function clamp(value, minimum, maximum) {
  return Math.min(maximum, Math.max(minimum, value))
}

export default function Design({ tickets, ticketTemplate, onTemplateChange, templateLoading }) {
  const template = ticketTemplate
  const [selectedArtwork, setSelectedArtwork] = useState(null)
  const [selected, setSelected] = useState('qr')
  const [templateError, setTemplateError] = useState('')
  const [templateMessage, setTemplateMessage] = useState('')
  const [savingTemplate, setSavingTemplate] = useState(false)
  const [qrData, setQrData] = useState('')
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 })
  const fileInput = useRef(null)
  const canvasRef = useRef(null)
  const serialColorInput = useRef(null)
  const dragRef = useRef(null)
  const sample = tickets[0]
  const sampleTicket = sample || { serialNumber: 1 }
  const serialLayout = getSerialLayout(sampleTicket, template)

  const artwork = selectedArtwork || (template.artworkPath || template.artworkDataUrl
    ? { name: 'Saved artwork', size: 0, type: 'image/*' }
    : null)

  useEffect(() => {
    let active = true
    QRCode.toDataURL(previewQrPayload, { width: 256, margin: 4, errorCorrectionLevel: 'H', color: { dark: '#111111', light: '#ffffff' } })
      .then((result) => { if (active) setQrData(result) })
      .catch(() => { if (active) setQrData('') })
    return () => { active = false }
  }, [])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || typeof ResizeObserver === 'undefined') return undefined
    const observer = new ResizeObserver(([entry]) => {
      setCanvasSize({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(canvas)
    return () => observer.disconnect()
  }, [])

  function updateTemplate(patch) {
    const updated = { ...template, ...patch }
    try {
      saveTicketTemplate(updated)
      onTemplateChange(updated)
      setTemplateError('')
      setTemplateMessage('')
      return true
    } catch (error) {
      setTemplateError(`Template could not be updated: ${error.message}`)
      return false
    }
  }

  async function setArtworkFile(file) {
    if (templateLoading) return
    if (!file) {
      updateTemplate({ artworkDataUrl: null, artworkPath: null, artworkWidth: null, artworkHeight: null })
      setSelectedArtwork(null)
      return
    }
    const supported = ['image/png', 'image/jpeg', 'image/webp']
    if (!supported.includes(file.type)) {
      window.alert('Please choose a PNG, JPG, JPEG or WEBP file.')
      return
    }
    let artworkDataUrl
    try {
      if (file.size > 10 * 1024 * 1024) throw new Error('Choose an image no larger than 10 MB.')
      artworkDataUrl = URL.createObjectURL(file)
      const dimensions = await readImageDimensions(artworkDataUrl)
      const artworkPath = await uploadTicketArtwork(file)
      const saved = updateTemplate({
        artworkDataUrl,
        artworkPath,
        artworkWidth: dimensions.width,
        artworkHeight: dimensions.height,
        resolution: dimensions.width >= 3840 && dimensions.height >= 2160 ? template.resolution : 1920,
      })
      if (saved) setSelectedArtwork(file)
      else URL.revokeObjectURL(artworkDataUrl)
    } catch (error) {
      if (artworkDataUrl) URL.revokeObjectURL(artworkDataUrl)
      setTemplateError(error.message)
    }
  }

  function movePosition(axis, value) {
    const qrPadding = template.qrHeightRatio * (axis === 'x' ? 28.125 : 50)
    const minimum = selected === 'qr' ? qrPadding : axis === 'y' ? serialLayout.minY : 0
    const maximum = selected === 'qr'
      ? 100 - qrPadding
      : axis === 'y' ? serialLayout.maxY : serialLayout.maxX
    const normalizedValue = clamp(Number(value), minimum, maximum)
    updateTemplate({
      positions: {
        ...template.positions,
        [selected]: { ...template.positions[selected], [axis]: normalizedValue },
      },
    })
  }

  function beginPointer(event, key, mode = 'move', corner = null) {
    if (templateLoading) return
    event.preventDefault()
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    setSelected(key)
    dragRef.current = {
      pointerId: event.pointerId,
      target: event.currentTarget,
      key,
      mode,
      corner,
      startX: event.clientX,
      startY: event.clientY,
      startTemplate: template,
      latestTemplate: template,
      moved: false,
    }
  }

  function handlePointerMove(event) {
    const drag = dragRef.current
    const canvas = canvasRef.current
    if (!drag || drag.pointerId !== event.pointerId || !canvas) return
    const rect = canvas.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const deltaX = ((event.clientX - drag.startX) / rect.width) * 100
    const deltaY = ((event.clientY - drag.startY) / rect.height) * 100
    const original = drag.startTemplate
    let updated

    if (drag.key === 'qr' && drag.mode === 'resize') {
      const corner = drag.corner || { x: 1, y: 1 }
      const ratioDelta = ((deltaX * getTicketAspectRatio(original) * corner.x / 100) + (deltaY * corner.y / 100)) / 2
      const qrHeightRatio = clamp(original.qrHeightRatio + ratioDelta, 0.2, 0.45)
      const xPadding = qrHeightRatio * 28.125
      const yPadding = qrHeightRatio * 50
      updated = {
        ...original,
        qrHeightRatio,
        positions: {
          ...original.positions,
          qr: {
            x: clamp(original.positions.qr.x, xPadding, 100 - xPadding),
            y: clamp(original.positions.qr.y, yPadding, 100 - yPadding),
          },
        },
      }
    } else {
      const qrPaddingX = original.qrHeightRatio * 28.125
      const qrPaddingY = original.qrHeightRatio * 50
      const originalSerial = getSerialLayout(sampleTicket, original)
      const minX = drag.key === 'qr' ? qrPaddingX : 0
      const maxX = drag.key === 'qr' ? 100 - qrPaddingX : originalSerial.maxX
      const minY = drag.key === 'qr' ? qrPaddingY : originalSerial.minY
      const maxY = drag.key === 'qr' ? 100 - qrPaddingY : originalSerial.maxY
      const renderedStart = getRenderedTicketPosition(original.positions[drag.key], original)
      const templatePosition = getTemplatePositionFromRendered({
        x: renderedStart.x + deltaX,
        y: renderedStart.y + deltaY,
      }, original)
      updated = {
        ...original,
        positions: {
          ...original.positions,
          [drag.key]: {
            x: clamp(templatePosition.x, minX, maxX),
            y: clamp(templatePosition.y, minY, maxY),
          },
        },
      }
    }

    drag.moved = drag.moved || Math.abs(deltaX) > 0.01 || Math.abs(deltaY) > 0.01
    drag.latestTemplate = updated
    onTemplateChange(updated)
  }

  function finishPointer(event) {
    const drag = dragRef.current
    if (!drag || drag.pointerId !== event.pointerId) return
    dragRef.current = null
    if (drag.moved) updateTemplate(drag.latestTemplate)
  }

  async function saveTemplate() {
    if (savingTemplate || templateLoading) return
    setSavingTemplate(true)
    setTemplateError('')
    setTemplateMessage('')
    try {
      let templateToSave = template
      if (template.artworkDataUrl && !template.artworkPath) {
        const response = await fetch(template.artworkDataUrl)
        if (!response.ok) throw new Error('Locally saved artwork could not be read for upload.')
        const image = await response.blob()
        const file = new File([image], 'ticket-artwork', { type: image.type })
        const artworkPath = await uploadTicketArtwork(file)
        templateToSave = { ...template, artworkPath }
        updateTemplate({ artworkPath })
      }
      await saveCloudTicketTemplate(templateToSave)
      setTemplateMessage('Shared ticket template saved for authorized organizers.')
    } catch (error) {
      setTemplateError(`Shared template could not be saved: ${error.message}`)
    } finally {
      setSavingTemplate(false)
    }
  }

  const templatePositions = {
    ...defaultPositions,
    ...template.positions,
    serial: { x: serialLayout.x, y: serialLayout.y },
  }
  const positions = {
    qr: getRenderedTicketPosition(templatePositions.qr, template),
    serial: getRenderedTicketPosition(templatePositions.serial, template),
  }
  const ticketAspectRatio = getTicketAspectRatio(template)
  const artworkAspectRatio = template.artworkWidth && template.artworkHeight
    ? template.artworkWidth / template.artworkHeight
    : null
  const artworkNeedsFit = artworkAspectRatio != null && Math.abs(artworkAspectRatio - 16 / 9) > 0.02
  const qrPaddingX = template.qrHeightRatio * 28.125
  const qrPaddingY = template.qrHeightRatio * 50
  const serialFontSize = (canvasSize.height || canvasSize.width * 9 / 16) * template.serialFontSizeRatio

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> PERSONALIZE</div><h1>Ticket design</h1><p>Your artwork, a one-of-a-kind pass.</p></div>
        <div><Button variant="secondary" icon={RotateCcw} disabled={templateLoading} onClick={() => updateTemplate({ positions: defaultPositions })}>Reset positions</Button>{' '}<Button icon={Upload} disabled={templateLoading || savingTemplate} onClick={saveTemplate}>{savingTemplate ? 'Saving…' : 'Save shared template'}</Button></div>
      </div>
      <Notice>Artwork uploads to private event storage. Save the shared template to make this design available on other organizer devices; ticket IDs and QR contents are never changed by design edits.</Notice>
      <div className="design-layout">
        <Panel title="Artwork & placement" eyebrow="DESIGN WORKSPACE" className="design-controls">
          <div className="upload-area" onClick={() => !templateLoading && fileInput.current?.click()} onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); void setArtworkFile(event.dataTransfer.files?.[0]) }}>
            <input ref={fileInput} type="file" accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp" onChange={(event) => { void setArtworkFile(event.target.files?.[0]); event.target.value = '' }} disabled={templateLoading} hidden />
            <div className="upload-icon"><ImagePlus size={20} /></div>
            <strong>{artwork ? artwork.name : 'Drop your artwork here'}</strong>
            <span>{artwork ? `${artwork.size ? `${(artwork.size / 1024 / 1024).toFixed(2)} MB · ` : ''}Private shared artwork` : 'or click to browse · PNG, JPG, JPEG or WEBP · max 10 MB'}</span>
            <Button variant="secondary" icon={Upload} disabled={templateLoading} onClick={(event) => { event.stopPropagation(); fileInput.current?.click() }}>{artwork ? 'Replace artwork' : 'Choose file'}</Button>
          </div>

          <div className="position-editor">
            <div className="position-heading"><div><span className="eyebrow">POSITION ELEMENTS</span><p>Drag the preview; saved positions remain normalized to the original 16:9 design canvas.</p></div><Move size={17} /></div>
            <div className="element-picker">{elements.map((element) => <button key={element.key} disabled={templateLoading} className={selected === element.key ? 'picked' : ''} onClick={() => setSelected(element.key)}>{element.label}</button>)}</div>
            <label className="position-slider"><span>Horizontal position <strong>{templatePositions[selected].x.toFixed(1)}%</strong></span><input type="range" disabled={templateLoading} min={selected === 'qr' ? qrPaddingX : 0} max={selected === 'qr' ? 100 - qrPaddingX : serialLayout.maxX} step="0.1" value={templatePositions[selected].x} onChange={(event) => movePosition('x', event.target.value)} /></label>
            <label className="position-slider"><span>Vertical position <strong>{templatePositions[selected].y.toFixed(1)}%</strong></span><input type="range" disabled={templateLoading} min={selected === 'qr' ? qrPaddingY : serialLayout.minY} max={selected === 'qr' ? 100 - qrPaddingY : serialLayout.maxY} step="0.1" value={templatePositions[selected].y} onChange={(event) => movePosition('y', event.target.value)} /></label>
            {selected === 'qr' && <label className="position-slider"><span>QR size <strong>{Math.round(template.qrHeightRatio * 100)}% of ticket height</strong></span><input type="range" disabled={templateLoading} min="20" max="45" value={Math.round(template.qrHeightRatio * 100)} onChange={(event) => updateTemplate({ qrHeightRatio: Number(event.target.value) / 100 })} /></label>}
            {selected === 'serial' && (
              <>
                <label className="position-slider"><span>Serial font size <strong>{(template.serialFontSizeRatio * 100).toFixed(1)}% of ticket height</strong></span><input type="range" disabled={templateLoading} min="1.5" max="8" step="0.1" value={template.serialFontSizeRatio * 100} onChange={(event) => updateTemplate({ serialFontSizeRatio: Number(event.target.value) / 100 })} /></label>
                <label className="field-label" htmlFor="serial-color">SERIAL NUMBER COLOR</label>
                <div className="serial-color-controls">
                  <input id="serial-color" type="color" value={template.serialColor} disabled={templateLoading} onChange={(event) => updateTemplate({ serialColor: event.target.value })} />
                  <input ref={serialColorInput} key={template.serialColor} type="text" aria-label="Serial number HEX color" defaultValue={template.serialColor} maxLength="7" spellCheck="false" disabled={templateLoading} onChange={(event) => {
                    const value = event.target.value
                    if (HEX_COLOR_PATTERN.test(value)) updateTemplate({ serialColor: value.toLowerCase() })
                  }} onBlur={() => {
                    if (serialColorInput.current) serialColorInput.current.value = template.serialColor
                  }} />
                </div>
              </>
            )}
            {artworkNeedsFit && (
              <div className="artwork-fit-controls">
                <p>Artwork is {template.artworkWidth} × {template.artworkHeight}; the pass is 1920 × 1080 (16:9).</p>
                <label htmlFor="artwork-fit">Fitting option</label>
                <select id="artwork-fit" disabled={templateLoading} value={template.fit} onChange={(event) => updateTemplate({ fit: event.target.value })}>
                  <option value="contain">Fit entire artwork (no crop)</option>
                  <option value="cover">Fill ticket (crop edges)</option>
                </select>
                <small>{template.fit === 'contain' ? 'The full image is preserved and the exported ticket follows its native proportions.' : 'The frame is filled and edges may be cropped; logos are never stretched.'}</small>
              </div>
            )}
            <label className="field-label" htmlFor="ticket-resolution">EXPORT RESOLUTION</label>
            <select id="ticket-resolution" disabled={templateLoading} value={template.resolution} onChange={(event) => updateTemplate({ resolution: Number(event.target.value) })}>
              <option value={1920}>1920 × 1080 (default)</option>
              <option value={3840} disabled={Boolean(artworkAspectRatio && (template.artworkWidth < 3840 || template.artworkHeight < 2160))}>3840 × 2160 (source artwork must support it)</option>
            </select>
          </div>
          {templateLoading && <p className="design-template-error" role="status">Loading the shared ticket template…</p>}
          {templateError && <p className="design-template-error" role="alert">{templateError}</p>}
          {templateMessage && <p className="design-template-success" role="status">{templateMessage}</p>}
          <div className="design-safety"><span><span className="safety-check">✓</span> QR payload unchanged</span><span><span className="safety-check">✓</span> Ticket IDs unchanged</span></div>
        </Panel>

        <Panel title="Live preview" eyebrow="YOUR TICKET" action={<span className="preview-label"><span /> LIVE</span>} className="design-preview-panel">
          <div
            ref={canvasRef}
            className="ticket-canvas"
            style={{ aspectRatio: ticketAspectRatio }}
            onPointerMove={handlePointerMove}
            onPointerUp={finishPointer}
            onPointerCancel={finishPointer}
            onLostPointerCapture={finishPointer}
          >
            {template.artworkDataUrl ? <img className="ticket-art-background" style={{ objectFit: template.fit }} src={template.artworkDataUrl} alt="Uploaded ticket artwork preview" /> : <div className="ticket-placeholder-art"><div className="placeholder-ring placeholder-ring-a" /><div className="placeholder-ring placeholder-ring-b" /><div className="placeholder-star">✳</div><span className="placeholder-grain">VERTEX · WINTER COLLECTION</span></div>}
            <span
              className={`positioned-ticket-id draggable-ticket-element ${selected === 'serial' ? 'position-highlight' : ''}`}
              style={{ left: `${positions.serial.x}%`, top: `${positions.serial.y}%`, color: template.serialColor, fontSize: `${serialFontSize}px` }}
              onPointerDown={(event) => beginPointer(event, 'serial')}
              role="button"
              tabIndex={0}
              aria-label="Drag serial number"
            >{serialLayout.text}</span>
            <div
              className={`positioned-qr draggable-ticket-element ${selected === 'qr' ? 'position-highlight' : ''}`}
              style={{ left: `${positions.qr.x}%`, top: `${positions.qr.y}%`, width: `${template.qrHeightRatio / ticketAspectRatio * 100}%` }}
              onPointerDown={(event) => beginPointer(event, 'qr')}
              role="button"
              tabIndex={0}
              aria-label="Drag QR code"
            >
              {qrData ? <img src={qrData} alt="Non-production sample QR code" /> : <div className="qr-pattern" aria-hidden="true" />}
              {resizeCorners.map((corner) => (
                <button
                  key={corner.name}
                  type="button"
                  className={`qr-resize-handle qr-resize-${corner.name}`}
                  aria-label={`Resize QR code from ${corner.name}`}
                  disabled={templateLoading}
                  onPointerDown={(event) => beginPointer(event, 'qr', 'resize', corner)}
                />
              ))}
            </div>
          </div>
          <div className="preview-meta"><span><span className="preview-meta-dot" /> {artwork ? 'Uploaded artwork' : 'Preview artwork'}</span><span>{ticketAspectRatio.toFixed(2)}:1 · Individual admission</span></div>
        </Panel>
      </div>
      {artwork && <div className="artwork-selected"><span><ImagePlus size={15} />{artwork.name}</span><button onClick={() => void setArtworkFile(null)} aria-label="Remove uploaded artwork"><X size={15} /></button></div>}
    </div>
  )
}

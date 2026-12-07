import { useEffect, useMemo, useRef, useState } from 'react'
import { AlertTriangle, Archive, Ban, Download, Eye, FileDown, Printer, Search, Settings2, Ticket, Trash2, X } from 'lucide-react'
import { Badge, Button, Notice, Panel } from '../components/UI'
import { formatDate } from '../data/tickets'
import { exportCloudTickets } from '../data/eventApi'
import {
  DEFAULT_PRINT_SETTINGS,
  MIN_PRINT_QR_MM,
  PAPER_SIZES,
  downloadBulkPrintPdf,
  downloadTicket,
  estimateBulkPrintLayout,
  getQrPrintRequirement,
  renderTicket,
} from '../utils/ticketExport'

function getTicketStatus(ticket) {
  const status = String(ticket.status || '').toUpperCase()
  if (status === 'AVAILABLE' || status === 'UNUSED' || status === 'GENERATED') return 'available'
  if (status === 'SOLD') return 'sold'
  if (status === 'USED') return 'used'
  if (status === 'REVOKED') return 'revoked'
  return 'unknown'
}

function getTicketStatusLabel(ticket) {
  const status = getTicketStatus(ticket)
  if (status === 'available') return 'Available'
  if (status === 'sold') return 'Sold'
  if (status === 'used') return 'Used'
  if (status === 'revoked') return 'Revoked'
  return ticket.status || 'Unknown'
}

function getTicketStatusTone(ticket) {
  const status = getTicketStatus(ticket)
  if (status === 'sold') return 'warning'
  return status === 'unknown' ? 'neutral' : status
}

function compareSerialNumber(left, right) {
  return Number(left.serialNumber ?? 0) - Number(right.serialNumber ?? 0)
}

function compareTicketId(left, right) {
  return String(left.id).localeCompare(String(right.id))
}

function compareSerialAscending(left, right) {
  return compareSerialNumber(left, right) || compareTicketId(left, right)
}

function compareGeneratedDate(left, right) {
  const leftTime = Date.parse(left.generatedAt || '')
  const rightTime = Date.parse(right.generatedAt || '')
  const safeLeft = Number.isFinite(leftTime) ? leftTime : 0
  const safeRight = Number.isFinite(rightTime) ? rightTime : 0
  return safeRight - safeLeft
}

function sortTicketList(tickets, mode) {
  return [...tickets].sort((left, right) => {
    if (mode === 'serial-asc') return compareSerialAscending(left, right)
    if (mode === 'serial-desc') return compareSerialNumber(right, left) || compareTicketId(left, right)
    if (mode === 'available-first' || mode === 'used-first') {
      const priority = mode === 'available-first'
        ? { available: 0, sold: 1, used: 2, revoked: 3, unknown: 4 }
        : { used: 0, available: 1, sold: 2, revoked: 3, unknown: 4 }
      return priority[getTicketStatus(left)] - priority[getTicketStatus(right)] || compareSerialAscending(left, right)
    }
    if (mode === 'scanned-desc') {
      const leftTime = Date.parse(left.scannedAt || '')
      const rightTime = Date.parse(right.scannedAt || '')
      const safeLeft = Number.isFinite(leftTime) ? leftTime : -Infinity
      const safeRight = Number.isFinite(rightTime) ? rightTime : -Infinity
      return safeRight - safeLeft || compareSerialAscending(left, right)
    }
    return compareGeneratedDate(left, right) || compareSerialAscending(left, right)
  })
}

function TicketPreview({ ticket, onClose, onDownload }) {
  const [image, setImage] = useState('')
  const [aspectRatio, setAspectRatio] = useState(16 / 9)
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    renderTicket(ticket)
      .then(({ dataUrl, aspectRatio: renderedAspectRatio }) => {
        if (active) {
          setImage(dataUrl)
          setAspectRatio(renderedAspectRatio)
        }
      })
      .catch((renderError) => { if (active) setError(renderError.message || 'Ticket preview could not be created.') })
    return () => { active = false }
  }, [ticket])

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="ticket-modal" role="dialog" aria-modal="true" aria-labelledby="ticket-preview-title">
        <div className="modal-header"><div><span className="eyebrow">INDIVIDUAL PASS</span><h2 id="ticket-preview-title">Ticket preview</h2></div><button className="icon-button" onClick={onClose} aria-label="Close preview"><X size={18} /></button></div>
        <div className="ticket-art-preview" style={{ aspectRatio }} >{image && <img src={image} alt={`Ticket pass serial ${String(ticket.serialNumber ?? 0).padStart(4, '0')}`} />}{error && <span role="alert">{error}</span>}</div>
        <div className="modal-ticket-details"><div><span>Status</span><Badge tone={getTicketStatusTone(ticket)}>{getTicketStatusLabel(ticket)}</Badge></div><div><span>Generated</span><strong>{formatDate(ticket.generatedAt)}</strong></div><div><span>Last scan</span><strong>{ticket.scannedAt ? formatDate(ticket.scannedAt) : 'Not scanned'}</strong></div></div>
        <div className="modal-actions"><Button variant="secondary" icon={FileDown} disabled={getTicketStatus(ticket) === 'revoked'} onClick={() => onDownload(ticket.id, 'pdf')}>Download PDF</Button><Button icon={Download} disabled={getTicketStatus(ticket) === 'revoked'} onClick={() => onDownload(ticket.id, 'png')}>Download PNG</Button></div>
      </section>
    </div>
  )
}

function PrintSettingsDialog({ settings, setSettings, estimate, quantity, onClose, onExport, busy, progress }) {
  const [dimensionDraft, setDimensionDraft] = useState({
    customWidthMm: String(settings.customWidthMm),
    customHeightMm: String(settings.customHeightMm),
    ticketWidthMm: String(settings.ticketWidthMm),
  })

  function update(patch) {
    setSettings((current) => ({ ...current, ...patch }))
  }

  function setCustomDimension(key, value) {
    setDimensionDraft((current) => ({ ...current, [key]: value }))
    const number = Number(value)
    const minimum = key === 'ticketWidthMm' ? 10 : 50
    if (!Number.isFinite(number) || number < minimum || number > 1000) return
    update(key === 'ticketWidthMm'
      ? { ticketWidthMm: number }
      : { [key]: number })
  }

  const invalidDimensions = [
    ...(settings.paperSize === 'custom' ? ['customWidthMm', 'customHeightMm'] : []),
    ...(settings.ticketSizeMode === 'custom' ? ['ticketWidthMm'] : []),
  ].filter((key) => {
    const number = Number(dimensionDraft[key])
    const minimum = key === 'ticketWidthMm' ? 10 : 50
    return !Number.isFinite(number) || number < minimum || number > 1000
  })
  const dimensionError = invalidDimensions.length > 0
    ? 'Enter valid dimensions within the limits shown.'
    : ''

  const previewTickets = Math.min(estimate.ticketsPerPage || 1, 12)

  return (
    <div className="modal-backdrop print-settings-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget && !busy) onClose() }}>
      <section className="print-settings-dialog" role="dialog" aria-modal="true" aria-labelledby="print-settings-title">
        <header className="modal-header">
          <div><span className="eyebrow">PRINT PRODUCTION</span><h2 id="print-settings-title">Print &amp; Export Settings</h2></div>
          <button className="icon-button" onClick={onClose} disabled={busy} aria-label="Close print settings"><X size={18} /></button>
        </header>
        <div className="print-settings-body">
          <div className="print-settings-form">
            <label className="print-field"><span>Paper size</span><select value={settings.paperSize} onChange={(event) => update({ paperSize: event.target.value })}>
              {Object.entries(PAPER_SIZES).map(([key, paper]) => <option key={key} value={key}>{paper.label} · {paper.width} × {paper.height} mm</option>)}
              <option value="custom">Custom dimensions</option>
            </select></label>
            {settings.paperSize === 'custom' && <div className="print-field-row">
              <label className="print-field"><span>Paper width (mm)</span><input type="number" min="50" max="1000" value={dimensionDraft.customWidthMm} onChange={(event) => setCustomDimension('customWidthMm', event.target.value)} /><small>50–1000 mm</small></label>
              <label className="print-field"><span>Paper height (mm)</span><input type="number" min="50" max="1000" value={dimensionDraft.customHeightMm} onChange={(event) => setCustomDimension('customHeightMm', event.target.value)} /><small>50–1000 mm</small></label>
            </div>}
            <fieldset className="print-fieldset"><legend>Orientation</legend><div className="print-choice-row">
              {['portrait', 'landscape'].map((value) => <label key={value} className={settings.orientation === value ? 'print-choice selected' : 'print-choice'}><input type="radio" name="print-orientation" value={value} checked={settings.orientation === value} onChange={() => update({ orientation: value })} />{value === 'portrait' ? 'Portrait' : 'Landscape'}</label>)}
            </div></fieldset>
            <fieldset className="print-fieldset"><legend>Tickets per page</legend><div className="print-choice-row">
              {['auto', 'manual'].map((value) => <label key={value} className={settings.layoutMode === value ? 'print-choice selected' : 'print-choice'}><input type="radio" name="print-layout-mode" value={value} checked={settings.layoutMode === value} onChange={() => update({ layoutMode: value })} />{value === 'auto' ? 'Automatic fit' : 'Manual count'}</label>)}
            </div></fieldset>
            {settings.layoutMode === 'manual' && <label className="print-field"><span>Tickets on each page</span><input type="number" min="1" max="100" step="1" value={settings.ticketsPerPage} onChange={(event) => update({ ticketsPerPage: Math.max(1, Math.min(100, Number(event.target.value) || 1)) })} /></label>}
            <fieldset className="print-fieldset"><legend>Ticket size</legend><div className="print-choice-row">
              {['auto', 'custom'].map((value) => <label key={value} className={settings.ticketSizeMode === value ? 'print-choice selected' : 'print-choice'}><input type="radio" name="ticket-size-mode" value={value} checked={settings.ticketSizeMode === value} onChange={() => update({ ticketSizeMode: value })} />{value === 'auto' ? 'Fit to page' : 'Custom width'}</label>)}
            </div></fieldset>
            {settings.ticketSizeMode === 'custom' && <div className="print-field-row">
              <label className="print-field"><span>Ticket width (mm)</span><input type="number" min="10" max="1000" value={dimensionDraft.ticketWidthMm} onChange={(event) => setCustomDimension('ticketWidthMm', event.target.value)} /><small>10–1000 mm</small></label>
              <div className="print-field"><span>Ticket height (mm)</span><output>{estimate.ticketHeightMm.toFixed(1)} mm</output></div>
              <p className="print-aspect-lock">Aspect ratio locked to the artwork; height adjusts automatically.</p>
            </div>}
            {dimensionError && <p className="print-dimension-error" role="alert">{dimensionError}</p>}
            <div className="print-field-row">
              <label className="print-field"><span>Page margins (mm)</span><input type="number" min="0" max="100" step="0.5" value={settings.margin} onChange={(event) => update({ margin: Math.max(0, Number(event.target.value) || 0) })} /></label>
              <label className="print-field"><span>Ticket spacing (mm)</span><input type="number" min="0" max="100" step="0.5" value={settings.spacing} onChange={(event) => update({ spacing: Math.max(0, Number(event.target.value) || 0) })} /></label>
            </div>
            <label className="print-toggle"><input type="checkbox" checked={settings.cuttingGuides} onChange={(event) => update({ cuttingGuides: event.target.checked })} /><span>Show cutting guides</span></label>
          </div>
          <aside className="print-preview-panel">
            <div className="print-preview-heading"><span className="eyebrow">LIVE PAGE PREVIEW</span><strong>{PAPER_SIZES[settings.paperSize]?.label || 'Custom'} · {settings.orientation}</strong></div>
            <div className="print-page-wrap">
              <div className="print-page-preview" style={{ aspectRatio: `${estimate.pageWidthMm} / ${estimate.pageHeightMm}` }}>
                <div className="print-page-margin" style={{ inset: `${estimate.margin / estimate.pageHeightMm * 100}% ${estimate.margin / estimate.pageWidthMm * 100}%` }}>
                  <div className="print-preview-grid" style={{ gridTemplateColumns: `repeat(${estimate.columns}, minmax(0, 1fr))`, gridTemplateRows: `repeat(${estimate.rows}, minmax(0, 1fr))`, gap: `${Math.min(estimate.spacing / estimate.pageHeightMm * 100, 8)}% ${Math.min(estimate.spacing / estimate.pageWidthMm * 100, 8)}%` }}>
                    {Array.from({ length: previewTickets }, (_, index) => <span className="print-preview-ticket" key={index}><i /></span>)}
                  </div>
                </div>
              </div>
            </div>
            <div className="print-estimate-grid">
              <div><span>Estimated pages</span><strong>{estimate.pages}</strong></div>
              <div><span>Tickets per page</span><strong>{estimate.ticketsPerPage || '—'}</strong></div>
              <div><span>Ticket size</span><strong>{estimate.ticketWidthMm.toFixed(1)} × {estimate.ticketHeightMm.toFixed(1)} mm</strong></div>
              <div><span>QR code</span><strong>{estimate.qrWidthMm.toFixed(1)} mm square</strong></div>
            </div>
            <p className={`print-safety-note ${estimate.isSafe ? '' : 'is-warning'}`} role="status">
              {estimate.isSafe
                ? `Estimated QR density (${estimate.moduleCount} modules) meets print minimums. ${quantity} selected ticket${quantity === 1 ? '' : 's'}.`
                : `Unsafe size: QR must be at least ${Math.max(MIN_PRINT_QR_MM, estimate.requiredQrWidthMm).toFixed(1)} mm. Reduce tickets per page, increase paper size, or use a wider ticket.`}
            </p>
            {busy && <div className="export-progress" role="status" aria-live="polite">
              <div><span>{progress.stage === 'preparing' ? 'Preparing ticket artwork…' : 'Rendering print pages…'}</span><strong>{progress.completed}/{progress.total}</strong></div>
              <progress max={progress.total || 1} value={progress.completed} />
            </div>}
          </aside>
        </div>
        <footer className="print-settings-footer">
          <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
          <Button icon={Printer} onClick={onExport} disabled={busy || !quantity || !estimate.isSafe || Boolean(dimensionError)}>{busy ? 'Preparing PDF…' : 'Export print PDF'}</Button>
        </footer>
      </section>
    </div>
  )
}

function serialOrder(left, right) {
  return Number(left.serialNumber ?? 0) - Number(right.serialNumber ?? 0) || String(left.id).localeCompare(String(right.id))
}

export default function Tickets({
  tickets,
  batches,
  ticketsLoading,
  templateLoading,
  notify,
  onCancelTicket,
  onTicketsDownloaded,
  onDeleteTickets,
}) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('All tickets')
  const [hideRevokedTickets, setHideRevokedTickets] = useState(false)
  const [sortMode, setSortMode] = useState('generated-desc')
  const [batchFilter, setBatchFilter] = useState('All batches')
  const [selected, setSelected] = useState([])
  const [preview, setPreview] = useState(null)
  const [ticketToCancel, setTicketToCancel] = useState(null)
  const [ticketsToDelete, setTicketsToDelete] = useState(null)
  const [cancellationSerialConfirmation, setCancellationSerialConfirmation] = useState('')
  const [cancellationPending, setCancellationPending] = useState(false)
  const [deletionPending, setDeletionPending] = useState(false)
  const [busy, setBusy] = useState(false)
  const cancellationPendingRef = useRef(false)
  const deletionPendingRef = useRef(false)
  const [printDialogOpen, setPrintDialogOpen] = useState(false)
  const [printSettings, setPrintSettings] = useState(DEFAULT_PRINT_SETTINGS)
  const [rangeStart, setRangeStart] = useState('')
  const [rangeEnd, setRangeEnd] = useState('')
  const [qrSafetyEstimate, setQrSafetyEstimate] = useState(null)
  const [exportProgress, setExportProgress] = useState({ stage: 'preparing', completed: 0, total: 0 })
  const visibleTickets = useMemo(() => {
    const filtered = tickets.filter((ticket) => {
      const matchesText = `${ticket.id} ${ticket.serialNumber ?? ''} ${ticket.batch}`.toLowerCase().includes(query.toLowerCase())
      const matchesBatch = batchFilter === 'All batches' || ticket.batch === Number(batchFilter)
      const ticketStatus = getTicketStatus(ticket)
      const matchesStatus = status === 'All tickets'
        || (status === 'Available tickets' && ticketStatus === 'available')
        || (status === 'Sold tickets' && ticketStatus === 'sold')
        || (status === 'Used tickets' && ticketStatus === 'used')
        || (status === 'Revoked tickets' && ticketStatus === 'revoked')
      const matchesRevokedVisibility = !hideRevokedTickets || ticketStatus !== 'revoked'
      return matchesText && matchesBatch && matchesStatus && matchesRevokedVisibility
    })
    return sortTicketList(filtered, sortMode)
  }, [tickets, query, status, batchFilter, sortMode, hideRevokedTickets])
  const activeTicketCount = tickets.length
  const selectedTickets = selected
    .map((id) => tickets.find((ticket) => ticket.id === id))
    .filter(Boolean)
  const deletionTickets = (ticketsToDelete || []).map((ticket) => (
    tickets.find((current) => current.id === ticket.id) || ticket
  ))
  const hasDistributedSelection = deletionTickets.some((ticket) => (
    getTicketStatus(ticket) === 'sold' || getTicketStatus(ticket) === 'used'
  ))
  const cancellationRequiresSerial = ticketToCancel && getTicketStatus(ticketToCancel) === 'used'
  const cancellationSerial = String(ticketToCancel?.serialNumber ?? '')
  const cancellationSerialConfirmed = !cancellationRequiresSerial
    || (cancellationSerial.length > 0 && cancellationSerialConfirmation === cancellationSerial)
  const selectable = visibleTickets.map((ticket) => ticket.id)
  const requestedPrintIds = selected.length ? selected : visibleTickets.map((ticket) => ticket.id)
  const printTicketIds = requestedPrintIds.filter((id) => {
    const ticket = tickets.find((item) => item.id === id)
    return !ticket || getTicketStatus(ticket) !== 'revoked'
  })
  const printTicketKey = [...printTicketIds].sort().join('|')
  const printTicketCount = printTicketIds.length
  const printEstimate = useMemo(
    () => estimateBulkPrintLayout(printSettings, printTicketCount, {
      moduleCount: qrSafetyEstimate?.ticketKey === printTicketKey ? qrSafetyEstimate.moduleCount : undefined,
    }),
    [printSettings, printTicketCount, printTicketKey, qrSafetyEstimate],
  )

  function toggleTicket(id) {
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  function prepareTicketDeletion(ticketList) {
    if (!ticketList.length || busy || deletionPending) return
    setTicketsToDelete([...ticketList].sort(serialOrder))
  }

  function applySerialRange() {
    const lower = rangeStart === '' ? -Infinity : Number(rangeStart)
    const upper = rangeEnd === '' ? Infinity : Number(rangeEnd)
    if (Number.isNaN(lower) || Number.isNaN(upper) || lower > upper) {
      notify('Enter a valid serial number range.', 'error')
      return
    }
    const matchingIds = visibleTickets
      .filter((ticket) => Number(ticket.serialNumber) >= lower && Number(ticket.serialNumber) <= upper)
      .sort(serialOrder)
      .map((ticket) => ticket.id)
    if (!matchingIds.length) {
      notify('No visible tickets match that serial number range.', 'error')
      return
    }
    setSelected((current) => [...new Set([...current, ...matchingIds])])
    notify(`${matchingIds.length} ticket${matchingIds.length === 1 ? '' : 's'} added from the serial range.`, 'success')
  }

  async function showPreview(ticket) {
    if (templateLoading || busy) return
    if (getTicketStatus(ticket) === 'revoked') {
      notify('Revoked tickets cannot be previewed as valid passes.', 'error')
      return
    }
    setBusy(true)
    try {
      const [exported] = await exportCloudTickets([ticket.id])
      setPreview(exported)
    } catch (error) {
      notify(`Could not load ticket preview: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function exportOne(ticketId, format) {
    if (templateLoading || busy) return
    const knownTicket = tickets.find((ticket) => ticket.id === ticketId)
    if (knownTicket && getTicketStatus(knownTicket) === 'revoked') {
      notify('Revoked tickets cannot be exported as valid passes.', 'error')
      return
    }
    setBusy(true)
    try {
      const [ticket] = await exportCloudTickets([ticketId])
      if (ticket && getTicketStatus(ticket) === 'revoked') {
        notify('This ticket was revoked and cannot be exported as a valid pass.', 'error')
        return
      }
      await downloadTicket(ticket, format, async () => {
        const updates = await onTicketsDownloaded([ticketId])
        const updated = updates.find((item) => item.ticketId === ticketId)
        if (updated) setPreview((current) => current?.id === ticketId
          ? { ...current, status: updated.status, soldAt: updated.soldAt }
          : current)
      })
    } catch (error) {
      notify(`Could not export ticket: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function downloadZip(ids) {
    if (!ids.length || busy || templateLoading) return
    const requestedCount = ids.length
    const eligibleIds = ids.filter((id) => {
      const ticket = tickets.find((item) => item.id === id)
      return !ticket || getTicketStatus(ticket) !== 'revoked'
    })
    const excludedAtSelection = requestedCount - eligibleIds.length
    if (!eligibleIds.length) {
      notify('All selected tickets are revoked; no valid pass images were exported.', 'error')
      return
    }
    setBusy(true)
    setExportProgress({ stage: 'preparing', completed: 0, total: eligibleIds.length })
    try {
      const fetchedBundle = (await exportCloudTickets(eligibleIds)).sort(serialOrder)
      const bundle = fetchedBundle.filter((ticket) => getTicketStatus(ticket) !== 'revoked')
      const excludedRevoked = excludedAtSelection + fetchedBundle.length - bundle.length
      if (!bundle.length) {
        notify('The selected tickets were revoked; no valid pass images were exported.', 'error')
        return
      }
      setExportProgress({ stage: 'preparing', completed: 0, total: bundle.length })
      const { default: JSZip } = await import('jszip')
      const zip = new JSZip()
      for (let index = 0; index < bundle.length; index += 1) {
        const ticket = bundle[index]
        const { blob } = await renderTicket(ticket)
        zip.file(`${ticket.id}.png`, blob)
        setExportProgress({ stage: 'preparing', completed: index + 1, total: bundle.length })
      }
      const archive = await zip.generateAsync({ type: 'blob' }, (metadata) => {
        setExportProgress({ stage: 'preparing', completed: Math.round(metadata.percent), total: 100 })
      })
      if (!archive || archive.size === 0) throw new Error('The ZIP archive is empty.')
      const url = URL.createObjectURL(archive)
      const link = document.createElement('a')
      link.href = url
      link.download = `vertex-tickets-${bundle.length}.zip`
      try {
        await onTicketsDownloaded(bundle.map((ticket) => ticket.id))
        link.click()
      } catch (error) {
        URL.revokeObjectURL(url)
        throw error
      }
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
      const skippedMessage = excludedRevoked ? ` ${excludedRevoked} revoked ticket${excludedRevoked === 1 ? ' was' : 's were'} excluded.` : ''
      notify(`${bundle.length} ticket${bundle.length === 1 ? '' : 's'} downloaded as a ZIP.${skippedMessage}`, 'success')
    } catch (error) {
      notify(`Could not create ZIP: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function downloadBulkPrint() {
    const ids = printTicketIds
    if (!ids.length || busy || templateLoading) return
    setBusy(true)
    setExportProgress({ stage: 'preparing', completed: 0, total: ids.length })
    try {
      const fetchedBundle = (await exportCloudTickets(ids)).sort(serialOrder)
      const bundle = fetchedBundle.filter((ticket) => getTicketStatus(ticket) !== 'revoked')
      if (!bundle.length) throw new Error('The selected tickets were revoked; no valid passes were printed.')
      const maximumModuleCount = bundle.reduce(
        (maximum, ticket) => Math.max(maximum, getQrPrintRequirement(ticket, 1).moduleCount),
        21,
      )
      const actualEstimate = estimateBulkPrintLayout(printSettings, bundle.length, { moduleCount: maximumModuleCount })
      setQrSafetyEstimate({ ticketKey: [...ids].sort().join('|'), moduleCount: maximumModuleCount })
      if (!actualEstimate.isSafe) {
        throw new Error(`This selection needs a QR size of at least ${actualEstimate.requiredQrWidthMm.toFixed(1)} mm for its module density. Reduce tickets per page, increase paper size, or use a wider ticket.`)
      }
      setExportProgress({ stage: 'rendering', completed: 0, total: bundle.length })
      const firstSerial = String(bundle[0]?.serialNumber ?? 1).padStart(4, '0')
      const lastSerial = String(bundle[bundle.length - 1]?.serialNumber ?? bundle.length).padStart(4, '0')
      const layout = await downloadBulkPrintPdf(bundle, {
        ...printSettings,
        filename: `Vertex_Events_Passes_${firstSerial}-${lastSerial}.pdf`,
        onProgress: (progress) => setExportProgress({ ...progress, stage: 'rendering' }),
        onBeforeDownload: (createdTickets) => onTicketsDownloaded(createdTickets.map((ticket) => ticket.id)),
      })
      const excludedRevoked = fetchedBundle.length - bundle.length
      const skippedMessage = excludedRevoked ? ` ${excludedRevoked} revoked ticket${excludedRevoked === 1 ? ' was' : 's were'} excluded.` : ''
      notify(`${bundle.length} tickets exported across ${layout.pages} ${PAPER_SIZES[printSettings.paperSize]?.label || 'custom'} pages.${skippedMessage}`, 'success')
      setPrintDialogOpen(false)
    } catch (error) {
      notify(`Could not create print PDF: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function confirmCancellation() {
    if (!ticketToCancel || cancellationPendingRef.current) return
    if (!cancellationSerialConfirmed) return
    cancellationPendingRef.current = true
    setCancellationPending(true)
    try {
      const result = await onCancelTicket(ticketToCancel.id)
      setSelected((current) => current.filter((id) => id !== ticketToCancel.id))
      setTicketToCancel(null)
      setCancellationSerialConfirmation('')
      if (result.inventoryRefreshed && result.dashboardRefreshed) {
        notify(`Ticket ${String(ticketToCancel.serialNumber)} cancelled.`, 'success')
      } else {
        const failedRefreshes = [
          !result.inventoryRefreshed && 'ticket inventory',
          !result.dashboardRefreshed && 'dashboard statistics',
        ].filter(Boolean).join(' and ')
        notify(`Ticket ${String(ticketToCancel.serialNumber)} was cancelled, but ${failedRefreshes} could not be refreshed.`, 'error')
      }
    } catch (error) {
      notify(`Could not cancel ticket ${String(ticketToCancel.serialNumber)}: ${error.message}`, 'error')
    } finally {
      cancellationPendingRef.current = false
      setCancellationPending(false)
    }
  }

  function closeCancellationDialog() {
    if (cancellationPendingRef.current) return
    setTicketToCancel(null)
    setCancellationSerialConfirmation('')
  }

  async function confirmDeletion() {
    if (!ticketsToDelete?.length || deletionPendingRef.current) return
    deletionPendingRef.current = true
    setDeletionPending(true)
    const ticketIds = ticketsToDelete.map((ticket) => ticket.id)
    try {
      const result = await onDeleteTickets(ticketIds)
      setSelected((current) => current.filter((id) => !ticketIds.includes(id)))
      setTicketsToDelete(null)
      if (result.inventoryRefreshed && result.dashboardRefreshed) {
        notify(`${result.deletedTickets.length} ticket${result.deletedTickets.length === 1 ? '' : 's'} deleted from active inventory.`, 'success')
      } else {
        const failedRefreshes = [
          !result.inventoryRefreshed && 'ticket inventory',
          !result.dashboardRefreshed && 'dashboard statistics',
        ].filter(Boolean).join(' and ')
        notify(`Tickets were deleted, but ${failedRefreshes} could not be refreshed.`, 'error')
      }
    } catch (error) {
      notify(`Could not delete the selected tickets: ${error.message}`, 'error')
    } finally {
      deletionPendingRef.current = false
      setDeletionPending(false)
    }
  }

  function closeDeletionDialog() {
    if (deletionPendingRef.current) return
    setTicketsToDelete(null)
  }

  const selectedBatchTickets = batchFilter === 'All batches'
    ? []
    : tickets.filter((ticket) => ticket.batch === Number(batchFilter)).sort(serialOrder).map((ticket) => ticket.id)

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> INVENTORY</div><h1>All tickets</h1><p>Search, preview, export and manage shared ticket passes.</p></div>
        <div className="ticket-inventory-counter"><Ticket size={16} /><strong>{activeTicketCount.toLocaleString()}</strong><span>active tickets</span></div>
      </div>
      <Notice>QR credentials are retrieved only when the private organizer session previews or exports tickets. Scanner links cannot access inventory or exports. SOLD means downloaded or distributed inventory; it does not confirm payment.</Notice>
      <Panel className="tickets-panel">
        <div className="ticket-toolbar">
          <label className="search-field"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search serial number, ticket ID or batch" aria-label="Search tickets by serial number, ticket ID or batch" /></label>
          <select className="filter-select" value={batchFilter} onChange={(event) => setBatchFilter(event.target.value)} aria-label="Filter by batch"><option>All batches</option>{batches.map((batch) => <option key={batch.id} value={batch.batch_number}>Batch #{String(batch.batch_number).padStart(3, '0')}</option>)}</select>
          <select className="filter-select" value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter tickets by status">
            <option value="All tickets">All tickets</option>
            <option value="Available tickets">Available tickets</option>
            <option value="Sold tickets">Sold tickets</option>
            <option value="Used tickets">Used tickets</option>
            <option value="Revoked tickets">Revoked tickets</option>
          </select>
          <label className="hide-revoked-toggle"><input type="checkbox" checked={hideRevokedTickets} onChange={(event) => setHideRevokedTickets(event.target.checked)} /><span>Hide Revoked Tickets</span></label>
          <select className="filter-select" value={sortMode} onChange={(event) => setSortMode(event.target.value)} aria-label="Sort tickets">
            <option value="generated-desc">Newest generated first</option>
            <option value="serial-asc">Serial number ascending</option>
            <option value="serial-desc">Serial number descending</option>
            <option value="available-first">Available and sold tickets first</option>
            <option value="used-first">Used tickets first</option>
            <option value="scanned-desc">Recently scanned first</option>
          </select>
          <div className="toolbar-spacer" />
          <span className="selected-count">{selectedTickets.length ? `${selectedTickets.length} selected` : `${visibleTickets.length} tickets`}</span>
          {batchFilter !== 'All batches' && <Button variant="secondary" icon={Archive} disabled={!selectedBatchTickets.length || busy || templateLoading} onClick={() => downloadZip(selectedBatchTickets)}>Download batch ZIP</Button>}
          <Button variant="danger" icon={Trash2} disabled={!selectedTickets.length || busy || deletionPending} onClick={() => prepareTicketDeletion(selectedTickets)}>Delete Selected</Button>
          <Button variant="secondary" icon={busy ? Archive : Download} disabled={!selectedTickets.length || busy || templateLoading} onClick={() => downloadZip(selectedTickets.map((ticket) => ticket.id))}>{busy ? 'Preparing…' : 'Download ZIP'}</Button>
          <Button variant="secondary" icon={Settings2} disabled={busy || templateLoading || !printTicketCount} onClick={() => setPrintDialogOpen(true)}>Print &amp; Export Settings</Button>
        </div>
        <div className="serial-range-controls">
          <span>Serial range</span>
          <label><span>From</span><input type="number" min="0" value={rangeStart} onChange={(event) => setRangeStart(event.target.value)} placeholder="Any" aria-label="First serial number" /></label>
          <label><span>To</span><input type="number" min="0" value={rangeEnd} onChange={(event) => setRangeEnd(event.target.value)} placeholder="Any" aria-label="Last serial number" /></label>
          <Button variant="secondary" disabled={busy || !visibleTickets.length} onClick={applySerialRange}>Add range to selection</Button>
        </div>
        {busy && !printDialogOpen && <div className="ticket-export-progress" role="status" aria-live="polite"><span>Preparing export</span><progress max={exportProgress.total || 1} value={exportProgress.completed} /><strong>{exportProgress.completed}/{exportProgress.total}</strong></div>}
        <div className="table-scroll">
          <table className="tickets-table">
            <thead><tr><th><input type="checkbox" checked={selectable.length > 0 && selectable.every((id) => selected.includes(id))} onChange={(event) => setSelected((current) => event.target.checked ? [...new Set([...current, ...selectable])] : current.filter((id) => !selectable.includes(id)))} aria-label="Select all visible tickets" /></th><th>SERIAL</th><th>TICKET ID</th><th>BATCH</th><th>STATUS</th><th>GENERATED</th><th>SCAN DATE</th><th>ACTIONS</th></tr></thead>
            <tbody>
              {visibleTickets.map((ticket) => (
                <tr key={ticket.id}>
                  <td><input type="checkbox" checked={selected.includes(ticket.id)} onChange={() => toggleTicket(ticket.id)} aria-label={`Select ${ticket.id}`} /></td>
                  <td><strong>SL. NO. {String(ticket.serialNumber ?? 0).padStart(4, '0')}</strong></td>
                  <td><button className="ticket-id-button" onClick={() => showPreview(ticket)} disabled={busy || templateLoading || getTicketStatus(ticket) === 'revoked'}><span className="ticket-row-qr"><Ticket size={15} /></span>{ticket.id}</button></td>
                  <td><span className="batch-chip">#{String(ticket.batch).padStart(3, '0')}</span></td>
                  <td><Badge tone={getTicketStatusTone(ticket)}>{getTicketStatusLabel(ticket)}</Badge></td>
                  <td>{formatDate(ticket.generatedAt)}</td>
                  <td>{ticket.scannedAt ? formatDate(ticket.scannedAt) : <span className="muted-cell">—</span>}</td>
                  <td><div className="row-actions">
                    <button title="Preview ticket" onClick={() => showPreview(ticket)} disabled={busy || templateLoading || getTicketStatus(ticket) === 'revoked'} aria-label={`Preview ${ticket.id}`}><Eye size={16} /></button>
                    <button title={getTicketStatus(ticket) === 'revoked' ? 'Revoked tickets cannot be exported' : 'Download PNG'} onClick={() => exportOne(ticket.id, 'png')} disabled={busy || templateLoading || getTicketStatus(ticket) === 'revoked'} aria-label={`Download ${ticket.id} as PNG`}><Download size={15} /></button>
                    <button title={getTicketStatus(ticket) === 'revoked' ? 'Revoked tickets cannot be exported' : 'Download PDF'} onClick={() => exportOne(ticket.id, 'pdf')} disabled={busy || templateLoading || getTicketStatus(ticket) === 'revoked'} aria-label={`Download ${ticket.id} as PDF`}><FileDown size={15} /></button>
                    <button className="ticket-cancel-action" title={['available', 'sold', 'used'].includes(getTicketStatus(ticket)) ? 'Cancel ticket' : 'This ticket is already revoked'} onClick={() => { setCancellationSerialConfirmation(''); setTicketToCancel(ticket) }} disabled={busy || cancellationPending || !['available', 'sold', 'used'].includes(getTicketStatus(ticket))} aria-label={`Cancel ticket ${String(ticket.serialNumber)}`}><Ban size={15} /></button>
                    <button className="ticket-delete-action" title="Delete ticket from active inventory" onClick={() => prepareTicketDeletion([ticket])} disabled={busy || deletionPending} aria-label={`Delete ticket ${ticket.id}`}><Trash2 size={15} /></button>
                  </div></td>
                </tr>
              ))}
              {visibleTickets.length === 0 && <tr><td colSpan="8"><div className="table-empty"><Search size={20} /><strong>{ticketsLoading ? 'Loading shared inventory…' : 'No matching tickets'}</strong><span>{ticketsLoading ? 'Fetching authorized ticket metadata.' : 'Try a different search or filter.'}</span></div></td></tr>}
            </tbody>
          </table>
        </div>
        <div className="table-footer"><span>Showing {visibleTickets.length} of {tickets.length} tickets</span><span><span className="status-dot" /> Shared inventory</span></div>
      </Panel>
      {preview && <TicketPreview ticket={preview} onClose={() => setPreview(null)} onDownload={exportOne} />}
      {ticketsToDelete && <div className="modal-backdrop deletion-backdrop" onClick={closeDeletionDialog}>
        <section
          className="ticket-modal deletion-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="deletion-title"
          aria-describedby="deletion-warning"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="modal-header">
            <div><span className="eyebrow">INVENTORY DELETION</span><h2 id="deletion-title">Delete {deletionTickets.length} ticket{deletionTickets.length === 1 ? '' : 's'}?</h2></div>
            <button className="icon-button" onClick={closeDeletionDialog} disabled={deletionPending} aria-label="Close deletion dialog"><X size={18} /></button>
          </div>
          <div className="deletion-warning" id="deletion-warning">
            <AlertTriangle size={18} />
            <div><strong>Tickets will be removed from active inventory.</strong><p>Deleted tickets cannot be restored or scanned. Serial numbers, deletion audit records and historical scan logs will be retained.</p></div>
          </div>
          {hasDistributedSelection && <div className="deletion-warning deletion-distributed-warning">
            <AlertTriangle size={18} />
            <div><strong>Distributed or scanned tickets are selected.</strong><p>SOLD tickets may already be in circulation, and USED tickets have been scanned. This deletion invalidates every selected ticket; historical scans remain in the audit history.</p></div>
          </div>}
          <div className="deletion-ticket-list" aria-label="Selected ticket serial numbers and statuses">
            {deletionTickets.map((ticket) => (
              <div key={ticket.id}>
                <strong>SL. NO. {String(ticket.serialNumber ?? 0).padStart(4, '0')}</strong>
                <span>{ticket.id}</span>
                <Badge tone={getTicketStatusTone(ticket)}>{getTicketStatusLabel(ticket)}</Badge>
              </div>
            ))}
          </div>
          <div className="modal-actions cancellation-actions">
            <Button variant="secondary" disabled={deletionPending} onClick={closeDeletionDialog}>Keep tickets</Button>
            <Button variant="danger" icon={deletionPending ? undefined : Trash2} disabled={deletionPending} onClick={confirmDeletion}>
              {deletionPending ? 'Deleting…' : `Delete ${deletionTickets.length} ticket${deletionTickets.length === 1 ? '' : 's'}`}
            </Button>
          </div>
        </section>
      </div>}
      {ticketToCancel && <div className="modal-backdrop cancellation-backdrop" onClick={closeCancellationDialog}>
        <section
          className="ticket-modal cancellation-dialog"
          role="alertdialog"
          aria-modal="true"
          aria-labelledby="cancellation-title"
          aria-describedby="cancellation-warning"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="modal-header">
            <div><span className="eyebrow">TICKET CANCELLATION</span><h2 id="cancellation-title">Cancel this ticket?</h2></div>
            <button className="icon-button" onClick={closeCancellationDialog} disabled={cancellationPending} aria-label="Close cancellation dialog"><X size={18} /></button>
          </div>
          <div className="cancellation-ticket-number"><span>Ticket serial number</span><strong>{String(ticketToCancel.serialNumber)}</strong></div>
          <div className="cancellation-warning" id="cancellation-warning">
            <AlertTriangle size={18} />
            <div><strong>This action cannot be undone.</strong><p>Cancellation permanently invalidates this ticket, so previously distributed copies will become invalid. It will be removed from active inventory and attendance statistics.{cancellationRequiresSerial ? ' The original redemption timestamp and historical scan logs will be preserved.' : ''}</p></div>
          </div>
          {cancellationRequiresSerial && <div className="cancellation-serial-confirmation">
            <label htmlFor="cancellation-serial-input">Type the exact serial number to confirm</label>
            <input
              id="cancellation-serial-input"
              type="text"
              value={cancellationSerialConfirmation}
              onChange={(event) => setCancellationSerialConfirmation(event.target.value)}
              placeholder={cancellationSerial}
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck="false"
              aria-describedby="cancellation-serial-help"
            />
            <span id="cancellation-serial-help">Enter {cancellationSerial} exactly as shown above.</span>
          </div>}
          <div className="modal-actions cancellation-actions">
            <Button variant="secondary" disabled={cancellationPending} onClick={closeCancellationDialog}>Cancel</Button>
            <Button variant="danger" icon={cancellationPending ? undefined : Trash2} disabled={cancellationPending || !cancellationSerialConfirmed} onClick={confirmCancellation}>
              {cancellationPending ? 'Cancelling…' : 'Confirm Cancellation'}
            </Button>
          </div>
        </section>
      </div>}
      {printDialogOpen && <PrintSettingsDialog
        settings={printSettings}
        setSettings={setPrintSettings}
        estimate={printEstimate}
        quantity={printTicketCount}
        onClose={() => setPrintDialogOpen(false)}
        onExport={downloadBulkPrint}
        busy={busy}
        progress={exportProgress}
      />}
    </div>
  )
}

import { useEffect, useMemo, useState } from 'react'
import { Archive, Download, Eye, FileDown, Search, Ticket, X } from 'lucide-react'
import { Badge, Button, Notice, Panel } from '../components/UI'
import { formatDate } from '../data/tickets'
import { exportCloudTickets } from '../data/eventApi'
import { downloadBulkPrintPdf, downloadTicket, estimateBulkPrintLayout, MIN_PRINT_QR_MM, renderTicket } from '../utils/ticketExport'

function TicketPreview({ ticket, onClose, onDownload }) {
  const [image, setImage] = useState('')
  const [error, setError] = useState('')
  useEffect(() => {
    let active = true
    renderTicket(ticket)
      .then(({ dataUrl }) => { if (active) setImage(dataUrl) })
      .catch((renderError) => { if (active) setError(renderError.message || 'Ticket preview could not be created.') })
    return () => { active = false }
  }, [ticket])

  return (
    <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <section className="ticket-modal" role="dialog" aria-modal="true" aria-labelledby="ticket-preview-title">
        <div className="modal-header"><div><span className="eyebrow">INDIVIDUAL PASS</span><h2 id="ticket-preview-title">Ticket preview</h2></div><button className="icon-button" onClick={onClose} aria-label="Close preview"><X size={18} /></button></div>
        <div className="ticket-art-preview">{image && <img src={image} alt={`Ticket pass serial ${String(ticket.serialNumber ?? 0).padStart(4, '0')}`} />}{error && <span role="alert">{error}</span>}</div>
        <div className="modal-ticket-details"><div><span>Status</span><Badge tone={ticket.status.toLowerCase()}>{ticket.status}</Badge></div><div><span>Generated</span><strong>{formatDate(ticket.generatedAt)}</strong></div><div><span>Last scan</span><strong>{ticket.scannedAt ? formatDate(ticket.scannedAt) : 'Not scanned'}</strong></div></div>
        <div className="modal-actions"><Button variant="secondary" icon={FileDown} onClick={() => onDownload(ticket.id, 'pdf')}>Download PDF</Button><Button icon={Download} onClick={() => onDownload(ticket.id, 'png')}>Download PNG</Button></div>
      </section>
    </div>
  )
}

export default function Tickets({ tickets, batches, ticketsLoading, templateLoading, notify }) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('All statuses')
  const [batchFilter, setBatchFilter] = useState('All batches')
  const [selected, setSelected] = useState([])
  const [preview, setPreview] = useState(null)
  const [busy, setBusy] = useState(false)
  const [printOrientation, setPrintOrientation] = useState('portrait')
  const [ticketsPerPage, setTicketsPerPage] = useState(4)
  const visibleTickets = useMemo(() => tickets.filter((ticket) => {
    const matchesText = `${ticket.id} ${ticket.serialNumber ?? ''} ${ticket.batch}`.toLowerCase().includes(query.toLowerCase())
    const matchesBatch = batchFilter === 'All batches' || ticket.batch === Number(batchFilter)
    return matchesText && matchesBatch && (status === 'All statuses' || ticket.status === status)
  }), [tickets, query, status, batchFilter])
  const selectable = visibleTickets.map((ticket) => ticket.id)

  function toggleTicket(id) {
    setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])
  }

  async function showPreview(ticket) {
    if (templateLoading) return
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
    if (templateLoading) return
    try {
      const [ticket] = await exportCloudTickets([ticketId])
      await downloadTicket(ticket, format)
    } catch (error) {
      notify(`Could not export ticket: ${error.message}`, 'error')
    }
  }

  async function downloadZip(ids) {
    if (!ids.length || busy || templateLoading) return
    setBusy(true)
    try {
      const bundle = await exportCloudTickets(ids)
      const { default: JSZip } = await import('jszip')
      const zip = new JSZip()
      for (const ticket of bundle) {
        const { blob } = await renderTicket(ticket)
        zip.file(`${ticket.id}.png`, blob)
      }

      const archive = await zip.generateAsync({ type: 'blob' })
      const url = URL.createObjectURL(archive)
      const link = document.createElement('a')
      link.href = url
      link.download = `vertex-tickets-${bundle.length}.zip`
      link.click()
      URL.revokeObjectURL(url)
      notify(`${bundle.length} ticket${bundle.length === 1 ? '' : 's'} downloaded as a ZIP.`, 'success')
    } catch (error) {
      notify(`Could not create ZIP: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function downloadBulkPrint(ids) {
    if (!ids.length || busy || templateLoading) return
    setBusy(true)
    try {
      const bundle = await exportCloudTickets(ids)
      await downloadBulkPrintPdf(bundle, {
        orientation: printOrientation,
        ticketsPerPage,
        margin: 10,
        spacing: 4,
        cuttingGuides: true,
        filename: `Christmas_After_Dark_Physical_Passes_${bundle.length ? String(bundle[0].serialNumber || 1).padStart(4, '0') : '0001'}-${String(bundle[bundle.length - 1]?.serialNumber || bundle.length).padStart(4, '0')}.pdf`,
      })
      notify(`${bundle.length} tickets prepared as an A4 bulk print PDF.`, 'success')
    } catch (error) {
      notify(`Could not create bulk print PDF: ${error.message}`, 'error')
    } finally {
      setBusy(false)
    }
  }

  const selectedBatchTickets = batchFilter === 'All batches'
    ? []
    : tickets.filter((ticket) => ticket.batch === Number(batchFilter)).map((ticket) => ticket.id)
  const printTicketCount = selected.length || visibleTickets.length
  const printEstimate = estimateBulkPrintLayout(printOrientation, ticketsPerPage, 10, 4, printTicketCount)

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> INVENTORY</div><h1>All tickets</h1><p>Search, preview, export and manage shared ticket passes.</p></div>
        <div className="ticket-inventory-counter"><Ticket size={16} /><strong>{tickets.length.toLocaleString()}</strong><span>cloud tickets</span></div>
      </div>
      <Notice>QR credentials are retrieved only when the private organizer session previews or exports tickets. Scanner links cannot access inventory or exports.</Notice>
      <Panel className="tickets-panel">
        <div className="ticket-toolbar">
          <label className="search-field"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search ticket ID or batch" aria-label="Search tickets" /></label>
          <select className="filter-select" value={batchFilter} onChange={(event) => setBatchFilter(event.target.value)} aria-label="Filter by batch"><option>All batches</option>{batches.map((batch) => <option key={batch.id} value={batch.batch_number}>Batch #{String(batch.batch_number).padStart(3, '0')}</option>)}</select>
          <select className="filter-select" value={status} onChange={(event) => setStatus(event.target.value)} aria-label="Filter by status"><option>All statuses</option><option>Available</option><option>Used</option><option>Revoked</option></select>
          <div className="toolbar-spacer" />
          <span className="selected-count">{selected.length ? `${selected.length} selected` : `${visibleTickets.length} tickets`}</span>
          {batchFilter !== 'All batches' && <Button variant="secondary" icon={Archive} disabled={!selectedBatchTickets.length || busy || templateLoading} onClick={() => downloadZip(selectedBatchTickets)}>Download batch ZIP</Button>}
          <Button variant="secondary" icon={busy ? Archive : Download} disabled={!selected.length || busy || templateLoading} onClick={() => downloadZip(selected)}>{busy ? 'Preparing…' : 'Download ZIP'}</Button>
          <select className="filter-select" value={printOrientation} onChange={(event) => setPrintOrientation(event.target.value)} aria-label="Bulk PDF paper orientation"><option value="portrait">A4 portrait</option><option value="landscape">A4 landscape</option></select>
          <select className="filter-select" value={ticketsPerPage} onChange={(event) => setTicketsPerPage(Number(event.target.value))} aria-label="Tickets per A4 page">{[1, 2, 4, 6, 8].map((count) => <option key={count} value={count}>{count} per page</option>)}</select>
          <Button variant="secondary" icon={FileDown} disabled={busy || templateLoading || !printTicketCount || printEstimate.qrWidthMm < MIN_PRINT_QR_MM} onClick={() => downloadBulkPrint(selected.length ? selected : visibleTickets.map((ticket) => ticket.id))}>Bulk Print PDF</Button>
        </div>
        <p className={`print-estimate ${printEstimate.qrWidthMm < MIN_PRINT_QR_MM ? 'is-warning' : ''}`} role="status">
          {printTicketCount} tickets · {printEstimate.pages} A4 page{printEstimate.pages === 1 ? '' : 's'} · {printEstimate.ticketWidthMm.toFixed(1)} × {printEstimate.ticketHeightMm.toFixed(1)} mm passes · QR {printEstimate.qrWidthMm.toFixed(1)} mm
          {printEstimate.qrWidthMm < MIN_PRINT_QR_MM && ` — choose fewer tickets per page; QR must be at least ${MIN_PRINT_QR_MM} mm.`}
        </p>
        <div className="table-scroll">
          <table className="tickets-table">
            <thead><tr><th><input type="checkbox" checked={selectable.length > 0 && selectable.every((id) => selected.includes(id))} onChange={(event) => setSelected((current) => event.target.checked ? [...new Set([...current, ...selectable])] : current.filter((id) => !selectable.includes(id)))} aria-label="Select all visible tickets" /></th><th>SERIAL</th><th>TICKET ID</th><th>BATCH</th><th>STATUS</th><th>GENERATED</th><th>SCAN DATE</th><th>ACTIONS</th></tr></thead>
            <tbody>
              {visibleTickets.map((ticket) => (
                <tr key={ticket.id}>
                  <td><input type="checkbox" checked={selected.includes(ticket.id)} onChange={() => toggleTicket(ticket.id)} aria-label={`Select ${ticket.id}`} /></td>
                  <td><strong>SL. NO. {String(ticket.serialNumber ?? 0).padStart(4, '0')}</strong></td>
                  <td><button className="ticket-id-button" onClick={() => showPreview(ticket)} disabled={busy || templateLoading}><span className="ticket-row-qr"><Ticket size={15} /></span>{ticket.id}</button></td>
                  <td><span className="batch-chip">#{String(ticket.batch).padStart(3, '0')}</span></td>
                  <td><Badge tone={ticket.status.toLowerCase()}>{ticket.status}</Badge></td>
                  <td>{formatDate(ticket.generatedAt)}</td>
                  <td>{ticket.scannedAt ? formatDate(ticket.scannedAt) : <span className="muted-cell">—</span>}</td>
                  <td><div className="row-actions"><button title="Preview ticket" onClick={() => showPreview(ticket)} disabled={busy || templateLoading} aria-label={`Preview ${ticket.id}`}><Eye size={16} /></button><button title="Download PNG" onClick={() => exportOne(ticket.id, 'png')} disabled={busy || templateLoading} aria-label={`Download ${ticket.id} as PNG`}><Download size={15} /></button><button title="Download PDF" onClick={() => exportOne(ticket.id, 'pdf')} disabled={busy || templateLoading} aria-label={`Download ${ticket.id} as PDF`}><FileDown size={15} /></button></div></td>
                </tr>
              ))}
              {visibleTickets.length === 0 && <tr><td colSpan="8"><div className="table-empty"><Search size={20} /><strong>{ticketsLoading ? 'Loading shared inventory…' : 'No matching tickets'}</strong><span>{ticketsLoading ? 'Fetching authorized ticket metadata.' : 'Try a different search or filter.'}</span></div></td></tr>}
            </tbody>
          </table>
        </div>
        <div className="table-footer"><span>Showing {visibleTickets.length} of {tickets.length} tickets</span><span><span className="status-dot" /> Shared inventory</span></div>
      </Panel>
      {preview && <TicketPreview ticket={preview} onClose={() => setPreview(null)} onDownload={exportOne} />}
    </div>
  )
}

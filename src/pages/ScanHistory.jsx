import { useEffect, useMemo, useState } from 'react'
import { Clock3, Search } from 'lucide-react'
import { Badge, Notice, Panel } from '../components/UI'
import { supabase } from '../lib/supabase'

const resultLabels = {
  APPROVED: 'Valid entry',
  ALREADY_USED: 'Already used',
  INVALID: 'Invalid ticket',
  REVOKED: 'Revoked ticket',
  ENTRY_CLOSED: 'Entry closed',
}

const statusTones = {
  APPROVED: 'available',
  ALREADY_USED: 'warning',
  INVALID: 'revoked',
  REVOKED: 'revoked',
}

export default function ScanHistory({ eventId }) {
  const [query, setQuery] = useState('')
  const [result, setResult] = useState('All results')
  const [rows, setRows] = useState([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')

  useEffect(() => {
    let active = true
    async function loadHistory() {
      if (!supabase || !eventId) {
        setError('Supabase event access is unavailable.')
        setLoading(false)
        return
      }

      setLoading(true)
      try {
        const { data: logs, error: logsError } = await supabase
          .from('scan_logs')
          .select('scan_id,ticket_id,staff_user_id,scanner_link_id,result,scanned_at')
          .eq('event_id', eventId)
          .order('scanned_at', { ascending: false })
          .limit(500)
        if (logsError) throw logsError

        const ticketIds = [...new Set((logs || []).map((log) => log.ticket_id).filter(Boolean))]
        const { data: tickets, error: ticketsError } = ticketIds.length
          ? await supabase.from('tickets').select('id,public_ticket_id,serial_number').in('id', ticketIds)
          : { data: [], error: null }
        if (ticketsError) throw ticketsError

        const ticketsById = new Map((tickets || []).map((ticket) => [ticket.id, ticket]))
        if (active) {
          setRows((logs || []).map((log) => ({
            ...log,
            ticketId: ticketsById.get(log.ticket_id)?.public_ticket_id || null,
            serialNumber: ticketsById.get(log.ticket_id)?.serial_number ?? null,
            staffLabel: log.staff_user_id ? `Staff ${log.staff_user_id.slice(0, 8)}` : log.scanner_link_id ? 'Private scanner' : 'Unknown staff',
          })))
          setError('')
        }
      } catch (loadError) {
        if (active) setError(`Scan history could not be loaded: ${loadError.message}`)
      } finally {
        if (active) setLoading(false)
      }
    }

    loadHistory()
    const interval = window.setInterval(loadHistory, 10000)
    return () => {
      active = false
      window.clearInterval(interval)
    }
  }, [eventId])

  const duplicateCounts = useMemo(() => rows.reduce((counts, row) => {
    if (row.ticket_id && row.result === 'ALREADY_USED') {
      counts.set(row.ticket_id, (counts.get(row.ticket_id) || 0) + 1)
    }
    return counts
  }, new Map()), [rows])

  const visibleRows = useMemo(() => rows.filter((row) => {
    const searchText = `${row.ticketId || ''} ${row.staffLabel}`.toLowerCase()
    const matchesText = searchText.includes(query.toLowerCase())
    const matchesResult = result === 'All results' || resultLabels[row.result] === result
    return matchesText && matchesResult
  }), [rows, query, result])

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> ENTRY CONTROL</div><h1>Scan history</h1><p>A clear, auditable record of event entry attempts.</p></div>
      </div>
      <Notice>Raw QR credentials are never stored in scan logs. The latest 500 records are refreshed every 10 seconds.</Notice>
      {error && <div className="inventory-error" role="alert">{error}</div>}
      <Panel className="history-panel">
        <div className="history-filters">
          <label className="search-field"><Search size={16} /><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search ticket or scanner ID" aria-label="Search scan history" /></label>
          <select className="filter-select" value={result} onChange={(event) => setResult(event.target.value)} aria-label="Filter scan result"><option>All results</option><option>Valid entry</option><option>Already used</option><option>Invalid ticket</option><option>Revoked ticket</option><option>Entry closed</option></select>
          <span className="history-range"><Clock3 size={14} /> Latest activity</span>
        </div>
        <div className="history-table-wrap"><table className="tickets-table history-table">
          <thead><tr><th>SERIAL</th><th>DATE & TIME</th><th>SCANNER</th><th>RESULT</th><th>DUPLICATE ATTEMPTS</th></tr></thead>
          <tbody>
            {visibleRows.map((row) => (
              <tr key={row.scan_id}>
                <td>{row.serialNumber != null ? `SL. NO. ${String(row.serialNumber).padStart(4, '0')}` : <span className="muted-cell">{row.ticketId ? 'Serial unavailable' : 'Unknown QR'}</span>}</td>
                <td>{new Date(row.scanned_at).toLocaleString()}</td>
                <td>{row.staffLabel}</td>
                <td><Badge tone={statusTones[row.result] || 'neutral'}>{resultLabels[row.result] || row.result}</Badge></td>
                <td>{row.ticket_id ? duplicateCounts.get(row.ticket_id) || 0 : '—'}</td>
              </tr>
            ))}
            {visibleRows.length === 0 && <tr><td colSpan="5"><div className="history-empty"><div className="history-empty-icon"><Clock3 size={20} /></div><strong>{loading ? 'Loading scan activity…' : 'No matching scan activity'}</strong><span>{loading ? 'Retrieving authorized event logs.' : query || result !== 'All results' ? 'Adjust your search or filters to see other results.' : 'Successful and rejected entry attempts will appear here.'}</span></div></td></tr>}
          </tbody>
        </table></div>
        <div className="table-footer"><span>{visibleRows.length} of {rows.length} recent scan records</span><span><span className={`status-dot ${error ? 'status-muted' : ''}`} /> {error ? 'Unavailable' : 'Live log'}</span></div>
      </Panel>
    </div>
  )
}

import { useState } from 'react'
import { ArrowRight, Check, Info, QrCode, ShieldCheck, Ticket } from 'lucide-react'
import { EVENT_DATE, EVENT_NAME, formatDate } from '../data/tickets'
import { Button, Notice, Panel } from '../components/UI'

const presets = [50, 100, 200]
const MAX_BATCH_SIZE = 500
const PENDING_REQUEST_KEY = 'vertex-pending-ticket-batch'

function requestIdFor(quantity) {
  const key = `${PENDING_REQUEST_KEY}:${quantity}`
  try {
    const saved = sessionStorage.getItem(key)
    if (saved && /^[0-9a-f-]{36}$/i.test(saved)) return { requestId: saved, key }
  } catch {
    throw new Error('This browser cannot preserve the batch retry key. Enable session storage before generating tickets.')
  }
  const requestId = crypto.randomUUID()
  try {
    sessionStorage.setItem(key, requestId)
  } catch {
    throw new Error('This browser cannot preserve the batch retry key. Enable session storage before generating tickets.')
  }
  return { requestId, key }
}

export default function GenerateTickets({ tickets, batches, stats, onGenerate }) {
  const [quantity, setQuantity] = useState(100)
  const [custom, setCustom] = useState('')
  const [created, setCreated] = useState(null)
  const [pending, setPending] = useState(false)
  const [requestError, setRequestError] = useState('')
  const nextBatch = Math.max(0, ...batches.map((batch) => Number(batch.batch_number) || 0)) + 1

  async function generate(amount) {
    if (!Number.isInteger(amount) || amount < 1 || amount > MAX_BATCH_SIZE || pending) return
    setPending(true)
    setCreated(null)
    setRequestError('')
    try {
      const { requestId, key } = requestIdFor(amount)
      const batch = await onGenerate(amount, requestId)
      if (batch) {
        setCreated({ amount, batch: batch.batchNumber, at: batch.generatedAt })
        try {
          sessionStorage.removeItem(key)
        } catch {
          setRequestError('Tickets were generated, but the retry guard could not be cleared. Reload before generating another batch.')
        }
      }
    } catch (error) {
      setRequestError(error.message)
    } finally {
      setPending(false)
    }
  }

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> TICKET MANAGEMENT</div><h1>Generate tickets</h1><p>Create unique, QR-secured passes for your event.</p></div>
        <div className="generation-counter"><span>SHARED INVENTORY</span><strong>{stats ? Number(stats.total_tickets).toLocaleString() : '—'}</strong><small>tickets generated</small></div>
      </div>
      <Notice>Each batch is committed to Supabase atomically. There is no overall ticket cap; a single request can create up to {MAX_BATCH_SIZE} tickets.</Notice>

      <div className="generate-layout">
        <Panel title="Create a ticket batch" eyebrow="NEW BATCH" className="generate-panel">
          <p className="panel-description">Choose a quantity. IDs and QR tokens are generated with cryptographic randomness, encrypted server-side, and shared with all authorized scanners.</p>
          <div className="field-label">QUANTITY</div>
          <div className="quantity-options">
            {presets.map((value) => (
              <button key={value} className={`quantity-option ${quantity === value && !custom ? 'selected' : ''}`} onClick={() => { setQuantity(value); setCustom('') }}>
                <strong>{value}</strong><span>tickets</span>
              </button>
            ))}
          </div>
          <label className="field-label" htmlFor="custom-quantity">CUSTOM QUANTITY</label>
          <div className="custom-quantity-wrap"><input id="custom-quantity" type="number" min="1" max={MAX_BATCH_SIZE} placeholder={`Enter a quantity (up to ${MAX_BATCH_SIZE})`} value={custom} onChange={(event) => { setCustom(event.target.value); setQuantity(Number(event.target.value)) }} /><span>MAX {MAX_BATCH_SIZE}</span></div>
          <div className="generate-summary">
            <div className="summary-line"><span><Ticket size={15} /> Tickets in this batch</span><strong>{quantity || 0}</strong></div>
            <div className="summary-line"><span><QrCode size={15} /> Unique QR passes</span><strong>{quantity || 0}</strong></div>
            <div className="summary-line"><span><Info size={15} /> Next batch number</span><strong>#{String(nextBatch).padStart(3, '0')}</strong></div>
          </div>
          <Button icon={QrCode} className="generate-button" disabled={!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_BATCH_SIZE || pending} onClick={() => generate(quantity)}>
            {pending ? 'Generating securely…' : `Generate ${quantity || 0} tickets`} {!pending && <ArrowRight size={15} />}
          </Button>
          <p className="secure-caption"><ShieldCheck size={14} /> QR credentials are encrypted server-side and never saved to browser storage.</p>
          {created && <div className="success-panel"><span><Check size={16} /></span><div><strong>Batch #{String(created.batch).padStart(3, '0')} generated</strong><small>{created.amount} unique tickets · {formatDate(created.at, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</small></div></div>}
          {requestError && <p className="design-template-error" role="alert">{requestError}</p>}
        </Panel>

        <aside className="generate-aside">
          <div className="event-preview-card">
            <div className="event-preview-top"><span className="event-mini-mark">V</span><span>VERTEX EVENTS</span><span className="preview-live"><i /> CLOUD</span></div>
            <div className="event-preview-ornament"><div className="ornament-ring ring-one" /><div className="ornament-ring ring-two" /><div className="ornament-star">✳</div></div>
            <div className="event-preview-content"><span className="preview-kicker">AN EVENING TO REMEMBER</span><h2>{EVENT_NAME}</h2><div className="preview-rule" /><span className="preview-date">{formatDate(`${EVENT_DATE}T12:00:00`, { month: 'long', day: 'numeric', year: 'numeric' })}</span><span className="preview-place">INDIVIDUAL ADMISSION PASS</span></div>
            <div className="event-preview-footer"><span>DESIGNED FOR THE MOMENT</span><span>NO. {String(created?.batch || nextBatch).padStart(3, '0')}</span></div>
          </div>
          <div className="generation-facts">
            <div><span className="fact-number">01</span><div><strong>Unique by design</strong><p>Each credential uses cryptographically secure randomness.</p></div></div>
            <div><span className="fact-number">02</span><div><strong>Unlimited batches</strong><p>Generate additional batches without changing prior tickets.</p></div></div>
            <div><span className="fact-number">03</span><div><strong>One-time entry</strong><p>All batches use the same atomic server-side scanner.</p></div></div>
          </div>
        </aside>
      </div>
      {tickets.length === 0 && <p className="empty-inline">No tickets are currently listed. Existing local inventory is preserved separately and is not imported automatically.</p>}
    </div>
  )
}

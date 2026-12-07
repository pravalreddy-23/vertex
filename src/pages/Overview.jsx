import { ArrowRight, Ban, Download, QrCode, Ticket, TicketCheck } from 'lucide-react'

function MetricCard({ label, value, icon: Icon }) {
  return (
    <article className="metric-card">
      <div className="metric-icon metric-gold"><Icon size={18} strokeWidth={1.8} /></div>
      <span className="metric-label">{label}</span>
      <div className="metric-value">{value == null ? '—' : Number(value).toLocaleString()}</div>
    </article>
  )
}

export default function Overview({ stats, onNavigate }) {
  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> EVENT OVERVIEW</div><h1>Dashboard</h1><p>Shared ticket inventory for Christmas After Dark. SOLD indicates downloaded or distributed tickets, not confirmed payment.</p></div>
      </div>
      <div className="metric-grid">
        <MetricCard label="Total active tickets" value={stats?.total_tickets} icon={Ticket} />
        <MetricCard label="Available tickets" value={stats?.available_tickets} icon={QrCode} />
        <MetricCard label="Sold tickets" value={stats?.sold_tickets} icon={Download} />
        <MetricCard label="Used tickets" value={stats?.used_tickets} icon={TicketCheck} />
        <MetricCard label="Revoked tickets" value={stats?.revoked_tickets} icon={Ban} />
        <MetricCard label="Total distributed" value={stats?.distributed_tickets} icon={Download} />
      </div>
      <section className="quick-actions">
        <div className="quick-actions-intro"><div className="quick-actions-icon"><QrCode size={17} /></div><div><h2>Manage passes</h2><p>Generate, download, and scan from the shared inventory.</p></div></div>
        <div className="quick-action-buttons">
          <button className="quick-action" onClick={() => onNavigate('Generate Tickets')}><span className="quick-action-icon"><QrCode size={16} /></span><span><strong>Generate tickets</strong><small>Create a batch of up to 500</small></span><ArrowRight size={16} /></button>
          <button className="quick-action" onClick={() => onNavigate('Tickets')}><span className="quick-action-icon"><Ticket size={16} /></span><span><strong>View tickets</strong><small>Download individual or bulk passes</small></span><ArrowRight size={16} /></button>
          <button className="quick-action" onClick={() => onNavigate('Scanner Access')}><span className="quick-action-icon"><TicketCheck size={16} /></span><span><strong>Scanner access</strong><small>Create a staff link</small></span><ArrowRight size={16} /></button>
        </div>
      </section>
    </div>
  )
}

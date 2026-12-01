import {
  BarChart3,
  ChevronLeft,
  ChevronRight,
  LayoutDashboard,
  Palette,
  QrCode,
  ScanLine,
  Ticket,
  X,
} from 'lucide-react'

const navigation = [
  { label: 'Dashboard', icon: LayoutDashboard },
  { label: 'Generate Tickets', icon: QrCode },
  { label: 'Tickets', icon: Ticket },
  { label: 'Ticket Design', icon: Palette },
  { label: 'Scanner Access', icon: ScanLine },
]

export default function Sidebar({ activePage, onNavigate, isOpen, onClose, collapsed, onToggleCollapse }) {
  return (
    <>
      <button className={`sidebar-scrim ${isOpen ? 'visible' : ''}`} onClick={onClose} aria-label="Close navigation" />
      <aside className={`sidebar ${isOpen ? 'mobile-open' : ''} ${collapsed ? 'collapsed' : ''}`}>
        <div className="brand-row">
          <img className="brand-logo" src="/vertex-logo.jpeg" alt="VERTEX Events" />
          <div className="brand-copy">
            <span className="brand-name">VERTEX</span>
            <span className="brand-caption">EVENTS PLATFORM</span>
          </div>
          <button className="icon-button mobile-close" onClick={onClose} aria-label="Close navigation"><X size={18} /></button>
        </div>

        <div className="workspace-label">WORKSPACE</div>
        <nav className="main-nav" aria-label="Main navigation">
          {navigation.map(({ label, icon: Icon }) => (
            <button
              key={label}
              className={`nav-item ${activePage === label ? 'active' : ''}`}
              onClick={() => { onNavigate(label); onClose() }}
              title={collapsed ? label : undefined}
            >
              <Icon size={18} strokeWidth={1.8} />
              <span>{label}</span>
              {activePage === label && <span className="nav-active-mark" />}
            </button>
          ))}
        </nav>

        <div className="sidebar-bottom">
          <div className="sidebar-event-card">
            <div className="event-card-icon"><BarChart3 size={16} /></div>
            <div className="event-card-text">
              <span className="tiny-label">YOUR EVENT</span>
              <strong>Christmas After Dark</strong>
              <span>26 Dec 2026</span>
            </div>
          </div>
          <div className="sidebar-profile">
            <div className="avatar">OR</div>
            <div className="profile-copy"><strong>Organizer access</strong><span>PRIVATE LINK · Christmas After Dark</span></div>
            <ChevronRight className="profile-chevron" size={16} />
          </div>
        </div>
        <button className="collapse-button" onClick={onToggleCollapse} aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}>
          {collapsed ? <ChevronRight size={16} /> : <ChevronLeft size={16} />}
          {!collapsed && <span>Collapse menu</span>}
        </button>
      </aside>
    </>
  )
}

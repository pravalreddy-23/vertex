import { Menu, Moon, Sun } from 'lucide-react'

const pageDescriptions = {
  Dashboard: 'Your event at a glance.',
  'Generate Tickets': 'Create secure, unique ticket passes.',
  Tickets: 'View and download shared ticket inventory.',
  'Ticket Design': 'Make every pass feel like your event.',
  'Scanner Access': 'Create a private staff scanner link.',
}

export default function Topbar({ activePage, theme, onToggleTheme, onMenuClick }) {
  return (
    <header className="topbar">
      <div className="topbar-heading">
        <button className="icon-button menu-button" onClick={onMenuClick} aria-label="Open navigation"><Menu size={20} /></button>
        <div>
          <div className="breadcrumb"><span>VERTEX EVENTS</span><span className="breadcrumb-separator">/</span><strong>{activePage}</strong></div>
          <p>{pageDescriptions[activePage]}</p>
        </div>
      </div>
      <div className="topbar-actions">
        <span className="workspace-status"><span className="status-dot" /> Shared event</span>
        <span className="topbar-divider" />
        <button className="theme-toggle" onClick={onToggleTheme} aria-label={`Switch to ${theme === 'dark' ? 'light' : 'dark'} theme`}>
          {theme === 'dark' ? <Sun size={16} /> : <Moon size={16} />}
          <span>{theme === 'dark' ? 'Light mode' : 'Dark mode'}</span>
        </button>
      </div>
    </header>
  )
}

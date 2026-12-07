import { useCallback, useEffect, useRef, useState } from 'react'
import { AlertTriangle, X } from 'lucide-react'
import Sidebar from './components/Sidebar'
import Topbar from './components/Topbar'
import { Toast } from './components/UI'
import Overview from './pages/Overview'
import GenerateTickets from './pages/GenerateTickets'
import Tickets from './pages/Tickets'
import Design from './pages/Design'
import Settings from './pages/Settings'
import StandaloneScanner from './pages/StandaloneScanner'
import {
  exchangeOrganizerLink,
  fetchAdminTickets,
  fetchOrganizerDashboard,
  generateTicketBatch,
  loadCloudTicketTemplate,
  deleteOrganizerTickets,
  markOrganizerTicketsDownloaded,
  revokeOrganizerTicket,
} from './data/eventApi'
import { readTicketTemplate, saveTicketTemplate } from './utils/ticketExport'
import { supabaseConfigError } from './lib/supabase'
import './App.css'

const ORGANIZER_SESSION_KEY = 'vertex-organizer-session'
const PAGE_PATHS = {
  Dashboard: '/dashboard',
  'Generate Tickets': '/generate',
  Tickets: '/tickets',
  'Ticket Design': '/design',
  'Scanner Access': '/scanner-access',
}
const pathToPage = Object.fromEntries(Object.entries(PAGE_PATHS).map(([page, path]) => [path, page]))
let pendingOrganizerLinkExchange = null
let pendingOrganizerLinkToken = null

function readTheme() {
  try {
    return localStorage.getItem('vertex-events-theme') === 'light' ? 'light' : 'dark'
  } catch {
    return 'dark'
  }
}

function exchangeOrganizerLinkOnce(token) {
  if (!pendingOrganizerLinkExchange || pendingOrganizerLinkToken !== token) {
    pendingOrganizerLinkToken = token
    pendingOrganizerLinkExchange = exchangeOrganizerLink(token)
  }
  return pendingOrganizerLinkExchange
}

function clearOrganizerLinkExchange(token) {
  if (pendingOrganizerLinkToken === token) {
    pendingOrganizerLinkExchange = null
    pendingOrganizerLinkToken = null
  }
}

function removeOrganizerTokenFromUrl(token) {
  const params = new URLSearchParams(window.location.hash.slice(1))
  if (params.get('t') !== token) return
  params.delete('t')
  const hash = params.toString()
  window.history.replaceState({}, '', `${window.location.pathname}${window.location.search}${hash ? `#${hash}` : ''}`)
  queueMicrotask(() => clearOrganizerLinkExchange(token))
}

export default function App() {
  const [theme, setTheme] = useState(readTheme)
  const [themeError, setThemeError] = useState('')
  const [access, setAccess] = useState({ status: 'loading', dashboard: null, error: '' })
  const isStandaloneScanner = window.location.pathname === '/scan'

  function changeTheme(value) {
    setTheme(value)
    try {
      localStorage.setItem('vertex-events-theme', value)
      setThemeError('')
    } catch {
      setThemeError('Your theme changed for this session but could not be saved in this browser.')
    }
  }

  useEffect(() => {
    if (isStandaloneScanner) return undefined
    let active = true

    async function authorizeOrganizer() {
      const params = new URLSearchParams(window.location.hash.slice(1))
      const linkToken = params.get('t')

      try {
        if (linkToken) {
          await exchangeOrganizerLinkOnce(linkToken)
          removeOrganizerTokenFromUrl(linkToken)
        } else if (pendingOrganizerLinkExchange) {
          await pendingOrganizerLinkExchange
        } else {
          let sessionToken = ''
          try { sessionToken = sessionStorage.getItem(ORGANIZER_SESSION_KEY) || '' } catch {
            throw new Error('Private organizer access could not be restored in this browser.')
          }
          if (!sessionToken) {
            if (active) setAccess({ status: 'denied', dashboard: null, error: '' })
            return
          }
        }

        const dashboard = await fetchOrganizerDashboard()
        if (active) setAccess({ status: 'authorized', dashboard, error: '' })
      } catch (error) {
        if (linkToken) clearOrganizerLinkExchange(linkToken)
        if (active) setAccess({ status: 'error', dashboard: null, error: error.message })
      }
    }

    void authorizeOrganizer()
    return () => { active = false }
  }, [isStandaloneScanner])

  if (isStandaloneScanner) return <StandaloneScanner theme={theme} />
  if (access.status === 'loading') {
    return <main className={`access-screen theme-${theme}`}><div className="access-card">Checking private organizer access…</div></main>
  }
  if (access.status !== 'authorized') {
    const message = access.status === 'denied'
      ? 'This private organizer link is missing. Open the organizer link to continue.'
      : access.error || supabaseConfigError || 'Organizer access could not be verified.'
    return (
      <main className={`access-screen theme-${theme}`}>
        <div className="access-card">
          <img src="/vertex-logo.jpeg" alt="VERTEX Events" />
          <h1>Organizer access unavailable</h1>
          <p role="alert">{message}</p>
        </div>
      </main>
    )
  }

  return <DashboardApp initialDashboard={access.dashboard} theme={theme} onThemeChange={changeTheme} themeError={themeError} onClearThemeError={() => setThemeError('')} />
}

function DashboardApp({ initialDashboard, theme, onThemeChange, themeError, onClearThemeError }) {
  const [tickets, setTickets] = useState([])
  const [batches, setBatches] = useState(initialDashboard.batches)
  const [stats, setStats] = useState(initialDashboard.stats)
  const [ticketsLoading, setTicketsLoading] = useState(true)
  const [backendErrors, setBackendErrors] = useState({})
  const [ticketTemplate, setTicketTemplate] = useState(readTicketTemplate)
  const [ticketTemplateLoading, setTicketTemplateLoading] = useState(true)
  const [activePage, setActivePage] = useState(() => pathToPage[window.location.pathname] || 'Dashboard')
  const [sidebarOpen, setSidebarOpen] = useState(false)
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [toast, setToast] = useState(null)
  const toastTimer = useRef(null)

  const notify = useCallback((message, type = 'success') => {
    setToast({ message, type })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), 4200)
  }, [])

  useEffect(() => () => window.clearTimeout(toastTimer.current), [])

  const setServiceError = useCallback((service, message) => {
    setBackendErrors((current) => ({ ...current, [service]: message }))
  }, [])

  const clearServiceError = useCallback((service) => {
    setBackendErrors((current) => {
      const next = { ...current }
      delete next[service]
      return next
    })
  }, [])

  const refreshInventory = useCallback(async () => {
    try {
      setTickets(await fetchAdminTickets())
      clearServiceError('inventory')
      return true
    } catch (error) {
      setServiceError('inventory', `Ticket inventory could not be loaded: ${error.message}`)
      return false
    } finally {
      setTicketsLoading(false)
    }
  }, [clearServiceError, setServiceError])

  const refreshDashboard = useCallback(async () => {
    try {
      const dashboard = await fetchOrganizerDashboard()
      setStats(dashboard.stats)
      setBatches(dashboard.batches)
      clearServiceError('dashboard')
      return true
    } catch (error) {
      setServiceError('dashboard', `Dashboard data could not be loaded: ${error.message}`)
      return false
    }
  }, [clearServiceError, setServiceError])

  const cancelTicket = useCallback(async (ticketId) => {
    await revokeOrganizerTicket(ticketId)
    setTickets((current) => current.map((ticket) => (
      ticket.id === ticketId ? { ...ticket, status: 'REVOKED' } : ticket
    )))
    const [inventoryRefreshed, dashboardRefreshed] = await Promise.all([
      refreshInventory(),
      refreshDashboard(),
    ])
    return { inventoryRefreshed, dashboardRefreshed }
  }, [refreshDashboard, refreshInventory])

  const recordTicketDownloads = useCallback(async (ticketIds) => {
    const updatedTickets = await markOrganizerTicketsDownloaded(ticketIds)
    const updatesById = new Map(updatedTickets.map((ticket) => [ticket.ticketId, ticket]))
    setTickets((current) => current.map((ticket) => {
      const updated = updatesById.get(ticket.id)
      return updated ? { ...ticket, status: updated.status, soldAt: updated.soldAt } : ticket
    }))
    const [inventoryRefreshed, dashboardRefreshed] = await Promise.all([
      refreshInventory(),
      refreshDashboard(),
    ])
    if (!inventoryRefreshed || !dashboardRefreshed) {
      const failedRefreshes = [
        !inventoryRefreshed && 'ticket inventory',
        !dashboardRefreshed && 'dashboard statistics',
      ].filter(Boolean).join(' and ')
      notify(`Ticket download status was saved, but ${failedRefreshes} could not be refreshed.`, 'error')
    }
    return updatedTickets
  }, [notify, refreshDashboard, refreshInventory])

  const deleteTickets = useCallback(async (ticketIds) => {
    const deletedTickets = await deleteOrganizerTickets(ticketIds)
    const deletedIds = new Set(deletedTickets.map((ticket) => ticket.ticketId))
    setTickets((current) => current.filter((ticket) => !deletedIds.has(ticket.id)))
    const [inventoryRefreshed, dashboardRefreshed] = await Promise.all([
      refreshInventory(),
      refreshDashboard(),
    ])
    return { deletedTickets, inventoryRefreshed, dashboardRefreshed }
  }, [refreshDashboard, refreshInventory])

  const refreshTemplate = useCallback(async () => {
    try {
      const template = await loadCloudTicketTemplate()
      saveTicketTemplate(template)
      setTicketTemplate(template)
      clearServiceError('design')
    } catch (error) {
      setServiceError('design', `Shared ticket design could not be loaded: ${error.message}`)
    } finally {
      setTicketTemplateLoading(false)
    }
  }, [clearServiceError, setServiceError])

  useEffect(() => {
    const initialLoad = window.setTimeout(() => {
      void refreshInventory()
      void refreshDashboard()
      void refreshTemplate()
    }, 0)
    return () => window.clearTimeout(initialLoad)
  }, [refreshDashboard, refreshInventory, refreshTemplate])

  useEffect(() => {
    const interval = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return
      void refreshDashboard()
      if (activePage === 'Tickets') void refreshInventory()
    }, 5000)
    return () => window.clearInterval(interval)
  }, [activePage, refreshDashboard, refreshInventory])

  useEffect(() => {
    function refreshVisibleInventory() {
      if (document.visibilityState !== 'visible') return
      void refreshInventory()
      void refreshDashboard()
    }

    let channel
    if ('BroadcastChannel' in window) {
      channel = new BroadcastChannel('vertex-event-inventory')
      channel.addEventListener('message', (event) => {
        if (event.data?.type === 'ticket-scan') refreshVisibleInventory()
      })
    }
    window.addEventListener('focus', refreshVisibleInventory)
    document.addEventListener('visibilitychange', refreshVisibleInventory)
    return () => {
      channel?.close()
      window.removeEventListener('focus', refreshVisibleInventory)
      document.removeEventListener('visibilitychange', refreshVisibleInventory)
    }
  }, [refreshDashboard, refreshInventory])

  useEffect(() => {
    function restorePage() {
      const nextPage = pathToPage[window.location.pathname]
      if (nextPage) setActivePage(nextPage)
    }
    window.addEventListener('popstate', restorePage)
    if (!pathToPage[window.location.pathname]) window.history.replaceState({}, '', PAGE_PATHS.Dashboard)
    return () => window.removeEventListener('popstate', restorePage)
  }, [])

  function navigate(page) {
    const path = PAGE_PATHS[page] || PAGE_PATHS.Dashboard
    if (window.location.pathname !== path) window.history.pushState({}, '', path)
    setActivePage(page)
  }

  async function generateTickets(quantity, requestId) {
    try {
      const batch = await generateTicketBatch(quantity, requestId)
      clearServiceError('generation')
      await Promise.all([refreshInventory(), refreshDashboard()])
      notify(`Batch #${String(batch.batchNumber).padStart(3, '0')} created with ${batch.quantity} tickets.`, 'success')
      return batch
    } catch (error) {
      setServiceError('generation', `Ticket generation failed: ${error.message}`)
      notify(`Ticket generation failed: ${error.message}`, 'error')
      return null
    }
  }

  const pageProps = {
    tickets,
    batches,
    stats,
    ticketsLoading,
    templateLoading: ticketTemplateLoading,
    ticketTemplate,
    onTemplateChange: setTicketTemplate,
    onNavigate: navigate,
    onRefresh: refreshInventory,
    onCancelTicket: cancelTicket,
    onTicketsDownloaded: recordTicketDownloads,
    onDeleteTickets: deleteTickets,
    notify,
  }
  let page
  switch (activePage) {
    case 'Generate Tickets':
      page = <GenerateTickets {...pageProps} onGenerate={generateTickets} />
      break
    case 'Tickets':
      page = <Tickets {...pageProps} />
      break
    case 'Ticket Design':
      page = <Design {...pageProps} />
      break
    case 'Scanner Access':
      page = <Settings />
      break
    default:
      page = <Overview {...pageProps} />
  }

  const messages = [...new Set(Object.values(backendErrors).filter(Boolean))]
  return (
    <div className={`app-shell theme-${theme}`}>
      <Sidebar
        activePage={activePage}
        onNavigate={navigate}
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        collapsed={sidebarCollapsed}
        onToggleCollapse={() => setSidebarCollapsed((value) => !value)}
      />
      <div className="app-main">
        <Topbar activePage={activePage} theme={theme} onToggleTheme={() => onThemeChange(theme === 'dark' ? 'light' : 'dark')} onMenuClick={() => setSidebarOpen(true)} />
        {(messages.length > 0 || themeError) && (
          <div className="storage-warning" role="alert">
            <AlertTriangle size={16} />
            <span>{messages.join(' ')}{themeError && ` ${themeError}`}</span>
            <button onClick={() => { setBackendErrors({}); onClearThemeError() }} aria-label="Dismiss warning"><X size={15} /></button>
          </div>
        )}
        <main className="main-content">{page}</main>
        <footer className="app-footer"><span>VERTEX EVENTS <span className="footer-dot">·</span> 2026</span><span>Crafted for a night worth remembering.</span></footer>
      </div>
      <Toast toast={toast} onDismiss={() => setToast(null)} />
    </div>
  )
}

export const STORAGE_KEY = 'vertex-events-tickets-v1'
export const EVENT_NAME = 'Christmas After Dark'
export const EVENT_DATE = '2026-12-26'

export function loadTickets() {
  const stored = localStorage.getItem(STORAGE_KEY)
  if (stored === null) return []

  const parsed = JSON.parse(stored)
  if (!Array.isArray(parsed)) {
    throw new Error('Saved ticket data is invalid. Clear the browser storage to start a fresh local workspace.')
  }
  return parsed
}

export function formatDate(value, options = { month: 'short', day: 'numeric', year: 'numeric' }) {
  if (!value) return '—'
  return new Intl.DateTimeFormat('en', options).format(new Date(value))
}

export function formatTime(value) {
  if (!value) return '—'
  return new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(new Date(value))
}

import { supabase } from '../lib/supabase'
import { readTicketTemplate } from '../utils/ticketExport'

const TICKET_PAGE_SIZE = 200
const EXPORT_PAGE_SIZE = 500
const ORGANIZER_SESSION_KEY = 'vertex-organizer-session'

function assertSupabase() {
  if (!supabase) throw new Error('Supabase is not configured for this workspace.')
}

function getOrganizerSession() {
  try {
    const token = sessionStorage.getItem(ORGANIZER_SESSION_KEY)
    if (!token || !/^[0-9a-f]{64}$/.test(token)) {
      throw new Error('Open your private organizer link to continue.')
    }
    return token
  } catch (error) {
    if (error instanceof Error && error.message === 'Open your private organizer link to continue.') throw error
    throw new Error('Organizer access could not be restored in this browser.', { cause: error })
  }
}

async function invokeFunction(name, body, { organizer = true } = {}) {
  assertSupabase()
  const headers = organizer ? { Authorization: `Bearer ${getOrganizerSession()}` } : undefined
  const { data, error } = await supabase.functions.invoke(name, { body, headers })
  if (error) {
    let message = error.message || `The ${name} service could not be reached.`
    if (error.context instanceof Response) {
      try {
        const responseBody = await error.context.clone().json()
        if (typeof responseBody?.message === 'string') message = responseBody.message
      } catch {
        message = error.message || `The ${name} service could not be reached.`
      }
    }
    throw new Error(message, { cause: error })
  }
  return data
}

export async function exchangeOrganizerLink(token) {
  const data = await invokeFunction('exchange-organizer-link', { token }, { organizer: false })
  if (typeof data?.sessionToken !== 'string' || !/^[0-9a-f]{64}$/.test(data.sessionToken)) {
    throw new Error('Organizer access could not be verified.')
  }
  try {
    sessionStorage.setItem(ORGANIZER_SESSION_KEY, data.sessionToken)
  } catch {
    throw new Error('This browser could not store the private organizer session.')
  }
  return data
}

export async function fetchOrganizerDashboard() {
  const data = await invokeFunction('organizer-dashboard', {})
  if (typeof data?.eventId !== 'string' || !data.stats || !Array.isArray(data.batches)) {
    throw new Error('Organizer dashboard response could not be verified.')
  }
  return data
}

export async function fetchEventStats(eventId) {
  assertSupabase()
  const { data, error } = await supabase.rpc('get_event_dashboard_stats', { p_event_id: eventId })
  if (error) throw new Error(error.message || 'Event statistics could not be loaded.')
  const stats = Array.isArray(data) ? data[0] : data
  if (!stats) throw new Error('Event statistics response was empty.')
  return stats
}

export async function fetchAdminTickets() {
  const tickets = []
  let page = 0
  let hasMore = true

  while (hasMore) {
    const data = await invokeFunction('admin-tickets', { page, limit: TICKET_PAGE_SIZE })
    if (!Array.isArray(data?.tickets) || !Number.isSafeInteger(data.totalCount)) {
      throw new Error('Ticket inventory response was invalid.')
    }

    tickets.push(...data.tickets)
    hasMore = tickets.length < data.totalCount
    page += 1
    if (hasMore && data.tickets.length === 0) throw new Error('Ticket inventory pagination ended unexpectedly.')
  }

  return tickets.sort((left, right) => (
    new Date(right.generatedAt).getTime() - new Date(left.generatedAt).getTime()
    || left.id.localeCompare(right.id)
  ))
}

export async function generateTicketBatch(quantity, requestId) {
  const data = await invokeFunction('generate-tickets', { quantity, requestId })
  if (!Number.isSafeInteger(data?.batchNumber) || data.quantity !== quantity) {
    throw new Error('Ticket batch response could not be verified.')
  }
  return data
}

export async function revokeOrganizerTicket(ticketId) {
  const data = await invokeFunction('organizer-revoke-ticket', { ticketId })
  if (data?.ticketId !== ticketId || data.status !== 'REVOKED' || typeof data.revokedAt !== 'string') {
    throw new Error('Ticket cancellation response could not be verified.')
  }
  return data
}

export async function markOrganizerTicketsDownloaded(ticketIds) {
  const data = await invokeFunction('organizer-mark-downloaded', { ticketIds })
  const updatedIds = new Set((Array.isArray(data?.tickets) ? data.tickets : []).map((ticket) => ticket.ticketId))
  if (!Array.isArray(data?.tickets) || data.tickets.length !== ticketIds.length
    || updatedIds.size !== ticketIds.length
    || data.tickets.some((ticket) => (
      !ticketIds.includes(ticket.ticketId)
      || !['SOLD', 'USED'].includes(ticket.status)
      || (ticket.soldAt !== null && typeof ticket.soldAt !== 'string')
    ))) {
    throw new Error('Ticket download status response could not be verified.')
  }
  return data.tickets
}

export async function deleteOrganizerTickets(ticketIds) {
  const data = await invokeFunction('organizer-delete-tickets', { ticketIds })
  const deletedIds = new Set((Array.isArray(data?.deletedTickets) ? data.deletedTickets : []).map((ticket) => ticket.ticketId))
  if (!Array.isArray(data?.deletedTickets) || data.deletedTickets.length !== ticketIds.length
    || deletedIds.size !== ticketIds.length
    || data.deletedTickets.some((ticket) => (
      !ticketIds.includes(ticket.ticketId)
      || !Number.isSafeInteger(ticket.serialNumber)
      || !['GENERATED', 'SOLD', 'USED', 'REVOKED'].includes(ticket.status)
      || typeof ticket.deletedAt !== 'string'
    ))) {
    throw new Error('Ticket deletion response could not be verified.')
  }
  return data.deletedTickets
}

export async function exportCloudTickets(ticketIds) {
  const exported = []
  for (let offset = 0; offset < ticketIds.length; offset += EXPORT_PAGE_SIZE) {
    const ids = ticketIds.slice(offset, offset + EXPORT_PAGE_SIZE)
    const data = await invokeFunction('export-tickets', { ticketIds: ids })
    if (!Array.isArray(data?.tickets) || data.tickets.length !== ids.length) {
      throw new Error('Ticket export response could not be verified.')
    }
    exported.push(...data.tickets)
  }
  return exported
}

export async function issueScannerLink(label, expiresAt) {
  const data = await invokeFunction('issue-scanner-link', {
    label,
    expiresAt: expiresAt ? new Date(expiresAt).toISOString() : null,
  })
  if (!data?.scannerUrl || !data?.link?.id) throw new Error('Scanner link response could not be verified.')
  return data
}

export async function revokeScannerLink(linkId) {
  const data = await invokeFunction('revoke-scanner-link', { linkId })
  if (data?.linkId !== linkId) throw new Error('Scanner link revocation response could not be verified.')
  return data
}

export async function loadCloudTicketTemplate() {
  const data = await invokeFunction('get-ticket-template', {})
  const row = data?.template
  if (!row) return readTicketTemplate()
  const savedTemplate = readTicketTemplate()

  let artworkDataUrl = null
  if (row.artworkUrl) {
    const response = await fetch(row.artworkUrl, { cache: 'no-store' })
    if (!response.ok) throw new Error('The saved ticket artwork could not be downloaded.')
    const image = await response.blob()
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(image.type)) {
      throw new Error('The saved ticket artwork has an unsupported file type.')
    }
    artworkDataUrl = URL.createObjectURL(image)
  }

  const savedSerialStyle = typeof row.serialPlacement?.fontSizeRatio === 'number'
  return {
    ...savedTemplate,
    positions: {
      qr: { x: row.qrPlacement.x * 100, y: row.qrPlacement.y * 100 },
      serial: { x: row.serialPlacement.x * 100, y: row.serialPlacement.y * 100 },
    },
    serialColor: savedSerialStyle && typeof row.serialPlacement.color === 'string'
      ? row.serialPlacement.color
      : savedTemplate.serialColor,
    serialFontSizeRatio: savedSerialStyle ? row.serialPlacement.fontSizeRatio : savedTemplate.serialFontSizeRatio,
    fit: row.artworkFit,
    resolution: row.exportResolution,
    qrHeightRatio: row.qrPlacement.size,
    artworkPath: row.artworkPath,
    artworkDataUrl,
    artworkWidth: row.artworkWidth,
    artworkHeight: row.artworkHeight,
  }
}

export async function uploadTicketArtwork(file) {
  assertSupabase()
  const extensionByType = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
  if (!extensionByType[file.type] || file.size > 10 * 1024 * 1024) {
    throw new Error('Choose a PNG, JPG or WEBP image no larger than 10 MB.')
  }
  const data = await invokeFunction('upload-ticket-artwork', createArtworkFormData(file))
  if (typeof data?.path !== 'string') throw new Error('The artwork upload could not be verified.')
  return data.path
}

function createArtworkFormData(file) {
  const form = new FormData()
  form.append('file', file, file.name || 'ticket-artwork')
  return form
}

export async function saveCloudTicketTemplate(template) {
  const data = await invokeFunction('save-ticket-template', {
    artworkPath: template.artworkPath || null,
    artworkWidth: template.artworkWidth,
    artworkHeight: template.artworkHeight,
    artworkFit: template.fit,
    exportResolution: template.resolution,
    qrPlacement: {
      x: template.positions.qr.x / 100,
      y: template.positions.qr.y / 100,
      size: template.qrHeightRatio,
    },
    serialPlacement: {
      x: template.positions.serial.x / 100,
      y: template.positions.serial.y / 100,
      color: template.serialColor,
      fontSizeRatio: template.serialFontSizeRatio,
    },
  })
  if (!data?.saved) throw new Error('The shared ticket template save could not be verified.')
  return data.template
}

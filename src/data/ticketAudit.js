import { EVENT_DATE, STORAGE_KEY } from './tickets'

const REQUIRED_FIELDS = ['id', 'batch', 'status', 'generatedAt', 'scannedAt', 'eventName', 'eventDate', 'qrPayload']
const STATUS_MAP = { Available: 'GENERATED', Revoked: 'REVOKED' }

function isValidDate(value) {
  return typeof value === 'string' && value.trim() !== '' && Number.isFinite(Date.parse(value))
}

function isValidEventDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = new Date(`${value}T00:00:00.000Z`)
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

function findDuplicates(values) {
  const counts = new Map()
  for (const value of values) counts.set(value, (counts.get(value) || 0) + 1)
  return {
    values: [...counts.entries()].filter(([, count]) => count > 1).map(([value]) => value),
    excessCount: [...counts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0),
  }
}

function increment(counts, field) {
  counts[field] = (counts[field] || 0) + 1
}

function statusLabel(value) {
  if (typeof value !== 'string') return 'Invalid status value'
  if (['Available', 'Revoked', 'GENERATED', 'SOLD', 'USED', 'REVOKED', 'Sold', 'Used'].includes(value)) return value
  if (/^[A-Za-z][A-Za-z0-9 _-]{0,31}$/.test(value)) return value
  return 'Other status (value redacted)'
}

export async function auditLocalTickets() {
  let serialized
  try {
    serialized = localStorage.getItem(STORAGE_KEY)
  } catch {
    return { ok: false, error: 'Browser storage could not be read. No ticket data was changed.' }
  }

  if (serialized === null) {
    return {
      ok: true,
      storagePresent: false,
      ticketCount: 0,
      batchCount: 0,
      duplicateTicketIds: [],
      duplicateTicketIdCount: 0,
      duplicateQrPayloadCount: 0,
      duplicateQrHashCount: 0,
      missingFields: {},
      invalidFields: {},
      statuses: {},
      unsupportedStatuses: [],
      metadataDifferences: { eventName: 0, eventDate: 0 },
      revokedWithoutTimestamp: 0,
      schemaCompatible: false,
      blockers: ['No saved local ticket inventory was found.'],
      warnings: [],
    }
  }

  let tickets
  try {
    tickets = JSON.parse(serialized)
  } catch {
    return { ok: false, error: 'Saved ticket data is not valid JSON. The original browser data was left unchanged.' }
  }
  if (!Array.isArray(tickets)) {
    return { ok: false, error: 'Saved ticket data is not an array. The original browser data was left unchanged.' }
  }

  const missingFields = Object.create(null)
  const invalidFields = Object.create(null)
  const statuses = Object.create(null)
  const validBatches = []
  const ids = []
  const payloads = []
  const unsupportedStatuses = new Set()
  const metadataDifferences = { eventName: 0, eventDate: 0 }
  let revokedWithoutTimestamp = 0
  let invalidTicketCount = 0
  let futureGeneratedDates = 0

  for (const ticket of tickets) {
    if (!ticket || typeof ticket !== 'object' || Array.isArray(ticket)) {
      invalidTicketCount += 1
      increment(invalidFields, 'ticket record')
      continue
    }

    let ticketIsInvalid = false
    for (const field of REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(ticket, field)) {
        increment(missingFields, field)
        if (field !== 'scannedAt') ticketIsInvalid = true
      }
    }
    if (typeof ticket.id !== 'string' || !ticket.id.trim()) {
      increment(invalidFields, 'id')
      ticketIsInvalid = true
    } else {
      ids.push(ticket.id)
    }

    if (!Number.isSafeInteger(ticket.batch) || ticket.batch < 1) {
      increment(invalidFields, 'batch')
      ticketIsInvalid = true
    } else {
      validBatches.push(ticket.batch)
    }

    if (typeof ticket.status !== 'string' || !ticket.status.trim()) {
      increment(invalidFields, 'status')
      ticketIsInvalid = true
    } else {
      const label = statusLabel(ticket.status)
      increment(statuses, label)
      if (!Object.prototype.hasOwnProperty.call(STATUS_MAP, ticket.status)) unsupportedStatuses.add(label)
    }

    if (!isValidDate(ticket.generatedAt)) {
      increment(invalidFields, 'generatedAt')
      ticketIsInvalid = true
    } else if (Date.parse(ticket.generatedAt) > Date.now()) {
      futureGeneratedDates += 1
      ticketIsInvalid = true
    }

    if (ticket.scannedAt !== null && ticket.scannedAt !== undefined && !isValidDate(ticket.scannedAt)) {
      increment(invalidFields, 'scannedAt')
      ticketIsInvalid = true
    }

    if (typeof ticket.eventName !== 'string' || !ticket.eventName.trim()) {
      increment(invalidFields, 'eventName')
      ticketIsInvalid = true
    } else if (ticket.eventName.trim() !== 'Christmas After Dark') {
      metadataDifferences.eventName += 1
    }

    if (!isValidEventDate(ticket.eventDate)) {
      increment(invalidFields, 'eventDate')
      ticketIsInvalid = true
    } else if (ticket.eventDate !== EVENT_DATE) {
      metadataDifferences.eventDate += 1
    }

    if (typeof ticket.qrPayload !== 'string' || !ticket.qrPayload.trim()) {
      increment(invalidFields, 'qrPayload')
      ticketIsInvalid = true
    } else {
      payloads.push(ticket.qrPayload)
    }

    if (ticket.status === 'Revoked' && !isValidDate(ticket.revokedAt)) revokedWithoutTimestamp += 1
    if (ticket.status === 'Used' || ticket.status === 'USED') {
      increment(invalidFields, 'used ticket redemption metadata')
      ticketIsInvalid = true
    }
    if (ticket.status === 'Sold' || ticket.status === 'SOLD') {
      increment(invalidFields, 'sold timestamp')
      ticketIsInvalid = true
    }
    if (ticketIsInvalid) invalidTicketCount += 1
  }

  const duplicateIds = findDuplicates(ids)
  const duplicatePayloads = findDuplicates(payloads)
  const hashCounts = new Map()
  try {
    for (const payload of payloads) {
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(payload)))
      const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('')
      hashCounts.set(hash, (hashCounts.get(hash) || 0) + 1)
    }
  } catch {
    return { ok: false, error: 'Web Crypto is unavailable; ticket QR hashes could not be audited.' }
  }

  const duplicateQrHashCount = [...hashCounts.values()].reduce((total, count) => total + Math.max(0, count - 1), 0)
  const blockers = []
  const warnings = []
  if (duplicateIds.excessCount) blockers.push(`${duplicateIds.excessCount} duplicate ticket ID occurrence(s) were found.`)
  if (duplicatePayloads.excessCount) blockers.push(`${duplicatePayloads.excessCount} duplicate QR payload occurrence(s) were found.`)
  if (duplicateQrHashCount) blockers.push(`${duplicateQrHashCount} duplicate SHA-256 QR hash occurrence(s) were found.`)
  if (invalidTicketCount) blockers.push(`${invalidTicketCount} ticket record(s) contain invalid or unsupported migration fields.`)
  if (unsupportedStatuses.size) blockers.push(`Unsupported ticket status(es): ${[...unsupportedStatuses].join(', ')}.`)
  if (revokedWithoutTimestamp) warnings.push(`${revokedWithoutTimestamp} revoked ticket(s) have no local revocation timestamp; migration must assign a clearly identified import-time timestamp.`)
  if (futureGeneratedDates) blockers.push(`${futureGeneratedDates} ticket(s) have a generated timestamp in the future.`)
  if (metadataDifferences.eventName || metadataDifferences.eventDate) {
    warnings.push('Some ticket event metadata differs from the seeded Christmas After Dark event. The database stores event name/date on the event record, not per ticket.')
  }

  return {
    ok: true,
    storagePresent: true,
    ticketCount: tickets.length,
    batchCount: new Set(validBatches).size,
    duplicateTicketIds: duplicateIds.values,
    duplicateTicketIdCount: duplicateIds.excessCount,
    duplicateQrPayloadCount: duplicatePayloads.excessCount,
    duplicateQrHashCount,
    missingFields,
    invalidFields,
    invalidTicketCount,
    statuses,
    unsupportedStatuses: [...unsupportedStatuses],
    metadataDifferences,
    revokedWithoutTimestamp,
    schemaCompatible: blockers.length === 0,
    blockers,
    warnings,
  }
}

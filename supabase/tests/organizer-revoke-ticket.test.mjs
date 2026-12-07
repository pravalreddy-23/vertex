import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { HttpError } from '../functions/_shared/http.ts'
import { createOrganizerRevokeHandler } from '../functions/organizer-revoke-ticket/handler.ts'

const draftMigration = readFileSync(
  new URL('../migrations/007_used_ticket_cancellation.sql', import.meta.url),
  'utf8',
)
const sessionToken = 'a'.repeat(64)
const expiredSessionToken = 'b'.repeat(64)
const revokedSessionToken = 'c'.repeat(64)
const ticketId = 'SYNTHETIC-TICKET-101'
const revokedTicket = {
  public_ticket_id: ticketId,
  status: 'REVOKED',
  revoked_at: '2026-12-03T12:00:00.000Z',
}

function createHarness(rpcResult = { data: [revokedTicket], error: null }) {
  const calls = []
  const handler = createOrganizerRevokeHandler(async (request) => {
    const authorization = request.headers.get('authorization')
    if (authorization !== `Bearer ${sessionToken}`) {
      const expired = authorization === `Bearer ${expiredSessionToken}`
        || authorization === `Bearer ${revokedSessionToken}`
      throw new HttpError(
        401,
        expired ? 'organizer_session_expired' : 'organizer_access_required',
        expired ? 'Organizer access has expired.' : 'Open your private organizer link to continue.',
      )
    }
    return {
      revokeTicket: async (id) => {
        calls.push(id)
        if (typeof rpcResult === 'function') return rpcResult(id)
        return rpcResult
      },
    }
  })
  return { calls, handler }
}

function post(body, token = sessionToken) {
  return new Request('https://vertex.test/organizer-revoke-ticket', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

test('revokes an authorized synthetic ticket and returns only safe result fields', async () => {
  const { calls, handler } = createHarness()
  const response = await handler(post({ ticketId }))

  assert.equal(response.status, 200)
  assert.deepEqual(await response.json(), {
    ticketId,
    status: 'REVOKED',
    revokedAt: revokedTicket.revoked_at,
  })
  assert.deepEqual(calls, [ticketId])
})

test('supports an already-revoked ticket as an idempotent success', async () => {
  const { handler } = createHarness()
  const response = await handler(post({ ticketId }))

  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'REVOKED')
})

test('returns success when the atomic RPC cancels a previously used synthetic ticket', async () => {
  const { handler } = createHarness({
    data: [{
      public_ticket_id: ticketId,
      status: 'REVOKED',
      revoked_at: '2026-12-03T12:00:00.000Z',
    }],
    error: null,
  })
  const response = await handler(post({ ticketId }))

  assert.equal(response.status, 200)
  assert.equal((await response.json()).status, 'REVOKED')
})

test('returns a conflict when the atomic RPC rejects an unsupported state', async () => {
  const { handler } = createHarness({ data: null, error: { code: '55000' } })
  const response = await handler(post({ ticketId }))

  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), {
    error: 'ticket_state_conflict',
    message: 'The ticket is not in a cancellable state.',
  })
})

test('returns the same not-found response for unknown or cross-event ticket IDs', async () => {
  const { handler } = createHarness({ data: null, error: { code: 'P0002' } })
  const response = await handler(post({ ticketId: 'OTHER-EVENT-TICKET' }))

  assert.equal(response.status, 404)
  assert.deepEqual(await response.json(), {
    error: 'ticket_not_found',
    message: 'The ticket was not found.',
  })
})

test('rejects caller-supplied event IDs and malformed ticket IDs before the RPC', async () => {
  const { calls, handler } = createHarness()
  const extraEvent = await handler(post({ ticketId, eventId: 'caller-event' }))
  const blankTicket = await handler(post({ ticketId: '   ' }))
  const missingTicket = await handler(post({}))
  const malformedJson = await handler(post('{'))

  assert.equal(extraEvent.status, 422)
  assert.equal(blankTicket.status, 422)
  assert.equal(missingTicket.status, 422)
  assert.equal(malformedJson.status, 400)
  assert.deepEqual(calls, [])
})

test('rejects missing, malformed, expired, and revoked organizer sessions before the RPC', async () => {
  const { calls, handler } = createHarness()
  const missing = await handler(new Request('https://vertex.test/organizer-revoke-ticket', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ticketId }),
  }))
  const invalid = await handler(post({ ticketId }, 'not-a-session'))
  const expired = await handler(post({ ticketId }, expiredSessionToken))
  const revoked = await handler(post({ ticketId }, revokedSessionToken))

  assert.equal(missing.status, 401)
  assert.equal(invalid.status, 401)
  assert.equal(expired.status, 401)
  assert.equal(revoked.status, 401)
  assert.deepEqual(calls, [])
})

test('returns a generic server error when the RPC request fails', async () => {
  const { handler } = createHarness(() => {
    throw new Error('Synthetic network failure containing private details.')
  })
  const response = await handler(post({ ticketId }))

  assert.equal(response.status, 500)
  assert.deepEqual(await response.json(), {
    error: 'internal_error',
    message: 'The operation could not be completed.',
  })
})

test('does not disclose RPC failures or service credentials', async () => {
  const { handler } = createHarness({ data: null, error: { code: 'XX000' } })
  const response = await handler(post({ ticketId }))
  const body = await response.text()

  assert.equal(response.status, 500)
  assert.deepEqual(JSON.parse(body), {
    error: 'ticket_update_failed',
    message: 'The ticket could not be revoked.',
  })
  assert.doesNotMatch(body, /service.role|qr|session/i)
})

function revokeSyntheticTicket(ticket, now) {
  if (ticket.status === 'REVOKED') return { ...ticket }
  if (!['GENERATED', 'SOLD', 'USED'].includes(ticket.status)) {
    throw new Error('Unsupported synthetic ticket status')
  }
  const timestampFloor = [ticket.generated_at, ticket.sold_at, ticket.used_at]
    .filter(Boolean)
    .map((timestamp) => Date.parse(timestamp))
  return {
    ...ticket,
    status: 'REVOKED',
    revoked_at: new Date(Math.max(now, ...timestampFloor)).toISOString(),
  }
}

function summarizeSyntheticTickets(tickets) {
  const unused = tickets.filter((ticket) => ['GENERATED', 'SOLD'].includes(ticket.status)).length
  const used = tickets.filter((ticket) => ticket.status === 'USED').length
  const revoked = tickets.filter((ticket) => ticket.status === 'REVOKED').length
  const active = unused + used
  return {
    total: tickets.length,
    unused,
    used,
    revoked,
    active,
    attendancePercentage: active === 0 ? 0 : (used / active) * 100,
  }
}

test('synthetic GENERATED, SOLD, USED, and REVOKED fixtures preserve history and count consistently', () => {
  const now = Date.parse('2026-12-03T13:00:00.000Z')
  const generated = {
    status: 'GENERATED',
    generated_at: '2026-12-03T10:00:00.000Z',
    sold_at: null,
    used_at: null,
    redeemed_by_staff_id: null,
    scanner_link_id: null,
    revoked_at: null,
  }
  const sold = {
    ...generated,
    status: 'SOLD',
    sold_at: '2026-12-03T10:30:00.000Z',
  }
  const used = {
    ...sold,
    status: 'USED',
    used_at: '2026-12-03T11:00:00.000Z',
    redeemed_by_staff_id: null,
    scanner_link_id: 'SYNTHETIC-SCANNER-LINK',
  }
  const usedByStaff = {
    ...used,
    redeemed_by_staff_id: 'SYNTHETIC-STAFF',
    scanner_link_id: null,
  }
  const revokedUnused = {
    ...generated,
    status: 'REVOKED',
    revoked_at: '2026-12-03T12:00:00.000Z',
  }
  const revokedUsed = {
    ...used,
    status: 'REVOKED',
    revoked_at: '2026-12-03T12:00:00.000Z',
  }

  for (const original of [generated, sold, used, usedByStaff]) {
    const revoked = revokeSyntheticTicket(original, now)
    assert.equal(revoked.status, 'REVOKED')
    assert.equal(revoked.sold_at, original.sold_at)
    assert.equal(revoked.used_at, original.used_at)
    assert.equal(revoked.redeemed_by_staff_id, original.redeemed_by_staff_id)
    assert.equal(revoked.scanner_link_id, original.scanner_link_id)
    if (original.used_at) assert.ok(Date.parse(revoked.revoked_at) >= Date.parse(original.used_at))
  }

  assert.deepEqual(revokeSyntheticTicket(revokedUsed, now), revokedUsed)
  assert.ok(Date.parse(revokedUsed.revoked_at) >= Date.parse(revokedUsed.used_at))
  const metrics = summarizeSyntheticTickets([
    generated,
    sold,
    used,
    usedByStaff,
    revokedUnused,
    revokedUsed,
  ])
  assert.deepEqual(metrics, {
    total: 6,
    unused: 2,
    used: 2,
    revoked: 2,
    active: 4,
    attendancePercentage: 50,
  })
  assert.equal(summarizeSyntheticTickets([]).attendancePercentage, 0)
})

test('draft migration preserves the organizer stats shape and updates only revocation fields', () => {
  const organizerStatsFunction = draftMigration.match(
    /CREATE OR REPLACE FUNCTION public\.get_organizer_dashboard_stats[\s\S]*?\$function\$;/,
  )?.[0]

  assert.ok(organizerStatsFunction)
  assert.match(
    organizerStatsFunction,
    /RETURNS TABLE \(total_tickets bigint, unused_tickets bigint, used_tickets bigint\)/,
  )
  assert.match(
    organizerStatsFunction,
    /SELECT count\(ticket\.id\) AS total_tickets,\s*count\(ticket\.id\) FILTER \(WHERE ticket\.status IN \('GENERATED', 'SOLD'\)\) AS unused_tickets,\s*count\(ticket\.id\) FILTER \(WHERE ticket\.status = 'USED'\) AS used_tickets/i,
  )
  assert.match(draftMigration, /SET status = 'REVOKED', revoked_at = v_revoked_at/)
  assert.match(draftMigration, /IF v_status IN \('GENERATED', 'SOLD', 'USED'\) THEN/)
})

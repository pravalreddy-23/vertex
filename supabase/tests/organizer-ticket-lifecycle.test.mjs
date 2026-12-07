import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { HttpError } from '../functions/_shared/http.ts'
import { createOrganizerDeleteTicketsHandler } from '../functions/organizer-delete-tickets/handler.ts'
import { createOrganizerMarkDownloadedHandler } from '../functions/organizer-mark-downloaded/handler.ts'

const migration = readFileSync(
  new URL('../migrations/008_ticket_download_and_deletion.sql', import.meta.url),
  'utf8',
)
const scannerMigration = readFileSync(
  new URL('../migrations/006_private_organizer_v1.sql', import.meta.url),
  'utf8',
)
const sessionToken = 'd'.repeat(64)
const ticketIds = ['SYNTHETIC-AVAILABLE', 'SYNTHETIC-SOLD', 'SYNTHETIC-USED', 'SYNTHETIC-REVOKED']

function createHandlerHarness(createHandler, operation, rpcResult) {
  const calls = []
  const handler = createHandler(async (request) => {
    if (request.headers.get('authorization') !== `Bearer ${sessionToken}`) {
      throw new HttpError(401, 'organizer_access_required', 'Open your private organizer link to continue.')
    }
    return {
      [operation]: async (ids) => {
        calls.push(ids)
        if (typeof rpcResult === 'function') return rpcResult(ids)
        return rpcResult
      },
    }
  })
  return { calls, handler }
}

function post(body, token = sessionToken) {
  return new Request('https://vertex.test/ticket-operation', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
}

test('marks generated download fixtures sold without changing sold or used timestamps', async () => {
  const { calls, handler } = createHandlerHarness(
    createOrganizerMarkDownloadedHandler,
    'markDownloaded',
    {
      data: [
        { public_ticket_id: ticketIds[0], status: 'SOLD', sold_at: '2026-12-07T10:00:00Z' },
        { public_ticket_id: ticketIds[1], status: 'SOLD', sold_at: '2026-12-06T10:00:00Z' },
        { public_ticket_id: ticketIds[2], status: 'USED', sold_at: null },
      ],
      error: null,
    },
  )
  const response = await handler(post({ ticketIds: ticketIds.slice(0, 3) }))

  assert.equal(response.status, 200)
  assert.deepEqual(calls, [ticketIds.slice(0, 3)])
  assert.deepEqual(await response.json(), {
    tickets: [
      { ticketId: ticketIds[0], status: 'SOLD', soldAt: '2026-12-07T10:00:00Z' },
      { ticketId: ticketIds[1], status: 'SOLD', soldAt: '2026-12-06T10:00:00Z' },
      { ticketId: ticketIds[2], status: 'USED', soldAt: null },
    ],
  })
})

test('rejects invalid download selections and failed state changes without success responses', async () => {
  const { calls, handler } = createHandlerHarness(
    createOrganizerMarkDownloadedHandler,
    'markDownloaded',
    { data: null, error: { code: '55000' } },
  )
  const duplicate = await handler(post({ ticketIds: [ticketIds[0], ticketIds[0]] }))
  const suppliedEvent = await handler(post({ ticketIds: [ticketIds[0]], eventId: 'caller-event' }))
  const conflict = await handler(post({ ticketIds: [ticketIds[0]] }))

  assert.equal(duplicate.status, 422)
  assert.equal(suppliedEvent.status, 422)
  assert.equal(conflict.status, 409)
  assert.deepEqual(calls, [[ticketIds[0]]])
})

test('deletes a mixed-status selection using safe audit summaries', async () => {
  const statuses = ['GENERATED', 'SOLD', 'USED', 'REVOKED']
  const { calls, handler } = createHandlerHarness(
    createOrganizerDeleteTicketsHandler,
    'deleteTickets',
    {
      data: ticketIds.map((id, index) => ({
        public_ticket_id: id,
        serial_number: index + 10,
        status_before: statuses[index],
        deleted_at: '2026-12-07T10:00:00Z',
      })),
      error: null,
    },
  )
  const response = await handler(post({ ticketIds }))
  const body = await response.json()

  assert.equal(response.status, 200)
  assert.deepEqual(calls, [ticketIds])
  assert.deepEqual(body.deletedTickets.map(({ ticketId, serialNumber, status }) => ({
    ticketId,
    serialNumber,
    status,
  })), ticketIds.map((ticketId, index) => ({
    ticketId,
    serialNumber: index + 10,
    status: statuses[index],
  })))
  assert.doesNotMatch(JSON.stringify(body), /qr|cipher|hash/i)
})

test('requires organizer access and fails closed on stale or malformed deletions', async () => {
  const { calls, handler } = createHandlerHarness(
    createOrganizerDeleteTicketsHandler,
    'deleteTickets',
    { data: null, error: { code: 'P0002' } },
  )
  const unauthenticated = await handler(post({ ticketIds }, 'invalid'))
  const missing = await handler(post({ ticketIds }))

  assert.equal(unauthenticated.status, 401)
  assert.equal(missing.status, 404)
  assert.deepEqual(calls, [[ticketIds[0], ticketIds[1], ticketIds[2], ticketIds[3]]])
})

test('migration uses atomic row locks, preserves scan history, and retains deleted serials', () => {
  assert.match(migration, /CREATE TABLE public\.ticket_deletion_audit/)
  assert.match(migration, /tickets_deleted_state_consistent CHECK/)
  assert.match(migration, /ticket_id uuid PRIMARY KEY REFERENCES public\.tickets \(id\) ON DELETE RESTRICT/)
  assert.match(migration, /status_before public\.ticket_status NOT NULL/)
  assert.match(migration, /ORDER BY ticket\.id\s+FOR UPDATE/)
  assert.match(migration, /SET status = 'REVOKED',\s+revoked_at = v_deleted_at,\s+deleted_at = v_deleted_at/)
  assert.match(migration, /ticket\.deleted_at IS NULL/)
  assert.match(migration, /count\(ticket\.id\) FILTER \(WHERE ticket\.status = 'GENERATED'\)/)
  assert.match(migration, /count\(ticket\.id\) FILTER \(WHERE ticket\.status = 'SOLD'\)/)
  assert.match(migration, /count\(ticket\.id\) FILTER \(WHERE ticket\.status IN \('SOLD', 'USED'\)\)/)
  assert.doesNotMatch(migration, /DELETE\s+FROM\s+public\.tickets/i)
})

test('deleted tickets transition to REVOKED, which the scanner rejects atomically', () => {
  const scannerFunction = scannerMigration.match(
    /CREATE OR REPLACE FUNCTION public\.redeem_ticket_with_scanner_session[\s\S]*?\$function\$;/,
  )?.[0]

  assert.ok(scannerFunction)
  assert.match(scannerFunction, /ELSIF v_ticket\.status = 'REVOKED' THEN\s+v_result := 'REVOKED'/)
  assert.match(scannerFunction, /status IN \('GENERATED', 'SOLD'\)/)
})

test('download transition only changes GENERATED rows and excludes revoked and deleted rows', () => {
  const functionSql = migration.match(
    /CREATE FUNCTION public\.organizer_mark_tickets_downloaded_atomic[\s\S]*?\$function\$;/,
  )?.[0]

  assert.ok(functionSql)
  assert.match(functionSql, /FOR UPDATE/)
  assert.match(functionSql, /status NOT IN \('GENERATED', 'SOLD', 'USED'\)/)
  assert.match(functionSql, /v_ticket\.deleted_at IS NOT NULL/)
  assert.match(functionSql, /IF v_ticket\.status = 'GENERATED' THEN/)
  assert.match(functionSql, /SET status = 'SOLD',\s*sold_at/i)
  assert.doesNotMatch(functionSql, /SET status = 'SOLD'[\s\S]*?WHERE[\s\S]*?status = 'USED'/)
})

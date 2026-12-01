import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createClient } from '@supabase/supabase-js'

const PRODUCTION_PROJECT_REF = 'ughliiurgcrpbnlcmpub'
const ARTWORK_BUCKET = 'vertex-ticket-artwork'
const url = process.env.SUPABASE_URL
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY
const anonKey = process.env.SUPABASE_ANON_KEY
const adminJwt = process.env.VERTEX_ACCEPTANCE_ADMIN_JWT
const explicitProjectRef = process.env.VERTEX_ACCEPTANCE_PROJECT_REF

if (process.env.VERTEX_ACCEPTANCE_RUN !== 'true'
  || !url || !serviceKey || !anonKey || !adminJwt || !explicitProjectRef) {
  throw new Error(
    'Set VERTEX_ACCEPTANCE_RUN=true plus SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, SUPABASE_ANON_KEY, VERTEX_ACCEPTANCE_ADMIN_JWT, and VERTEX_ACCEPTANCE_PROJECT_REF for a dedicated non-production project.',
  )
}

const projectUrl = new URL(url)
const projectRef = projectUrl.hostname.endsWith('.supabase.co')
  ? projectUrl.hostname.split('.')[0]
  : 'local'
assert.notEqual(projectRef, PRODUCTION_PROJECT_REF, 'Acceptance tests refuse to run against production.')
assert.equal(projectRef, explicitProjectRef, 'The explicit test project ref does not match SUPABASE_URL.')

const service = createClient(url, serviceKey, {
  auth: { autoRefreshToken: false, persistSession: false },
})
const runId = `ACCEPT-${Date.now()}-${randomBytes(3).toString('hex').toUpperCase()}`
let testEvent
let previousEntryEnabled
let previousTemplate
let uploadedArtworkPath

function hashHex(value) {
  return createHash('sha256').update(value).digest('hex')
}

function makeTicket(index) {
  const publicTicketId = `${runId}-${String(index).padStart(3, '0')}`
  const payload = `vertex-events://acceptance/${runId}/${index}/${randomBytes(24).toString('hex')}`
  const ciphertext = randomBytes(29)
  ciphertext[0] = 1
  return {
    public_ticket_id: publicTicketId,
    qr_payload_ciphertext: ciphertext.toString('base64'),
    qr_token_hash: hashHex(payload),
  }
}

async function functionCall(name, body, bearer = null) {
  const headers = {
    apikey: anonKey,
    'content-type': 'application/json',
  }
  if (bearer) headers.authorization = `Bearer ${bearer}`
  const response = await fetch(`${url}/functions/v1/${name}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
  const data = await response.json().catch(() => null)
  return { response, data }
}

async function scannerExchange(token) {
  return functionCall('exchange-scanner-link', { token })
}

async function scannerRedeem(sessionToken, qrTokenHashHex) {
  return functionCall('redeem-scanner', { sessionToken, qrTokenHashHex })
}

async function createLink(expiresInMs = 12 * 60 * 60 * 1000) {
  const token = randomBytes(32).toString('hex')
  const { data, error } = await service
    .from('scanner_links')
    .insert({
      event_id: testEvent.id,
      label: `${runId} acceptance`,
      token_hash: `\\x${hashHex(token)}`,
      expires_at: new Date(Date.now() + expiresInMs).toISOString(),
    })
    .select('id,expires_at')
    .single()
  assert.ifError(error)
  return { id: data.id, token, expiresAt: data.expires_at }
}

async function createBatch(items) {
  const { data, error } = await service.rpc('admin_create_ticket_batch_atomic', {
    p_event_id: testEvent.id,
    p_tickets: items,
  })
  return { data, error }
}

async function exchangeSession(link) {
  const { response, data } = await scannerExchange(link.token)
  assert.equal(response.status, 200, `Scanner exchange failed: ${JSON.stringify(data)}`)
  assert.equal(typeof data.sessionToken, 'string')
  assert.equal(Number.isFinite(Date.parse(data.expiresAt)), true)
  return data.sessionToken
}

async function setEntry(enabled, eventId = testEvent.id) {
  const response = await fetch(`${url}/rest/v1/rpc/set_event_entry_enabled`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${adminJwt}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ p_event_id: eventId, p_entry_enabled: enabled }),
  })
  assert.equal(response.ok, true, `Entry-control RPC failed with ${response.status}.`)
}

async function cleanUp() {
  if (testEvent && previousEntryEnabled !== undefined) {
    await setEntry(previousEntryEnabled, testEvent.id)
  }
  if (testEvent && previousTemplate) {
    const { error } = await service.from('ticket_templates').upsert(previousTemplate, { onConflict: 'event_id' })
    assert.ifError(error)
  } else if (testEvent) {
    const { error } = await service.from('ticket_templates').delete().eq('event_id', testEvent.id)
    assert.ifError(error)
  }
  if (uploadedArtworkPath) {
    const { error } = await service.storage.from(ARTWORK_BUCKET).remove([uploadedArtworkPath])
    assert.ifError(error)
  }
}

async function run() {
  const { data: event, error: eventError } = await service
    .from('events')
    .select('id,entry_enabled')
    .eq('slug', 'christmas-after-dark')
    .single()
  assert.ifError(eventError)
  testEvent = event
  previousEntryEnabled = event.entry_enabled

  const templateProbe = await functionCall('get-ticket-template', {}, adminJwt)
  assert.equal(templateProbe.response.status, 200, 'AAL2 event administrator must read the ticket template.')
  const { data: templateRow, error: templateReadError } = await service
    .from('ticket_templates')
    .select('*')
    .eq('event_id', event.id)
    .maybeSingle()
  assert.ifError(templateReadError)
  previousTemplate = templateRow

  const { data: maxRow, error: maxError } = await service
    .from('tickets')
    .select('serial_number')
    .eq('event_id', event.id)
    .order('serial_number', { ascending: false })
    .limit(1)
    .maybeSingle()
  assert.ifError(maxError)
  const firstSerial = Number(maxRow?.serial_number || 0) + 1

  const firstBatch = await createBatch(Array.from({ length: 500 }, (_, index) => makeTicket(index)))
  assert.ifError(firstBatch.error)
  const firstBatchRow = Array.isArray(firstBatch.data) ? firstBatch.data[0] : firstBatch.data
  assert.ok(firstBatchRow?.batch_id)
  const { data: firstTickets, error: ticketsError } = await service
    .from('tickets')
    .select('id,public_ticket_id,serial_number,generated_at,status,qr_token_hash')
    .eq('batch_id', firstBatchRow.batch_id)
    .order('serial_number')
  assert.ifError(ticketsError)
  assert.equal(firstTickets.length, 500, 'A batch of 500 must be accepted.')
  assert.deepEqual(
    firstTickets.map((ticket) => Number(ticket.serial_number)),
    Array.from({ length: 500 }, (_, index) => firstSerial + index),
    'Batch serials must be positive, unique, and sequential.',
  )

  const secondBatch = await createBatch([makeTicket(500)])
  assert.ifError(secondBatch.error)
  const secondBatchRow = Array.isArray(secondBatch.data) ? secondBatch.data[0] : secondBatch.data
  assert.ok(secondBatchRow?.batch_id)
  const { data: nextTicket, error: nextTicketError } = await service
    .from('tickets')
    .select('id,serial_number,generated_at,status,qr_token_hash')
    .eq('batch_id', secondBatchRow.batch_id)
    .single()
  assert.ifError(nextTicketError)
  ticketIds.push(nextTicket.id)
  assert.equal(Number(nextTicket.serial_number), firstSerial + 500, 'There must be no fixed total event ticket cap.')

  const invalidCipher = await createBatch([{
    ...makeTicket(501),
    qr_payload_ciphertext: 'not-base64',
  }])
  assert.ok(invalidCipher.error, 'Malformed encrypted QR payloads must be rejected.')
  const duplicateId = makeTicket(502)
  const duplicateInput = await createBatch([
    duplicateId,
    { ...makeTicket(503), public_ticket_id: duplicateId.public_ticket_id },
  ])
  assert.equal(duplicateInput.error?.code, '23505', 'Duplicate IDs in one batch must be rejected.')

  await setEntry(true)

  const soldTicket = firstTickets[1]
  const { data: soldResult, error: soldError } = await service.rpc('admin_mark_ticket_sold_atomic', {
    p_event_id: event.id,
    p_public_ticket_id: soldTicket.public_ticket_id,
  })
  assert.ifError(soldError)
  assert.equal((Array.isArray(soldResult) ? soldResult[0] : soldResult)?.status, 'SOLD')

  const adminHash = String(firstTickets[2].qr_token_hash).replace(/^\\x/, '')
  const adminRedeem = await fetch(`${url}/rest/v1/rpc/redeem_ticket_aal2`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${adminJwt}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ p_event_id: event.id, p_qr_token_hash: `\\x${adminHash}` }),
  })
  assert.equal(adminRedeem.ok, true, 'Authenticated AAL2 redemption must remain available.')
  const adminResult = await adminRedeem.json()
  assert.equal(adminResult[0]?.result, 'APPROVED')
  const { data: adminLog, error: adminLogError } = await service.from('scan_logs')
    .select('staff_user_id,scanner_link_id')
    .eq('ticket_id', firstTickets[2].id)
    .single()
  assert.ifError(adminLogError)
  assert.ok(adminLog.staff_user_id)
  assert.equal(adminLog.scanner_link_id, null)

  const concurrentLink = await createLink()
  const [phoneOne, phoneTwo] = await Promise.all([
    exchangeSession(concurrentLink),
    exchangeSession(concurrentLink),
  ])
  const scannerTicket = firstTickets[0]
  const scannerHash = String(scannerTicket.qr_token_hash).replace(/^\\x/, '')
  const concurrentResults = await Promise.all([
    scannerRedeem(phoneOne, scannerHash),
    scannerRedeem(phoneTwo, scannerHash),
  ])
  assert.deepEqual(concurrentResults.map(({ response }) => response.status).sort(), [200, 200])
  const scannerStatuses = concurrentResults.map(({ data }) => data.result?.result).sort()
  assert.deepEqual(scannerStatuses, ['ALREADY_USED', 'APPROVED'])
  const { data: scannerLogs, error: scannerLogsError } = await service.from('scan_logs')
    .select('result,staff_user_id,scanner_link_id')
    .eq('ticket_id', scannerTicket.id)
    .eq('scanner_link_id', concurrentLink.id)
  assert.ifError(scannerLogsError)
  assert.equal(scannerLogs.length, 2)
  assert.deepEqual(scannerLogs.map((log) => log.result).sort(), ['ALREADY_USED', 'APPROVED'])
  assert.ok(scannerLogs.every((log) => log.staff_user_id === null && log.scanner_link_id === concurrentLink.id))

  const soldLink = await createLink()
  const soldSession = await exchangeSession(soldLink)
  const soldHash = String(soldTicket.qr_token_hash).replace(/^\\x/, '')
  const soldScan = await scannerRedeem(soldSession, soldHash)
  assert.equal(soldScan.response.status, 200)
  assert.equal(soldScan.data.result.result, 'APPROVED')
  const { data: soldAfterScan, error: soldReadError } = await service.from('tickets')
    .select('used_at,sold_at,generated_at')
    .eq('id', soldTicket.id)
    .single()
  assert.ifError(soldReadError)
  assert.ok(Date.parse(soldAfterScan.used_at) >= Date.parse(soldAfterScan.generated_at))
  assert.ok(Date.parse(soldAfterScan.used_at) >= Date.parse(soldAfterScan.sold_at))

  const revokedLink = await createLink()
  const revokedSession = await exchangeSession(revokedLink)
  const revokeResult = await functionCall('revoke-scanner-link', { linkId: revokedLink.id }, adminJwt)
  assert.equal(revokeResult.response.status, 200, 'An administrator must be able to revoke the parent link.')
  const revokedAttempt = await scannerRedeem(revokedSession, String(firstTickets[3].qr_token_hash).replace(/^\\x/, ''))
  assert.equal(revokedAttempt.response.status, 403, 'Revoking a link must invalidate existing sessions.')

  const sessionLink = await createLink()
  const revokedSessionToken = await exchangeSession(sessionLink)
  const sessionHash = `\\x${hashHex(revokedSessionToken)}`
  const { data: sessionRow, error: sessionReadError } = await service
    .from('scanner_sessions')
    .select('id')
    .eq('session_hash', sessionHash)
    .single()
  assert.ifError(sessionReadError)
  const markSessionRevoked = await service.from('scanner_sessions')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', sessionRow.id)
  assert.ifError(markSessionRevoked.error)
  const revokedSessionAttempt = await scannerRedeem(revokedSessionToken, String(firstTickets[4].qr_token_hash).replace(/^\\x/, ''))
  assert.equal(revokedSessionAttempt.response.status, 403, 'A revoked scanner session must not redeem tickets.')

  const expiringLink = await createLink(5_000)
  const expiringSession = await exchangeSession(expiringLink)
  await new Promise((resolve) => setTimeout(resolve, 5_500))
  const expiredAttempt = await scannerRedeem(expiringSession, String(firstTickets[5].qr_token_hash).replace(/^\\x/, ''))
  assert.equal(expiredAttempt.response.status, 403, 'An expired parent link must invalidate its session.')

  const rateLink = await createLink()
  let finalExchange
  for (let index = 0; index < 21; index += 1) finalExchange = await scannerExchange(rateLink.token)
  assert.equal(finalExchange.response.status, 429, 'Scanner link exchanges must be rate limited.')

  const rateSession = await exchangeSession(await createLink())
  const invalidHash = randomBytes(32).toString('hex')
  const sessionHashForRateLimit = `\\x${hashHex(rateSession)}`
  const databaseRateResults = await Promise.all(Array.from({ length: 121 }, () => service.rpc(
    'redeem_ticket_with_scanner_session',
    { p_session_hash: sessionHashForRateLimit, p_qr_token_hash: `\\x${invalidHash}` },
  )))
  assert.ok(databaseRateResults.every((item) => !item.error), 'Rate-limited attempts must be logged, not fail transactionally.')
  const rateResultNames = databaseRateResults.flatMap((item) => item.data || []).map((row) => row.result)
  assert.equal(rateResultNames.filter((result) => result === 'RATE_LIMITED').length, 1)

  const scannerCannotAdmin = await functionCall('admin-tickets', { page: 0, limit: 1 }, phoneOne)
  assert.ok([401, 403].includes(scannerCannotAdmin.response.status), 'A scanner session must not authenticate to admin inventory functions.')
  const scannerCannotExport = await functionCall('export-tickets', { ticketIds: [firstTickets[6].public_ticket_id] }, phoneOne)
  assert.ok([401, 403].includes(scannerCannotExport.response.status), 'A scanner session must not access ticket exports.')
  const scannerCannotLoadTemplate = await functionCall('get-ticket-template', {}, phoneOne)
  assert.ok([401, 403].includes(scannerCannotLoadTemplate.response.status), 'A scanner session must not access administrative templates.')
  const invalidExchange = await functionCall('exchange-scanner-link', { token: 'bad' })
  assert.equal(invalidExchange.response.status, 422, 'Malformed public scanner requests must be rejected.')

  const unauthenticatedUploadPath = `${event.id}/${randomUUID()}.png`
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/FD8AAAAASUVORK5CYII=',
    'base64',
  )
  const deniedUpload = await fetch(`${url}/storage/v1/object/${ARTWORK_BUCKET}/${unauthenticatedUploadPath}`, {
    method: 'POST',
    headers: { apikey: anonKey, 'content-type': 'image/png', 'x-upsert': 'false' },
    body: png,
  })
  assert.ok([401, 403].includes(deniedUpload.status), 'Anonymous users must not upload private ticket artwork.')

  uploadedArtworkPath = `${event.id}/${randomUUID()}.png`
  const artworkUpload = await fetch(`${url}/storage/v1/object/${ARTWORK_BUCKET}/${uploadedArtworkPath}`, {
    method: 'POST',
    headers: {
      apikey: anonKey,
      authorization: `Bearer ${adminJwt}`,
      'content-type': 'image/png',
      'x-upsert': 'false',
    },
    body: png,
  })
  assert.equal(artworkUpload.ok, true, `AAL2 event admins must upload artwork: ${artworkUpload.status}`)

  const saveTemplate = await functionCall('save-ticket-template', {
    artworkPath: uploadedArtworkPath,
    artworkWidth: 1,
    artworkHeight: 1,
    artworkFit: 'contain',
    exportResolution: 1920,
    qrPlacement: { x: 0.78, y: 0.58, size: 0.42 },
    serialPlacement: { x: 0.08, y: 0.56 },
  }, adminJwt)
  assert.equal(saveTemplate.response.status, 200, `AAL2 admins must save templates: ${JSON.stringify(saveTemplate.data)}`)
  const reloadedTemplate = await functionCall('get-ticket-template', {}, adminJwt)
  assert.equal(reloadedTemplate.response.status, 200)
  assert.equal(reloadedTemplate.data.template.artworkPath, uploadedArtworkPath)
  assert.equal(reloadedTemplate.data.template.qrPlacement.size, 0.42)
  assert.equal(reloadedTemplate.data.template.exportResolution, 1920)
  const artworkFetch = await fetch(reloadedTemplate.data.template.artworkUrl)
  assert.equal(artworkFetch.ok, true, 'Private artwork must remain available through an authorized signed URL.')

  console.log(`Backend acceptance passed for ${runId}: 500-ticket batches, sequential serials, QR validation, AAL2/admin isolation, atomic scanner redemption/logging, timestamps, expiry/revocation, per-link/session limits, private template storage, and template reload.`)
}

let runError
try {
  await run()
} catch (error) {
  runError = error
} finally {
  try {
    await cleanUp()
  } catch (cleanupError) {
    if (runError) {
      throw new AggregateError([runError, cleanupError], 'Acceptance tests failed and cleanup did not complete.')
    }
    throw cleanupError
  }
}
if (runError) throw runError

console.warn('Acceptance ticket batches, scan records, and scanner sessions remain in the isolated test project; remove them before reusing a non-disposable project.')

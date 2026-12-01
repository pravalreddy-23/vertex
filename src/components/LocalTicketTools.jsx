import { useState } from 'react'
import { Download, FileSearch, LockKeyhole, ShieldAlert } from 'lucide-react'
import { useAuth } from '../auth/useAuth'
import { supabase } from '../lib/supabase'
import { auditLocalTickets } from '../data/ticketAudit'
import { STORAGE_KEY } from '../data/tickets'
import { Button, Panel } from './UI'

const BACKUP_FORMAT = 'vertex-events-encrypted-local-backup'
const BACKUP_AAD = 'vertex-events-local-ticket-backup:v1'
const PBKDF2_ITERATIONS = 600000

function toBase64(bytes) {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000))
  }
  return btoa(binary)
}

function formatFieldCounts(counts) {
  return Object.entries(counts).map(([field, count]) => `${field} (${count})`).join(', ')
}

export default function LocalTicketTools() {
  const { role } = useAuth()
  const [audit, setAudit] = useState(null)
  const [auditing, setAuditing] = useState(false)
  const [passphrase, setPassphrase] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [acknowledged, setAcknowledged] = useState(false)
  const [backingUp, setBackingUp] = useState(false)
  const [backupMessage, setBackupMessage] = useState('')
  const [auditError, setAuditError] = useState('')
  const [backupError, setBackupError] = useState('')

  if (role !== 'ADMIN') return null

  async function runAudit() {
    setAuditing(true)
    setAuditError('')
    try {
      setAudit(await auditLocalTickets())
    } catch {
      setAuditError('The local ticket audit could not be completed. Ticket data was not changed.')
    } finally {
      setAuditing(false)
    }
  }

  async function createEncryptedBackup(event) {
    event.preventDefault()
    setBackupError('')
    setBackupMessage('')

    if (!acknowledged) {
      setBackupError('Confirm that you will keep the encrypted backup and its passphrase private.')
      return
    }
    if (passphrase.length < 14) {
      setBackupError('Use a backup passphrase with at least 14 characters.')
      return
    }
    if (passphrase !== confirmation) {
      setBackupError('The passphrases do not match.')
      return
    }

    setBackingUp(true)
    try {
      if (!supabase) throw new Error('Supabase authentication is unavailable.')
      const { data: assurance, error: assuranceError } = await supabase.auth.mfa.getAuthenticatorAssuranceLevel()
      if (assuranceError || assurance?.currentLevel !== 'aal2') {
        throw new Error('Complete administrator multi-factor verification before creating a backup.')
      }

      const localInventory = localStorage.getItem(STORAGE_KEY)
      if (localInventory === null) throw new Error('No local ticket inventory is available to back up.')

      const salt = crypto.getRandomValues(new Uint8Array(16))
      const nonce = crypto.getRandomValues(new Uint8Array(12))
      const passwordKey = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(passphrase),
        'PBKDF2',
        false,
        ['deriveKey'],
      )
      const encryptionKey = await crypto.subtle.deriveKey(
        { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
        passwordKey,
        { name: 'AES-GCM', length: 256 },
        false,
        ['encrypt'],
      )
      const contents = JSON.stringify({
        format: BACKUP_FORMAT,
        version: 1,
        createdAt: new Date().toISOString(),
        storageKey: STORAGE_KEY,
        rawStorageValue: localInventory,
      })
      const ciphertext = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: nonce, additionalData: new TextEncoder().encode(BACKUP_AAD) },
        encryptionKey,
        new TextEncoder().encode(contents),
      )
      const backup = {
        format: BACKUP_FORMAT,
        version: 1,
        encryption: 'AES-256-GCM',
        keyDerivation: 'PBKDF2-SHA-256',
        iterations: PBKDF2_ITERATIONS,
        associatedData: BACKUP_AAD,
        salt: toBase64(salt),
        nonce: toBase64(nonce),
        ciphertext: toBase64(new Uint8Array(ciphertext)),
      }

      const blobUrl = URL.createObjectURL(new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' }))
      const link = document.createElement('a')
      link.href = blobUrl
      link.download = `vertex-events-ticket-backup-${new Date().toISOString().slice(0, 10)}.json`
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000)
      setPassphrase('')
      setConfirmation('')
      setAcknowledged(false)
      setBackupMessage('Encrypted backup downloaded. Store the file privately and keep its passphrase separately.')
    } catch (backupError) {
      const safeMessages = new Set([
        'Supabase authentication is unavailable.',
        'Complete administrator multi-factor verification before creating a backup.',
        'No local ticket inventory is available to back up.',
      ])
      setBackupError(backupError instanceof Error && safeMessages.has(backupError.message)
        ? backupError.message
        : 'The encrypted backup could not be created. Ticket data was not changed.')
    } finally {
      setBackingUp(false)
    }
  }

  return (
    <>
      <Panel title="Local ticket audit" eyebrow="MIGRATION READINESS" className="settings-panel local-ticket-tools">
        <p className="panel-description">Read-only audit of the existing browser inventory against the deployed ticket schema. QR credentials are never displayed or logged.</p>
        <Button icon={FileSearch} onClick={runAudit} disabled={auditing}>
          {auditing ? 'Auditing…' : 'Run local ticket audit'}
        </Button>

        {auditError && <div className="login-error local-tools-message" role="alert">{auditError}</div>}
        {audit?.ok === false && <div className="login-error local-tools-message" role="alert">{audit.error}</div>}

        {audit?.ok && (
          <div className="ticket-audit-results" aria-live="polite">
            <div className={`ticket-audit-status ${audit.schemaCompatible ? 'is-compatible' : 'needs-review'}`}>
              <ShieldAlert size={15} />
              <strong>{audit.schemaCompatible ? 'Ready for migration review' : 'Migration review required'}</strong>
            </div>
            <div className="ticket-audit-stats">
              <div><span>Tickets</span><strong>{audit.ticketCount}</strong></div>
              <div><span>Batches</span><strong>{audit.batchCount}</strong></div>
              <div><span>Duplicate IDs</span><strong>{audit.duplicateTicketIdCount}</strong></div>
              <div><span>Duplicate QR payloads</span><strong>{audit.duplicateQrPayloadCount}</strong></div>
              <div><span>Duplicate QR hashes</span><strong>{audit.duplicateQrHashCount}</strong></div>
              <div><span>Invalid records</span><strong>{audit.invalidTicketCount ?? 0}</strong></div>
            </div>

            <div className="ticket-audit-section">
              <strong>Statuses</strong>
              {Object.keys(audit.statuses).length
                ? <span>{Object.entries(audit.statuses).map(([status, count]) => `${status}: ${count}`).join(' · ')}</span>
                : <span>No ticket statuses found.</span>}
            </div>

            {audit.duplicateTicketIds.length > 0 && (
              <div className="ticket-audit-section">
                <strong>Duplicate ticket IDs</strong>
                <span className="ticket-audit-id-list">{audit.duplicateTicketIds.slice(0, 25).join(', ')}{audit.duplicateTicketIds.length > 25 ? '…' : ''}</span>
              </div>
            )}

            {Object.keys(audit.missingFields).length > 0 && (
              <div className="ticket-audit-section">
                <strong>Missing fields</strong><span>{formatFieldCounts(audit.missingFields)}</span>
              </div>
            )}
            {Object.keys(audit.invalidFields).length > 0 && (
              <div className="ticket-audit-section">
                <strong>Invalid fields</strong><span>{formatFieldCounts(audit.invalidFields)}</span>
              </div>
            )}
            {audit.blockers.map((item) => <div className="ticket-audit-note is-blocker" key={item}>{item}</div>)}
            {audit.warnings.map((item) => <div className="ticket-audit-note" key={item}>{item}</div>)}
            {!audit.storagePresent && <div className="ticket-audit-note">No storage value was created or changed by this audit.</div>}
          </div>
        )}
      </Panel>

      <Panel title="Encrypted local backup" eyebrow="PRIVATE CREDENTIALS" className="settings-panel local-ticket-tools">
        <div className="local-backup-warning"><LockKeyhole size={15} /><span>Current administrator AAL2 is required. The backup contains raw QR credentials inside an encrypted file. Store it privately; keep the passphrase separate. Lost passphrases cannot be recovered.</span></div>
        <form className="local-backup-form" onSubmit={createEncryptedBackup}>
          <label>Backup passphrase<input type="password" autoComplete="new-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} minLength={14} maxLength={256} required /></label>
          <label>Confirm passphrase<input type="password" autoComplete="new-password" value={confirmation} onChange={(event) => setConfirmation(event.target.value)} minLength={14} maxLength={256} required /></label>
          <label className="local-backup-ack"><input type="checkbox" checked={acknowledged} onChange={(event) => setAcknowledged(event.target.checked)} /><span>I will keep the encrypted backup and passphrase private.</span></label>
          <Button icon={Download} disabled={backingUp}>{backingUp ? 'Encrypting backup…' : 'Download encrypted backup'}</Button>
        </form>
        {backupMessage && <div className="mfa-success local-tools-message" role="status">{backupMessage}</div>}
        {backupError && <div className="login-error local-tools-message" role="alert">{backupError}</div>}
      </Panel>
    </>
  )
}

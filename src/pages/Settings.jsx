import { useState } from 'react'
import { Copy, Link2, ShieldCheck } from 'lucide-react'
import { Button, Notice, Panel } from '../components/UI'
import { issueScannerLink, revokeScannerLink } from '../data/eventApi'

const expiryOptions = [
  { label: '12 hours', milliseconds: 12 * 60 * 60 * 1000 },
  { label: '24 hours', milliseconds: 24 * 60 * 60 * 1000 },
  { label: '7 days', milliseconds: 7 * 24 * 60 * 60 * 1000 },
  { label: '30 days', milliseconds: 30 * 24 * 60 * 60 * 1000 },
]

export default function Settings() {
  const [label, setLabel] = useState('')
  const [expiry, setExpiry] = useState(expiryOptions[0].milliseconds)
  const [links, setLinks] = useState([])
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const isLocalHost = ['localhost', '127.0.0.1'].includes(window.location.hostname)

  async function createScannerLink() {
    if (pending) return
    setPending(true)
    setError('')
    try {
      const expiresAt = new Date(Date.now() + expiry).toISOString()
      const link = await issueScannerLink(label, expiresAt)
      setLinks((current) => [link, ...current])
      setLabel('')
    } catch (requestError) {
      setError(`Could not create scanner link: ${requestError.message}`)
    } finally {
      setPending(false)
    }
  }

  async function copyLink(url) {
    try {
      if (!navigator.clipboard) throw new Error('Clipboard access is unavailable in this browser.')
      await navigator.clipboard.writeText(url)
      setError('')
    } catch (copyError) {
      setError(`Could not copy scanner link: ${copyError.message}`)
    }
  }

  async function revokeLink(linkId) {
    setError('')
    try {
      await revokeScannerLink(linkId)
      setLinks((current) => current.map((item) => item.link.id === linkId
        ? { ...item, link: { ...item.link, revoked_at: new Date().toISOString() } }
        : item))
    } catch (requestError) {
      setError(`Could not revoke scanner link: ${requestError.message}`)
    }
  }

  return (
    <div className="page-content">
      <div className="page-title-row">
        <div><div className="page-kicker"><span className="kicker-line" /> ENTRY TEAM</div><h1>Scanner access</h1><p>Create a private camera link for entrance staff.</p></div>
      </div>
      <Notice>Scanner links open the standalone camera directly. They cannot view tickets, export passes, or access organizer tools.</Notice>
      {isLocalHost && <p className="design-template-error" role="status">This site is on localhost. A scanner link created here will not open on staff phones until the website has a public HTTPS address.</p>}
      <Panel title="Create a staff scanner link" eyebrow="PRIVATE SCANNER ACCESS" className="settings-panel">
        <p className="panel-description">The raw link is shown only once in this browser session. Keep it private and share it with the assigned staff member.</p>
        <label className="field-label" htmlFor="scanner-label">LINK LABEL</label>
        <input id="scanner-label" value={label} onChange={(event) => setLabel(event.target.value)} maxLength={80} placeholder="Entrance 1" />
        <label className="field-label" htmlFor="scanner-expiry">LINK EXPIRY</label>
        <select id="scanner-expiry" value={expiry} onChange={(event) => setExpiry(Number(event.target.value))}>
          {expiryOptions.map((option) => <option key={option.milliseconds} value={option.milliseconds}>{option.label}</option>)}
        </select>
        <Button icon={Link2} disabled={pending} onClick={createScannerLink}>{pending ? 'Generating…' : 'Generate private scanner link'}</Button>
        {error && <p className="design-template-error" role="alert">{error}</p>}
        {links.map((item) => (
          <div className="scanner-link-row" key={item.link.id}>
            <div>
              <strong>{item.link.label || 'Scanner link'}</strong>
              <span>{item.link.revoked_at ? 'Revoked' : `Expires ${new Date(item.link.expires_at).toLocaleString()}`}</span>
              {!item.link.revoked_at && <input readOnly aria-label="Private scanner link" value={item.scannerUrl} onFocus={(event) => event.target.select()} />}
            </div>
            {!item.link.revoked_at && <button onClick={() => copyLink(item.scannerUrl)} aria-label="Copy private scanner link"><Copy size={15} /> Copy</button>}
            {!item.link.revoked_at && <button onClick={() => revokeLink(item.link.id)} aria-label="Revoke scanner link"><ShieldCheck size={15} /> Revoke</button>}
          </div>
        ))}
      </Panel>
    </div>
  )
}

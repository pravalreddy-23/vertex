import { ArrowUpRight, Check, CircleHelp, Info, X } from 'lucide-react'

export function Button({ children, variant = 'primary', icon: Icon, className = '', ...props }) {
  return (
    <button className={`button button-${variant} ${className}`} {...props}>
      {Icon && <Icon size={16} strokeWidth={1.9} />}
      {children}
    </button>
  )
}

export function Panel({ title, eyebrow, action, children, className = '' }) {
  return (
    <section className={`panel ${className}`}>
      {(title || eyebrow || action) && (
        <div className="panel-heading">
          <div>
            {eyebrow && <span className="eyebrow">{eyebrow}</span>}
            {title && <h2>{title}</h2>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}

export function Badge({ children, tone = 'neutral' }) {
  return <span className={`badge badge-${tone}`}><span className="badge-dot" />{children}</span>
}

export function Notice({ children, tone = 'info' }) {
  const Icon = tone === 'success' ? Check : tone === 'warning' ? CircleHelp : Info
  return <div className={`notice notice-${tone}`}><Icon size={16} /><span>{children}</span></div>
}

export function Toast({ toast, onDismiss }) {
  if (!toast) return null
  return (
    <div className={`toast toast-${toast.type}`} role="status">
      <span className="toast-icon">{toast.type === 'success' ? <Check size={16} /> : <Info size={16} />}</span>
      <span>{toast.message}</span>
      <button onClick={onDismiss} aria-label="Dismiss message"><X size={15} /></button>
    </div>
  )
}

export function SectionLink({ children, onClick }) {
  return <button className="text-link" onClick={onClick}>{children}<ArrowUpRight size={14} /></button>
}

import EntryScanner from '../components/EntryScanner'

export default function Scanner({ onBackendError }) {
  return <div className="page-content"><EntryScanner onBackendError={onBackendError} /></div>
}

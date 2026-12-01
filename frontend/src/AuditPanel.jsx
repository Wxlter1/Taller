import { useCallback, useEffect, useRef, useState } from 'react'

// Registro de auditoría: quién hizo qué, cuándo y desde qué IP.
// Solo lo ve el administrador. Las URL de cámaras se guardan sin usuario ni clave.

const ACTIONS = {
  login_ok: { label: 'Inicio de sesión', tone: 'ok' },
  login_failed: { label: 'Intento de inicio fallido', tone: 'warn' },
  login_blocked: { label: 'Inicio bloqueado (demasiados intentos)', tone: 'danger' },
  logout: { label: 'Cierre de sesión', tone: 'neutral' },
  zones_saved: { label: 'Plazas de cámara guardadas', tone: 'neutral' },
  layout_saved: { label: 'Plano de distribución guardado', tone: 'neutral' },
  source_changed: { label: 'Fuente de video cambiada', tone: 'neutral' },
  source_reset: { label: 'Fuente de video restablecida', tone: 'neutral' },
  stream_tested: { label: 'Prueba de transmisión', tone: 'neutral' },
  camera_created: { label: 'Cámara agregada', tone: 'ok' },
  camera_updated: { label: 'Cámara editada', tone: 'neutral' },
  camera_deleted: { label: 'Cámara eliminada', tone: 'danger' },
  admin_created: { label: 'Administrador creado', tone: 'ok' },
  admin_deleted: { label: 'Administrador eliminado', tone: 'danger' },
}

const PAGE_SIZE = 50

function describe(entry) {
  const d = entry.detail || {}
  switch (entry.action) {
    case 'zones_saved':
      return `${d.zones ?? 0} plazas${d.accessible?.length ? `, para discapacidad: ${d.accessible.join(', ')}` : ''}`
    case 'layout_saved':
      return `${d.cells ?? 0} celdas, ${d.spots_placed ?? 0} plazas ubicadas`
    case 'source_changed':
      return `Modo ${d.mode}${d.stream ? ` · ${d.stream}` : ' · sin transmisión'}`
    case 'stream_tested':
      return `${d.stream} · ${d.ok ? 'conexión correcta' : 'sin conexión'}`
    case 'camera_created':
      return [d.name, d.stream, d.video && 'con video subido'].filter(Boolean).join(' · ')
    case 'camera_updated':
      return [d.name && `nombre: ${d.name}`, d.map && 'nueva ubicación'].filter(Boolean).join(' · ')
    case 'camera_deleted':
      return d.name || ''
    default:
      return ''
  }
}

function formatDate(seconds) {
  return new Date(seconds * 1000).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'medium' })
}

export default function AuditPanel({ apiUrl, adminFetch }) {
  const [entries, setEntries] = useState([])
  const [action, setAction] = useState('')
  const [loading, setLoading] = useState(false)
  const [hasMore, setHasMore] = useState(false)
  const [error, setError] = useState('')
  const fetchRef = useRef(adminFetch)
  fetchRef.current = adminFetch

  const load = useCallback(async (before = null) => {
    setLoading(true)
    setError('')
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) })
    if (before) params.set('before', String(before))
    if (action) params.set('action', action)
    try {
      const response = await fetchRef.current(`${apiUrl}/api/audit?${params}`)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const data = await response.json()
      const page = data.entries || []
      setEntries((current) => (before ? [...current, ...page] : page))
      setHasMore(page.length === PAGE_SIZE)
    } catch (err) {
      if (err.message !== 'Sesión expirada') setError('No se pudo cargar el registro de auditoría.')
    } finally {
      setLoading(false)
    }
  }, [apiUrl, action])

  useEffect(() => {
    load()
  }, [load])

  return (
    <section className="camera-panel audit-panel">
      <div className="camera-panel-head">
        <div>
          <h3>Registro de auditoría</h3>
          <p className="audit-intro">
            Cada acción del administrador queda registrada con fecha, usuario e IP. Los intentos de inicio de
            sesión fallidos también, para detectar accesos indebidos.
          </p>
        </div>
        <div className="audit-tools">
          <label>
            <span>Filtrar</span>
            <select value={action} onChange={(event) => setAction(event.target.value)}>
              <option value="">Todas las acciones</option>
              {Object.entries(ACTIONS).map(([key, meta]) => (
                <option key={key} value={key}>{meta.label}</option>
              ))}
            </select>
          </label>
          <button type="button" className="mode-toggle" onClick={() => load()} disabled={loading}>
            Actualizar
          </button>
        </div>
      </div>

      {error && <p className="source-message is-error" role="alert">{error}</p>}

      <div className="audit-table-wrap">
        <table className="audit-table">
          <thead>
            <tr>
              <th scope="col">Fecha</th>
              <th scope="col">Usuario</th>
              <th scope="col">Acción</th>
              <th scope="col">Objetivo</th>
              <th scope="col">Detalle</th>
              <th scope="col">IP</th>
            </tr>
          </thead>
          <tbody>
            {entries.length === 0 && !loading && (
              <tr><td colSpan={6} className="audit-empty">No hay eventos registrados.</td></tr>
            )}
            {entries.map((entry, index) => {
              const meta = ACTIONS[entry.action] ?? { label: entry.action, tone: 'neutral' }
              return (
                <tr key={`${entry.ts}-${index}`}>
                  <td className="audit-date">{formatDate(entry.ts)}</td>
                  <td>{entry.user || '—'}</td>
                  <td><span className={`audit-action is-${meta.tone}`}>{meta.label}</span></td>
                  <td>{entry.target || '—'}</td>
                  <td className="audit-detail">{describe(entry) || '—'}</td>
                  <td className="audit-ip" title={entry.user_agent || ''}>{entry.ip}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {hasMore && (
        <button
          type="button"
          className="mode-toggle audit-more"
          onClick={() => load(entries[entries.length - 1]?.ts)}
          disabled={loading}
        >
          {loading ? 'Cargando...' : 'Cargar eventos anteriores'}
        </button>
      )}
    </section>
  )
}

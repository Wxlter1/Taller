import { useCallback, useEffect, useRef, useState } from 'react'

// Gestión de administradores: lista, alta y baja. Se guardan en la base de datos
// (colección "admins"), con la contraseña solo como hash.

const USERNAME_PATTERN = /^[A-Za-z0-9_.-]{3,40}$/
const MIN_PASSWORD = 8

function formatDate(seconds) {
  if (!seconds) return '—'
  return new Date(seconds * 1000).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })
}

async function readError(response, fallback) {
  const data = await response.json().catch(() => ({}))
  if (typeof data.detail === 'string') return data.detail
  if (Array.isArray(data.detail)) return 'Revisa los datos: usuario de 3 a 40 caracteres (letras, números, . _ -) y contraseña de al menos 8.'
  return fallback
}

export default function AdminsPanel({ apiUrl, adminFetch, currentUser }) {
  const [admins, setAdmins] = useState([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [saving, setSaving] = useState(false)
  const [pendingDelete, setPendingDelete] = useState(null)
  const fetchRef = useRef(adminFetch)
  fetchRef.current = adminFetch

  const load = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const response = await fetchRef.current(`${apiUrl}/api/admins`)
      if (!response.ok) throw new Error(await readError(response, 'No se pudo cargar la lista de administradores.'))
      const data = await response.json()
      setAdmins(data.admins || [])
    } catch (err) {
      if (err.message !== 'Sesión expirada') setError(err.message)
    } finally {
      setLoading(false)
    }
  }, [apiUrl])

  useEffect(() => {
    load()
  }, [load])

  const trimmed = username.trim()
  const usernameInvalid = trimmed !== '' && !USERNAME_PATTERN.test(trimmed)
  const passwordShort = password !== '' && password.length < MIN_PASSWORD
  const mismatch = confirm !== '' && confirm !== password
  const canSubmit = USERNAME_PATTERN.test(trimmed) && password.length >= MIN_PASSWORD && confirm === password && !saving

  async function handleCreate(event) {
    event.preventDefault()
    if (!canSubmit) return
    setSaving(true)
    setError('')
    setNotice('')
    try {
      const response = await fetchRef.current(`${apiUrl}/api/admins`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: trimmed, password }),
      })
      if (!response.ok) throw new Error(await readError(response, 'No se pudo crear el administrador.'))
      setNotice(`Administrador "${trimmed}" creado. Ya puede iniciar sesión.`)
      setUsername('')
      setPassword('')
      setConfirm('')
      load()
    } catch (err) {
      if (err.message !== 'Sesión expirada') setError(err.message)
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(name) {
    setError('')
    setNotice('')
    try {
      const response = await fetchRef.current(`${apiUrl}/api/admins/${encodeURIComponent(name)}`, { method: 'DELETE' })
      if (!response.ok) throw new Error(await readError(response, 'No se pudo eliminar el administrador.'))
      setNotice(`Administrador "${name}" eliminado. Sus sesiones abiertas se cerraron.`)
      load()
    } catch (err) {
      if (err.message !== 'Sesión expirada') setError(err.message)
    } finally {
      setPendingDelete(null)
    }
  }

  return (
    <section className="camera-panel admins-panel">
      <div className="camera-panel-head">
        <div>
          <h3>Administradores</h3>
          <p className="audit-intro">
            Las cuentas se guardan en la base de datos; la contraseña se almacena cifrada (hash scrypt), nunca en
            texto plano. Al eliminar una cuenta, sus sesiones abiertas dejan de funcionar de inmediato.
          </p>
        </div>
        <span className="updated">{admins.length} {admins.length === 1 ? 'cuenta' : 'cuentas'}</span>
      </div>

      {error && <p className="source-message is-error" role="alert">{error}</p>}
      {notice && <p className="source-message is-ok" role="status">{notice}</p>}

      <div className="admins-layout">
        <form className="admins-form" onSubmit={handleCreate} autoComplete="off">
          <h4>Nuevo administrador</h4>
          <label className="login-field">
            <span>Usuario</span>
            <input
              type="text"
              value={username}
              onChange={(event) => setUsername(event.target.value)}
              placeholder="ej. jperez"
              autoComplete="off"
              aria-invalid={usernameInvalid}
            />
            {usernameInvalid && <small className="field-hint is-error">3 a 40 caracteres: letras, números, punto, guion o guion bajo.</small>}
          </label>
          <label className="login-field">
            <span>Contraseña</span>
            <input
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete="new-password"
              aria-invalid={passwordShort}
            />
            {passwordShort && <small className="field-hint is-error">Mínimo {MIN_PASSWORD} caracteres.</small>}
          </label>
          <label className="login-field">
            <span>Repetir contraseña</span>
            <input
              type="password"
              value={confirm}
              onChange={(event) => setConfirm(event.target.value)}
              autoComplete="new-password"
              aria-invalid={mismatch}
            />
            {mismatch && <small className="field-hint is-error">Las contraseñas no coinciden.</small>}
          </label>
          <button type="submit" className="login-submit" disabled={!canSubmit}>
            {saving ? 'Creando...' : 'Crear administrador'}
          </button>
        </form>

        <div className="audit-table-wrap">
          <table className="audit-table">
            <thead>
              <tr>
                <th scope="col">Usuario</th>
                <th scope="col">Creado</th>
                <th scope="col">Creado por</th>
                <th scope="col"><span className="sr-only">Acciones</span></th>
              </tr>
            </thead>
            <tbody>
              {admins.length === 0 && !loading && (
                <tr><td colSpan={4} className="audit-empty">No hay administradores registrados.</td></tr>
              )}
              {admins.map((admin) => {
                const isSelf = admin.username === currentUser
                return (
                  <tr key={admin.username}>
                    <td>
                      <strong>{admin.username}</strong>
                      {isSelf && <span className="admin-self-tag">tú</span>}
                    </td>
                    <td className="audit-date">{formatDate(admin.created_at)}</td>
                    <td>{admin.created_by || '—'}</td>
                    <td className="admins-actions">
                      {isSelf ? null : pendingDelete === admin.username ? (
                        <>
                          <button type="button" className="mode-toggle is-danger" onClick={() => handleDelete(admin.username)}>
                            Confirmar
                          </button>
                          <button type="button" className="mode-toggle" onClick={() => setPendingDelete(null)}>
                            Cancelar
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="mode-toggle"
                          onClick={() => setPendingDelete(admin.username)}
                          disabled={admins.length <= 1}
                        >
                          Eliminar
                        </button>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  )
}

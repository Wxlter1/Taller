import { useEffect, useState } from 'react'

// Panel del administrador para conectar una cámara externa (retransmisión de red)
// a una cámara del sistema. El detector lee esta configuración cada ~5 s y cambia
// de fuente sin reiniciarse.

const MODES = [
  {
    value: 'auto',
    label: 'Automática',
    hint: 'Usa la retransmisión y, si se corta, el video de respaldo.',
  },
  {
    value: 'stream',
    label: 'Solo retransmisión',
    hint: 'Nunca usa el video: si la cámara se corta, reintenta hasta reconectar.',
  },
  {
    value: 'video',
    label: 'Solo video de respaldo',
    hint: 'Ignora la retransmisión (útil para pruebas y demostraciones).',
  },
]

const ACTIVE_LABELS = {
  stream: 'Retransmisión en vivo',
  video: 'Video de respaldo',
  camera: 'Cámara local',
}

function formatDate(seconds) {
  if (!seconds) return ''
  return new Date(seconds * 1000).toLocaleString('es-CL', { dateStyle: 'short', timeStyle: 'short' })
}

export default function StreamSourcePanel({ camera, apiUrl, adminFetch, onSaved }) {
  const [config, setConfig] = useState(null)
  const [streamUrl, setStreamUrl] = useState('')
  const [mode, setMode] = useState('auto')
  const [busy, setBusy] = useState('')
  const [message, setMessage] = useState(null) // { kind: 'ok' | 'error' | 'info', text }
  const [preview, setPreview] = useState(null)

  useEffect(() => {
    let cancelled = false
    setConfig(null)
    setMessage(null)
    setPreview(null)
    adminFetch(`${apiUrl}/api/cameras/${camera.id}/source`)
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((data) => {
        if (cancelled) return
        setConfig(data)
        setStreamUrl(data.stream_url || '')
        setMode(data.mode || 'auto')
      })
      .catch(() => {
        if (!cancelled) setMessage({ kind: 'error', text: 'No se pudo cargar la fuente de video actual.' })
      })
    return () => {
      cancelled = true
    }
    // adminFetch cambia en cada render de App; solo interesa recargar al cambiar de cámara.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [camera.id, apiUrl])

  const trimmedUrl = streamUrl.trim()
  const isDirty = config && (trimmedUrl !== (config.stream_url || '') || mode !== (config.mode || 'auto'))

  async function readError(response) {
    try {
      const data = await response.json()
      if (typeof data.detail === 'string') return data.detail
      if (Array.isArray(data.detail)) return data.detail.map((item) => item.msg).join(' ')
    } catch {
      // respuesta sin JSON
    }
    return `Error ${response.status}`
  }

  async function handleTest() {
    if (!trimmedUrl) {
      setMessage({ kind: 'error', text: 'Escribe la URL de la retransmisión para probarla.' })
      return
    }
    setBusy('test')
    setPreview(null)
    setMessage({ kind: 'info', text: 'Probando la conexión desde el servidor (hasta 8 s)...' })
    try {
      const response = await adminFetch(`${apiUrl}/api/cameras/source/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stream_url: trimmedUrl }),
      })
      if (!response.ok) throw new Error(await readError(response))
      const data = await response.json()
      setMessage({ kind: data.ok ? 'ok' : 'error', text: data.message })
      setPreview(data.ok ? data.preview : null)
    } catch (error) {
      setMessage({ kind: 'error', text: error.message })
    } finally {
      setBusy('')
    }
  }

  async function handleSave(event) {
    event.preventDefault()
    setBusy('save')
    setMessage(null)
    try {
      const response = await adminFetch(`${apiUrl}/api/cameras/${camera.id}/source`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stream_url: trimmedUrl, mode }),
      })
      if (!response.ok) throw new Error(await readError(response))
      const data = await response.json()
      setConfig(data)
      setStreamUrl(data.stream_url || '')
      setMode(data.mode || 'auto')
      setMessage({ kind: 'ok', text: 'Guardado. El detector cambiará de fuente en unos 5 segundos.' })
      onSaved?.()
    } catch (error) {
      setMessage({ kind: 'error', text: error.message })
    } finally {
      setBusy('')
    }
  }

  async function handleReset() {
    if (!window.confirm('¿Volver a la retransmisión configurada en el servidor (.env)?')) return
    setBusy('reset')
    setMessage(null)
    try {
      const response = await adminFetch(`${apiUrl}/api/cameras/${camera.id}/source`, { method: 'DELETE' })
      if (!response.ok) throw new Error(await readError(response))
      const data = await response.json()
      setConfig(data)
      setStreamUrl(data.stream_url || '')
      setMode(data.mode || 'auto')
      setPreview(null)
      setMessage({ kind: 'ok', text: 'Se volvió a la configuración del servidor.' })
      onSaved?.()
    } catch (error) {
      setMessage({ kind: 'error', text: error.message })
    } finally {
      setBusy('')
    }
  }

  const activeLabel = camera.online ? ACTIVE_LABELS[camera.source] ?? 'En vivo' : 'Sin señal'
  const waitingForStream = config?.origin === 'admin' && mode !== 'video' && trimmedUrl
    && camera.online && camera.source === 'video' && !isDirty
    // Se da margen al detector para intentar conectarse antes de avisar.
    && Date.now() / 1000 - (config.updated_at || 0) > 30

  return (
    <section className="source-panel" aria-labelledby={`source-title-${camera.id}`}>
      <div className="source-panel-head">
        <div>
          <h4 id={`source-title-${camera.id}`}>Fuente de video</h4>
          <p>
            Conecta una cámara externa (IP, NVR o servidor de retransmisión). El modelo analiza esa
            imagen en lugar del video grabado.
          </p>
        </div>
        <dl className="source-status">
          <div>
            <dt>Ahora</dt>
            <dd className={camera.online ? `is-${camera.source}` : 'is-offline'}>{activeLabel}</dd>
          </div>
          <div>
            <dt>Configuración</dt>
            <dd>
              {config?.origin === 'admin'
                ? `Panel${config.updated_by ? ` (${config.updated_by}, ${formatDate(config.updated_at)})` : ''}`
                : 'Servidor (.env)'}
            </dd>
          </div>
        </dl>
      </div>

      <form className="source-form" onSubmit={handleSave}>
        <label className="source-field">
          <span>URL de la retransmisión</span>
          <input
            type="text"
            inputMode="url"
            autoComplete="off"
            spellCheck="false"
            placeholder="rtsp://usuario:clave@192.168.1.20:554/stream1"
            value={streamUrl}
            onChange={(event) => setStreamUrl(event.target.value)}
            disabled={!config}
          />
          <small>
            Protocolos admitidos: RTSP, RTMP, HTTP/HTTPS (MJPEG o HLS .m3u8), SRT y UDP. La URL se abre desde
            el servidor donde corre el detector, así que debe ser accesible desde su red.
          </small>
        </label>

        <fieldset className="source-modes" disabled={!config}>
          <legend>Modo</legend>
          {MODES.map((option) => (
            <label key={option.value} className={mode === option.value ? 'is-active' : ''}>
              <input
                type="radio"
                name={`source-mode-${camera.id}`}
                value={option.value}
                checked={mode === option.value}
                onChange={() => setMode(option.value)}
              />
              <strong>{option.label}</strong>
              <small>{option.hint}</small>
            </label>
          ))}
        </fieldset>

        <div className="source-actions">
          <button type="button" className="mode-toggle" onClick={handleTest} disabled={!config || busy !== ''}>
            {busy === 'test' ? 'Probando...' : 'Probar conexión'}
          </button>
          <button type="submit" className="save-btn" disabled={!config || busy !== '' || !isDirty}>
            {busy === 'save' ? 'Guardando...' : 'Guardar y aplicar'}
          </button>
          {config?.origin === 'admin' && (
            <button type="button" className="reset-btn" onClick={handleReset} disabled={busy !== ''}>
              Volver a la configuración del servidor
            </button>
          )}
        </div>
      </form>

      {message && (
        <p className={`source-message is-${message.kind}`} role={message.kind === 'error' ? 'alert' : 'status'}>
          {message.text}
        </p>
      )}
      {waitingForStream && (
        <p className="source-message is-info" role="status">
          El detector sigue usando el video de respaldo: la retransmisión no está respondiendo. Usa
          «Probar conexión» para revisar la URL.
        </p>
      )}
      {preview && (
        <figure className="source-preview">
          <img src={preview} alt={`Imagen de prueba de la retransmisión de ${camera.name}`} />
          <figcaption>Imagen recibida en la prueba (no se guardó nada todavía).</figcaption>
        </figure>
      )}
    </section>
  )
}

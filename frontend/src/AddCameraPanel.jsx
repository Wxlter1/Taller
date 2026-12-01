import { useRef, useState } from 'react'
import { CAMPUS_MAP } from './campusAreas'
import { NETWORK_ERROR, errorText } from './errorCodes'

// Formulario del administrador para agregar una cámara: un enlace de transmisión
// (cámara IP, NVR...) y/o un video subido, más su ubicación en el plano del campus.
// El detector de la cámara nueva se inicia solo (run_detectors.py revisa cada 10 s).

const VIDEO_ACCEPT = '.mp4,.avi,.mov,.mkv,.webm,.m4v,video/*'

export default function AddCameraPanel({ apiUrl, authToken, areas, onCreated, onCancel, onUnauthorized }) {
  const [name, setName] = useState('')
  const [streamUrl, setStreamUrl] = useState('')
  const [videoFile, setVideoFile] = useState(null)
  const [position, setPosition] = useState(null)
  const [progress, setProgress] = useState(null)
  const [error, setError] = useState('')
  const fileInputRef = useRef(null)

  const busy = progress !== null
  const canSubmit = name.trim().length >= 2 && (streamUrl.trim() || videoFile) && !busy

  function handleMapClick(event) {
    const bounds = event.currentTarget.getBoundingClientRect()
    setPosition({
      x: Math.round(((event.clientX - bounds.left) / bounds.width) * 1000) / 10,
      y: Math.round(((event.clientY - bounds.top) / bounds.height) * 1000) / 10,
    })
  }

  function handleMapKey(event) {
    // Accesible con teclado: flechas mueven el punto (Mayús = pasos grandes).
    const step = event.shiftKey ? 5 : 1
    const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }
    const move = moves[event.key]
    if (!move) return
    event.preventDefault()
    setPosition((current) => {
      const base = current ?? { x: 50, y: 50 }
      return {
        x: Math.min(100, Math.max(0, base.x + move[0])),
        y: Math.min(100, Math.max(0, base.y + move[1])),
      }
    })
  }

  function handleSubmit(event) {
    event.preventDefault()
    if (!canSubmit) return
    setError('')
    const form = new FormData()
    form.append('name', name.trim())
    form.append('stream_url', streamUrl.trim())
    if (position) {
      form.append('map_x', String(position.x))
      form.append('map_y', String(position.y))
    }
    if (videoFile) form.append('video', videoFile)

    // XMLHttpRequest (y no fetch) para mostrar el avance de la subida del video.
    const request = new XMLHttpRequest()
    request.open('POST', `${apiUrl}/api/cameras`)
    request.setRequestHeader('Authorization', `Bearer ${authToken}`)
    request.upload.onprogress = (progressEvent) => {
      if (progressEvent.lengthComputable) setProgress(Math.round((progressEvent.loaded / progressEvent.total) * 100))
    }
    request.onload = () => {
      setProgress(null)
      let data = {}
      try {
        data = JSON.parse(request.responseText)
      } catch {
        // respuesta sin JSON
      }
      if (request.status === 401) {
        onUnauthorized?.()
        return
      }
      if (request.status < 200 || request.status >= 300) {
        // 4xx: datos que el administrador puede corregir (formato, tamaño...): se explican.
        // 5xx: falla del servidor: solo el código.
        const detail = Array.isArray(data.detail) ? data.detail.map((item) => item.msg).join(' ') : data.detail
        setError(request.status < 500 && detail ? detail : errorText('agregar la cámara', request.status))
        return
      }
      onCreated?.(data.camera)
    }
    request.onerror = () => {
      setProgress(null)
      setError(errorText('agregar la cámara', NETWORK_ERROR))
    }
    setProgress(0)
    request.send(form)
  }

  return (
    <form className="add-camera" onSubmit={handleSubmit} aria-labelledby="add-camera-title">
      <div className="add-camera-head">
        <h4 id="add-camera-title">Agregar cámara</h4>
        <p>
          Usa un enlace de transmisión, un video grabado o ambos (el video se usa si la transmisión se
          corta). El detector se inicia solo en unos segundos; después marca sus plazas en «Marcar plazas».
        </p>
      </div>

      <div className="add-camera-grid">
        <div className="add-camera-fields">
          <label className="source-field">
            <span>Nombre</span>
            <input
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Estacionamiento Biblioteca"
              maxLength={60}
              required
            />
          </label>

          <label className="source-field">
            <span>Enlace de transmisión <em>(opcional si subes un video)</em></span>
            <input
              type="text"
              inputMode="url"
              autoComplete="off"
              spellCheck="false"
              value={streamUrl}
              onChange={(event) => setStreamUrl(event.target.value)}
              placeholder="rtsp://usuario:clave@192.168.1.20:554/stream1"
            />
            <small>RTSP, RTMP, HTTP/HTTPS (MJPEG o HLS), SRT o UDP.</small>
          </label>

          <div className="source-field">
            <span>Video <em>(opcional si hay enlace)</em></span>
            <div className="add-camera-file">
              <button type="button" className="mode-toggle" onClick={() => fileInputRef.current?.click()}>
                {videoFile ? 'Cambiar video' : 'Elegir video'}
              </button>
              <span>{videoFile ? `${videoFile.name} (${(videoFile.size / 1024 / 1024).toFixed(1)} MB)` : 'Ningún archivo'}</span>
              {videoFile && (
                <button type="button" className="add-camera-clear" onClick={() => setVideoFile(null)}>
                  Quitar
                </button>
              )}
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept={VIDEO_ACCEPT}
              hidden
              onChange={(event) => {
                setVideoFile(event.target.files?.[0] ?? null)
                event.target.value = ''
              }}
            />
            <small>MP4 (H.264) es el formato más compatible.</small>
          </div>
        </div>

        <div className="source-field">
          <span>Ubicación en el plano del campus <em>(opcional)</em></span>
          <div
            className="add-camera-map"
            style={{ aspectRatio: `${CAMPUS_MAP.width} / ${CAMPUS_MAP.height}` }}
            onClick={handleMapClick}
            onKeyDown={handleMapKey}
            role="button"
            tabIndex={0}
            aria-label="Elegir ubicación: haz clic en el plano o usa las flechas del teclado"
          >
            <img src={CAMPUS_MAP.src} alt="" draggable="false" />
            {areas.filter((area) => area.x != null).map((area) => (
              <span
                key={area.id}
                className="add-camera-existing"
                style={{ left: `${area.x}%`, top: `${area.y}%` }}
                title={area.name}
              />
            ))}
            {position && (
              <span className="add-camera-pin" style={{ left: `${position.x}%`, top: `${position.y}%` }} />
            )}
          </div>
          <small>
            {position
              ? `Ubicación elegida (${position.x}%, ${position.y}%).`
              : 'Haz clic donde está el estacionamiento. Sin ubicación, aparece solo en la lista del campus.'}
          </small>
        </div>
      </div>

      {error && <p className="source-message is-error" role="alert">{error}</p>}
      {busy && (
        <div className="add-camera-progress" role="status">
          <progress max="100" value={progress} />
          <span>{progress < 100 ? `Subiendo... ${progress}%` : 'Verificando el video en el servidor...'}</span>
        </div>
      )}

      <div className="source-actions">
        <button type="submit" className="save-btn" disabled={!canSubmit}>
          {busy ? 'Agregando...' : 'Agregar cámara'}
        </button>
        <button type="button" className="reset-btn" onClick={onCancel} disabled={busy}>
          Cancelar
        </button>
      </div>
    </form>
  )
}

import { useEffect, useRef, useState } from 'react'

// Vista previa de una cámara para el mosaico "Todas las cámaras", al estilo de la
// miniatura de una transmisión en Discord: una imagen fija y limpia (sin recuadros) que se
// renueva cada REFRESH_MS. El video en vivo solo se abre al entrar a la cámara.
// Se pausa mientras la pestaña no está visible.

const REFRESH_MS = 10000

function ageLabel(seconds) {
  if (seconds < 5) return 'ahora'
  if (seconds < 60) return `hace ${Math.round(seconds)} s`
  const minutes = Math.round(seconds / 60)
  return `hace ${minutes} min`
}

export default function CameraSnapshot({ cameraId, apiUrl, adminFetch, className = '', alt }) {
  const [src, setSrc] = useState(null)
  const [capturedAt, setCapturedAt] = useState(null)
  const [now, setNow] = useState(() => Date.now())
  const fetchRef = useRef(adminFetch)
  fetchRef.current = adminFetch

  useEffect(() => {
    let cancelled = false
    let timer = null
    let currentUrl = null

    async function refresh() {
      if (document.visibilityState === 'visible') {
        try {
          const response = await fetchRef.current(`${apiUrl}/api/cameras/${cameraId}/snapshot`)
          if (response.status === 200) {
            const captured = Number(response.headers.get('X-Captured-At'))
            const url = URL.createObjectURL(await response.blob())
            if (cancelled) {
              URL.revokeObjectURL(url)
              return
            }
            setSrc(url)
            setCapturedAt(captured > 0 ? captured * 1000 : Date.now())
            if (currentUrl) URL.revokeObjectURL(currentUrl)
            currentUrl = url
          }
        } catch {
          // Sin imagen por ahora; se reintenta en el próximo ciclo.
        }
      }
      if (!cancelled) timer = setTimeout(refresh, REFRESH_MS)
    }

    refresh()
    return () => {
      cancelled = true
      clearTimeout(timer)
      if (currentUrl) URL.revokeObjectURL(currentUrl)
    }
  }, [cameraId, apiUrl])

  // Reloj liviano para el texto "hace N s" (no vuelve a pedir la imagen).
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 5000)
    return () => clearInterval(tick)
  }, [])

  if (!src) return <div className={`${className} camera-player-loading`} aria-hidden="true" />
  return (
    <>
      <img className={`${className} camera-preview-image`} src={src} alt={alt} />
      <span className="camera-preview-play" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5Z" /></svg>
        Ver en vivo
      </span>
      {capturedAt && (
        <span className="camera-preview-age">Vista previa · {ageLabel(Math.max(0, (now - capturedAt) / 1000))}</span>
      )}
    </>
  )
}

import { useEffect, useRef, useState } from 'react'

// Video MJPEG de una cámara. Un <img> no puede enviar la cabecera Authorization, así que
// se pide al backend un pase de 60 s solo para este video y se usa ese pase en la URL.
// El token de sesión nunca queda escrito en una URL (ni en el historial ni en registros).
// Si el video se corta, se pide un pase nuevo y se reconecta.

const RETRY_MS = 3000

export default function LiveCameraImage({ cameraId, apiUrl, adminFetch, className = '', ...imgProps }) {
  const [src, setSrc] = useState(null)
  const [attempt, setAttempt] = useState(0)
  const retryTimer = useRef(null)
  const fetchRef = useRef(adminFetch)
  fetchRef.current = adminFetch

  useEffect(() => {
    let cancelled = false
    setSrc(null)
    fetchRef.current(`${apiUrl}/api/cameras/${cameraId}/stream-ticket`, { method: 'POST' })
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((data) => {
        if (cancelled) return
        setSrc(`${apiUrl}/api/cameras/${cameraId}/stream?ticket=${encodeURIComponent(data.ticket)}`)
      })
      .catch(() => {
        if (!cancelled) retryTimer.current = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS)
      })
    return () => {
      cancelled = true
      clearTimeout(retryTimer.current)
    }
  }, [cameraId, apiUrl, attempt])

  if (!src) return <div className={`${className} camera-player-loading`} aria-hidden="true" />

  return (
    <img
      {...imgProps}
      className={className}
      src={src}
      onError={() => {
        clearTimeout(retryTimer.current)
        retryTimer.current = setTimeout(() => setAttempt((n) => n + 1), RETRY_MS)
      }}
    />
  )
}

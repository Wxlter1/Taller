import { useEffect, useRef, useState } from 'react'

// Miniatura de una cámara para el mosaico "Todas las cámaras": pide la última imagen
// cada REFRESH_MS (con la sesión en la cabecera, sin pases en la URL) en vez de abrir un
// video en vivo por cada cámara. Se pausa mientras la pestaña no está visible.

const REFRESH_MS = 2500

export default function CameraSnapshot({ cameraId, apiUrl, adminFetch, className = '', alt }) {
  const [src, setSrc] = useState(null)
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
            const url = URL.createObjectURL(await response.blob())
            if (cancelled) {
              URL.revokeObjectURL(url)
              return
            }
            setSrc(url)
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

  if (!src) return <div className={`${className} camera-player-loading`} aria-hidden="true" />
  return <img className={className} src={src} alt={alt} />
}

import { useEffect, useRef, useState } from 'react'

// Visor del plano de distribución: permite girarlo, moverlo y hacer zoom con mouse o táctil.
//
//   Mouse:  arrastrar = girar (en vista plana, mover) · clic derecho o Shift + arrastrar = mover
//           rueda = acercar / alejar
//   Táctil: un dedo = girar (en vista plana, mover) · dos dedos = pellizcar para zoom y mover
//
// El plano queda recortado dentro del visor, así nunca se encima con el contenido de abajo.

const VIEWS = {
  '3d': { rx: 34, rz: -8, zoom: 0.95, px: 0, py: 0 },
  flat: { rx: 0, rz: 0, zoom: 1, px: 0, py: 0 },
}
const MIN_ZOOM = 0.4
const MAX_ZOOM = 3.5
const MAX_TILT = 70
const DRAG_THRESHOLD = 5

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))

function distance(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y)
}

function midpoint(a, b) {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }
}

export default function PlanViewport({ mode = '3d', enabled = true, children }) {
  const [camera, setCamera] = useState(VIEWS[mode])
  const [dragging, setDragging] = useState(false)
  const viewportRef = useRef(null)
  const pointers = useRef(new Map())
  const gesture = useRef(null)
  const moved = useRef(false)

  // Cambiar entre 3D y plana deja la cámara en su posición inicial.
  useEffect(() => {
    setCamera(VIEWS[mode])
  }, [mode])

  // La rueda necesita un listener no pasivo para que la página no se desplace al hacer zoom.
  useEffect(() => {
    const element = viewportRef.current
    if (!element || !enabled) return undefined
    const onWheel = (event) => {
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.0015)
      setCamera((current) => ({ ...current, zoom: clamp(current.zoom * factor, MIN_ZOOM, MAX_ZOOM) }))
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [enabled])

  function startGesture(event) {
    const list = [...pointers.current.values()]
    if (list.length >= 2) {
      gesture.current = {
        type: 'pinch',
        startDistance: distance(list[0], list[1]) || 1,
        lastMid: midpoint(list[0], list[1]),
        startZoom: null,
      }
      return
    }
    const pan = mode === 'flat' || event.button === 2 || event.shiftKey
    gesture.current = { type: pan ? 'pan' : 'rotate', last: { x: event.clientX, y: event.clientY } }
  }

  function handlePointerDown(event) {
    if (!enabled || (event.pointerType === 'mouse' && event.button !== 0 && event.button !== 2)) return
    pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
    if (pointers.current.size === 1) {
      moved.current = false
      gesture.current = { origin: { x: event.clientX, y: event.clientY } }
    }
    const origin = gesture.current?.origin
    startGesture(event)
    gesture.current.origin = origin ?? { x: event.clientX, y: event.clientY }
  }

  useEffect(() => {
    if (!enabled) return undefined

    const onMove = (event) => {
      if (!pointers.current.has(event.pointerId) || !gesture.current) return
      pointers.current.set(event.pointerId, { x: event.clientX, y: event.clientY })
      const g = gesture.current

      if (!moved.current) {
        const origin = g.origin
        if (origin && Math.hypot(event.clientX - origin.x, event.clientY - origin.y) < DRAG_THRESHOLD) return
        moved.current = true
        setDragging(true)
      }

      if (g.type === 'pinch') {
        const list = [...pointers.current.values()]
        if (list.length < 2) return
        const mid = midpoint(list[0], list[1])
        const ratio = distance(list[0], list[1]) / g.startDistance
        setCamera((current) => {
          if (g.startZoom === null) g.startZoom = current.zoom
          return {
            ...current,
            zoom: clamp(g.startZoom * ratio, MIN_ZOOM, MAX_ZOOM),
            px: current.px + (mid.x - g.lastMid.x),
            py: current.py + (mid.y - g.lastMid.y),
          }
        })
        g.lastMid = mid
        return
      }

      const dx = event.clientX - g.last.x
      const dy = event.clientY - g.last.y
      g.last = { x: event.clientX, y: event.clientY }
      if (g.type === 'pan') {
        setCamera((current) => ({ ...current, px: current.px + dx, py: current.py + dy }))
      } else {
        setCamera((current) => ({
          ...current,
          rz: current.rz + dx * 0.35,
          rx: clamp(current.rx - dy * 0.3, 0, MAX_TILT),
        }))
      }
    }

    const onUp = (event) => {
      if (!pointers.current.has(event.pointerId)) return
      pointers.current.delete(event.pointerId)
      if (pointers.current.size === 0) {
        gesture.current = null
        setDragging(false)
        return
      }
      // De dos dedos a uno: se sigue con el dedo que queda, sin saltos.
      const [remaining] = pointers.current.values()
      gesture.current = {
        type: mode === 'flat' ? 'pan' : 'rotate',
        last: remaining,
        origin: gesture.current?.origin,
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [enabled, mode])

  // Si el gesto fue un arrastre, el clic final no debe seleccionar una plaza.
  function handleClickCapture(event) {
    if (moved.current) {
      event.stopPropagation()
      event.preventDefault()
      moved.current = false
    }
  }

  const zoomBy = (factor) => setCamera((current) => ({ ...current, zoom: clamp(current.zoom * factor, MIN_ZOOM, MAX_ZOOM) }))
  const rotateBy = (degrees) => setCamera((current) => ({ ...current, rz: current.rz + degrees }))

  const transform = enabled
    ? `translate(${camera.px}px, ${camera.py}px) scale(${camera.zoom}) rotateX(${camera.rx}deg) rotateZ(${camera.rz}deg)`
    : 'none'

  return (
    <div
      ref={viewportRef}
      className={`plan-viewport ${enabled ? 'is-interactive' : ''} ${enabled && mode === '3d' ? 'is-3d' : ''} ${dragging ? 'is-dragging' : ''}`}
      style={{ '--plan-camera': transform }}
      onPointerDown={handlePointerDown}
      onClickCapture={handleClickCapture}
      onContextMenu={(event) => enabled && event.preventDefault()}
    >
      {children}
      {enabled && (
        <div className="plan-controls" onPointerDown={(event) => event.stopPropagation()}>
          <button type="button" onClick={() => zoomBy(1.2)} aria-label="Acercar" title="Acercar">+</button>
          <button type="button" onClick={() => zoomBy(1 / 1.2)} aria-label="Alejar" title="Alejar">−</button>
          {mode === '3d' && (
            <>
              <button type="button" onClick={() => rotateBy(-15)} aria-label="Girar a la izquierda" title="Girar a la izquierda">⟲</button>
              <button type="button" onClick={() => rotateBy(15)} aria-label="Girar a la derecha" title="Girar a la derecha">⟳</button>
            </>
          )}
          <button type="button" className="plan-controls-reset" onClick={() => setCamera(VIEWS[mode])} title="Volver a la vista inicial">
            Centrar
          </button>
        </div>
      )}
      {enabled && (
        <p className="plan-gesture-hint" aria-hidden="true">
          {mode === '3d'
            ? 'Arrastra para girar · Shift o clic derecho para mover · rueda o pellizco para zoom'
            : 'Arrastra para mover · rueda o pellizco para zoom'}
        </p>
      )}
    </div>
  )
}

import { useEffect, useMemo, useRef, useState } from 'react'
import CampusMap from './CampusMap'
import LoginModal from './LoginModal'
import StreamSourcePanel from './StreamSourcePanel'
import AccessibleIcon from './AccessibleIcon'
import LiveCameraImage from './LiveCameraImage'
import CameraSnapshot from './CameraSnapshot'
import AddCameraPanel from './AddCameraPanel'
import AuditPanel from './AuditPanel'
import AdminsPanel from './AdminsPanel'
import PlanViewport from './PlanViewport'
import { codeOf, errorText } from './errorCodes'
import { CAMPUS_AREAS } from './campusAreas'

const TOKEN_STORAGE_KEY = 'smartparking_admin_token'

function readStoredToken() {
  try {
    return window.localStorage.getItem(TOKEN_STORAGE_KEY)
  } catch {
    return null
  }
}

function writeStoredToken(token) {
  try {
    if (token) window.localStorage.setItem(TOKEN_STORAGE_KEY, token)
    else window.localStorage.removeItem(TOKEN_STORAGE_KEY)
  } catch {
    // Almacenamiento no disponible (modo privado, etc.): la sesión dura solo esta pestaña.
  }
}

// En desarrollo (npm run dev) el backend corre aparte en el puerto 8000.
// En producción (npm run build detrás de Caddy) la API está en el mismo dominio: /api/...
const API_URL = import.meta.env.VITE_API_URL
  ?? (import.meta.env.DEV ? `http://${window.location.hostname}:8000` : '')

const STATUS_META = {
  free: { label: 'Libre', color: 'var(--free)', soft: 'var(--free-soft)' },
  occupied: { label: 'Ocupado', color: 'var(--occupied)', soft: 'var(--occupied-soft)' },
}

const FILTERS = [
  { key: 'all', label: 'Todas' },
  { key: 'free', label: 'Libres' },
  { key: 'occupied', label: 'Ocupadas' },
  { key: 'accessible', label: 'Discapacidad' },
]

const DEFAULT_GRID = { cols: 24, rows: 14 }


// Tipos de celda del plano. El orden define el orden de la paleta del editor y de la leyenda.
// Celdas vecinas del mismo tipo se dibujan como un solo bloque (una calle de 2 filas es UNA
// calle ancha; varios edificios contiguos, un solo edificio).
const ZONE_META = {
  parking: { label: 'Área de estacionamiento', group: 'Estacionamiento' },
  street: { label: 'Calle', group: 'Vías' },
  sidewalk: { label: 'Vereda', group: 'Vías' },
  concrete: { label: 'Cemento / explanada', group: 'Suelos' },
  dirt: { label: 'Tierra', group: 'Suelos' },
  gravel: { label: 'Ripio / piedras', group: 'Suelos' },
  green: { label: 'Pasto', group: 'Áreas verdes' },
  trees: { label: 'Árboles', group: 'Áreas verdes' },
  water: { label: 'Agua / estero', group: 'Áreas verdes' },
  building: { label: 'Edificio', group: 'Estructuras' },
  empty: { label: 'Fuera del mapa', group: 'Estructuras' },
}

const ZONE_GROUPS = [...new Set(Object.values(ZONE_META).map((meta) => meta.group))]

// Las plazas solo se ubican sobre "Área de estacionamiento".
const BLOCKING_ZONES = Object.keys(ZONE_META).filter((type) => type !== 'parking')

function getMeta(status) {
  return STATUS_META[status] ?? STATUS_META.free
}


function getFallbackLayout(index, totalSpots) {
  const COLS_PER_ROW = 8
  const row = Math.floor(index / COLS_PER_ROW)
  const col = index % COLS_PER_ROW
  const rowYPositions = [15, 35, 65, 85]
  const y = rowYPositions[row] || 50
  const x = 10 + col * (80 / (COLS_PER_ROW - 1 || 1))
  const rotate = row === 1 || row === 3 ? 180 : 0
  return { x, y, rotate }
}

// Analiza la grilla pintada para dibujar el plano estilo "arquitectónico":
// bordes solo donde cambia el tipo de zona, sentido de cada calle (línea
// discontinua y flechas) y orientación de cada plaza (hacia qué calle abre).
const OPPOSITE = { up: 'down', down: 'up', left: 'right', right: 'left' }
const NOSE_ROTATION = { up: 0, right: 90, down: 180, left: 270 }

function computeScene(cellTypes, rows, cols) {
  const typeAt = (r, c) => (r < 0 || c < 0 || r >= rows || c >= cols ? undefined : cellTypes[`${r}-${c}`])
  const info = {}

  // Bloques de estacionamiento contiguos: su forma define la orientación de las plazas.
  const blockOf = {}
  const blocks = []
  Object.entries(cellTypes).forEach(([key, type]) => {
    if (type !== 'parking' || blockOf[key] !== undefined) return
    const block = { minR: Infinity, maxR: -Infinity, minC: Infinity, maxC: -Infinity }
    const id = blocks.push(block) - 1
    const queue = [key]
    blockOf[key] = id
    while (queue.length) {
      const [r, c] = queue.pop().split('-').map(Number)
      block.minR = Math.min(block.minR, r); block.maxR = Math.max(block.maxR, r)
      block.minC = Math.min(block.minC, c); block.maxC = Math.max(block.maxC, c)
      ;[[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]].forEach(([nr, nc]) => {
        const nk = `${nr}-${nc}`
        if (typeAt(nr, nc) === 'parking' && blockOf[nk] === undefined) {
          blockOf[nk] = id
          queue.push(nk)
        }
      })
    }
  })

  const streetDistance = (r, c, dr, dc) => {
    for (let step = 1; step < Math.max(rows, cols); step++) {
      const t = typeAt(r + dr * step, c + dc * step)
      if (t === undefined && (r + dr * step < 0 || c + dc * step < 0 || r + dr * step >= rows || c + dc * step >= cols)) return Infinity
      if (t === 'street') return step
      if (t === 'building' || t === 'green' || t === 'trees' || t === 'water') return Infinity
    }
    return Infinity
  }

  // Calles: largo del tramo continuo en cada dirección, para cada celda de calle.
  const streetRuns = {}
  const runOf = (r, c, dr, dc) => {
    let n = 0
    while (typeAt(r + dr * (n + 1), c + dc * (n + 1)) === 'street') n++
    return n
  }
  Object.entries(cellTypes).forEach(([key, type]) => {
    if (type !== 'street') return
    const [r, c] = key.split('-').map(Number)
    const left = runOf(r, c, 0, -1)
    const right = runOf(r, c, 0, 1)
    const up = runOf(r, c, -1, 0)
    const down = runOf(r, c, 1, 0)
    streetRuns[key] = { left, up, hLen: left + right + 1, vLen: up + down + 1 }
  })
  // Ancho "normal" de una calle = el valor más repetido a lo largo del tramo. Donde la calle
  // es más ancha que eso, otra calle la cruza: es una intersección.
  const typicalWidth = (values) => {
    const counts = {}
    values.forEach((v) => { counts[v] = (counts[v] || 0) + 1 })
    return Number(Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0])
  }

  Object.entries(cellTypes).forEach(([key, type]) => {
    const [r, c] = key.split('-').map(Number)
    const edges = {
      t: typeAt(r - 1, c) !== type,
      r: typeAt(r, c + 1) !== type,
      b: typeAt(r + 1, c) !== type,
      l: typeAt(r, c - 1) !== type,
    }
    const cell = { edges }

    if (type === 'street') {
      // La calle se analiza como bloque, no celda por celda: una calle de 2 o más filas
      // lleva UNA línea central (entre las pistas) y no una por fila.
      const { left, up, hLen, vLen } = streetRuns[key]
      cell.lane = hLen > vLen ? 'h' : vLen > hLen ? 'v' : 'x' // 'x': cruce o plaza de calle
      if (cell.lane === 'h') {
        const widths = []
        for (let cc = c - left; cc < c - left + hLen; cc++) widths.push(streetRuns[`${r}-${cc}`].vLen)
        if (vLen > typicalWidth(widths)) cell.lane = 'x'
      } else if (cell.lane === 'v') {
        const widths = []
        for (let rr = r - up; rr < r - up + vLen; rr++) widths.push(streetRuns[`${rr}-${c}`].hLen)
        if (hLen > typicalWidth(widths)) cell.lane = 'x'
      }
      if (cell.lane !== 'x') {
        const width = cell.lane === 'h' ? vLen : hLen   // ancho de la calzada (en celdas)
        const pos = cell.lane === 'h' ? up : left       // en qué pista está esta celda
        const half = width / 2
        // Línea central: en medio de la celda central (ancho impar) o en el borde entre
        // las dos pistas centrales (ancho par).
        if (width % 2 === 1 && pos === (width - 1) / 2) cell.lineAt = 50
        else if (width % 2 === 0 && pos === half - 1) cell.lineAt = 100
        const along = cell.lane === 'h' ? c % 6 === 3 : r % 5 === 2
        if (along) {
          // Pistas junto a la línea central (con ancho impar, la celda central lleva la línea).
          const upperLane = width % 2 === 0 ? half - 1 : (width - 1) / 2 - 1
          const lowerLane = width % 2 === 0 ? half : (width - 1) / 2 + 1
          if (width === 1) cell.arrow = 'both'
          // Tránsito por la derecha: en una calle horizontal la pista de abajo va hacia la
          // derecha; en una vertical, la pista derecha va hacia arriba.
          else if (pos === upperLane) cell.arrow = cell.lane === 'h' ? 'left' : 'down'
          else if (pos === lowerLane) cell.arrow = cell.lane === 'h' ? 'right' : 'up'
        }
      }
    }

    // Árboles y texturas: una variante por celda para que un bloque no se vea repetido.
    cell.variant = (r * 7 + c * 3) % 3

    if (type === 'parking') {
      const block = blocks[blockOf[key]]
      const width = block.maxC - block.minC + 1
      const height = block.maxR - block.minR + 1
      // Bloque ancho -> autos en vertical (perpendiculares a la calle), como en el plano de referencia.
      const vertical = width >= height
      let facing
      if (vertical) {
        const up = streetDistance(r, c, -1, 0)
        const down = streetDistance(r, c, 1, 0)
        facing = up === down ? (r - block.minR < height / 2 ? 'up' : 'down') : up < down ? 'up' : 'down'
      } else {
        const left = streetDistance(r, c, 0, -1)
        const right = streetDistance(r, c, 0, 1)
        facing = left === right ? (c - block.minC < width / 2 ? 'left' : 'right') : left < right ? 'left' : 'right'
      }
      cell.stall = vertical ? 'v' : 'h'
      cell.facing = facing // lado por donde se entra a la plaza (hacia la calle)
    }

    info[key] = cell
  })
  return info
}

// Plano por defecto para un estacionamiento sin grilla guardada (hoy, AC): es la misma
// forma de la ilustración antigua (calle con ingreso, bloque cercado por un seto, pasillo,
// segundo bloque, estero a la derecha y edificio abajo), pero en la grilla del editor, así
// se dibuja con el mismo diseño que FACE. Las plazas detectadas se ubican en orden,
// primero en las filas junto al pasillo.
function buildDefaultPlan(spotIdList) {
  const cols = 24
  const rows = 14
  const cells = {}
  const fill = (r1, r2, c1, c2, type) => {
    for (let r = r1; r <= r2; r++) for (let c = c1; c <= c2; c++) cells[`${r}-${c}`] = type
  }

  fill(0, 1, 0, 23, 'empty')        // franja fuera del recinto
  fill(2, 2, 0, 23, 'street')       // calle principal
  fill(3, 13, 0, 17, 'empty')
  fill(3, 9, 1, 1, 'street')        // ingreso
  fill(3, 3, 2, 15, 'green')        // seto que rodea el primer bloque
  fill(4, 6, 2, 2, 'green')
  fill(4, 6, 15, 15, 'green')
  fill(4, 6, 3, 14, 'parking')      // primer bloque
  fill(7, 7, 1, 16, 'street')       // pasillo
  fill(8, 9, 2, 2, 'sidewalk')
  fill(8, 9, 3, 13, 'parking')      // segundo bloque
  fill(8, 9, 14, 16, 'sidewalk')
  fill(3, 9, 16, 17, 'sidewalk')
  fill(10, 10, 0, 17, 'sidewalk')
  fill(11, 13, 3, 14, 'building')
  fill(3, 13, 18, 23, 'empty')      // ribera
  fill(3, 13, 19, 20, 'water')      // estero

  // Orden de llenado: filas junto al pasillo primero.
  const slots = []
  ;[6, 8, 5, 9, 4].forEach((r) => {
    const lastCol = r >= 8 ? 13 : 14
    for (let c = 3; c <= lastCol; c++) slots.push({ r, c })
  })
  const ids = [...spotIdList].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))
  const layout = {}
  ids.slice(0, slots.length).forEach((id, index) => {
    const { r, c } = slots[index]
    layout[id] = { x: ((c + 0.5) / cols) * 100, y: ((r + 0.5) / rows) * 100, rotate: 0, r, c }
  })
  return { cells, layout, grid: { cols, rows } }
}

// Una plaza ocupa w columnas × h filas desde (r, c). Las antiguas no tienen w/h: 1×1.
function spotRect(pos) {
  return { r: pos.r, c: pos.c, w: pos.w || 1, h: pos.h || 1 }
}

function rectContains(rect, r, c) {
  return rect.r !== undefined && r >= rect.r && r < rect.r + rect.h && c >= rect.c && c < rect.c + rect.w
}

function rectsOverlap(a, b) {
  return a.r !== undefined && a.r < b.r + b.h && b.r < a.r + a.h && a.c < b.c + b.w && b.c < a.c + a.w
}

// Tamaños de plaza que ofrece el editor (columnas × filas).
const SPOT_SIZES = [
  { w: 1, h: 1 }, { w: 1, h: 2 }, { w: 2, h: 1 }, { w: 2, h: 2 },
  { w: 1, h: 3 }, { w: 3, h: 1 }, { w: 2, h: 3 }, { w: 3, h: 2 },
]

function edgeClasses(edges) {
  if (!edges) return ''
  return Object.entries(edges).filter(([, on]) => on).map(([side]) => `edge-${side}`).join(' ')
}

// Auto visto desde arriba (frente hacia arriba); el color llega por --car-color.
// shape "fit": la plaza es rectangular (p. ej. 1×2), así que se recorta el lienzo al
// tamaño del auto para que lo llene en vez de verse pequeño en el centro.
function CarTopView({ rotation = 0, shape = 'square' }) {
  const vertical = rotation % 180 === 0
  const viewBox = shape === 'fit' ? (vertical ? '18 0 44 80' : '0 18 80 44') : '0 0 80 80'
  return (
    <svg className="car-svg" viewBox={viewBox} aria-hidden="true">
      <g transform={`rotate(${rotation} 40 40) translate(21 3) scale(0.95 0.925)`}>
      <rect x="0.5" y="22" width="4" height="7" rx="2" className="car-mirror" />
      <rect x="35.5" y="22" width="4" height="7" rx="2" className="car-mirror" />
      <rect x="3" y="2" width="34" height="76" rx="11" className="car-body" />
      <path d="M9 4.5 h22 a8 8 0 0 1 4 3 v6 h-30 v-6 a8 8 0 0 1 4-3z" className="car-hood-shine" />
      <rect x="7" y="4" width="7" height="3" rx="1.5" className="car-light" />
      <rect x="26" y="4" width="7" height="3" rx="1.5" className="car-light" />
      <path d="M8 27 Q20 20 32 27 L30 36 Q20 32.5 10 36 Z" className="car-glass" />
      <rect x="10" y="38" width="20" height="20" rx="4" className="car-roof" />
      <path d="M10 60 Q20 63 30 60 L32 69 Q20 73 8 69 Z" className="car-glass" />
      <rect x="7" y="73.5" width="6" height="2.5" rx="1.2" className="car-tail" />
      <rect x="27" y="73.5" width="6" height="2.5" rx="1.2" className="car-tail" />
      </g>
    </svg>
  )
}

// Auto en 3D (solo en la vista 3D): se arma con capas apiladas a distintas alturas, como una
// maqueta. Sombra en el piso → costados de la carrocería → capó y luces → cabina de vidrio → techo.
// Usa la misma silueta y colores que CarTopView, así se ve igual desde arriba.
const CAR_BODY_PATH = 'M14 2 h12 a11 11 0 0 1 11 11 v54 a11 11 0 0 1 -11 11 h-12 a11 11 0 0 1 -11 -11 v-54 a11 11 0 0 1 11 -11z'
const CAR_CABIN_PATH = 'M9 26 Q20 19 31 26 L32 68 Q20 72 8 68 Z'
const BODY_SIDE_LAYERS = [1, 2, 3, 4, 5]
const CABIN_SIDE_LAYERS = [7, 8, 9]

function Car3D({ rotation = 0, shape = 'square' }) {
  const vertical = rotation % 180 === 0
  const viewBox = shape === 'fit' ? (vertical ? '18 0 44 80' : '0 18 80 44') : '0 0 80 80'
  const transform = `rotate(${rotation} 40 40) translate(21 3) scale(0.95 0.925)`
  const layer = (key, className, z, children) => (
    <svg key={key} className={`car-layer ${className}`} viewBox={viewBox} style={{ '--z': z }} aria-hidden="true">
      <g transform={transform}>{children}</g>
    </svg>
  )
  return (
    <span className="car-model" aria-hidden="true">
      {layer('shadow', 'car-shadow', 0, <path d={CAR_BODY_PATH} />)}
      {BODY_SIDE_LAYERS.map((z) => layer(`side-${z}`, 'car-side', z, <path d={CAR_BODY_PATH} />))}
      {layer('body', 'car-top', 6, (
        <>
          <rect x="0.5" y="22" width="4" height="7" rx="2" className="car-mirror" />
          <rect x="35.5" y="22" width="4" height="7" rx="2" className="car-mirror" />
          <path d={CAR_BODY_PATH} className="car-body" />
          <path d="M9 4.5 h22 a8 8 0 0 1 4 3 v6 h-30 v-6 a8 8 0 0 1 4-3z" className="car-hood-shine" />
          <rect x="7" y="4" width="7" height="3" rx="1.5" className="car-light" />
          <rect x="26" y="4" width="7" height="3" rx="1.5" className="car-light" />
          <rect x="7" y="73.5" width="6" height="2.5" rx="1.2" className="car-tail" />
          <rect x="27" y="73.5" width="6" height="2.5" rx="1.2" className="car-tail" />
        </>
      ))}
      {CABIN_SIDE_LAYERS.map((z) => layer(`cabin-${z}`, 'car-cabin-side', z, <path d={CAR_CABIN_PATH} />))}
      {layer('roof', 'car-roof-top', 10, (
        <>
          <path d={CAR_CABIN_PATH} className="car-glass" />
          <rect x="10" y="38" width="20" height="20" rx="4" className="car-body car-roof-panel" />
          <rect x="10" y="38" width="20" height="20" rx="4" className="car-roof" />
        </>
      ))}
    </span>
  )
}

const SOURCE_META = {
  stream: { label: 'Retransmisión en vivo', className: 'is-stream' },
  video: { label: 'Video de respaldo', className: 'is-video' },
  camera: { label: 'Cámara local', className: 'is-stream' },
}

const EMPTY_SPOTS = {}

function App() {
  // Estado en vivo de cada cámara (llega por SSE): { face: { online, spots, total_spots, ... }, ac: {...} }
  const [camerasState, setCamerasState] = useState({})
  const [stats, setStats] = useState({ total: 0, free: 0, occupied: 0 })
  const [autoRefresh, setAutoRefresh] = useState(true)
  const [searchTerm, setSearchTerm] = useState('')
  const [activeFilter, setActiveFilter] = useState('all')
  const [selectedSpotId, setSelectedSpotId] = useState(null)
  const [activeView, setActiveView] = useState('map')
  const [authToken, setAuthToken] = useState(readStoredToken)
  const [adminUser, setAdminUser] = useState(null)
  const [loginOpen, setLoginOpen] = useState(false)
  const isAdmin = Boolean(authToken && adminUser)
  const [selectedAreaId, setSelectedAreaId] = useState(null)
  // Cámaras agregadas desde el panel: se suman a las áreas fijas de campusAreas.js.
  const [customAreas, setCustomAreas] = useState([])
  const campusAreas = useMemo(() => [
    ...CAMPUS_AREAS,
    ...customAreas.map((camera) => ({
      id: `cam-${camera.id}`,
      name: camera.name,
      shortName: camera.name.replace(/^estacionamiento\s+/i, '').slice(0, 14),
      sector: 'Campus Concepción',
      description: 'Disponibilidad de plazas actualizada en tiempo real.',
      type: 'parking',
      cameraId: camera.id,
      x: camera.map?.x ?? null,
      y: camera.map?.y ?? null,
      w: 3,
      h: 4,
    })),
  ], [customAreas])
  const selectedArea = campusAreas.find((area) => area.id === selectedAreaId) ?? null
  // Cámara del estacionamiento abierto en el plano de distribución.
  const mapCameraId = selectedArea?.cameraId ?? null
  const parkingSpots = (mapCameraId && camerasState[mapCameraId]?.spots) || EMPTY_SPOTS

  // Vista de cámaras del administrador: null = mosaico con todas; un id = cámara individual.
  const [adminCameras, setAdminCameras] = useState([])
  const [camerasReload, setCamerasReload] = useState(0)
  const [addingCamera, setAddingCamera] = useState(false)
  const [cameraNotice, setCameraNotice] = useState('')
  const [selectedCameraId, setSelectedCameraId] = useState(null)
  const selectedCamera = adminCameras.find((camera) => camera.id === selectedCameraId) ?? null


  const [editMode, setEditMode] = useState(false)
  // Vista del plano de distribución: '3d' (inclinada, con edificios en relieve) o 'flat' (cenital).
  const [planView, setPlanView] = useState('3d')
  const [gridCols, setGridCols] = useState(DEFAULT_GRID.cols)
  const [gridRows, setGridRows] = useState(DEFAULT_GRID.rows)
  const [cellTypes, setCellTypes] = useState({})       
  const [mapLayout, setMapLayout] = useState({})        
  const [brush, setBrush] = useState('spot')            
  const [manualSpotId, setManualSpotId] = useState('')
  // Tamaño de la próxima plaza a ubicar, en casillas (columnas × filas).
  const [spotSize, setSpotSize] = useState({ w: 1, h: 1 })
  const [hoverCell, setHoverCell] = useState(null)
  const [layoutStatusMsg, setLayoutStatusMsg] = useState('')
  const layoutLoadedRef = useRef(false)
  // Celda por la que va el pincel mientras se pinta arrastrando (null = no se está pintando).
  const paintingRef = useRef(null)
  useEffect(() => {
    const stop = () => { paintingRef.current = null }
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    return () => {
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
  }, [])
  // 'loading' | 'saved' (grilla guardada) | 'default' (sin grilla: plano por defecto) | 'custom' (editado sin guardar)
  const [planSource, setPlanSource] = useState('loading')
  const [cameraZones, setCameraZones] = useState([])
  const [cameraDraft, setCameraDraft] = useState([])
  const [cameraZoneEditing, setCameraZoneEditing] = useState(false)
  const [draftAccessible, setDraftAccessible] = useState(false)
  const [cameraZonesMsg, setCameraZonesMsg] = useState('')
  const [cameraAspectRatio, setCameraAspectRatio] = useState('16 / 9')

  
  // Estado en vivo por SSE. (El detalle de la conexión ya no se muestra en pantalla: queda en la consola.)
  useEffect(() => {
    if (!autoRefresh) return undefined

    const eventSource = new EventSource(`${API_URL}/api/parking/stream`)

    eventSource.onmessage = (event) => {
      try {
        const data = JSON.parse(event.data)
        setCamerasState(data.cameras || {})
        setStats({
          total: data.total_spots,
          free: data.free_spots,
          occupied: data.occupied_spots,
        })
      } catch (err) {
        console.error('Error procesando el flujo SSE:', err)
      }
    }

    eventSource.onerror = (error) => {
      // EventSource se reconecta solo.
      console.error('Error de conexión SSE (se reintenta automáticamente):', error)
    }

    return () => {
      eventSource.close()
    }
  }, [autoRefresh])

  
  // Carga el mapa de distribución del estacionamiento abierto (cada cámara tiene el suyo).
  useEffect(() => {
    setMapLayout({})
    setCellTypes({})
    setGridCols(DEFAULT_GRID.cols)
    setGridRows(DEFAULT_GRID.rows)
    setLayoutStatusMsg('')
    setEditMode(false)
    setSelectedSpotId(null)
    setManualSpotId('')
    setPlanSource('loading')
    if (!mapCameraId) return undefined

    let cancelled = false
    fetch(`${API_URL}/api/cameras/${mapCameraId}/layout`)
      .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
      .then((data) => {
        if (cancelled) return
        setMapLayout(data.layout || {})
        const normalizedCells = {}
        Object.entries(data.cells || {}).forEach(([key, type]) => {
          normalizedCells[key] = type === 'spot' ? 'parking' : type
        })
        setCellTypes(normalizedCells)
        if (data.grid?.cols) setGridCols(data.grid.cols)
        if (data.grid?.rows) setGridRows(data.grid.rows)
        setPlanSource(Object.keys(normalizedCells).length > 0 ? 'saved' : 'default')
        layoutLoadedRef.current = true
      })
      .catch((reason) => {
        if (cancelled) return
        // Sin plano guardado disponible: se muestra el plano por defecto con el diseño actual.
        console.error('Error cargando el plano de distribución:', reason)
        setLayoutStatusMsg(errorText('cargar el mapa guardado', codeOf(reason)))
        setPlanSource('default')
      })
    return () => {
      cancelled = true
    }
  }, [mapCameraId])

  // Áreas de las cámaras agregadas desde el panel. Se vuelven a pedir cuando cambia el
  // conjunto de cámaras que informa el SSE (se agregó o eliminó una), no cada X segundos.
  const cameraIdsKey = Object.keys(camerasState).sort().join('|')
  useEffect(() => {
    let cancelled = false
    fetch(`${API_URL}/api/parking/areas`)
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((data) => {
        if (!cancelled) setCustomAreas(data.areas || [])
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [cameraIdsKey])

  // Al cargar la página, comprueba si el token guardado sigue siendo válido.
  useEffect(() => {
    if (!authToken || adminUser) return
    let cancelled = false
    fetch(`${API_URL}/api/auth/me`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then((data) => {
        if (!cancelled) setAdminUser(data.username)
      })
      .catch((reason) => {
        if (cancelled) return
        // Solo se borra la sesión si el backend la rechazó; si está caído, se reintenta luego.
        if (reason === 401) {
          writeStoredToken(null)
          setAuthToken(null)
        }
      })
    return () => {
      cancelled = true
    }
  }, [authToken, adminUser])

  function handleLoginSuccess({ token, username }) {
    writeStoredToken(token)
    setAuthToken(token)
    setAdminUser(username)
    setLoginOpen(false)
    setActiveView('camera')
  }

  function handleLogout({ notifyServer = true } = {}) {
    // Invalida el token también en el servidor (si alguien lo copió, deja de servir).
    if (notifyServer && authToken) {
      fetch(`${API_URL}/api/auth/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authToken}` },
      }).catch(() => {})
    }
    writeStoredToken(null)
    setAuthToken(null)
    setAdminUser(null)
    setEditMode(false)
    setCameraZoneEditing(false)
    setCameraDraft([])
    setSelectedCameraId(null)
    setActiveView('map')
    // Los visitantes no pueden pausar: al cerrar sesión se reanuda la actualización en vivo.
    setAutoRefresh(true)
  }

  // fetch con el token del administrador. Si el backend responde 401, la sesión expiró.
  async function adminFetch(url, options = {}) {
    const response = await fetch(url, {
      ...options,
      headers: { ...(options.headers || {}), Authorization: `Bearer ${authToken}` },
    })
    if (response.status === 401) {
      handleLogout({ notifyServer: false })
      setLoginOpen(true)
      throw new Error('Sesión expirada')
    }
    return response
  }

  // Administrador: lista de cámaras con su fuente activa (se refresca cada 4 s en la vista de cámaras).
  useEffect(() => {
    if (!isAdmin) {
      setAdminCameras([])
      return undefined
    }
    let cancelled = false
    const load = () => {
      fetch(`${API_URL}/api/cameras`, { headers: { Authorization: `Bearer ${authToken}` } })
        .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
        .then((data) => {
          if (!cancelled) setAdminCameras(data.cameras || [])
        })
        .catch(() => {})
    }
    load()
    const timer = activeView === 'camera' ? setInterval(load, 4000) : null
    return () => {
      cancelled = true
      if (timer) clearInterval(timer)
    }
  }, [isAdmin, authToken, activeView, camerasReload])

  // Administrador: plazas dibujadas sobre la cámara abierta.
  useEffect(() => {
    setCameraZones([])
    setCameraDraft([])
    setCameraZoneEditing(false)
    setCameraZonesMsg('')
    setCameraAspectRatio('16 / 9')
    if (!isAdmin || !selectedCameraId) return undefined
    let cancelled = false
    fetch(`${API_URL}/api/cameras/${selectedCameraId}/zones`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.json()
      })
      .then((data) => {
        if (!cancelled) setCameraZones(data.zones || [])
      })
      .catch((error) => {
        if (cancelled) return
        console.error('Error cargando las plazas de cámara:', error)
        setCameraZonesMsg('No se pudieron cargar las plazas guardadas.')
      })
    return () => {
      cancelled = true
    }
  }, [isAdmin, authToken, selectedCameraId])

  async function handleDeleteCamera() {
    if (!selectedCamera) return
    const confirmed = window.confirm(
      `¿Eliminar «${selectedCamera.name}»? Se borran sus plazas, su plano y el video subido. No se puede deshacer.`
    )
    if (!confirmed) return
    try {
      const response = await adminFetch(`${API_URL}/api/cameras/${selectedCamera.id}`, { method: 'DELETE' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      setCameraNotice(`Se eliminó «${selectedCamera.name}». Su detector se detendrá en unos segundos.`)
      setSelectedCameraId(null)
      setCamerasReload((n) => n + 1)
    } catch (error) {
      if (error.message !== 'Sesión expirada') setCameraZonesMsg('No se pudo eliminar la cámara.')
    }
  }

  function handleCameraOverlayClick(event) {
    if (!cameraZoneEditing) return
    const bounds = event.currentTarget.getBoundingClientRect()
    setCameraDraft((points) => [
      ...points,
      {
        x: Math.min(1, Math.max(0, (event.clientX - bounds.left) / bounds.width)),
        y: Math.min(1, Math.max(0, (event.clientY - bounds.top) / bounds.height)),
      },
    ])
  }

  function handleFinishCameraZone() {
    if (cameraDraft.length < 3) {
      setCameraZonesMsg('Marca al menos 3 puntos para cerrar una plaza.')
      return
    }
    const usedIds = new Set(cameraZones.map((zone) => zone.id))
    let nextId = 1
    while (usedIds.has(`spot_${nextId}`)) nextId += 1
    setCameraZones((zones) => [
      ...zones,
      { id: `spot_${nextId}`, points: cameraDraft, accessible: draftAccessible },
    ])
    setCameraDraft([])
    setDraftAccessible(false)
    setCameraZonesMsg('')
  }

  function toggleZoneAccessible(zoneId) {
    setCameraZones((zones) => zones.map((zone) => (
      zone.id === zoneId ? { ...zone, accessible: !zone.accessible } : zone
    )))
  }

  async function handleSaveCameraZones() {
    setCameraZonesMsg('Guardando plazas...')
    try {
      const response = await adminFetch(`${API_URL}/api/cameras/${selectedCameraId}/zones`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ zones: cameraZones }),
      })
      if (!response.ok) throw response.status
      setCameraDraft([])
      setCameraZoneEditing(false)
      setCameraZonesMsg(`Se guardaron ${cameraZones.length} plazas. El detector las actualizará en unos segundos.`)
    } catch (error) {
      if (error?.message === 'Sesión expirada') return
      console.error('Error guardando las plazas de cámara:', error)
      setCameraZonesMsg(errorText('guardar las plazas', codeOf(error)))
    }
  }

  const spotIds = useMemo(() => Object.keys(parkingSpots).sort(), [parkingSpots])

  // Sin grilla guardada: se dibuja el plano por defecto con el mismo diseño que FACE y
  // se reubican las plazas si la cámara reporta otras (solo mientras nadie lo edite).
  const spotIdsKey = spotIds.join('|')
  useEffect(() => {
    if (planSource !== 'default') return
    const plan = buildDefaultPlan(spotIds)
    setCellTypes(plan.cells)
    setMapLayout(plan.layout)
    setGridCols(plan.grid.cols)
    setGridRows(plan.grid.rows)
    // spotIds cambia de referencia con cada mensaje SSE; basta con su contenido.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [planSource, spotIdsKey])

  const filteredSpotIds = useMemo(() => {
    return spotIds.filter((id) => {
      const spot = parkingSpots[id]
      if (activeFilter === 'accessible') {
        if (!spot.accessible) return false
      } else if (activeFilter !== 'all' && spot.status !== activeFilter) return false
      if (searchTerm && !id.toLowerCase().includes(searchTerm.toLowerCase())) return false
      return true
    })
  }, [spotIds, parkingSpots, activeFilter, searchTerm])

  const selectedSpot = selectedSpotId ? parkingSpots[selectedSpotId] : null

  const handleSelectSpot = (id) => {
    setSelectedSpotId((current) => (current === id ? null : id))
  }

 
  const unassignedSpotIds = useMemo(
    () => spotIds.filter((id) => !mapLayout[id]),
    [spotIds, mapLayout]
  )

  function getLayoutFor(id, index, total) {
    if (mapLayout[id]) return mapLayout[id]
    return getFallbackLayout(index, total)
  }

  
  function cellKey(r, c) {
    return `${r}-${c}`
  }

  // Hacia dónde abre una plaza (lado de la calle). Una plaza alargada (1×2, 2×3...) lleva el
  // auto a lo largo: si es más alta que ancha abre hacia arriba o abajo, según la calle más cercana.
  function spotFacing(rect, anchorFacing) {
    if (rect.w === rect.h) return anchorFacing
    const vertical = rect.h > rect.w
    if (vertical && (anchorFacing === 'up' || anchorFacing === 'down')) return anchorFacing
    if (!vertical && (anchorFacing === 'left' || anchorFacing === 'right')) return anchorFacing
    const distance = (r0, c0, dr, dc) => {
      for (let step = 1; step < Math.max(gridRows, gridCols); step++) {
        const rr = r0 + dr * step
        const cc = c0 + dc * step
        if (rr < 0 || cc < 0 || rr >= gridRows || cc >= gridCols) return Infinity
        const t = cellTypes[cellKey(rr, cc)]
        if (t === 'street') return step
        if (t === 'building' || t === 'green' || t === 'trees' || t === 'water') return Infinity
      }
      return Infinity
    }
    if (vertical) {
      const midC = rect.c + Math.floor(rect.w / 2)
      return distance(rect.r + rect.h - 1, midC, 1, 0) < distance(rect.r, midC, -1, 0) ? 'down' : 'up'
    }
    const midR = rect.r + Math.floor(rect.h / 2)
    return distance(midR, rect.c + rect.w - 1, 0, 1) < distance(midR, rect.c, 0, -1) ? 'right' : 'left'
  }

  function handleCellClick(r, c) {
    const key = cellKey(r, c)
    // Plaza que cubre esta celda (una plaza puede ocupar varias casillas).
    const placedHere = Object.entries(mapLayout).find(([, pos]) => rectContains(spotRect(pos), r, c))

    if (brush === 'erase') {
      if (placedHere) {
        const [spotId] = placedHere
        setMapLayout((prev) => {
          const next = { ...prev }
          delete next[spotId]
          return next
        })
        setLayoutStatusMsg(`"${spotId}" quitado del mapa. Vuelve a hacer clic para borrar el suelo.`)
        return
      }
      setCellTypes((prev) => {
        const next = { ...prev }
        delete next[key]
        return next
      })
      return
    }

    if (brush !== 'spot') {
      if (placedHere) {
        setLayoutStatusMsg(`⛔ Aquí está la plaza "${placedHere[0]}": bórrala antes de cambiar el suelo.`)
        return
      }
      setCellTypes((prev) => ({ ...prev, [key]: brush }))
      return
    }

    // Ubicar plaza: ocupa spotSize.w columnas × spotSize.h filas desde la celda elegida
    // (esquina superior izquierda). Todas las casillas deben ser área de estacionamiento.
    const rect = { r, c, w: spotSize.w, h: spotSize.h }
    if (r + rect.h > gridRows || c + rect.w > gridCols) {
      setLayoutStatusMsg(`⛔ Una plaza de ${rect.w}×${rect.h} no cabe aquí: se sale del plano.`)
      return
    }
    for (let rr = r; rr < r + rect.h; rr++) {
      for (let cc = c; cc < c + rect.w; cc++) {
        const zone = cellTypes[cellKey(rr, cc)]
        if (zone !== 'parking') {
          setLayoutStatusMsg(zone
            ? `⛔ La plaza tocaría "${ZONE_META[zone]?.label ?? zone}": todas sus casillas deben ser área de estacionamiento.`
            : '⛔ Primero pinta el área de estacionamiento: las plazas solo se ubican dentro de ella.')
          return
        }
      }
    }

    const idToPlace = manualSpotId || unassignedSpotIds[0]
    if (!idToPlace) {
      setLayoutStatusMsg('No hay plazas sin ubicar. Elige una en "Plaza a ubicar" para moverla o cambiar su tamaño.')
      return
    }

    setMapLayout((prev) => {
      const next = { ...prev }
      delete next[idToPlace] // si ya estaba ubicada, se mueve (y toma el nuevo tamaño)
      // Las plazas que se superponen con la nueva quedan sin ubicar.
      const freed = Object.entries(next)
        .filter(([, pos]) => rectsOverlap(spotRect(pos), rect))
        .map(([spotId]) => spotId)
      freed.forEach((spotId) => delete next[spotId])
      next[idToPlace] = {
        x: ((c + rect.w / 2) / gridCols) * 100,
        y: ((r + rect.h / 2) / gridRows) * 100,
        rotate: 0,
        r,
        c,
        ...(rect.w > 1 ? { w: rect.w } : {}),
        ...(rect.h > 1 ? { h: rect.h } : {}),
      }
      setLayoutStatusMsg(freed.length
        ? `"${idToPlace}" ubicado. Quedaron sin ubicar: ${freed.join(', ')}.`
        : `"${idToPlace}" ubicado (${rect.w}×${rect.h}).`)
      return next
    })
    setManualSpotId('')
  }

  async function handleSaveLayout() {
    try {
      setLayoutStatusMsg('Guardando...')
      const res = await adminFetch(`${API_URL}/api/cameras/${mapCameraId}/layout`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          layout: mapLayout,
          cells: cellTypes,
          grid: { cols: gridCols, rows: gridRows },
        }),
      })
      if (!res.ok) throw res.status
      setPlanSource('saved')
      setLayoutStatusMsg('Mapa guardado ✓')
    } catch (err) {
      if (err?.message === 'Sesión expirada') return
      console.error('Error guardando el mapa:', err)
      setLayoutStatusMsg(errorText('guardar el mapa', codeOf(err)))
    }
  }

  function handleResetLayout() {
    if (!window.confirm('¿Borrar todo el mapa dibujado? Esto no afecta el estado libre/ocupado, solo las posiciones.')) return
    // Queda una grilla en blanco para dibujar desde cero (sin diseño por defecto).
    setMapLayout({})
    setCellTypes({})
    setPlanSource('custom')
    setLayoutStatusMsg('Mapa en blanco: pinta el suelo y luego ubica las plazas. Recuerda guardar.')
  }

  
  const hasZones = Object.keys(cellTypes).length > 0

  const sceneInfo = useMemo(
    () => computeScene(cellTypes, gridRows, gridCols),
    [cellTypes, gridRows, gridCols]
  )

  // Plazas que la cámara reporta pero que aún no están ubicadas en una celda de estacionamiento.
  const unplacedOnPlan = hasZones
    ? spotIds.filter((id) => {
        const pos = mapLayout[id]
        return !(pos && pos.r !== undefined && sceneInfo[cellKey(pos.r, pos.c)]?.stall)
      })
    : []

  function renderZonesLayer() {
    return (
      <div className="zones-layer" aria-hidden="true">
        {Object.entries(cellTypes).map(([key, type]) => {
          const [r, c] = key.split('-').map(Number)
          if (r >= gridRows || c >= gridCols || !ZONE_META[type]) return null
          const cell = sceneInfo[key] || {}
          const extra = [
            edgeClasses(cell.edges),
            cell.lane ? `lane-${cell.lane}` : '',
            cell.lineAt !== undefined ? 'has-line' : '',
            cell.stall ? `stall-${cell.stall} opens-${cell.facing}` : '',
            `variant-${cell.variant ?? 0}`,
          ].join(' ')
          return (
            <div
              key={key}
              className={`zone-cell zone-${type} ${extra}`}
              style={{
                left: `${(c / gridCols) * 100}%`,
                top: `${(r / gridRows) * 100}%`,
                // +0.6px tapa las costuras de redondeo entre celdas vecinas.
                width: `calc(${100 / gridCols}% + 0.6px)`,
                height: `calc(${100 / gridRows}% + 0.6px)`,
                ...(cell.lineAt !== undefined ? { '--line-at': `${cell.lineAt}%` } : {}),
              }}
            >
              {/* Fachadas: en la vista 3D el edificio se levanta y se ven sus muros exteriores. */}
              {type === 'building' && ['t', 'r', 'b', 'l'].map((side) => (
                cell.edges?.[side] ? <span key={side} className={`building-facade facade-${side}`} /> : null
              ))}
              {type === 'trees' && (
                <>
                  {/* En 3D: tronco y copa en dos alturas; en la vista plana solo se ve la copa. */}
                  <span className="tree-trunk" />
                  <span className="tree-crown tree-crown-base" />
                  <span className="tree-crown" />
                </>
              )}
              {cell.arrow === 'both' && (
                <svg className={`lane-arrows lane-arrows-${cell.lane}`} viewBox="0 0 40 40" aria-hidden="true">
                  <path d="M6 11 L14 5 L14 9 L30 9 L30 13 L14 13 L14 17 Z" />
                  <path d="M34 29 L26 23 L26 27 L10 27 L10 31 L26 31 L26 35 Z" />
                </svg>
              )}
              {cell.arrow && cell.arrow !== 'both' && (
                <svg className={`lane-arrow arrow-${cell.arrow}`} viewBox="0 0 40 40" aria-hidden="true">
                  <path d="M8 20 L18 11 L18 17 L32 17 L32 23 L18 23 L18 29 Z" />
                </svg>
              )}
            </div>
          )
        })}
      </div>
    )
  }


 
  // Pintar arrastrando: con el mouse o el dedo apretado, cada celda por la que se pasa se pinta
  // con el pincel activo. "Ubicar spot" sigue siendo de un clic por plaza.
  function cellFromPoint(x, y) {
    const element = document.elementFromPoint(x, y)?.closest?.('.editor-cell')
    if (!element) return null
    return { r: Number(element.dataset.r), c: Number(element.dataset.c) }
  }

  function handleGridPointerDown(event) {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    const cell = cellFromPoint(event.clientX, event.clientY)
    if (!cell) return
    event.preventDefault()
    // En táctil el navegador "captura" el dedo en la celda inicial; se libera para poder
    // saber sobre qué celda va pasando.
    event.target.releasePointerCapture?.(event.pointerId)
    paintingRef.current = brush === 'spot' ? null : cellKey(cell.r, cell.c)
    handleCellClick(cell.r, cell.c)
  }

  function handleGridPointerMove(event) {
    const cell = cellFromPoint(event.clientX, event.clientY)
    // Con "Ubicar plaza", se muestra dónde quedaría la plaza con el tamaño elegido.
    if (brush === 'spot') {
      setHoverCell((current) => (cell && current?.r === cell.r && current?.c === cell.c ? current : cell))
    }
    if (!paintingRef.current) return
    if (!cell) return
    const key = cellKey(cell.r, cell.c)
    if (key === paintingRef.current) return
    paintingRef.current = key
    handleCellClick(cell.r, cell.c)
  }

  function renderEditorGrid() {
    const cells = []
    const placedBySpot = {}
    Object.entries(mapLayout).forEach(([spotId, pos]) => {
      if (pos.r === undefined) return
      const rect = spotRect(pos)
      for (let rr = rect.r; rr < rect.r + rect.h; rr++) {
        for (let cc = rect.c; cc < rect.c + rect.w; cc++) placedBySpot[cellKey(rr, cc)] = spotId
      }
    })
    // Vista previa de la plaza a ubicar: verde si cabe sobre área de estacionamiento, roja si no.
    if (brush === 'spot' && hoverCell) {
      const { r, c } = hoverCell
      let fits = r + spotSize.h <= gridRows && c + spotSize.w <= gridCols
      for (let rr = r; fits && rr < r + spotSize.h; rr++) {
        for (let cc = c; cc < c + spotSize.w; cc++) {
          if (cellTypes[cellKey(rr, cc)] !== 'parking') { fits = false; break }
        }
      }
      cells.push(
        <div
          key="spot-preview"
          className={`editor-spot-preview ${fits ? 'is-valid' : 'is-invalid'}`}
          style={{
            left: `${(c / gridCols) * 100}%`,
            top: `${(r / gridRows) * 100}%`,
            width: `${(Math.min(spotSize.w, gridCols - c) / gridCols) * 100}%`,
            height: `${(Math.min(spotSize.h, gridRows - r) / gridRows) * 100}%`,
          }}
          aria-hidden="true"
        />
      )
    }
    // Contorno de cada plaza ubicada (abarca todas sus casillas), con su número.
    Object.entries(mapLayout).forEach(([spotId, pos]) => {
      if (pos.r === undefined) return
      const rect = spotRect(pos)
      cells.push(
        <div
          key={`outline-${spotId}`}
          className="editor-spot-outline"
          style={{
            left: `${(rect.c / gridCols) * 100}%`,
            top: `${(rect.r / gridRows) * 100}%`,
            width: `${(rect.w / gridCols) * 100}%`,
            height: `${(rect.h / gridRows) * 100}%`,
          }}
          aria-hidden="true"
        >
          <span className="editor-spot-tag">{spotId.replace('spot_', '')}</span>
        </div>
      )
    })

    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const key = cellKey(r, c)
        const placedSpotId = placedBySpot[key]
        const zone = cellTypes[key]
        cells.push(
          <div
            key={key}
            data-r={r}
            data-c={c}
            className={`editor-cell ${placedSpotId ? 'editor-cell-spot' : ''} ${zone ? '' : 'editor-cell-void'}`}
            style={{
              left: `${(c / gridCols) * 100}%`,
              top: `${(r / gridRows) * 100}%`,
              width: `${100 / gridCols}%`,
              height: `${100 / gridRows}%`,
            }}
            title={placedSpotId
              ? `${placedSpotId} (fila ${r + 1}, columna ${c + 1})`
              : `${zone ? ZONE_META[zone]?.label ?? zone : 'Sin definir'} (fila ${r + 1}, columna ${c + 1})`}
          >
          </div>
        )
      }
    }
    return cells
  }

  return (
    <div className="dashboard">
      <aside className="sidebar">
        <div className="brand">
          <span className="brand-mark">
            <img className="brand-logo" src="/assets/escudo-monocromatico-oscuro.png" alt="Escudo institucional" />
          </span>
          <div>
            <h1>SmartParking</h1>
            <p>Monitoreo en tiempo real</p>
          </div>
        </div>

        <nav className="view-nav" aria-label="Vistas del sistema">
          {isAdmin && (
            <button
              className={activeView === 'camera' ? 'is-active' : ''}
              onClick={() => {
                setActiveView('camera')
                setSelectedCameraId(null)
              }}
            >
              <span className="nav-icon">◉</span>
              <span><strong>Cámaras en vivo</strong><small>Supervisión y zonas</small></span>
            </button>
          )}
          <button
            className={activeView === 'map' ? 'is-active' : ''}
            onClick={() => {
              setActiveView('map')
              setSelectedAreaId(null)
              setEditMode(false)
            }}
          >
            <span className="nav-icon">▦</span>
            <span><strong>Plano de distribución</strong><small>Estado y organización</small></span>
          </button>
          {isAdmin && (
            <button
              className={activeView === 'audit' ? 'is-active' : ''}
              onClick={() => setActiveView('audit')}
            >
              <span className="nav-icon">☰</span>
              <span><strong>Auditoría</strong><small>Registro de acciones</small></span>
            </button>
          )}
          {isAdmin && (
            <button
              className={activeView === 'admins' ? 'is-active' : ''}
              onClick={() => setActiveView('admins')}
            >
              <span className="nav-icon">⚿</span>
              <span><strong>Administradores</strong><small>Cuentas con acceso</small></span>
            </button>
          )}
        </nav>

        <div className="sidebar-summary">
          <span className="summary-label">Estado del sistema</span>
          <strong>{stats.total} plazas monitorizadas</strong>
          <span className="summary-live"><i />{autoRefresh ? 'Actualización en vivo' : 'Actualización pausada'}</span>
        </div>

        <div className="admin-session">
          {isAdmin ? (
            <>
              <span className="summary-label">Sesión de administrador</span>
              <strong className="admin-session-user">{adminUser}</strong>
              <button className="admin-session-btn" onClick={handleLogout}>Cerrar sesión</button>
            </>
          ) : (
            <>
              <span className="summary-label">Administración</span>
              <button className="admin-session-btn is-primary" onClick={() => setLoginOpen(true)}>
                Iniciar sesión
              </button>
            </>
          )}
        </div>

        {/* Control técnico de la conexión en vivo: solo para administradores. */}
        {isAdmin && (
          <div className="sidebar-footer">
            <button
              className={`refresh-toggle ${autoRefresh ? 'is-on' : 'is-off'}`}
              onClick={() => setAutoRefresh((value) => !value)}
            >
              {autoRefresh ? '⏸ Pausar actualización en vivo' : '▶ Reanudar actualización en vivo'}
            </button>
          </div>
        )}
      </aside>

      <main className="main">
        <header className="main-header">
          <div>
            <span className="section-kicker">SmartParking · Campus Concepción</span>
            <h2>{{ camera: 'Cámaras en vivo', audit: 'Auditoría', admins: 'Administradores' }[activeView] ?? 'Plano de distribución'}</h2>
            <p>
              {activeView === 'admins'
                ? 'Crea o elimina las cuentas que pueden administrar el sistema.'
                : activeView === 'audit'
                ? 'Revisa las acciones administrativas y los intentos de acceso al sistema.'
                : activeView === 'camera'
                ? selectedCamera
                  ? `Supervisa ${selectedCamera.name} y delimita sus plazas detectables.`
                  : 'Supervisa todas las cámaras y elige una para delimitar sus plazas.'
                : selectedArea
                  ? `Consulta la disponibilidad y organiza la distribución de ${selectedArea.name}.`
                  : 'Explora el campus y elige el estacionamiento que quieres consultar.'}
            </p>
          </div>
          <div className="stat-pills">
            <div className="pill"><strong>{stats.total}</strong><span>Total</span></div>
            <div className="pill pill-free"><strong>{stats.free}</strong><span>Libres</span></div>
            <div className="pill pill-occupied"><strong>{stats.occupied}</strong><span>Ocupados</span></div>
          </div>
        </header>

        {isAdmin && activeView === 'audit' && <AuditPanel apiUrl={API_URL} adminFetch={adminFetch} />}
        {isAdmin && activeView === 'admins' && (
          <AdminsPanel apiUrl={API_URL} adminFetch={adminFetch} currentUser={adminUser} />
        )}

        {isAdmin && activeView === 'camera' && !selectedCamera && (
          <section className="camera-panel">
            <div className="camera-panel-head">
              <h3>Todas las cámaras</h3>
              <div className="camera-panel-actions">
                <span className="updated">{adminCameras.length} cámaras configuradas</span>
                {!addingCamera && (
                  <button className="save-btn" onClick={() => setAddingCamera(true)}>+ Agregar cámara</button>
                )}
              </div>
            </div>
            {addingCamera && (
              <AddCameraPanel
                apiUrl={API_URL}
                authToken={authToken}
                areas={campusAreas}
                onCancel={() => setAddingCamera(false)}
                onUnauthorized={() => {
                  handleLogout({ notifyServer: false })
                  setLoginOpen(true)
                }}
                onCreated={(camera) => {
                  setAddingCamera(false)
                  setCamerasReload((n) => n + 1)
                  setCameraNotice(`Se agregó «${camera.name}». Su detector se iniciará en unos segundos; luego marca sus plazas.`)
                }}
              />
            )}
            {cameraNotice && <p className="source-message is-ok" role="status">{cameraNotice}</p>}
            {adminCameras.length === 0 ? (
              <div className="floor-empty">Cargando cámaras...</div>
            ) : (
              <div className="camera-grid">
                {adminCameras.map((camera) => {
                  const sourceMeta = camera.online ? SOURCE_META[camera.source] : null
                  return (
                    <article key={camera.id} className="camera-tile">
                      <div className="camera-tile-head">
                        <div>
                          <h4>{camera.name}</h4>
                          <span className={`camera-source-badge ${sourceMeta?.className ?? 'is-offline'}`}>
                            <i />{sourceMeta?.label ?? 'Sin señal'}
                          </span>
                        </div>
                        <div className="camera-tile-stats">
                          <span><strong className="free-text">{camera.free_spots}</strong> libres</span>
                          <span><strong className="occupied-text">{camera.occupied_spots}</strong> ocupadas</span>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="camera-tile-stage"
                        onClick={() => setSelectedCameraId(camera.id)}
                        aria-label={`Abrir ${camera.name}`}
                      >
                        <CameraSnapshot
                          cameraId={camera.id}
                          apiUrl={API_URL}
                          adminFetch={adminFetch}
                          className="camera-player"
                          alt={`Imagen reciente de ${camera.name}`}
                        />
                        {!camera.online && (
                          <span className="camera-offline">
                            <strong>Sin señal</strong>
                            <small>El detector de esta cámara no está enviando imagen.</small>
                          </span>
                        )}
                      </button>
                      <div className="camera-tile-actions">
                        <button className="mode-toggle" onClick={() => setSelectedCameraId(camera.id)}>
                          Ver cámara y marcar plazas →
                        </button>
                      </div>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        )}

        {isAdmin && activeView === 'camera' && selectedCamera && <section className="camera-panel area-enter">
          <div className="camera-panel-head">
            <div className="floor-panel-title">
              <button className="back-btn" onClick={() => setSelectedCameraId(null)}>← Todas las cámaras</button>
              <h3>
                {selectedCamera.name}
                <span className={`camera-source-badge ${selectedCamera.online ? SOURCE_META[selectedCamera.source]?.className ?? '' : 'is-offline'}`}>
                  <i />{selectedCamera.online ? SOURCE_META[selectedCamera.source]?.label ?? 'En vivo' : 'Sin señal'}
                </span>
              </h3>
            </div>
            <div className="camera-panel-actions">
              <div className="camera-tabs" role="tablist" aria-label="Cámaras">
                {adminCameras.map((camera) => (
                  <button
                    key={camera.id}
                    role="tab"
                    aria-selected={camera.id === selectedCameraId}
                    className={camera.id === selectedCameraId ? 'is-active' : ''}
                    onClick={() => setSelectedCameraId(camera.id)}
                  >
                    {camera.name.replace('Estacionamiento ', '')}
                  </button>
                ))}
              </div>
              <button
                className={`mode-toggle ${cameraZoneEditing ? 'is-editing' : ''}`}
                onClick={() => {
                  setCameraZoneEditing((editing) => !editing)
                  setCameraDraft([])
                  setCameraZonesMsg('')
                }}
              >
                {cameraZoneEditing ? '✓ Terminar edición' : '✎ Marcar plazas'}
              </button>
              {selectedCamera.watch_url && (
                <a href={selectedCamera.watch_url} target="_blank" rel="noreferrer">
                  Cámara original
                </a>
              )}
              {selectedCamera.origin === 'admin' && (
                <button className="camera-delete-btn" onClick={handleDeleteCamera}>
                  Eliminar cámara
                </button>
              )}
            </div>
          </div>
          <div
            className={`camera-stage ${cameraZoneEditing ? 'is-editing' : ''}`}
            style={{ aspectRatio: cameraAspectRatio }}
          >
            <LiveCameraImage
              key={selectedCamera.id}
              cameraId={selectedCamera.id}
              apiUrl={API_URL}
              adminFetch={adminFetch}
              className="camera-player"
              alt={`Video de ${selectedCamera.name} con detecciones y plazas`}
              onLoad={(event) => {
                const { naturalWidth, naturalHeight } = event.currentTarget
                if (naturalWidth && naturalHeight) {
                  setCameraAspectRatio(`${naturalWidth} / ${naturalHeight}`)
                }
              }}
            />
            <svg
              className="camera-zone-overlay"
              viewBox="0 0 1000 1000"
              preserveAspectRatio="none"
              onClick={handleCameraOverlayClick}
              aria-label="Editor de polígonos de plazas"
            >
              {cameraDraft.length > 0 && (
                <g>
                  <polyline
                    points={cameraDraft.map((point) => `${point.x * 1000},${point.y * 1000}`).join(' ')}
                    fill="none"
                    stroke="#5eead4"
                    strokeWidth="5"
                    strokeDasharray="12 8"
                    vectorEffect="non-scaling-stroke"
                  />
                  {cameraDraft.map((point, index) => (
                    <circle key={index} cx={point.x * 1000} cy={point.y * 1000} r="10" fill="#5eead4" />
                  ))}
                </g>
              )}
            </svg>
            {!selectedCamera.online && (
              <span className="camera-offline">
                <strong>Sin señal</strong>
                <small>El detector de esta cámara no está enviando imagen.</small>
              </span>
            )}
          </div>
          {cameraZoneEditing && (
            <div className="camera-zone-editor">
              <p>Haz clic en las esquinas de cada plaza (mínimo 3 puntos); dibújalas dentro de la cámara.</p>
              <div className="camera-zone-controls">
                <label className="accessible-check">
                  <input
                    type="checkbox"
                    checked={draftAccessible}
                    onChange={(event) => setDraftAccessible(event.target.checked)}
                  />
                  <AccessibleIcon className="accessible-check-icon" />
                  Plaza para personas con discapacidad
                </label>
                <button className="save-btn" onClick={handleFinishCameraZone} disabled={cameraDraft.length < 3}>
                  Cerrar plaza ({cameraDraft.length} puntos)
                </button>
                <button className="mode-toggle" onClick={() => setCameraDraft((points) => points.slice(0, -1))} disabled={!cameraDraft.length}>
                  Deshacer punto
                </button>
                <button className="save-btn" onClick={handleSaveCameraZones}>
                  Guardar plazas
                </button>
              </div>
              {cameraZones.length > 0 && (
                <ul className="camera-zone-list" aria-label="Plazas dibujadas">
                  {cameraZones.map((zone) => (
                    <li key={zone.id} className={zone.accessible ? 'is-accessible' : ''}>
                      <span className="camera-zone-name">
                        {zone.accessible && <AccessibleIcon className="zone-isa" title="Plaza para personas con discapacidad" />}
                        {zone.id}
                      </span>
                      <button
                        type="button"
                        className="camera-zone-toggle"
                        aria-pressed={Boolean(zone.accessible)}
                        onClick={() => toggleZoneAccessible(zone.id)}
                      >
                        {zone.accessible ? 'Quitar distintivo' : 'Marcar para discapacidad'}
                      </button>
                      <button
                        type="button"
                        className="camera-zone-remove"
                        onClick={() => setCameraZones((zones) => zones.filter((item) => item.id !== zone.id))}
                      >
                        Quitar
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {cameraZonesMsg && <p className="camera-zones-message">{cameraZonesMsg}</p>}
            </div>
          )}
          {!cameraZoneEditing && cameraZonesMsg && <p className="camera-zones-message">{cameraZonesMsg}</p>}

          <StreamSourcePanel
            camera={selectedCamera}
            apiUrl={API_URL}
            adminFetch={adminFetch}
            onSaved={() => setCamerasReload((n) => n + 1)}
          />
        </section>}

        {activeView === 'map' && !selectedArea && (
          <CampusMap
            areas={campusAreas}
            camerasState={camerasState}
            onOpenArea={(areaId) => {
              setSelectedAreaId(areaId)
              setSelectedSpotId(null)
            }}
          />
        )}

        {activeView === 'map' && selectedArea && !selectedArea.cameraId && (
          <section className="floor-panel area-enter">
            <div className="floor-panel-head">
              <div className="floor-panel-title">
                <button className="back-btn" onClick={() => setSelectedAreaId(null)}>← Plano del campus</button>
                <h3>{selectedArea.name}</h3>
              </div>
            </div>
            <div className="floor-empty area-offline">
              <strong>Este estacionamiento aún no tiene una cámara asociada.</strong>
              <span>Cuando se conecte un detector, aquí aparecerá su plano de distribución con el estado de cada plaza.</span>
            </div>
          </section>
        )}

        {activeView === 'map' && selectedArea?.cameraId && <section className="floor-panel area-enter">
          <div className="floor-panel-head">
            <div className="floor-panel-title">
              <button
                className="back-btn"
                onClick={() => {
                  setSelectedAreaId(null)
                  setEditMode(false)
                }}
              >
                ← Plano del campus
              </button>
              <h3>{selectedArea.name} · Mapa de distribución</h3>
            </div>
            <div className="floor-panel-actions">
              <span className="updated">{spotIds.length} plazas detectadas</span>
              {!editMode && hasZones && (
                <div className="plan-view-toggle" role="group" aria-label="Tipo de vista del plano">
                  <button className={planView === '3d' ? 'is-active' : ''} aria-pressed={planView === '3d'} onClick={() => setPlanView('3d')}>Vista 3D</button>
                  <button className={planView === 'flat' ? 'is-active' : ''} aria-pressed={planView === 'flat'} onClick={() => setPlanView('flat')}>Vista plana</button>
                </div>
              )}
              {isAdmin && (
                <button
                  className={`mode-toggle ${editMode ? 'is-editing' : ''}`}
                  onClick={() => {
                    // Al editar el plano por defecto, pasa a ser el punto de partida del administrador.
                    if (planSource === 'default') setPlanSource('custom')
                    setEditMode((v) => !v)
                  }}
                >
                  {editMode ? '✓ Salir del editor' : '✎ Editar mapa'}
                </button>
              )}
            </div>
          </div>

          {isAdmin && editMode && (
            <div className="editor-toolbar">
              <div className="editor-toolbar-row">
                <div className="brush-palette" role="group" aria-label="Pincel del editor">
                  <div className="brush-palette-group">
                    <span className="brush-palette-title">Plazas</span>
                    <div className="brush-group">
                      <button className={brush === 'spot' ? 'is-active' : ''} aria-pressed={brush === 'spot'} onClick={() => setBrush('spot')}>
                        <span className="brush-swatch brush-swatch-spot">P</span> Ubicar plaza
                      </button>
                      <button className={brush === 'erase' ? 'is-active' : ''} aria-pressed={brush === 'erase'} onClick={() => setBrush('erase')}>
                        <span className="brush-swatch brush-swatch-erase">⌫</span> Borrar
                      </button>
                    </div>
                  </div>
                  {ZONE_GROUPS.map((group) => (
                    <div key={group} className="brush-palette-group">
                      <span className="brush-palette-title">{group}</span>
                      <div className="brush-group">
                        {Object.entries(ZONE_META).filter(([, meta]) => meta.group === group).map(([type, meta]) => (
                          <button
                            key={type}
                            className={brush === type ? 'is-active' : ''}
                            aria-pressed={brush === type}
                            onClick={() => setBrush(type)}
                          >
                            <span className={`brush-swatch legend-zone-${type}`} aria-hidden="true" /> {meta.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
                <div className="grid-size-group">
                  <label>Columnas
                    <input type="number" min="4" max="60" value={gridCols} onChange={(e) => setGridCols(Number(e.target.value) || 1)} />
                  </label>
                  <label>Filas
                    <input type="number" min="4" max="60" value={gridRows} onChange={(e) => setGridRows(Number(e.target.value) || 1)} />
                  </label>
                </div>
              </div>

              {brush === 'spot' && (
                <div className="editor-toolbar-row">
                  <label className="assign-label">
                    Plaza a ubicar:
                    <select value={manualSpotId} onChange={(e) => setManualSpotId(e.target.value)}>
                      <option value="">
                        {unassignedSpotIds[0] ? `(siguiente) ${unassignedSpotIds[0]}` : '— todas ubicadas —'}
                      </option>
                      {unassignedSpotIds.length > 0 && (
                        <optgroup label="Sin ubicar">
                          {unassignedSpotIds.map((id) => <option key={id} value={id}>{id}</option>)}
                        </optgroup>
                      )}
                      {spotIds.some((id) => mapLayout[id]) && (
                        <optgroup label="Ya ubicadas (mover o cambiar tamaño)">
                          {spotIds.filter((id) => mapLayout[id]).map((id) => {
                            const rect = spotRect(mapLayout[id])
                            return <option key={id} value={id}>{id} · {rect.w}×{rect.h}</option>
                          })}
                        </optgroup>
                      )}
                    </select>
                  </label>
                  <div className="spot-size-picker" role="group" aria-label="Tamaño de la plaza en casillas">
                    <span className="assign-label">Tamaño:</span>
                    {SPOT_SIZES.map((size) => {
                      const active = spotSize.w === size.w && spotSize.h === size.h
                      return (
                        <button
                          key={`${size.w}x${size.h}`}
                          type="button"
                          className={active ? 'is-active' : ''}
                          aria-pressed={active}
                          title={`${size.w} columna${size.w > 1 ? 's' : ''} × ${size.h} fila${size.h > 1 ? 's' : ''}`}
                          onClick={() => setSpotSize(size)}
                        >
                          <span className="spot-size-icon" style={{ '--w': size.w, '--h': size.h }} aria-hidden="true" />
                          {size.w}×{size.h}
                        </button>
                      )
                    })}
                  </div>
                  <span className="assign-hint">
                    {unassignedSpotIds.length} plaza{unassignedSpotIds.length === 1 ? '' : 's'} de la cámara sin ubicar ·
                    haz clic en la casilla superior izquierda donde irá la plaza
                  </span>
                </div>
              )}

              <div className="editor-toolbar-row">
                <span className="brush-hint">
                  Mantén apretado y arrastra para pintar varias celdas (también con el dedo). Las celdas
                  vecinas del mismo tipo forman un solo bloque: dos filas de calle son una calle ancha con
                  una línea central, y varios edificios contiguos, un solo edificio. Las plazas solo se
                  ubican sobre "Área de estacionamiento".
                </span>
              </div>

              <div className="editor-toolbar-row">
                <button className="save-btn" onClick={handleSaveLayout}>💾 Guardar mapa</button>
                <button className="reset-btn" onClick={handleResetLayout}>Reiniciar mapa</button>
                {layoutStatusMsg && <span className="layout-status-msg">{layoutStatusMsg}</span>}
              </div>
            </div>
          )}

          <div className="map-layout">
            <div className="map-canvas-column">
            {/* Mientras llega el plano guardado no se dibuja nada provisorio: antes aparecía el
                dibujo de respaldo antiguo con las plazas en posiciones automáticas. */}
            {planSource === 'loading' && !editMode ? (
              <div className="floor-empty" role="status">Cargando plano de distribución...</div>
            ) : spotIds.length === 0 && !editMode ? (
              <div className="floor-empty">Esperando transmisión de la cámara de seguridad...</div>
            ) : !hasZones && !editMode ? (
              <div className="floor-empty">
                Este estacionamiento aún no tiene un plano dibujado
                {isAdmin ? ' · usa ✎ Editar mapa para dibujarlo.' : '. Revisa la lista de plazas a la derecha.'}
              </div>
            ) : (
              // El editor trabaja sin cámara (vista plana fija): pintar celdas girando el plano sería impreciso.
              <PlanViewport mode={planView} enabled={hasZones && !editMode}>
              <div
                className={`minimap-container ${editMode ? 'is-editing' : ''} ${hasZones || editMode ? 'has-plan' : ''}`}
                style={hasZones || editMode ? { '--plan-ratio': `${gridCols} / ${gridRows}` } : undefined}
              >
              {/* Sin plano dibujado, el editor parte de una grilla en blanco (sin diseño por defecto). */}
              {hasZones && renderZonesLayer()}

              {!editMode && unplacedOnPlan.length > 0 && (
                <div className="plan-unplaced-note">
                  {unplacedOnPlan.length} plaza{unplacedOnPlan.length === 1 ? '' : 's'} sin ubicar en el plano
                  {isAdmin ? ' · usa ✎ Editar mapa para ubicarlas' : ''}
                </div>
              )}

              {/* Al editar se ve el plano real (texturas y autos) con la grilla transparente encima,
                  así es fácil reconocer el lugar. */}
              {editMode && (
                <div
                  className={`editor-grid-layer brush-${brush}`}
                  onPointerDown={handleGridPointerDown}
                  onPointerMove={handleGridPointerMove}
                  onPointerLeave={() => setHoverCell(null)}
                >
                  {renderEditorGrid()}
                </div>
              )}
              {(
                <>
                  {spotIds.map((id, index) => {
                    const spot = parkingSpots[id]
                    const meta = getMeta(spot.status)
                    const layout = getLayoutFor(id, index, spotIds.length)
                    const isFilteredOut = !filteredSpotIds.includes(id)
                    const cell = layout.r !== undefined ? sceneInfo[cellKey(layout.r, layout.c)] : null

                    // Con un plano dibujado, las plazas sin celda asignada no se superponen
                    // en posiciones automáticas: siguen visibles en la lista lateral.
                    if ((hasZones || editMode) && !cell?.stall) return null

                    if (cell?.stall) {
                      // Plaza dibujada sobre sus casillas: el auto entra de frente desde la calle.
                      const rect = spotRect(layout)
                      const facing = spotFacing(rect, cell.facing)
                      const nose = OPPOSITE[facing]
                      return (
                        <button
                          key={id}
                          className={`stall-spot opens-${facing} ${rect.w * rect.h > 1 ? 'is-large' : ''} ${spot.accessible ? 'is-accessible' : ''} ${selectedSpotId === id ? 'is-active' : ''} ${isFilteredOut ? 'is-filtered-out' : ''} status-${spot.status}`}
                          style={{
                            left: `${(rect.c / gridCols) * 100}%`,
                            top: `${(rect.r / gridRows) * 100}%`,
                            width: `${(rect.w / gridCols) * 100}%`,
                            height: `${(rect.h / gridRows) * 100}%`,
                            '--spot-color': meta.color,
                            '--spot-soft': meta.soft,
                          }}
                          title={`${id} · ${meta.label}${spot.accessible ? ' · Plaza para personas con discapacidad' : ''}`}
                          tabIndex={editMode ? -1 : undefined}
                          onClick={() => handleSelectSpot(id)}
                        >
                          {spot.accessible && <AccessibleIcon className="stall-isa" />}
                          {spot.status === 'free' && !spot.accessible && (
                            <span className="stall-number">{id.replace('spot_', '')}</span>
                          )}
                          {planView === '3d' && !editMode
                            ? <Car3D rotation={NOSE_ROTATION[nose]} shape={rect.w === rect.h ? 'square' : 'fit'} />
                            : <CarTopView rotation={NOSE_ROTATION[nose]} shape={rect.w === rect.h ? 'square' : 'fit'} />}
                          <span className="stall-id">{id.replace('spot_', '')}</span>
                        </button>
                      )
                    }

                    return (
                      <button
                        key={id}
                        className={`minimap-spot ${selectedSpotId === id ? 'is-active' : ''} ${isFilteredOut ? 'is-filtered-out' : ''} status-${spot.status}`}
                        style={{
                          left: `${layout.x}%`,
                          top: `${layout.y}%`,
                          transform: `translate(-50%, -50%) rotate(${layout.rotate}deg)`,
                          '--spot-color': meta.color,
                          '--spot-soft': meta.soft,
                        }}
                        onClick={() => handleSelectSpot(id)}
                      >
                        <span className="map-id">{id.replace('spot_', '')}</span>
                        <div className="car-indicator" />
                      </button>
                    )
                  })}
                </>
              )}
              </div>
              </PlanViewport>
            )}

            {selectedSpot && !editMode && (
              <div className="spot-detail">
              <div className="spot-detail-icon" style={{ color: getMeta(selectedSpot.status).color, background: getMeta(selectedSpot.status).soft }}>P</div>
              <div className="spot-detail-body">
                <h4>Plaza seleccionada: {selectedSpotId}</h4>
                <span className="badge" style={{ color: getMeta(selectedSpot.status).color, background: getMeta(selectedSpot.status).soft }}>
                  {getMeta(selectedSpot.status).label}
                </span>
                {selectedSpot.accessible && (
                  <span className="badge badge-accessible">
                    <AccessibleIcon className="badge-isa" /> Reservada para personas con discapacidad
                  </span>
                )}
                <p>Métrica de confiabilidad: {(selectedSpot.confidence * 100).toFixed(1)}%</p>
              </div>
              <button className="spot-detail-close" onClick={() => setSelectedSpotId(null)}>✕</button>
              </div>
            )}
            </div>

            <aside className="map-status-panel">
              <div className="map-status-head">
                <div>
                  <span className="section-kicker">Monitoreo</span>
                  <h4>Estado de plazas</h4>
                </div>
                <span className="map-count">{spotIds.length}</span>
              </div>
              <div className="map-status-summary">
                <div><strong className="free-text">{camerasState[mapCameraId]?.free_spots ?? 0}</strong><span>Libres</span></div>
                <div><strong className="occupied-text">{camerasState[mapCameraId]?.occupied_spots ?? 0}</strong><span>Ocupadas</span></div>
                <div><strong>{camerasState[mapCameraId]?.total_spots ?? 0}</strong><span>Total</span></div>
              </div>
              {(camerasState[mapCameraId]?.accessible_spots ?? 0) > 0 && (
                <p className="accessible-summary">
                  <AccessibleIcon className="accessible-summary-icon" />
                  <span>
                    <strong>{camerasState[mapCameraId].accessible_free_spots}</strong> de{' '}
                    {camerasState[mapCameraId].accessible_spots} plazas para personas con discapacidad libres
                  </span>
                </p>
              )}
              <div className="map-list-tools">
                <input type="text" placeholder="Buscar plaza..." value={searchTerm} onChange={(e) => setSearchTerm(e.target.value)} />
                <div className="filter-row">
                  {FILTERS.map((filter) => (
                    <button key={filter.key} className={activeFilter === filter.key ? 'is-active' : ''} onClick={() => setActiveFilter(filter.key)}>
                      {filter.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="spot-list map-spot-list">
                {filteredSpotIds.length === 0 ? (
                  <div className="empty-list">{spotIds.length === 0 ? 'Esperando datos del detector...' : 'Sin coincidencias.'}</div>
                ) : filteredSpotIds.map((id) => {
                  const spot = parkingSpots[id]
                  const meta = getMeta(spot.status)
                  return (
                    <button key={id} className={`spot-list-item ${selectedSpotId === id ? 'is-selected' : ''}`} onClick={() => handleSelectSpot(id)}>
                      <span className="dot" style={{ background: meta.color }} />
                      <span className="spot-list-name">
                        {id}
                        {spot.accessible && <AccessibleIcon className="list-isa" title="Plaza para personas con discapacidad" />}
                      </span>
                      <span className="badge" style={{ color: meta.color, background: meta.soft }}>{meta.label}</span>
                    </button>
                  )
                })}
              </div>
            </aside>
          </div>
        </section>}

        {activeView === 'map' && selectedArea?.cameraId && <section className="legend-panel">
          <h4>Leyenda</h4>
          <div className="legend-items">
            <div className="legend-item"><span className="legend-swatch" style={{ background: 'var(--free)' }} /><span>Libre</span></div>
            <div className="legend-item"><span className="legend-swatch" style={{ background: 'var(--occupied)' }} /><span>Ocupado</span></div>
            <div className="legend-item">
              <span className="legend-swatch legend-accessible"><AccessibleIcon /></span>
              <span>Plaza para personas con discapacidad</span>
            </div>
            {hasZones && (
              <>
                {/* Solo los tipos de suelo que este plano usa. */}
                {Object.entries(ZONE_META)
                  .filter(([type]) => Object.values(cellTypes).includes(type))
                  .map(([type, meta]) => (
                    <div key={type} className="legend-item">
                      <span className={`legend-swatch legend-zone-${type}`} /><span>{meta.label}</span>
                    </div>
                  ))}
              </>
            )}
          </div>
        </section>}
      </main>

      {loginOpen && (
        <LoginModal apiUrl={API_URL} onSuccess={handleLoginSuccess} onClose={() => setLoginOpen(false)} />
      )}
    </div>
  )
}

export default App
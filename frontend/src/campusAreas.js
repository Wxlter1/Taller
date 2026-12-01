// Configuración del plano general del campus.
//
// Cada área es un punto interactivo sobre la imagen del plano. Las coordenadas
// van en PORCENTAJE respecto de la imagen (0–100), así se mantienen alineadas
// aunque la imagen cambie de tamaño o se reemplace por una de mayor resolución
// (siempre que conserve el mismo encuadre).
//
//   x, y  → centro del área
//   w, h  → ancho y alto del contorno (elipse)
//   cameraId → id de la cámara (en cameras.json) que vigila este estacionamiento.
//              Si se deja en null, el área se muestra pero indica que aún no
//              tiene cámara asociada.
//   type  → 'parking' por ahora; queda preparado para otros tipos en el futuro
//           (por ejemplo 'bicicletero', 'acceso', 'edificio').

// Imagen de 1200 × 896 px: un punto (px, py) de la imagen está en
// x = px / 12, y = py / 8.96 (en %).
export const CAMPUS_MAP = {
  src: '/assets/plano-campus.png',
  width: 1200,
  height: 896,
  alt: 'Plano del Campus Concepción de la Universidad del Bío-Bío',
}

export const AREA_TYPES = {
  parking: { label: 'Estacionamiento', icon: 'P' },
}

export const CAMPUS_AREAS = [
  {
    id: 'estacionamiento-1',
    name: 'Estacionamiento FACE',
    shortName: 'FACE',
    sector: 'Campus Concepción',
    description: 'Disponibilidad de plazas actualizada en tiempo real.',
    type: 'parking',
    cameraId: 'face',
    x: 65.7, // estacionamiento norte junto a la calle oriente (788, 315 px)
    y: 35.2,
    w: 3,
    h: 4,
  },
  {
    id: 'estacionamiento-2',
    name: 'Estacionamiento AC',
    shortName: 'AC',
    sector: 'Campus Concepción',
    description: 'Disponibilidad de plazas actualizada en tiempo real.',
    type: 'parking',
    cameraId: 'ac',
    x: 65.4, // estacionamiento sur junto a la calle oriente (785, 392 px)
    y: 43.8,
    w: 3,
    h: 4,
  },
]

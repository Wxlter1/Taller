import asyncio
import json
import os
import time
import base64
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import urlparse
from fastapi import Depends, FastAPI, HTTPException, Request, UploadFile, File
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import BaseModel, Field
from typing import Dict, List, Literal, Optional
from .auth import (
    authenticate,
    create_token,
    get_detector_key,
    require_admin,
    require_admin_or_detector,
    require_admin_query,
    require_detector,
)
from . import db
from .cameras import load_cameras
from .yolo_service import YOLOService

# ---------- Configuración ----------

CAMERAS = load_cameras()
CAMERAS_BY_ID = {camera["id"]: camera for camera in CAMERAS}
# Los endpoints antiguos (/api/parking/update, /actualizar_estado) escriben en la primera cámara.
DEFAULT_CAMERA_ID = CAMERAS[0]["id"]

DETECTOR_TIMEOUT = 15.0
MAX_FRAME_BYTES = 5 * 1024 * 1024

# Orígenes autorizados a llamar a la API desde el navegador (separados por coma).
# En producción, detrás de Caddy, frontend y API comparten dominio y CORS no interviene.
ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.getenv("ALLOWED_ORIGINS", "http://localhost:5173,http://127.0.0.1:5173").split(",")
    if origin.strip()
]


@asynccontextmanager
async def lifespan(app: FastAPI):
    # Genera la clave del detector al arrancar, para que exista antes de que el detector la lea.
    get_detector_key()
    db.check_connection()
    db.migrate_json_to_mongo(DEFAULT_CAMERA_ID)
    watchdog_task = asyncio.create_task(detector_watchdog())
    yield
    watchdog_task.cancel()

app = FastAPI(title="SmartParking API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
)

model = YOLOService("models/best.pt")


# ---------- Estado en memoria, por cámara ----------

class CameraState:
    def __init__(self):
        self.spots: Dict[str, dict] = {}
        self.last_update: float = 0.0
        self.source: Optional[str] = None       # "stream" | "video" | "camera"
        self.frame: Optional[bytes] = None
        self.frame_id: int = 0

    def is_online(self) -> bool:
        return bool(self.last_update) and (time.time() - self.last_update) <= DETECTOR_TIMEOUT

    def reset(self) -> None:
        self.spots.clear()
        self.last_update = 0.0
        self.source = None


camera_states: Dict[str, CameraState] = {camera["id"]: CameraState() for camera in CAMERAS}


def get_camera_state(camera_id: str) -> CameraState:
    state = camera_states.get(camera_id)
    if state is None:
        raise HTTPException(status_code=404, detail=f"No existe la cámara '{camera_id}'.")
    return state


# ---------- Persistencia (zonas y mapas, por cámara): ver backend/db.py ----------

EMPTY_LAYOUT = {"layout": {}, "cells": {}, "grid": {"cols": 24, "rows": 14}}


# ---------- Modelos ----------

class ParkingSpot(BaseModel):
    spot_id: str
    status: str
    confidence: float = 0.0
    timestamp: float = 0.0

class ParkingUpdate(BaseModel):
    spots: List[ParkingSpot]
    source: Optional[Literal["stream", "video", "camera"]] = None

class GridSize(BaseModel):
    cols: int
    rows: int

class LayoutPayload(BaseModel):
    layout: Dict[str, dict] = {}
    cells: Dict[str, str] = {}
    grid: GridSize = GridSize(cols=24, rows=14)

class CameraPoint(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)

class CameraZone(BaseModel):
    id: str
    points: List[CameraPoint] = Field(min_length=3)

class CameraZonesPayload(BaseModel):
    zones: List[CameraZone]

class LoginPayload(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    password: str = Field(min_length=1, max_length=200)

class CameraSourcePayload(BaseModel):
    # URL vacía = sin retransmisión (solo video de respaldo).
    stream_url: str = Field(default="", max_length=2048)
    # auto: retransmisión y, si falla, video · stream: solo retransmisión · video: solo video.
    mode: Literal["auto", "stream", "video"] = "auto"

class StreamTestPayload(BaseModel):
    stream_url: str = Field(min_length=1, max_length=2048)


# ---------- SSE ----------

class SSEConnectionManager:
    def __init__(self):
        self.active_connections: List[asyncio.Queue] = []

    async def connect(self, queue: asyncio.Queue):
        self.active_connections.append(queue)

    def disconnect(self, queue: asyncio.Queue):
        if queue in self.active_connections:
            self.active_connections.remove(queue)

    async def broadcast(self, data: dict):
        """Envía el nuevo estado a todos los clientes. Si un cliente va atrasado,
        se descarta su mensaje más viejo (solo importa el estado más reciente)."""
        for queue in self.active_connections:
            if queue.full():
                try:
                    queue.get_nowait()
                except asyncio.QueueEmpty:
                    pass
            queue.put_nowait(data)

manager = SSEConnectionManager()


def _summarize(spots: Dict[str, dict]) -> dict:
    return {
        "total_spots": len(spots),
        "free_spots": sum(1 for s in spots.values() if s["status"] == "free"),
        "occupied_spots": sum(1 for s in spots.values() if s["status"] == "occupied"),
        "leaving_spots": sum(1 for s in spots.values() if s["status"] == "leaving"),
    }


def build_parking_payload() -> dict:
    """Estado público: plazas de cada cámara + totales globales (no incluye fuentes ni URLs)."""
    cameras = {}
    all_spots: Dict[str, dict] = {}
    for camera in CAMERAS:
        state = camera_states[camera["id"]]
        cameras[camera["id"]] = {
            "name": camera["name"],
            "online": state.is_online(),
            "spots": state.spots,
            **_summarize(state.spots),
        }
        all_spots.update({f"{camera['id']}:{spot_id}": info for spot_id, info in state.spots.items()})
    return {"cameras": cameras, **_summarize(all_spots)}


async def broadcast_state() -> None:
    await manager.broadcast(build_parking_payload())


async def detector_watchdog():
    """Limpia el estado de una cámara si su detector deja de enviar datos."""
    while True:
        await asyncio.sleep(5)
        changed = False
        for camera_id, state in camera_states.items():
            if state.last_update and not state.is_online():
                print(f"Watchdog: cámara '{camera_id}' sin señal, reiniciando su estado.")
                state.reset()
                changed = True
        if changed:
            await broadcast_state()


def normalize_status(status: str) -> str:
    if status is None:
        return "free"
    normalized = str(status).strip().lower()
    if normalized in {"disponible", "free", "libre"}:
        return "free"
    if normalized in {"ocupado", "occupied", "busy"}:
        return "occupied"
    if normalized in {"leaving", "salida", "departing"}:
        return "leaving"
    return normalized


# ---------- Fuente de video de cada cámara ----------

STREAM_SCHEMES = {"rtsp", "rtsps", "rtmp", "rtmps", "http", "https", "srt", "udp"}
STREAM_TEST_TIMEOUT_MS = 8000


def validate_stream_url(url: str) -> str:
    """Acepta solo retransmisiones de red: evita que se lean archivos locales del servidor."""
    url = url.strip()
    if not url:
        return ""
    if any(ch.isspace() for ch in url):
        raise HTTPException(status_code=422, detail="La URL no puede contener espacios.")
    parsed = urlparse(url)
    if parsed.scheme.lower() not in STREAM_SCHEMES or not parsed.netloc:
        raise HTTPException(
            status_code=422,
            detail="URL no válida. Usa una retransmisión de red, por ejemplo rtsp://usuario:clave@IP:554/stream "
                   f"(protocolos admitidos: {', '.join(sorted(STREAM_SCHEMES))}).",
        )
    return url


def camera_source(camera: dict) -> dict:
    """Fuente efectiva de una cámara: la elegida en el panel o, si no hay, la de cameras.json/.env."""
    saved = db.get_camera_source(camera["id"])
    if saved:
        return {
            "stream_url": saved.get("stream_url", ""),
            "mode": saved.get("mode", "auto"),
            "origin": "admin",
            "updated_at": saved.get("updated_at"),
            "updated_by": saved.get("updated_by"),
        }
    # mode None: el detector usa su variable DETECTOR_SOURCE (por defecto "auto").
    return {"stream_url": camera["stream_url"], "mode": None, "origin": "config",
            "updated_at": None, "updated_by": None}


def get_camera_config(camera_id: str) -> dict:
    camera = CAMERAS_BY_ID.get(camera_id)
    if camera is None:
        raise HTTPException(status_code=404, detail=f"No existe la cámara '{camera_id}'.")
    return camera


# ---------- General ----------

@app.get("/")
def read_root():
    return {"message": "SmartParking backend está en línea con soporte SSE."}


# ---------- Autenticación del administrador ----------

@app.post("/api/auth/login")
def login(payload: LoginPayload, request: Request):
    """Valida usuario y contraseña del administrador y entrega un token de sesión."""
    client_ip = request.client.host if request.client else "desconocido"
    username = authenticate(payload.username, payload.password, client_ip)
    token, expires_at = create_token(username)
    return {"token": token, "username": username, "expires_at": expires_at}

@app.get("/api/auth/me")
def current_admin(user: str = Depends(require_admin)):
    """Permite al frontend comprobar si su token sigue siendo válido."""
    return {"username": user}


# ---------- Estado público ----------

@app.get("/api/parking/stream")
async def parking_stream():
    """Server-Sent Events: transmite el estado de todas las cámaras en tiempo real."""
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    await manager.connect(queue)

    async def event_generator():
        try:
            yield f"data: {json.dumps(build_parking_payload())}\n\n"
            while True:
                data = await queue.get()
                yield f"data: {json.dumps(data)}\n\n"
        except asyncio.CancelledError:
            pass
        finally:
            manager.disconnect(queue)

    return StreamingResponse(event_generator(), media_type="text/event-stream")

@app.get("/api/parking/status")
def get_parking_status():
    """Consulta síncrona del estado de todas las cámaras."""
    return {"success": True, **build_parking_payload()}

@app.get("/api/cameras/{camera_id}/layout")
def get_layout(camera_id: str):
    """Mapa de distribución de un estacionamiento (celdas y ubicación de cada plaza)."""
    get_camera_state(camera_id)
    return db.get_layout(camera_id, DEFAULT_CAMERA_ID) or EMPTY_LAYOUT


# ---------- Administrador ----------

@app.get("/api/cameras")
def list_cameras(_admin: str = Depends(require_admin)):
    """Lista de cámaras con su fuente activa (retransmisión o video de respaldo)."""
    result = []
    for camera in CAMERAS:
        state = camera_states[camera["id"]]
        source = camera_source(camera)
        result.append({
            "id": camera["id"],
            "name": camera["name"],
            "online": state.is_online(),
            "source": state.source if state.is_online() else None,
            "has_stream": bool(source["stream_url"]),
            "stream_origin": source["origin"],
            "source_mode": source["mode"],
            "has_fallback_video": bool(camera["fallback_video"]),
            "watch_url": camera["watch_url"],
            **_summarize(state.spots),
        })
    return {"cameras": result}

@app.get("/api/cameras/{camera_id}/source", dependencies=[Depends(require_admin_or_detector)])
def get_camera_source(camera_id: str):
    """Retransmisión y modo de fuente vigentes (el detector lo consulta para cambiar en caliente)."""
    return camera_source(get_camera_config(camera_id))

@app.put("/api/cameras/{camera_id}/source")
def save_camera_source(camera_id: str, payload: CameraSourcePayload, admin: str = Depends(require_admin)):
    """Guarda la retransmisión externa de una cámara. El detector la aplica en unos segundos."""
    camera = get_camera_config(camera_id)
    stream_url = validate_stream_url(payload.stream_url)
    if payload.mode == "stream" and not stream_url:
        raise HTTPException(status_code=422, detail="El modo 'solo retransmisión' necesita una URL.")
    if payload.mode == "video" and not camera["fallback_video"]:
        raise HTTPException(status_code=422, detail="Esta cámara no tiene video de respaldo configurado.")
    db.save_camera_source(camera_id, {
        "stream_url": stream_url,
        "mode": payload.mode,
        "updated_at": time.time(),
        "updated_by": admin,
    })
    return {"success": True, **camera_source(camera)}

@app.delete("/api/cameras/{camera_id}/source")
def reset_camera_source(camera_id: str, _admin: str = Depends(require_admin)):
    """Descarta lo configurado en el panel y vuelve a la retransmisión de cameras.json/.env."""
    camera = get_camera_config(camera_id)
    db.clear_camera_source(camera_id)
    return {"success": True, **camera_source(camera)}

@app.post("/api/cameras/source/test")
def test_stream(payload: StreamTestPayload, _admin: str = Depends(require_admin)):
    """Intenta abrir una retransmisión y devuelve una imagen de muestra (sin guardar nada)."""
    import cv2

    url = validate_stream_url(payload.stream_url)
    started = time.monotonic()
    capture = cv2.VideoCapture(
        url, cv2.CAP_FFMPEG,
        [cv2.CAP_PROP_OPEN_TIMEOUT_MSEC, STREAM_TEST_TIMEOUT_MS, cv2.CAP_PROP_READ_TIMEOUT_MSEC, STREAM_TEST_TIMEOUT_MS],
    )
    try:
        if not capture.isOpened():
            return {"ok": False, "message": "No se pudo abrir la retransmisión. Revisa la URL, el usuario/clave "
                                            "y que el servidor tenga acceso de red a la cámara."}
        ok, frame = capture.read()
        if not ok or frame is None:
            return {"ok": False, "message": "La conexión se abrió, pero no llegó ninguna imagen."}
        height, width = frame.shape[:2]
        preview_width = min(480, width)
        preview = cv2.resize(frame, (preview_width, round(preview_width * height / width)))
        encoded, buffer = cv2.imencode(".jpg", preview, [cv2.IMWRITE_JPEG_QUALITY, 70])
        return {
            "ok": True,
            "message": f"Conexión correcta: {width}×{height}.",
            "width": width,
            "height": height,
            "elapsed_ms": round((time.monotonic() - started) * 1000),
            "preview": f"data:image/jpeg;base64,{base64.b64encode(buffer.tobytes()).decode('ascii')}" if encoded else None,
        }
    finally:
        capture.release()

@app.get("/api/cameras/{camera_id}/stream")
async def camera_video_stream(camera_id: str, _admin: str = Depends(require_admin_query)):
    """Video MJPEG con las detecciones de una cámara."""
    state = get_camera_state(camera_id)

    async def frame_generator():
        last_frame_id = 0
        while True:
            if state.frame is not None and state.frame_id != last_frame_id:
                frame = state.frame
                last_frame_id = state.frame_id
                yield (
                    b"--frame\r\n"
                    b"Content-Type: image/jpeg\r\n"
                    + f"Content-Length: {len(frame)}\r\n\r\n".encode("ascii")
                    + frame
                    + b"\r\n"
                )
            await asyncio.sleep(0.04)

    return StreamingResponse(
        frame_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-cache, no-store", "Pragma": "no-cache"},
    )

@app.put("/api/cameras/{camera_id}/zones")
def save_camera_zones(camera_id: str, payload: CameraZonesPayload, _admin: str = Depends(require_admin)):
    """Guarda los polígonos (normalizados 0–1) que definen las plazas de una cámara."""
    get_camera_state(camera_id)
    zones = [
        {"id": zone.id, "points": [point.model_dump() for point in zone.points]}
        for zone in payload.zones
    ]
    db.save_zones(camera_id, zones, DEFAULT_CAMERA_ID)
    return {"success": True, "saved_zones": len(zones)}

@app.post("/api/cameras/{camera_id}/layout")
def save_layout(camera_id: str, payload: LayoutPayload, _admin: str = Depends(require_admin)):
    """Guarda el mapa de distribución de un estacionamiento."""
    get_camera_state(camera_id)
    db.save_layout(camera_id, {
        "layout": payload.layout,
        "cells": payload.cells,
        "grid": {"cols": payload.grid.cols, "rows": payload.grid.rows},
    }, DEFAULT_CAMERA_ID)
    return {"success": True}

@app.post("/detect/")
async def detect(file: UploadFile = File(...), _admin: str = Depends(require_admin)):
    image_bytes = await file.read()
    result = model.predict_image(image_bytes)
    return JSONResponse(content=result)


# ---------- Detector ----------

@app.get("/api/cameras/{camera_id}/zones", dependencies=[Depends(require_admin_or_detector)])
def get_camera_zones(camera_id: str):
    """Plazas dibujadas sobre una cámara (para el administrador y el detector)."""
    get_camera_state(camera_id)
    return {"zones": db.get_zones(camera_id, DEFAULT_CAMERA_ID)}

@app.post("/api/cameras/{camera_id}/update", dependencies=[Depends(require_detector)])
async def update_camera_spots(camera_id: str, update: ParkingUpdate):
    """Recibe el estado COMPLETO de las plazas de una cámara (reemplaza el anterior)."""
    state = get_camera_state(camera_id)
    state.last_update = time.time()
    if update.source:
        state.source = update.source
    state.spots = {
        spot.spot_id: {
            "status": normalize_status(spot.status),
            "confidence": spot.confidence,
            "timestamp": spot.timestamp,
        }
        for spot in update.spots
    }
    await broadcast_state()
    return {"success": True, "updated_spots": len(update.spots)}

@app.post("/api/cameras/{camera_id}/frame", dependencies=[Depends(require_detector)])
async def update_camera_frame(camera_id: str, request: Request):
    """Recibe un frame JPEG anotado por el detector de una cámara."""
    state = get_camera_state(camera_id)
    frame = await request.body()
    if not frame:
        raise HTTPException(status_code=400, detail="El frame está vacío.")
    if len(frame) > MAX_FRAME_BYTES:
        raise HTTPException(status_code=413, detail="El frame supera el límite de 5 MB.")
    if not frame.startswith(b"\xff\xd8") or not frame.endswith(b"\xff\xd9"):
        raise HTTPException(status_code=415, detail="El frame debe estar codificado como JPEG.")
    state.frame = frame
    state.frame_id += 1
    return {"success": True, "frame_id": state.frame_id}

@app.post("/api/cameras/{camera_id}/reset", dependencies=[Depends(require_detector)])
async def reset_camera(camera_id: str):
    """Llamado por el detector al apagarse: limpia el estado de su cámara al instante."""
    get_camera_state(camera_id).reset()
    await broadcast_state()
    return {"success": True}


# ---------- Compatibilidad con detectores anteriores (primera cámara) ----------

@app.post("/api/parking/update", dependencies=[Depends(require_detector)])
async def update_parking_status_legacy(update: ParkingUpdate):
    return await update_camera_spots(DEFAULT_CAMERA_ID, update)

@app.post("/api/parking/reset", dependencies=[Depends(require_detector)])
async def reset_parking_legacy():
    return await reset_camera(DEFAULT_CAMERA_ID)

@app.post("/actualizar_estado", dependencies=[Depends(require_detector)])
async def actualizar_estado_legacy(payload: dict):
    """Detector antiguo que enviaba un diccionario {estado_plazas}."""
    spots = [
        ParkingSpot(spot_id=spot_id, status=normalize_status(status), confidence=1.0, timestamp=time.time())
        for spot_id, status in payload.get("estado_plazas", {}).items()
    ]
    return await update_camera_spots(DEFAULT_CAMERA_ID, ParkingUpdate(spots=spots))

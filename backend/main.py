import asyncio
import base64
import json
import os
import re
import secrets
import time
import unicodedata
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Dict, List, Literal, Optional
from urllib.parse import urlparse, urlunparse

from fastapi import Depends, FastAPI, File, Form, Header, HTTPException, Query, Request, UploadFile
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field, field_validator

from . import db
from .auth import (
    authenticate,
    bearer_token,
    create_stream_ticket,
    create_token,
    get_detector_key,
    new_admin_record,
    require_admin,
    require_admin_or_detector,
    require_detector,
    revoke_token,
    verify_stream_ticket,
    verify_token,
)
from .cameras import ROOT_DIR, load_cameras
from .yolo_service import YOLOService

# ---------- Configuración ----------

# Cámaras fijas (cameras.json) + cámaras agregadas desde el panel (se cargan al arrancar).
STATIC_CAMERAS = load_cameras()
for _camera in STATIC_CAMERAS:
    _camera.update({"origin": "config", "map": None})
CAMERAS_BY_ID: Dict[str, dict] = {camera["id"]: camera for camera in STATIC_CAMERAS}
# Los endpoints antiguos (/api/parking/update, /actualizar_estado) escriben en la primera cámara.
DEFAULT_CAMERA_ID = STATIC_CAMERAS[0]["id"]

DETECTOR_TIMEOUT = 15.0
MAX_FRAME_BYTES = 5 * 1024 * 1024

UPLOAD_DIR = ROOT_DIR / "videos" / "uploads"
VIDEO_EXTENSIONS = {".mp4", ".avi", ".mov", ".mkv", ".webm", ".m4v"}
MAX_VIDEO_BYTES = int(os.getenv("MAX_VIDEO_MB", "1024")) * 1024 * 1024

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
    db.ensure_indexes()
    for camera in db.list_custom_cameras():
        register_camera(camera)
    watchdog_task = asyncio.create_task(detector_watchdog())
    yield
    watchdog_task.cancel()

app = FastAPI(title="SmartParking API", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE"],
    allow_headers=["Authorization", "Content-Type"],
    # Fecha de captura de la vista previa ("hace 8 s" en el mosaico).
    expose_headers=["X-Captured-At"],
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
        self.viewers: int = 0                   # navegadores mirando el video MJPEG ahora
        # Vista previa limpia (sin recuadros) para el mosaico, renovada cada pocos segundos.
        self.preview: Optional[bytes] = None
        self.preview_at: float = 0.0

    def is_online(self) -> bool:
        return bool(self.last_update) and (time.time() - self.last_update) <= DETECTOR_TIMEOUT

    def reset(self) -> None:
        self.spots.clear()
        self.last_update = 0.0
        self.source = None


camera_states: Dict[str, CameraState] = {camera["id"]: CameraState() for camera in STATIC_CAMERAS}


def all_cameras() -> List[dict]:
    return list(CAMERAS_BY_ID.values())


def register_camera(camera: dict) -> None:
    camera = {
        "id": camera["id"],
        "name": camera.get("name") or camera["id"],
        "stream_url": camera.get("stream_url", ""),
        "fallback_video": camera.get("fallback_video", ""),
        "watch_url": camera.get("watch_url", ""),
        "map": camera.get("map"),
        "origin": "admin",
        "created_at": camera.get("created_at"),
        "created_by": camera.get("created_by"),
    }
    CAMERAS_BY_ID[camera["id"]] = camera
    camera_states.setdefault(camera["id"], CameraState())


def get_camera_state(camera_id: str) -> CameraState:
    state = camera_states.get(camera_id)
    if state is None:
        raise HTTPException(status_code=404, detail=f"No existe la cámara '{camera_id}'.")
    return state


def get_camera_config(camera_id: str) -> dict:
    camera = CAMERAS_BY_ID.get(camera_id)
    if camera is None:
        raise HTTPException(status_code=404, detail=f"No existe la cámara '{camera_id}'.")
    return camera


# Plazas reservadas para personas con discapacidad, por cámara (caché de las zonas guardadas).
_accessible_cache: Dict[str, set] = {}


def accessible_spots(camera_id: str) -> set:
    cached = _accessible_cache.get(camera_id)
    if cached is not None:
        return cached
    try:
        zones = db.get_zones(camera_id, DEFAULT_CAMERA_ID)
    except Exception as exc:  # base de datos caída: se reintenta en el próximo envío
        print(f"No se pudieron leer las plazas de '{camera_id}': {exc}", flush=True)
        return set()
    cached = {zone["id"] for zone in zones if zone.get("accessible")}
    _accessible_cache[camera_id] = cached
    return cached


# ---------- Persistencia (zonas y mapas, por cámara): ver backend/db.py ----------

EMPTY_LAYOUT = {"layout": {}, "cells": {}, "grid": {"cols": 24, "rows": 14}}
CELL_TYPES = {
    "parking", "street", "sidewalk", "building", "empty", "spot",
    # Suelos y entorno (para reconocer el lugar en el plano)
    "concrete", "dirt", "gravel", "green", "trees", "water",
}
ID_PATTERN = r"^[A-Za-z0-9_\-]{1,40}$"


# ---------- Auditoría ----------

def client_ip(request: Request) -> str:
    # Detrás de Caddy, uvicorn ya toma la IP real de X-Forwarded-For (proxy local de confianza).
    return request.client.host if request.client else "desconocida"


def audit(request: Request, user: Optional[str], action: str,
          target: Optional[str] = None, detail: Optional[dict] = None) -> None:
    """Registra una acción. Si la base falla, se avisa en consola pero no se corta la acción."""
    entry = {
        "ts": time.time(),
        "user": user,
        "ip": client_ip(request),
        "action": action,
        "target": target,
        "detail": detail or {},
        "user_agent": (request.headers.get("user-agent") or "")[:200],
    }
    try:
        db.add_audit(entry)
    except Exception as exc:
        print(f"Auditoría: no se pudo registrar '{action}': {exc}", flush=True)


def redact_url(url: str) -> str:
    """Quita usuario y contraseña de una URL antes de guardarla en la auditoría."""
    if not url:
        return ""
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if parsed.port:
        host = f"{host}:{parsed.port}"
    return urlunparse(parsed._replace(netloc=host, query="", fragment=""))


# ---------- Modelos ----------

class ParkingSpot(BaseModel):
    spot_id: str = Field(max_length=60)
    status: str = Field(max_length=20)
    confidence: float = 0.0
    timestamp: float = 0.0

class ParkingUpdate(BaseModel):
    spots: List[ParkingSpot] = Field(max_length=1000)
    source: Optional[Literal["stream", "video", "camera"]] = None

class GridSize(BaseModel):
    cols: int = Field(ge=4, le=60)
    rows: int = Field(ge=4, le=60)

class LayoutPayload(BaseModel):
    layout: Dict[str, dict] = Field(default_factory=dict, max_length=1000)
    cells: Dict[str, str] = Field(default_factory=dict, max_length=3600)
    grid: GridSize = GridSize(cols=24, rows=14)

    @field_validator("cells")
    @classmethod
    def check_cells(cls, cells: Dict[str, str]) -> Dict[str, str]:
        for key, value in cells.items():
            if not re.fullmatch(r"\d{1,2}-\d{1,2}", key) or value not in CELL_TYPES:
                raise ValueError(f"Celda inválida: {key}={value}")
        return cells

class CameraPoint(BaseModel):
    x: float = Field(ge=0, le=1)
    y: float = Field(ge=0, le=1)

class CameraZone(BaseModel):
    id: str = Field(pattern=ID_PATTERN)
    points: List[CameraPoint] = Field(min_length=3, max_length=64)
    # Plaza reservada para personas con discapacidad (distintivo en el plano).
    accessible: bool = False

class CameraZonesPayload(BaseModel):
    zones: List[CameraZone] = Field(max_length=500)

class LoginPayload(BaseModel):
    username: str = Field(min_length=1, max_length=100)
    password: str = Field(min_length=1, max_length=200)

class NewAdminPayload(BaseModel):
    username: str = Field(pattern=r"^[A-Za-z0-9_.\-]{3,40}$")
    password: str = Field(min_length=8, max_length=200)

class CameraSourcePayload(BaseModel):
    # URL vacía = sin retransmisión (solo video de respaldo).
    stream_url: str = Field(default="", max_length=2048)
    # auto: retransmisión y, si falla, video · stream: solo retransmisión · video: solo video.
    mode: Literal["auto", "stream", "video"] = "auto"

class StreamTestPayload(BaseModel):
    stream_url: str = Field(min_length=1, max_length=2048)

class MapPosition(BaseModel):
    x: float = Field(ge=0, le=100)
    y: float = Field(ge=0, le=100)

class CameraUpdatePayload(BaseModel):
    name: Optional[str] = Field(default=None, min_length=2, max_length=60)
    map: Optional[MapPosition] = None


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
        "accessible_spots": sum(1 for s in spots.values() if s.get("accessible")),
        "accessible_free_spots": sum(1 for s in spots.values() if s.get("accessible") and s["status"] == "free"),
    }


def _public_spots(camera_id: str, spots: Dict[str, dict]) -> Dict[str, dict]:
    reserved = accessible_spots(camera_id)
    return {
        spot_id: ({**info, "accessible": True} if spot_id in reserved else info)
        for spot_id, info in spots.items()
    }


def build_parking_payload() -> dict:
    """Estado público: plazas de cada cámara + totales globales (no incluye fuentes ni URLs)."""
    cameras = {}
    all_spots: Dict[str, dict] = {}
    for camera in all_cameras():
        state = camera_states[camera["id"]]
        spots = _public_spots(camera["id"], state.spots)
        cameras[camera["id"]] = {
            "name": camera["name"],
            "online": state.is_online(),
            "spots": spots,
            **_summarize(spots),
        }
        all_spots.update({f"{camera['id']}:{spot_id}": info for spot_id, info in spots.items()})
    return {"cameras": cameras, **_summarize(all_spots)}


async def broadcast_state() -> None:
    await manager.broadcast(build_parking_payload())


async def detector_watchdog():
    """Limpia el estado de una cámara si su detector deja de enviar datos."""
    while True:
        await asyncio.sleep(5)
        changed = False
        for camera_id, state in list(camera_states.items()):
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
    # Un auto que va saliendo sigue ocupando la plaza: los detectores antiguos que
    # informaban "leaving" se cuentan como ocupado (ya no existe el estado "liberándose").
    if normalized in {"ocupado", "occupied", "busy", "leaving", "salida", "departing"}:
        return "occupied"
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


# ---------- Cámaras agregadas desde el panel ----------

def slugify_camera_id(name: str) -> str:
    text = unicodedata.normalize("NFKD", name).encode("ascii", "ignore").decode("ascii").lower()
    base = re.sub(r"[^a-z0-9]+", "-", text).strip("-")[:30] or "camara"
    if base in {"source", "stream-ticket"}:
        base = f"cam-{base}"
    candidate, counter = base, 2
    while candidate in CAMERAS_BY_ID:
        candidate = f"{base}-{counter}"
        counter += 1
    return candidate


def probe_video(path: Path) -> Optional[dict]:
    """Comprueba que el archivo subido sea un video legible; devuelve sus datos básicos."""
    import cv2

    capture = cv2.VideoCapture(str(path))
    try:
        if not capture.isOpened():
            return None
        ok, frame = capture.read()
        if not ok or frame is None:
            return None
        height, width = frame.shape[:2]
        fps = capture.get(cv2.CAP_PROP_FPS) or 0
        frames = capture.get(cv2.CAP_PROP_FRAME_COUNT) or 0
        return {"width": width, "height": height, "duration_s": round(frames / fps, 1) if fps else None}
    finally:
        capture.release()


def public_camera(camera: dict) -> dict:
    return {"id": camera["id"], "name": camera["name"], "origin": camera["origin"], "map": camera.get("map")}


# ---------- General ----------

@app.get("/")
def read_root():
    return {"message": "SmartParking backend está en línea con soporte SSE."}


# ---------- Autenticación del administrador ----------

@app.post("/api/auth/login")
def login(payload: LoginPayload, request: Request):
    """Valida usuario y contraseña del administrador y entrega un token de sesión."""
    try:
        username = authenticate(payload.username, payload.password, client_ip(request))
    except HTTPException as exc:
        action = "login_blocked" if exc.status_code == 429 else "login_failed"
        audit(request, payload.username[:100], action)
        raise
    token, expires_at = create_token(username)
    audit(request, username, "login_ok")
    return {"token": token, "username": username, "expires_at": expires_at}

@app.post("/api/auth/logout")
def logout(request: Request, authorization: Optional[str] = Header(default=None)):
    """Invalida el token en el servidor (no basta con borrarlo del navegador)."""
    token = bearer_token(authorization)
    user = verify_token(token)
    if user:
        revoke_token(token)
        audit(request, user, "logout")
    return {"success": True}

@app.get("/api/auth/me")
def current_admin(user: str = Depends(require_admin)):
    """Permite al frontend comprobar si su token sigue siendo válido."""
    return {"username": user}


# ---------- Gestión de administradores ----------

def public_admin(admin: dict) -> dict:
    """Datos de un administrador sin el hash de la contraseña."""
    return {key: admin.get(key) for key in ("username", "created_at", "created_by")}

@app.get("/api/admins")
def list_admins(_admin: str = Depends(require_admin)):
    return {"admins": [public_admin(a) for a in db.list_admins()]}

@app.post("/api/admins", status_code=201)
def create_admin(payload: NewAdminPayload, request: Request, admin: str = Depends(require_admin)):
    """Crea otro administrador. La contraseña se guarda solo como hash scrypt."""
    record = new_admin_record(payload.username, payload.password, admin)
    try:
        db.add_admin(record)
    except db.AdminExistsError:
        raise HTTPException(status_code=409, detail=f"El usuario '{payload.username}' ya existe.") from None
    audit(request, admin, "admin_created", payload.username)
    return {"success": True, "admin": public_admin(record)}

@app.delete("/api/admins/{username}")
def delete_admin(username: str, request: Request, admin: str = Depends(require_admin)):
    """Elimina un administrador. Sus sesiones abiertas dejan de valer al instante."""
    if username == admin:
        raise HTTPException(status_code=422, detail="No puedes eliminar tu propia cuenta.")
    if not db.get_admin(username):
        raise HTTPException(status_code=404, detail=f"No existe el administrador '{username}'.")
    if db.count_admins() <= 1:
        raise HTTPException(status_code=422, detail="Debe quedar al menos un administrador.")
    db.delete_admin(username)
    audit(request, admin, "admin_deleted", username)
    return {"success": True}


# ---------- Estado público ----------

@app.get("/api/parking/stream")
async def parking_stream():
    """Server-Sent Events: transmite el estado de todas las cámaras cuando cambia."""
    queue: asyncio.Queue = asyncio.Queue(maxsize=10)
    await manager.connect(queue)

    async def event_generator():
        try:
            yield f"data: {json.dumps(build_parking_payload())}\n\n"
            while True:
                try:
                    data = await asyncio.wait_for(queue.get(), timeout=25)
                except asyncio.TimeoutError:
                    # Comentario SSE: mantiene viva la conexión sin que la página redibuje nada.
                    yield ": ping\n\n"
                    continue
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

@app.get("/api/parking/areas")
def get_parking_areas():
    """Cámaras agregadas desde el panel, para mostrarlas en el plano del campus."""
    return {"areas": [public_camera(c) for c in all_cameras() if c["origin"] == "admin"]}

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
    for camera in all_cameras():
        state = camera_states[camera["id"]]
        source = camera_source(camera)
        spots = _public_spots(camera["id"], state.spots)
        result.append({
            "id": camera["id"],
            "name": camera["name"],
            "origin": camera["origin"],
            "map": camera.get("map"),
            "online": state.is_online(),
            "source": state.source if state.is_online() else None,
            "has_stream": bool(source["stream_url"]),
            "stream_origin": source["origin"],
            "source_mode": source["mode"],
            "has_fallback_video": bool(camera["fallback_video"]),
            "watch_url": camera["watch_url"],
            **_summarize(spots),
        })
    return {"cameras": result}

@app.post("/api/cameras")
async def create_camera(
    request: Request,
    name: str = Form(min_length=2, max_length=60),
    stream_url: str = Form(default="", max_length=2048),
    map_x: Optional[float] = Form(default=None, ge=0, le=100),
    map_y: Optional[float] = Form(default=None, ge=0, le=100),
    video: Optional[UploadFile] = File(default=None),
    admin: str = Depends(require_admin),
):
    """Agrega una cámara con un enlace de transmisión y/o un video subido.
    Su detector se inicia solo (run_detectors.py revisa la lista cada pocos segundos)."""
    name = name.strip()
    stream_url = validate_stream_url(stream_url)
    has_video = video is not None and bool(video.filename)
    if not stream_url and not has_video:
        raise HTTPException(status_code=422, detail="Indica un enlace de transmisión o sube un video.")

    camera_id = slugify_camera_id(name)
    video_path = ""
    video_info = None
    if has_video:
        extension = Path(video.filename).suffix.lower()
        if extension not in VIDEO_EXTENSIONS:
            raise HTTPException(status_code=422, detail=f"Formato no admitido. Usa: {', '.join(sorted(VIDEO_EXTENSIONS))}.")
        UPLOAD_DIR.mkdir(parents=True, exist_ok=True)
        # Nombre generado por el servidor: nunca se usa el nombre de archivo del usuario como ruta.
        destination = UPLOAD_DIR / f"{camera_id}-{secrets.token_hex(4)}{extension}"
        size = 0
        try:
            with destination.open("wb") as output:
                while chunk := await video.read(1024 * 1024):
                    size += len(chunk)
                    if size > MAX_VIDEO_BYTES:
                        raise HTTPException(status_code=413,
                                            detail=f"El video supera el límite de {MAX_VIDEO_BYTES // (1024 * 1024)} MB.")
                    output.write(chunk)
            video_info = await run_in_threadpool(probe_video, destination)
            if video_info is None:
                raise HTTPException(status_code=422, detail="No se pudo leer el video. Prueba con un archivo MP4 (H.264).")
        except BaseException:
            destination.unlink(missing_ok=True)
            raise
        video_path = destination.relative_to(ROOT_DIR).as_posix()

    camera = {
        "id": camera_id,
        "name": name,
        "stream_url": stream_url,
        "fallback_video": video_path,
        "watch_url": "",
        "map": {"x": map_x, "y": map_y} if map_x is not None and map_y is not None else None,
        "created_at": time.time(),
        "created_by": admin,
    }
    db.save_custom_camera(camera)
    register_camera(camera)
    audit(request, admin, "camera_created", camera_id, {
        "name": name,
        "stream": redact_url(stream_url),
        "video": video_path,
        "video_info": video_info,
    })
    await broadcast_state()
    return {"success": True, "camera": public_camera(CAMERAS_BY_ID[camera_id]), "video": video_info}

@app.patch("/api/cameras/{camera_id}")
async def update_camera(camera_id: str, payload: CameraUpdatePayload, request: Request,
                        admin: str = Depends(require_admin)):
    """Cambia el nombre o la ubicación en el plano del campus de una cámara agregada."""
    camera = get_camera_config(camera_id)
    if camera["origin"] != "admin":
        raise HTTPException(status_code=403, detail="Las cámaras de cameras.json se editan en el servidor.")
    changes = {}
    if payload.name is not None:
        camera["name"] = changes["name"] = payload.name.strip()
    if payload.map is not None:
        camera["map"] = changes["map"] = payload.map.model_dump()
    db.save_custom_camera({k: v for k, v in camera.items() if k != "origin"})
    audit(request, admin, "camera_updated", camera_id, changes)
    await broadcast_state()
    return {"success": True, "camera": public_camera(camera)}

@app.delete("/api/cameras/{camera_id}")
async def delete_camera(camera_id: str, request: Request, admin: str = Depends(require_admin)):
    """Elimina una cámara agregada desde el panel, con sus plazas, plano y video subido."""
    camera = get_camera_config(camera_id)
    if camera["origin"] != "admin":
        raise HTTPException(status_code=403, detail="Las cámaras de cameras.json no se pueden eliminar desde el panel.")
    db.delete_camera_data(camera_id)
    CAMERAS_BY_ID.pop(camera_id, None)
    camera_states.pop(camera_id, None)
    _accessible_cache.pop(camera_id, None)
    if camera["fallback_video"]:
        video = (ROOT_DIR / camera["fallback_video"]).resolve()
        if UPLOAD_DIR.resolve() in video.parents:
            video.unlink(missing_ok=True)
    audit(request, admin, "camera_deleted", camera_id, {"name": camera["name"]})
    await broadcast_state()
    return {"success": True}

@app.get("/api/cameras/{camera_id}/source", dependencies=[Depends(require_admin_or_detector)])
def get_camera_source(camera_id: str):
    """Retransmisión y modo de fuente vigentes (el detector lo consulta para cambiar en caliente)."""
    return camera_source(get_camera_config(camera_id))

@app.put("/api/cameras/{camera_id}/source")
def save_camera_source(camera_id: str, payload: CameraSourcePayload, request: Request,
                       admin: str = Depends(require_admin)):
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
    audit(request, admin, "source_changed", camera_id, {"stream": redact_url(stream_url), "mode": payload.mode})
    return {"success": True, **camera_source(camera)}

@app.delete("/api/cameras/{camera_id}/source")
def reset_camera_source(camera_id: str, request: Request, admin: str = Depends(require_admin)):
    """Descarta lo configurado en el panel y vuelve a la retransmisión de cameras.json/.env."""
    camera = get_camera_config(camera_id)
    db.clear_camera_source(camera_id)
    audit(request, admin, "source_reset", camera_id)
    return {"success": True, **camera_source(camera)}

@app.post("/api/cameras/source/test")
def test_stream(payload: StreamTestPayload, request: Request, admin: str = Depends(require_admin)):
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
            result = {"ok": False, "message": "No se pudo abrir la retransmisión. Revisa la URL, el usuario/clave "
                                              "y que el servidor tenga acceso de red a la cámara."}
        else:
            ok, frame = capture.read()
            if not ok or frame is None:
                result = {"ok": False, "message": "La conexión se abrió, pero no llegó ninguna imagen."}
            else:
                height, width = frame.shape[:2]
                preview_width = min(480, width)
                preview = cv2.resize(frame, (preview_width, round(preview_width * height / width)))
                encoded, buffer = cv2.imencode(".jpg", preview, [cv2.IMWRITE_JPEG_QUALITY, 70])
                result = {
                    "ok": True,
                    "message": f"Conexión correcta: {width}×{height}.",
                    "width": width,
                    "height": height,
                    "elapsed_ms": round((time.monotonic() - started) * 1000),
                    "preview": f"data:image/jpeg;base64,{base64.b64encode(buffer.tobytes()).decode('ascii')}"
                    if encoded else None,
                }
    finally:
        capture.release()
    audit(request, admin, "stream_tested", None, {"stream": redact_url(url), "ok": result["ok"]})
    return result

@app.post("/api/cameras/{camera_id}/stream-ticket")
def stream_ticket(camera_id: str, admin: str = Depends(require_admin)):
    """Pase de 60 s para abrir el video MJPEG. Así el token de sesión nunca va en una URL."""
    get_camera_config(camera_id)
    return {"ticket": create_stream_ticket(admin, camera_id), "expires_in": 60}

@app.get("/api/cameras/{camera_id}/snapshot")
def camera_snapshot(camera_id: str, _admin: str = Depends(require_admin)):
    """Vista previa de la cámara para el mosaico (como la miniatura de una transmisión en
    Discord): una imagen fija y limpia que el detector renueva cada pocos segundos. No abre
    una conexión permanente ni cuenta como "alguien mirando"."""
    state = get_camera_state(camera_id)
    image, captured_at = state.preview, state.preview_at
    if image is None:
        # Detector antiguo que aún no envía vista previa: se usa el último frame del video.
        image, captured_at = state.frame, state.last_update
    if image is None:
        return Response(status_code=204)
    return Response(content=image, media_type="image/jpeg",
                    headers={"Cache-Control": "no-store", "X-Captured-At": f"{captured_at:.0f}"})

@app.post("/api/cameras/{camera_id}/preview", dependencies=[Depends(require_detector)])
async def update_camera_preview(camera_id: str, request: Request):
    """Recibe la vista previa limpia (JPEG pequeño, sin recuadros) de una cámara."""
    state = get_camera_state(camera_id)
    image = await request.body()
    if not image or len(image) > MAX_FRAME_BYTES:
        raise HTTPException(status_code=413, detail="La vista previa está vacía o supera 5 MB.")
    if not image.startswith(b"\xff\xd8") or not image.endswith(b"\xff\xd9"):
        raise HTTPException(status_code=415, detail="La vista previa debe estar codificada como JPEG.")
    state.preview = image
    state.preview_at = time.time()
    return {"success": True}

@app.get("/api/cameras/{camera_id}/stream")
async def camera_video_stream(camera_id: str, ticket: str = Query(default="", max_length=1000)):
    """Video MJPEG con las detecciones de una cámara (requiere un pase de /stream-ticket)."""
    state = get_camera_state(camera_id)
    if not verify_stream_ticket(ticket, camera_id):
        raise HTTPException(status_code=401, detail="Pase de video inválido o vencido.")

    async def frame_generator():
        last_frame_id = 0
        state.viewers += 1
        try:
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
        finally:
            state.viewers = max(0, state.viewers - 1)

    return StreamingResponse(
        frame_generator(),
        media_type="multipart/x-mixed-replace; boundary=frame",
        headers={"Cache-Control": "no-cache, no-store", "Pragma": "no-cache"},
    )

@app.put("/api/cameras/{camera_id}/zones")
async def save_camera_zones(camera_id: str, payload: CameraZonesPayload, request: Request,
                            admin: str = Depends(require_admin)):
    """Guarda los polígonos (normalizados 0–1) que definen las plazas de una cámara."""
    get_camera_state(camera_id)
    ids = [zone.id for zone in payload.zones]
    if len(ids) != len(set(ids)):
        raise HTTPException(status_code=422, detail="Hay plazas con el mismo id.")
    zones = [
        {"id": zone.id, "points": [point.model_dump() for point in zone.points], "accessible": zone.accessible}
        for zone in payload.zones
    ]
    db.save_zones(camera_id, zones, DEFAULT_CAMERA_ID)
    _accessible_cache.pop(camera_id, None)
    accessible = [zone["id"] for zone in zones if zone["accessible"]]
    audit(request, admin, "zones_saved", camera_id, {"zones": len(zones), "accessible": accessible})
    await broadcast_state()  # el distintivo de plazas accesibles cambia en la página al instante
    return {"success": True, "saved_zones": len(zones)}

@app.post("/api/cameras/{camera_id}/layout")
def save_layout(camera_id: str, payload: LayoutPayload, request: Request, admin: str = Depends(require_admin)):
    """Guarda el mapa de distribución de un estacionamiento."""
    get_camera_state(camera_id)
    layout = {}
    for spot_id, position in payload.layout.items():
        if not re.fullmatch(ID_PATTERN, spot_id):
            raise HTTPException(status_code=422, detail=f"Id de plaza inválido: {spot_id!r}")
        # Solo se guardan las coordenadas numéricas conocidas (nada de campos arbitrarios).
        # w/h: casillas que ocupa la plaza (columnas × filas); sin ellos, 1×1.
        layout[spot_id] = {
            key: float(position[key]) if key in {"x", "y", "rotate"} else int(position[key])
            for key in ("x", "y", "rotate", "r", "c", "w", "h")
            if isinstance(position.get(key), (int, float))
        }
        for key in ("w", "h"):
            if key in layout[spot_id] and not 1 <= layout[spot_id][key] <= 6:
                raise HTTPException(status_code=422, detail=f"Tamaño de plaza inválido para {spot_id!r}.")
    db.save_layout(camera_id, {
        "layout": layout,
        "cells": payload.cells,
        "grid": {"cols": payload.grid.cols, "rows": payload.grid.rows},
    }, DEFAULT_CAMERA_ID)
    audit(request, admin, "layout_saved", camera_id, {"cells": len(payload.cells), "spots_placed": len(layout)})
    return {"success": True}

@app.get("/api/audit")
def list_audit(
    limit: int = Query(default=100, ge=1, le=500),
    before: Optional[float] = Query(default=None),
    action: Optional[str] = Query(default=None, max_length=40),
    _admin: str = Depends(require_admin),
):
    """Registro de auditoría, más reciente primero (paginado con ?before=<ts>)."""
    return {"entries": db.list_audit(limit=limit, before=before, action=action)}

@app.post("/detect/")
async def detect(file: UploadFile = File(...), _admin: str = Depends(require_admin)):
    image_bytes = await file.read(MAX_FRAME_BYTES + 1)
    if len(image_bytes) > MAX_FRAME_BYTES:
        raise HTTPException(status_code=413, detail="La imagen supera el límite de 5 MB.")
    result = model.predict_image(image_bytes)
    return JSONResponse(content=result)


# ---------- Detector ----------

@app.get("/api/detector/cameras", dependencies=[Depends(require_detector)])
def detector_cameras():
    """Cámaras que deben tener un detector corriendo (las fijas y las agregadas en el panel)."""
    return {"cameras": [
        {key: camera[key] for key in ("id", "name", "stream_url", "fallback_video", "watch_url")}
        for camera in all_cameras()
    ]}

@app.get("/api/cameras/{camera_id}/zones", dependencies=[Depends(require_admin_or_detector)])
def get_camera_zones(camera_id: str):
    """Plazas dibujadas sobre una cámara (para el administrador y el detector)."""
    get_camera_state(camera_id)
    return {"zones": db.get_zones(camera_id, DEFAULT_CAMERA_ID)}

def _statuses(spots: Dict[str, dict]) -> Dict[str, str]:
    return {spot_id: info["status"] for spot_id, info in spots.items()}

@app.post("/api/cameras/{camera_id}/update", dependencies=[Depends(require_detector)])
async def update_camera_spots(camera_id: str, update: ParkingUpdate):
    """Recibe el estado COMPLETO de las plazas de una cámara (reemplaza el anterior).

    Solo se avisa a las páginas abiertas si algo cambió (una plaza cambió de estado, o
    la cámara volvió a estar en línea). Los envíos repetidos del detector sirven de
    latido para saber que sigue vivo, pero no hacen que las páginas se redibujen."""
    state = get_camera_state(camera_id)
    was_online = state.is_online()
    new_spots = {
        spot.spot_id: {
            "status": normalize_status(spot.status),
            "confidence": spot.confidence,
            "timestamp": spot.timestamp,
        }
        for spot in update.spots
    }
    changed = not was_online or _statuses(new_spots) != _statuses(state.spots)
    state.last_update = time.time()
    if update.source:
        state.source = update.source
    state.spots = new_spots
    if changed:
        await broadcast_state()
    return {"success": True, "updated_spots": len(update.spots), "broadcast": changed}

@app.post("/api/cameras/{camera_id}/frame", dependencies=[Depends(require_detector)])
async def update_camera_frame(camera_id: str, request: Request):
    """Recibe un frame JPEG anotado por el detector de una cámara.
    Responde cuántas personas están mirando el video, para que el detector no envíe
    imágenes a ritmo completo cuando nadie las ve."""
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
    return {"success": True, "frame_id": state.frame_id, "viewers": state.viewers}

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

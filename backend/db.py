"""Persistencia de SmartParking en MongoDB, con respaldo en archivos JSON.

Si ``MONGO_URI`` está definida (en .env), los datos se guardan en MongoDB:
  - admins        -> cuentas de administrador        {username (único), password, created_at, created_by}
  - camera_zones  -> plazas dibujadas por cámara     {_id: <camera_id>, zones: [...]}
  - layouts       -> mapa de distribución por cámara {_id: <camera_id>, layout, cells, grid}
  - camera_sources -> fuente de video elegida por el administrador
                     {_id: <camera_id>, stream_url, mode, updated_at, updated_by}
  - cameras       -> cámaras agregadas desde el panel {_id: <camera_id>, name, stream_url, fallback_video, map, ...}
  - audit_log     -> registro de auditoría {ts, user, ip, action, target, detail, user_agent}

Si no está definida, se usan los archivos JSON de ``DATA_DIR`` como antes
(útil para desarrollo sin VPN). La primera vez que se conecta a una base vacía,
se copian a MongoDB los datos que ya existan en los archivos JSON.
"""

import json
import os
from pathlib import Path

from dotenv import load_dotenv

ROOT_DIR = Path(__file__).resolve().parents[1]
load_dotenv(ROOT_DIR / ".env", override=False)

DATA_DIR = Path(os.getenv("DATA_DIR", str(Path(__file__).resolve().parent)))
ADMIN_FILE = DATA_DIR / "admin.json"
LAYOUT_FILE = DATA_DIR / "layout.json"
CAMERA_ZONES_FILE = DATA_DIR / "camera_zones.json"
CAMERA_SOURCES_FILE = DATA_DIR / "camera_sources.json"
CUSTOM_CAMERAS_FILE = DATA_DIR / "custom_cameras.json"
AUDIT_FILE = DATA_DIR / "audit_log.jsonl"

MONGO_URI = os.getenv("MONGO_URI", "").strip()
MONGO_DB = os.getenv("MONGO_DB", "smartparking").strip() or "smartparking"

_db = None


def use_mongo() -> bool:
    return bool(MONGO_URI)


def get_db():
    """Devuelve la base de datos (conexión perezosa, una sola por proceso)."""
    global _db
    if _db is None:
        from pymongo import MongoClient

        client = MongoClient(MONGO_URI, serverSelectionTimeoutMS=5000, appname="smartparking")
        _db = client[MONGO_DB]
    return _db


def check_connection() -> None:
    """Verifica la conexión al arrancar (falla rápido si la base no responde)."""
    if not use_mongo():
        print("MongoDB: MONGO_URI no definida, se usan archivos JSON.", flush=True)
        return
    from pymongo.errors import PyMongoError

    try:
        get_db().client.admin.command("ping")
    except PyMongoError as exc:
        raise RuntimeError(
            "No se pudo conectar a MongoDB. Revisa MONGO_URI en .env y, si estás fuera "
            "de la red de la universidad, conéctate a la VPN. Para trabajar sin base de "
            f"datos deja MONGO_URI vacía (se usarán archivos JSON). Detalle: {exc}"
        ) from None
    print(f"MongoDB: conectado a la base '{MONGO_DB}'.", flush=True)


# ---------- Utilidades JSON (modo sin MongoDB y migración) ----------

def _read_json(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (json.JSONDecodeError, OSError):
        return default


def _write_json(path: Path, data) -> None:
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")


def _zones_from_file(default_camera_id: str) -> dict:
    data = _read_json(CAMERA_ZONES_FILE, {})
    # Formato antiguo (una sola cámara): lista de zonas → se asigna a la primera cámara.
    if isinstance(data, list):
        return {default_camera_id: data}
    return data if isinstance(data, dict) else {}


def _layouts_from_file(default_camera_id: str) -> dict:
    data = _read_json(LAYOUT_FILE, {})
    # Formato antiguo (un solo mapa): {layout, cells, grid} → se asigna a la primera cámara.
    if isinstance(data, dict) and "cells" in data and "cameras" not in data:
        return {default_camera_id: data}
    return data.get("cameras", {}) if isinstance(data, dict) else {}


# ---------- Administradores ----------
# Cada administrador es un documento {username, password (hash scrypt), created_at, created_by}.
# El nombre de usuario es único. admin.json antiguo (un solo objeto) se lee como lista de uno.

class AdminExistsError(Exception):
    pass


def _admins_from_file() -> list[dict]:
    data = _read_json(ADMIN_FILE, [])
    if isinstance(data, dict):
        return [data] if data.get("username") else []
    return [a for a in data if isinstance(a, dict) and a.get("username")] if isinstance(data, list) else []


def list_admins() -> list[dict]:
    """Todos los administradores (con el hash de la contraseña: no enviar tal cual al navegador)."""
    if use_mongo():
        return list(get_db().admins.find({}, {"_id": 0}).sort("created_at", 1))
    return _admins_from_file()


def get_admin(username: str) -> dict | None:
    if not username:
        return None
    if use_mongo():
        return get_db().admins.find_one({"username": username}, {"_id": 0})
    return next((a for a in _admins_from_file() if a["username"] == username), None)


def count_admins() -> int:
    if use_mongo():
        return get_db().admins.count_documents({})
    return len(_admins_from_file())


def store_admin(data: dict) -> None:
    """Crea o reemplaza un administrador (lo usa el script create_admin)."""
    if use_mongo():
        get_db().admins.replace_one({"username": data["username"]}, data, upsert=True)
        return
    admins = [a for a in _admins_from_file() if a["username"] != data["username"]]
    admins.append(data)
    _write_json(ADMIN_FILE, admins)


def add_admin(data: dict) -> None:
    """Crea un administrador nuevo. Lanza AdminExistsError si el usuario ya existe."""
    if use_mongo():
        from pymongo.errors import DuplicateKeyError

        try:
            # El índice único de "username" (ensure_indexes) impide duplicados.
            get_db().admins.insert_one(dict(data))
        except DuplicateKeyError:
            raise AdminExistsError(data["username"]) from None
        return
    admins = _admins_from_file()
    if any(a["username"] == data["username"] for a in admins):
        raise AdminExistsError(data["username"])
    admins.append(data)
    _write_json(ADMIN_FILE, admins)


def delete_admin(username: str) -> bool:
    if use_mongo():
        return get_db().admins.delete_one({"username": username}).deleted_count > 0
    admins = _admins_from_file()
    remaining = [a for a in admins if a["username"] != username]
    if len(remaining) == len(admins):
        return False
    _write_json(ADMIN_FILE, remaining)
    return True


# ---------- Zonas de cámara ----------

def get_zones(camera_id: str, default_camera_id: str) -> list:
    if use_mongo():
        doc = get_db().camera_zones.find_one({"_id": camera_id})
        return doc["zones"] if doc else []
    return _zones_from_file(default_camera_id).get(camera_id, [])


def save_zones(camera_id: str, zones: list, default_camera_id: str) -> None:
    if use_mongo():
        get_db().camera_zones.replace_one({"_id": camera_id}, {"zones": zones}, upsert=True)
        return
    all_zones = _zones_from_file(default_camera_id)
    all_zones[camera_id] = zones
    _write_json(CAMERA_ZONES_FILE, all_zones)


# ---------- Mapas de distribución ----------

def get_layout(camera_id: str, default_camera_id: str) -> dict | None:
    if use_mongo():
        return get_db().layouts.find_one({"_id": camera_id}, {"_id": 0})
    return _layouts_from_file(default_camera_id).get(camera_id)


def save_layout(camera_id: str, layout: dict, default_camera_id: str) -> None:
    if use_mongo():
        get_db().layouts.replace_one({"_id": camera_id}, layout, upsert=True)
        return
    layouts = _layouts_from_file(default_camera_id)
    layouts[camera_id] = layout
    _write_json(LAYOUT_FILE, {"cameras": layouts})


# ---------- Fuente de video elegida desde el panel de administrador ----------

def get_camera_source(camera_id: str) -> dict | None:
    """Configuración guardada por el administrador, o None si se usa la de cameras.json/.env."""
    if use_mongo():
        return get_db().camera_sources.find_one({"_id": camera_id}, {"_id": 0})
    data = _read_json(CAMERA_SOURCES_FILE, {})
    return data.get(camera_id) if isinstance(data, dict) else None


def save_camera_source(camera_id: str, source: dict) -> None:
    if use_mongo():
        get_db().camera_sources.replace_one({"_id": camera_id}, source, upsert=True)
        return
    data = _read_json(CAMERA_SOURCES_FILE, {})
    data = data if isinstance(data, dict) else {}
    data[camera_id] = source
    _write_json(CAMERA_SOURCES_FILE, data)


def clear_camera_source(camera_id: str) -> None:
    if use_mongo():
        get_db().camera_sources.delete_one({"_id": camera_id})
        return
    data = _read_json(CAMERA_SOURCES_FILE, {})
    if isinstance(data, dict) and camera_id in data:
        del data[camera_id]
        _write_json(CAMERA_SOURCES_FILE, data)


# ---------- Cámaras agregadas desde el panel ----------

def list_custom_cameras() -> list[dict]:
    if use_mongo():
        return [{"id": doc.pop("_id"), **doc} for doc in get_db().cameras.find().sort("created_at", 1)]
    data = _read_json(CUSTOM_CAMERAS_FILE, [])
    return data if isinstance(data, list) else []


def save_custom_camera(camera: dict) -> None:
    if use_mongo():
        doc = {k: v for k, v in camera.items() if k != "id"}
        get_db().cameras.replace_one({"_id": camera["id"]}, doc, upsert=True)
        return
    cameras = [c for c in list_custom_cameras() if c.get("id") != camera["id"]]
    cameras.append(camera)
    _write_json(CUSTOM_CAMERAS_FILE, cameras)


def delete_camera_data(camera_id: str) -> None:
    """Borra la cámara agregada y todo lo asociado (plazas, plano y fuente)."""
    if use_mongo():
        db = get_db()
        db.cameras.delete_one({"_id": camera_id})
        db.camera_zones.delete_one({"_id": camera_id})
        db.layouts.delete_one({"_id": camera_id})
        db.camera_sources.delete_one({"_id": camera_id})
        return
    _write_json(CUSTOM_CAMERAS_FILE, [c for c in list_custom_cameras() if c.get("id") != camera_id])
    clear_camera_source(camera_id)
    zones = _read_json(CAMERA_ZONES_FILE, {})
    if isinstance(zones, dict) and camera_id in zones:
        del zones[camera_id]
        _write_json(CAMERA_ZONES_FILE, zones)
    layouts = _read_json(LAYOUT_FILE, {})
    if isinstance(layouts, dict) and camera_id in layouts.get("cameras", {}):
        del layouts["cameras"][camera_id]
        _write_json(LAYOUT_FILE, layouts)


# ---------- Auditoría ----------

def add_audit(entry: dict) -> None:
    if use_mongo():
        get_db().audit_log.insert_one(dict(entry))
        return
    with AUDIT_FILE.open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")


def list_audit(limit: int = 100, before: float | None = None, action: str | None = None) -> list[dict]:
    """Eventos más recientes primero. ``before`` pagina hacia atrás por fecha."""
    if use_mongo():
        query: dict = {}
        if before is not None:
            query["ts"] = {"$lt": before}
        if action:
            query["action"] = action
        return list(get_db().audit_log.find(query, {"_id": 0}).sort("ts", -1).limit(limit))
    if not AUDIT_FILE.exists():
        return []
    entries = []
    with AUDIT_FILE.open(encoding="utf-8") as handle:
        for line in handle:
            try:
                entry = json.loads(line)
            except json.JSONDecodeError:
                continue
            if before is not None and entry.get("ts", 0) >= before:
                continue
            if action and entry.get("action") != action:
                continue
            entries.append(entry)
    entries.sort(key=lambda e: e.get("ts", 0), reverse=True)
    return entries[:limit]


def ensure_indexes() -> None:
    if use_mongo():
        get_db().audit_log.create_index([("ts", -1)])
        get_db().audit_log.create_index([("action", 1), ("ts", -1)])
        get_db().admins.create_index("username", unique=True)


# ---------- Migración inicial ----------

def migrate_json_to_mongo(default_camera_id: str) -> None:
    """Copia los datos de los archivos JSON a MongoDB solo si las colecciones están vacías."""
    if not use_mongo():
        return
    db = get_db()

    admins = _admins_from_file()
    if admins and db.admins.count_documents({}) == 0:
        for admin in admins:
            db.admins.replace_one({"username": admin["username"]}, admin, upsert=True)
        print(f"MongoDB: {len(admins)} administrador(es) migrado(s) desde admin.json.", flush=True)

    if db.camera_zones.count_documents({}) == 0:
        zones = _zones_from_file(default_camera_id)
        for camera_id, camera_zones in zones.items():
            db.camera_zones.replace_one({"_id": camera_id}, {"zones": camera_zones}, upsert=True)
        if zones:
            print(f"MongoDB: zonas de {len(zones)} cámara(s) migradas.", flush=True)

    if db.layouts.count_documents({}) == 0:
        layouts = _layouts_from_file(default_camera_id)
        for camera_id, layout in layouts.items():
            db.layouts.replace_one({"_id": camera_id}, layout, upsert=True)
        if layouts:
            print(f"MongoDB: mapas de {len(layouts)} cámara(s) migrados.", flush=True)

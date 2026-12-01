"""Inicia un detector (edge_detector.py) por cada cámara.

- Cada detector corre en su propio proceso: si uno falla, los demás siguen.
- Si un detector se cae, se reinicia automáticamente a los 5 segundos.
- Sin argumentos, además de las cámaras de cameras.json revisa cada CAMERA_POLL_SECONDS
  la lista del backend: inicia un detector para cada cámara agregada desde el panel
  de administrador y detiene el de las cámaras eliminadas.
- Ctrl+C (o SIGTERM, usado por stop_project.sh) detiene todos los detectores.

Uso:
    python -u scripts/run_detectors.py              # todas las cámaras (y las que se agreguen)
    python -u scripts/run_detectors.py face ac      # solo las indicadas
"""
import os
import signal
import subprocess
import sys
import threading
import time

import requests

from detector_auth import detector_headers, reset_cached_key

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(BASE_DIR)
sys.path.insert(0, ROOT_DIR)
from backend.cameras import load_cameras  # noqa: E402

RESTART_DELAY_SECONDS = 5
CAMERA_POLL_SECONDS = 10
BACKEND_URL = os.getenv("BACKEND_URL", "http://localhost:8000").rstrip("/")

stopping = threading.Event()
processes: dict[str, subprocess.Popen] = {}
camera_stops: dict[str, threading.Event] = {}
threads: dict[str, threading.Thread] = {}
lock = threading.Lock()
initial_camera_count = 1  # se fija en main(), antes de iniciar los detectores


def _forward_output(process):
    for line in process.stdout:
        print(line.rstrip(), flush=True)


def supervise(camera_id, camera_stop):
    """Mantiene vivo el detector de una cámara hasta que se detenga todo o se elimine la cámara."""
    command = [sys.executable, "-u", os.path.join(BASE_DIR, "edge_detector.py"), "--camera", camera_id]
    while not stopping.is_set() and not camera_stop.is_set():
        # La salida del detector pasa por una tubería: se fuerza UTF-8 para que en Windows
        # los símbolos (✓, ✗, tildes) no provoquen errores de codificación.
        child_env = dict(os.environ, PYTHONIOENCODING="utf-8")
        # Reparte los núcleos entre los detectores para que no se ahoguen entre sí.
        if "TORCH_THREADS" not in os.environ:
            with lock:
                cameras_running = max(1, len(threads), initial_camera_count)
            child_env["TORCH_THREADS"] = str(max(1, (os.cpu_count() or 4) // cameras_running))
        process = subprocess.Popen(
            command, cwd=ROOT_DIR, env=child_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            text=True, encoding="utf-8", errors="replace",
        )
        with lock:
            processes[camera_id] = process
        _forward_output(process)
        code = process.wait()
        if stopping.is_set() or camera_stop.is_set():
            break
        print(f"[{camera_id}] El detector terminó (código {code}); reiniciando en {RESTART_DELAY_SECONDS} s...", flush=True)
        camera_stop.wait(RESTART_DELAY_SECONDS)
    with lock:
        processes.pop(camera_id, None)


def start_camera(camera_id):
    with lock:
        if camera_id in threads and threads[camera_id].is_alive():
            return
        camera_stop = threading.Event()
        camera_stops[camera_id] = camera_stop
        thread = threading.Thread(target=supervise, args=(camera_id, camera_stop), daemon=True)
        threads[camera_id] = thread
    thread.start()


def stop_camera(camera_id):
    with lock:
        camera_stop = camera_stops.pop(camera_id, None)
        process = processes.get(camera_id)
        threads.pop(camera_id, None)
    if camera_stop:
        camera_stop.set()
    if process and process.poll() is None:
        process.terminate()


def backend_camera_ids():
    """Ids de cámara según el backend, o None si no responde (en ese caso no se cambia nada)."""
    try:
        response = requests.get(f"{BACKEND_URL}/api/detector/cameras", headers=detector_headers(), timeout=3)
        if response.status_code == 401:
            reset_cached_key()
            return None
        response.raise_for_status()
        return [camera["id"] for camera in response.json()["cameras"]]
    except (requests.exceptions.RequestException, ValueError, KeyError):
        return None


def watch_backend_cameras():
    while not stopping.wait(CAMERA_POLL_SECONDS):
        ids = backend_camera_ids()
        if ids is None:
            continue
        with lock:
            running = set(threads)
        for camera_id in ids:
            if camera_id not in running:
                print(f"Nueva cámara '{camera_id}' en el panel: iniciando su detector.", flush=True)
                start_camera(camera_id)
        for camera_id in running - set(ids):
            print(f"La cámara '{camera_id}' se eliminó del panel: deteniendo su detector.", flush=True)
            stop_camera(camera_id)


def stop_all(*_):
    if stopping.is_set():
        return
    stopping.set()
    print("Deteniendo detectores...", flush=True)
    with lock:
        running = list(processes.values())
        for camera_stop in camera_stops.values():
            camera_stop.set()
    for process in running:
        if process.poll() is None:
            process.terminate()
    deadline = time.time() + 10
    for process in running:
        try:
            process.wait(timeout=max(0.1, deadline - time.time()))
        except subprocess.TimeoutExpired:
            process.kill()


def main():
    # Si la consola no admite algún carácter, se reemplaza en vez de detener el lanzador.
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")
    cameras = [camera["id"] for camera in load_cameras()]
    selected = sys.argv[1:]
    dynamic = not selected
    if selected:
        unknown = [camera_id for camera_id in selected if camera_id not in cameras]
        if unknown:
            raise SystemExit(f"Cámaras desconocidas: {', '.join(unknown)} (disponibles: {', '.join(cameras)})")
    else:
        selected = cameras

    global initial_camera_count
    if dynamic:
        # Las cámaras agregadas desde el panel arrancan junto a las de cameras.json.
        selected = selected + [cid for cid in (backend_camera_ids() or []) if cid not in selected]
    initial_camera_count = len(selected)

    signal.signal(signal.SIGTERM, stop_all)
    print(f"Iniciando detectores para: {', '.join(selected)}", flush=True)
    for camera_id in selected:
        start_camera(camera_id)
    if dynamic:
        threading.Thread(target=watch_backend_cameras, daemon=True).start()
        print(f"Revisando cada {CAMERA_POLL_SECONDS} s si se agregan o eliminan cámaras en el panel.", flush=True)

    try:
        while not stopping.is_set():
            time.sleep(0.5)
            if not dynamic:
                with lock:
                    alive = any(thread.is_alive() for thread in threads.values())
                if not alive:
                    break
    except KeyboardInterrupt:
        stop_all()
    with lock:
        running_threads = list(threads.values())
    for thread in running_threads:
        thread.join(timeout=12)


if __name__ == "__main__":
    main()

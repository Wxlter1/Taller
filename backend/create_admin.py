"""Crea una cuenta de administrador de SmartParking o cambia su contraseña.

Sirve para crear el PRIMER administrador (o recuperar el acceso). Los demás se
pueden crear desde el panel web, en la sección "Administradores".

Uso (desde la carpeta Taller):
    env\\Scripts\\python.exe -m backend.create_admin
"""

import getpass
import sys

from .auth import save_admin
from .db import ADMIN_FILE, MONGO_DB, get_admin, list_admins, use_mongo

MIN_PASSWORD_LENGTH = 8


def main() -> int:
    existing = [admin["username"] for admin in list_admins()]
    if existing:
        print(f"Administradores actuales: {', '.join(existing)}")

    username = input("Usuario administrador: ").strip()
    if not username:
        print("El usuario no puede estar vacío.")
        return 1
    if get_admin(username):
        print(f"'{username}' ya existe: se cambiará su contraseña.")

    password = getpass.getpass("Contraseña: ")
    if len(password) < MIN_PASSWORD_LENGTH:
        print(f"La contraseña debe tener al menos {MIN_PASSWORD_LENGTH} caracteres.")
        return 1
    if password != getpass.getpass("Repite la contraseña: "):
        print("Las contraseñas no coinciden.")
        return 1

    save_admin(username, password, created_by="consola")
    destino = f"MongoDB ({MONGO_DB}.admins)" if use_mongo() else str(ADMIN_FILE)
    print(f"Administrador '{username}' guardado en {destino}.")
    return 0


if __name__ == "__main__":
    sys.exit(main())

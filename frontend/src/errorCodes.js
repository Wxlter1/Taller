// Mensajes de error para el usuario: indican QUÉ falló y un código, sin detalles técnicos
// del servidor (no se le dice a quien visita la página que "el backend no está corriendo").
//
// Códigos:
//   1001  sin respuesta del servidor (caído, sin red o bloqueado)
//   4xx / 5xx  código HTTP que respondió el servidor (p. ej. 500 = error interno, 503 = no disponible)
//
// El detalle técnico de cada error queda en la consola del navegador para quien mantiene el sistema.

export const NETWORK_ERROR = 1001

export function errorText(action, code) {
  return `No se pudo ${action}. Código de error: ${code}.`
}

// Código para un error capturado en un fetch: HTTP si hubo respuesta, 1001 si no la hubo.
export function codeOf(reason) {
  return typeof reason === 'number' ? reason : NETWORK_ERROR
}

# Pruebas funcionales A–E

Hardware desconectado en todas. Cliente WSS independiente: Postman → New → WebSocket →
`wss://vehiculo-iot-itp.duckdns.org/ws/vehiculos/{id}?ticket=…&recibir_comandos=1` (ticket de `POST /api/ws/ticket`
con el Bearer). **Sin ESP conectado, `recibir_comandos=1` es obligatorio**: la API solo entrega los comandos a
observadores receptores; si no hay ninguno responde 409 “No hay un dispositivo WebSocket conectado” y la app pasa a
ERROR. El backend revalida cada 15 s la sesión de cada observador: si el token con el que se pidió el ticket vence
(30 min) o se cierra, Postman se desconecta con 4403.

**Teléfono:** _modelo / SO / navegador / permisos concedidos_ — **pendiente de registrar.**

La columna “Observado” se llena al ejecutar en el teléfono real. No se marcan como hechas pruebas no ejecutadas.

## Prueba A — Lecturas y calibración (modo local, teléfono real)

| # | Acción | Esperado | Observado |
|---|---|---|---|
| A1 | Activar sensores | Permiso (iOS); indicador “Recibiendo”; ~50–60 Hz | |
| A2 | Teléfono quieto | alpha/beta/gamma estables (±1°); acel. ≈ 0; c/g ≈ 9.8 en el eje vertical | |
| A3 | Inclinar / rotar | beta, gamma, alpha cambian según el eje; teléfono 3D lo sigue | |
| A4 | Calibrar neutral quieto | “Calibración aceptada”, gravedad ≈ 9.81 y signo; relativos ≈ 0 | |
| A5 | Calibrar moviéndolo | “Calibración rechazada: se movió” | |

## Prueba B — Gestos → comando → HTTP → evento WSS (modo real)

| Gesto | Comando / código | HTTP | Evento WSS (Postman) | Observado |
|---|---|---|---|---|
| Delante | Avanzar / 12 | 200/202 + id_solicitud | `comando_individual` código 12 | |
| Atrás | Retroceder / 10 | | código 10 | |
| Lateral izq. | Orugas izq. / 4 | | código 4 | |
| Lateral der. | Orugas der. / 2 | | código 2 | |
| Rotar izq. | Cabina izq. / 11 | | código 11 | |
| Rotar der. | Cabina der. / 9 | | código 9 | |
| Sacudir ↑ | Subir pala / 1 + DETENER a 500 ms | 2 respuestas | código 1 y DETENER | |
| Sacudir ↓ | Bajar pala / 3 + DETENER a 500 ms | 2 respuestas | código 3 y DETENER | |
| Botones | Luz 8 · Sonido 6 · Vel. ×2 7 · ON/OFF 5 | | código respectivo (403 si la cuenta no lo permite) | |
| DETENER | 0 | | evento de detención | |

Comparar vehículo, código, tipo, `id_solicitud` y hora. Un evento de comando **no** es confirmación del dispositivo.

## Prueba C — Robustez de interpretación

| # | Acción | Esperado | Observado |
|---|---|---|---|
| C1 | Rotar cruzando 359°/0° | sin saltos; dirección correcta | |
| C2 | Delante → atrás sin pasar por neutral | DETENER y luego Retroceder | |
| C3 | Sacudir ↑ y ↓ | una orden por sacudida; el frenado no genera otra | |
| C4 | Soltar habilitación con movimiento | DESARMADO + DETENER | |
| C5 | Volver a neutral | DETENER; sin ráfagas (una solicitud por transición) | |
| C6 | Caminar / acomodar el teléfono | sin órdenes falsas | |

## Prueba D — Fallos de comunicación

| # | Acción | Esperado | Observado |
|---|---|---|---|
| D1 | “Simular caída WSS” armado | ERROR + intento de DETENER por REST; reconexión con espera creciente; sin reenvíos | |
| D2 | Error HTTP (p. ej. comando no permitido → 403) | ERROR + DETENER; rearme manual | |
| D3 | Modo avión armado | ERROR; “no se puede afirmar DETENER remoto” | |
| D4 | Rearme manual tras recuperar | DESARMADO; requiere habilitación + neutral | |

## Prueba E — Interfaz, permisos y publicación

| # | Acción | Esperado | Observado |
|---|---|---|---|
| E1 | Interfaz en teléfono (vertical) | legible; barra inferior alcanzable | |
| E2 | Girar la pantalla | desarma y pide recalibrar | |
| E3 | Permiso denegado (iOS) | “Permiso denegado” + instrucciones | |
| E4 | Escritorio sin sensores | “Sin datos” + simulación disponible | |
| E5 | URL GitHub Pages | HTTPS, sin mixed content ni errores CORS en consola | |
| E6 | Ocultar la pestaña armado | DESARMADO + DETENER | |

## Verificado en escritorio (simulación local, sin red)

Con la simulación de escritorio se comprobó: avanzar → neutral (DETENER), orugas izq. → der. (DETENER entre
direcciones), cabina der. cruzando 0°, conflicto, sacudida ↑/↓ con pulso y DETENER a 500 ms, vibración
descartada, botón táctil, lecturas null (desarma) y datos congelados (desarma por obsoletos). Lo anterior **no**
sustituye las pruebas A–E en el teléfono real.

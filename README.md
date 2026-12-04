# Práctica 5.2 · Electrónica sensorial para IoT

Aplicación web **independiente** (solo frontend, sin compilación) que interpreta **inclinaciones, rotaciones y
sacudidas del teléfono** (`DeviceOrientationEvent` + `DeviceMotionEvent`) para controlar virtualmente la
excavadora IoT con las APIs ya desplegadas en AWS (FastAPI en EC2 + RDS MySQL + WSS).

- No modifica CONTROL (4.1), la visión por computadora (5.1), el backend ni RDS. No conecta hardware.
- Las lecturas se procesan **solo en el navegador**: nunca se transmiten; solo se envían comandos.
- La validación termina en el **evento WSS**. Una respuesta HTTP aceptada o un evento no son ejecución física.

## Arquitectura y flujo

```
deviceorientation / devicemotion ──► sensor-manager.js (permisos, listeners, t monotónico, pantalla)
                                          │ muestra normalizada
                     ┌────────────────────┴───────────────────┐
           orientation-engine.js (PURO)              shake-engine.js (PURO)
   neutral · Δ circular · remapeo de pantalla    aceleración lineal → eje vertical del mundo
   filtro · zona muerta · histéresis              fase 1 + frenado · ventana · bloqueo
                     └──────────── candidato ─────────────────┘
                                          ▼
                       command-controller.js (PURO: estados, 250 ms, arbitraje, STOP, pulso)
                                          ▼  sender inyectado
                createLocalSender (modo local)  |  command-adapter.js → api-client.js (REST real)
                                          ▼
                       ws-client.js (evento WSS: observador)  ──►  ui.js (solo DOM, textContent)
```

`app.js` es el único orquestador; los motores y el controlador no dependen de DOM ni red (SRP/DIP), y nuevos
gestos o fuentes se añaden en `config.js` sin tocar el controlador (OCP).

## Árbol de archivos

```
practica-5-2-sensores-iot/
├── index.html                Interfaz (Bootstrap 5.3.3 por CDN con SRI)
├── css/styles.css            Estilos propios: teléfono 3D, brújula, nivel, barra de habilitación
├── assets/favicon.svg
├── js/
│   ├── app.js                Orquestador: sensores → motores → controlador → sender → UI
│   ├── config.js             Contratos, códigos, mapa de gestos y umbrales (SIN secretos)
│   ├── sensor-manager.js     Soporte, permisos (requestPermission), listeners, normalización
│   ├── orientation-engine.js PURO: neutral, Δ circular de alpha, remapeo de pantalla, filtro, candidato
│   ├── shake-engine.js       PURO: proyección vertical, validación de gravedad, máquina de sacudida
│   ├── command-controller.js PURO: estados, estabilidad, arbitraje, STOP prioritario, pulso de pala
│   ├── command-adapter.js    Símbolo → id_comando real; sender REST inyectable (reutilizable en CONTROL)
│   ├── api-client.js         Fetch + timeout + validación JSON (mismo contrato que 5.1)
│   ├── ws-client.js          WSS con ticket por intento, reconexión con límite, filtro por unidad/tipo
│   └── ui.js                 Solo DOM
├── tests/                    node:test con muestras sintéticas (53 pruebas)
├── docs/integracion-control.md   Guía de integración futura con CONTROL
├── docs/pruebas-funcionales.md   Pruebas A–E: esperado vs. observado
├── servidor_local.py         Servidor estático en http://localhost:3000 (origen autorizado en CORS)
└── package.json              Solo scripts (sin dependencias)
```

## Contratos reales (backend `vehiculo_iot_api`, OpenAPI v1.2.0)

| Recurso | Valor |
|---|---|
| API HTTPS | `https://vehiculo-iot-itp.duckdns.org` · Swagger en `/docs` |
| WSS | `wss://vehiculo-iot-itp.duckdns.org/ws/vehiculos/{id}?ticket=…` (ticket de un solo uso; Postman añade `&recibir_comandos=1`) |
| Autenticación | `POST /api/auth/login {email,password}` → Bearer (30 min, renovable) en `sessionStorage` |
| Unidad | No es fija: `GET /api/mis-vehiculos` (comprador/invitado) o `GET /api/vehiculos` (admin) |
| Catálogo | `GET /api/vehiculos/{id}/comandos` → `{comandos:[{id_comando, codigo, nombre, tipo, activo}]}` |
| Enviar comando | `POST /api/vehiculos/{id}/comandos/{id_comando}/ejecutar` (sin body) → `{mensaje, id_solicitud, estado}` |
| DETENER | `POST /api/vehiculos/{id}/detener` → `{mensaje, id_solicitud, estado, demo_cancelada}` |
| Ticket WSS | `POST /api/ws/ticket {id_vehiculo}` → `{ticket, vigencia_s}` |
| Salud | `GET /` (API) · `GET /health/db` (RDS; 503 si RDS no responde) |
| Códigos HTTP | 200/202 aceptado · 401 sesión · 403 rol/permiso · 404 unidad ajena · 409/503 según estado |
| CORS | `https://80chucho08.github.io` y `http://localhost:3000` ya autorizados (CORS no es autenticación) |

GET solo consulta; toda escritura es POST. El `id_comando` se obtiene del catálogo **por código**; nunca se
inventan rutas ni códigos. Si un símbolo no está en el catálogo de la unidad, queda deshabilitado y se reporta.

## Tabla de gestos, códigos y umbrales

| Entrada | Regla | Comando | Código |
|---|---|---|---|
| Inclinar hacia delante | pitch relativo ≥ +10° (beta disminuye) | Avanzar | 12 |
| Inclinar hacia atrás | pitch relativo ≤ −10° | Retroceder | 10 |
| Inclinar a la izquierda | roll (gamma) relativo ≤ −10° | Orugas: girar izquierda | 4 |
| Inclinar a la derecha | roll relativo ≥ +10° | Orugas: girar derecha | 2 |
| Rotar en horizontal a la izquierda | yaw (alpha) relativo ≥ +15° (antihorario) | Cabina: girar izquierda | 11 |
| Rotar a la derecha | yaw relativo ≤ −15° | Cabina: girar derecha | 9 |
| Sacudida arriba | 1ª fase ≥ +5 m/s² y frenado contrario en 100–300 ms | Subir pala (pulso 500 ms + DETENER) | 1 |
| Sacudida abajo | 1ª fase ≤ −5 m/s² y frenado contrario en 100–300 ms | Bajar pala (pulso 500 ms + DETENER) | 3 |
| Botones táctiles | Habilitación mantenida, sin movimiento activo | Luz · Sonido · Velocidad ×2 · Control ON/OFF | 8 · 6 · 7 · 5 |
| Neutral / conflicto / inválido | Todo dentro de la zona muerta · dos ejes · >60° o null | **DETENER** | 0 |

El código 13 (demo local del firmware) se excluye a propósito. El ángulo del teléfono **solo elige la
dirección**: no se promete que la cabina gire el mismo ángulo.

| Parámetro (`js/config.js`) | Valor inicial | Uso |
|---|---|---|
| `deadZoneTrackDeg` / `deadZoneCabinDeg` | 10° / 15° | zona muerta orugas / cabina |
| `hysteresisDeg` | 4° | un eje activo sale al bajar de (zona muerta − 4°) |
| `maxTiltDeg` | 60° | más allá: postura inválida → DETENER |
| `filterTauMs` | 120 ms | filtro paso bajo exponencial (alpha con diferencia circular) |
| `stableMs` / `conflictMs` | 250 / 100 ms | estabilidad para aceptar / conflicto para detener |
| `staleMs` | 300 ms | sin muestras nuevas → datos obsoletos → desarma |
| `thresholdMs2` · `brakeRatio` | 5 m/s² · 0.6 | umbral de 1ª fase · frenado ≥ 3 m/s² |
| `windowMinMs` / `windowMaxMs` | 100 / 300 ms | ventana del frenado (antes = vibración, después = sin gesto) |
| `lockoutMs` | 800 ms | bloqueo tras la sacudida (el rebote no es otra orden) |
| `pulseMs` | 500 ms | pulso simulado de pala |
| `pitchSign` / `rollSign` / `yawSign` | −1 / +1 / +1 | **verificar con el teléfono real** y ajustar si un eje sale invertido |

## Procesamiento de señales

- **Orientación** (grados): alpha (Z), beta (X), gamma (Y). **Aceleración** en m/s² (`acceleration` sin gravedad,
  `accelerationIncludingGravity` con gravedad). **Velocidad angular** (`rotationRate`) en °/s, solo informativa.
- **Neutral**: 1.5 s con el teléfono quieto (dispersión ≤ 3°, |beta| ≤ 75° para evitar el bloqueo cardán).
  alpha se promedia con media circular; los relativos usan diferencia circular normalizada a −180°…180°
  (el cruce 359°/0° no produce saltos).
- **Pantalla**: beta/gamma se remapean al marco de la pantalla (0/90/180/270°). Girar la pantalla **invalida la
  neutral**, desarma y exige recalibrar (la transformación es aproximada fuera de la neutral).
- **Sacudida**: se usa `acceleration`; si es `null`, se estima la gravedad con paso bajo sobre
  `accelerationIncludingGravity`. Al calibrar se **valida la gravedad** (componente vertical ≈ ±9.81 m/s²) y se
  obtiene el signo de la convención del navegador; si no es fiable, la sacudida se **deshabilita**. La aceleración
  lineal se proyecta al eje vertical del mundo con `up = (−cosβ·sinγ, sinβ, cosβ·cosγ)` (fila 3 de Rz·Rx·Ry).
- **Tiempo**: todas las marcas son `performance.now()` (monotónico). Una muestra atrasada reinicia el filtro y
  en plena sacudida la descarta.

## Estados y seguridad

`DESARMADO` (inicio) · `LOCAL` (envío simulado) · `ARMADO` (envío real) · `ENVIANDO` · `ERROR`.

- Inicia **desarmado y en modo local**. Solo se envía mientras se **mantiene presionado** “Mantener para mover”
  (puntero o Espacio/Enter). Al armar se exige ver la **neutral** 250 ms antes del primer comando.
- Una solicitud **por transición** estable, nunca por muestra. Un solo movimiento activo; cambio de dirección =
  DETENER y luego el nuevo. Volver a neutral = DETENER.
- Sacudida en curso: inclinación/rotación **suspendidas** (si había movimiento, DETENER). Tras el pulso o un
  intento descartado se exige neutral antes de cualquier otra orden.
- **DETENER** (botón rojo o tecla Escape) es prioritario: invalida respuestas pendientes (llegan y se ignoran)
  y no reanuda solo. Desarmado con sesión real, DETENER va directo a la API.
- Soltar la habilitación, perder el foco, ocultar la pantalla, datos null/obsoletos, cambiar de modo, de fuente
  o de unidad: **desarma y solicita DETENER** si hay canal.
- WSS caído, error HTTP, API caída o pérdida de red en ARMADO: **ERROR** + intento de DETENER por REST;
  exige **Rearme manual**. Sin red no se afirma un DETENER remoto. Nada se reenvía al reconectar.
- No se confía en el cierre de la página: el futuro **watchdog** y la temporización de motores (pulso de pala)
  deben garantizarse en el **dispositivo**.

## Configuración e instalación

| Recurso | Versión |
|---|---|
| Bootstrap (solo CSS) | 5.3.3 con SRI (cdn.jsdelivr.net) |
| Node.js (solo pruebas) | ≥ 18 (probado en 22.14) |
| Python (solo servidor local) | ≥ 3.8 |

```powershell
python servidor_local.py 3000 localhost   # o Live Server (solo interfaz: su origen no está en CORS)
npm test                                  # 53 pruebas unitarias con muestras sintéticas
```

En escritorio no hay giroscopio: activa **Simulación local de escritorio** (franja amarilla). Sus deslizadores y
botones (sacudir ↑/↓, vibración, nulls, congelar) prueban toda la lógica; el envío real queda bloqueado.

**Teléfono real**: los sensores exigen HTTPS → usa la URL de GitHub Pages. Activar sensores (iOS muestra el
permiso de movimiento) → Calibrar neutral → Mantener para mover.

## Compatibilidad Android / iOS

| Plataforma | Notas |
|---|---|
| Android · Chrome | Sin permiso explícito. alpha relativa al inicio (no absoluta): suficiente para giros relativos. |
| iOS 13+ · Safari | `requestPermission()` desde el botón. Si se deniega: Ajustes → Safari → Movimiento y orientación (o borrar datos del sitio). |
| Escritorio | Los eventos existen pero no traen datos (null): se indica “Sin datos” y se ofrece la simulación. |
| Cualquiera sin HTTPS | Los sensores se bloquean; la app lo reporta. |

Teléfono y navegador usados en las pruebas: _(registrar modelo, SO, navegador y permisos en `docs/pruebas-funcionales.md`)_.

## Publicación en GitHub Pages

1. `git push` a `main` del repositorio `practica-5-2-sensores-iot`.
2. GitHub → Settings → Pages → *Deploy from a branch* → `main` / `(root)` → Save.
3. Abrir `https://80chucho08.github.io/practica-5-2-sensores-iot/` desde el teléfono (rutas relativas; `.nojekyll`).
4. El origen `https://80chucho08.github.io` ya está en el CORS del backend: no hay que tocar la API.

## Seguridad (checklist)

- [x] Sin claves AWS/RDS, contraseñas ni tokens en el repo (`.gitignore` cubre `.env`, `*.local.txt`, `cuentas*.txt`).
- [x] HTTPS para página y API, WSS para eventos; sin mixed content (todo es `https://`/`wss://` o relativo).
- [x] Token Bearer en `sessionStorage` + ticket WSS de un solo uso; sin acceso a MySQL desde el navegador.
- [x] Lecturas procesadas localmente; solo se envían comandos.
- [x] Mensajes remotos con `textContent`; identificadores validados (`id_vehiculo`, `id_comando` enteros > 0).
- [x] RDS “Sin verificar” si no hay diagnóstico; errores visibles en consola, nunca éxito simulado en modo real.

## Créditos

Navarro Carbajal Jesus Alfonso (22200964) · 2026.

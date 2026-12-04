# Guía de integración futura con CONTROL

Esta práctica **no modifica CONTROL** (`vehiculo_iot_front/control-iot`). Describe cómo incorporar después el
módulo sensorial junto al joystick y a la visión por computadora (5.1) sin duplicar contratos ni lógica.

## 1. Qué se copia y qué no

| Módulo de esta práctica | En CONTROL | Motivo |
|---|---|---|
| `js/orientation-engine.js`, `js/shake-engine.js` | se copian tal cual → `assets/js/sensores/` | puros: sin DOM ni red |
| `js/command-controller.js` | se copia → `assets/js/sensores/` | puro: recibe un *sender* inyectado |
| `js/sensor-manager.js` | se copia | solo usa `window` (inyectable) |
| `js/command-adapter.js` | ya existe en 5.1: **un solo** adaptador compartido | símbolo → `id_comando` por código |
| `SYMBOLS`, `GESTURE_MAP`, `ORIENTATION_CONFIG`, `SHAKE_CONFIG`, `CONTROL_CONFIG` | se añaden a `core/config.js` | una sola fuente de configuración |
| `js/api-client.js`, `js/ws-client.js` | **no** se copian | CONTROL ya tiene `core/api.js`, `core/sesion.js` y `core/ws.js` |
| `js/ui.js`, `js/app.js` | **no** se copian; se escribe `sensores/main.js` | la interfaz de CONTROL es otra |

## 2. Adaptador con el cliente REST de CONTROL

```js
// assets/js/sensores/main.js (CONTROL)
import { request } from '../core/api.js';
import { ROUTES, HTTP_METHODS, SYMBOLS, CONTROL_CONFIG } from '../core/config.js';
import { createRestSender, mapSymbolsToCatalog } from '../cv/command-adapter.js';
import { createCommandController, STATES } from './command-controller.js';

const catalogo = (await request(ROUTES.commands)).comandos.filter((c) => (c.tipo ?? 'fabrica') === 'fabrica');
const { map } = mapSymbolsToCatalog(SYMBOLS, catalogo);
const sender = createRestSender({
  execute: (id) => request(ROUTES.executeCommand(id), { method: HTTP_METHODS.executeCommand }),
  stop: () => request(ROUTES.stop, { method: HTTP_METHODS.stop }),
  catalogMap: map
});
export const sensores = createCommandController({ config: CONTROL_CONFIG, symbols: SYMBOLS, sender });
```

El bucle de muestras es el mismo de `app.js → onSample`: `interpretOrientation` + `stepShake` →
`sensores.update({ t, valid, reason, orientation, shake })`, y un `setInterval(() => sensores.tick(), 100)`.

## 3. Selección exclusiva de la fuente de control

Solo una fuente manda comandos a la vez: `joystick` | `cv` | `sensores`.

```js
let fuente = 'joystick';
async function cambiarFuente(nueva) {
  if (nueva === fuente) return;
  await detener(`cambio de fuente ${fuente} → ${nueva}`); // STOP obligatorio y esperado
  if (fuente === 'cv') cv.disarm('fuente cambiada');
  if (fuente === 'sensores') { sensores.disarm('fuente cambiada'); sensorManager.stop(); }
  fuente = nueva;
  joystickHabilitado(nueva === 'joystick');
  // cv y sensores arrancan DESARMADOS y enclavados: exigen neutral y su propia habilitación.
}
```

Reglas:
1. Cambiar de fuente siempre envía DETENER y espera su respuesta antes de habilitar la nueva.
2. Las fuentes inactivas ignoran sus entradas (el joystick no emite; CV y sensores quedan DESARMADOS).
3. El DETENER de CONTROL detiene todas las fuentes (`cv.stop()`, `sensores.stop()` y su `detener()`).
4. La habilitación mantenida de sensores sigue siendo obligatoria dentro de CONTROL.
5. El watchdog y la temporización del pulso de pala deben vivir en el firmware, no en el navegador.

## 4. Verificación local de los módulos

`npm test` cubre motores y controlador sin navegador. En CONTROL bastaría con importar los mismos archivos y
repetir las pruebas con su `sender` real envuelto en un *mock*.

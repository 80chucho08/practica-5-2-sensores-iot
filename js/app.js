// Orquestador: sensores → motores puros (orientación / sacudida) → controlador → sender (local | REST) → UI.
// Aquí vive el único acoplamiento entre módulos; los motores y el controlador no conocen DOM ni red.
import {
  CONTROL_CONFIG, CREDITS, GESTURE_MAP, HEALTH_INTERVAL_MS, ORIENTATION_CONFIG, RENEW_BEFORE_MS, SENSOR_CONFIG,
  SHAKE_CONFIG, SWAGGER_URL, SYMBOLS, TOUCH_SYMBOLS, VEHICLE_KEY, WS_EVENT_TYPES, WS_RECONNECT, wsUrl
} from './config.js';
import * as api from './api-client.js';
import { createWsClient, WS_STATUS } from './ws-client.js';
import { createRestSender, mapSymbolsToCatalog } from './command-adapter.js';
import { createCommandController, createLocalSender, STATES } from './command-controller.js';
import { checkSupport, createSensorManager, requestPermissions } from './sensor-manager.js';
import { captureNeutral, interpretOrientation, validateOrientation } from './orientation-engine.js';
import { initialShakeState, linearVertical, stepShake, validateGravity, worldUpInDevice } from './shake-engine.js';
import { createUi } from './ui.js';

const ui = createUi();
const $ = (id) => document.getElementById(id);

const app = {
  // AWS
  session: null, vehicleId: null, catalogMap: null, apiOk: false, wsStatus: WS_STATUS.DESCONECTADO, renewTimer: null,
  requests: new Map(), events: new Map(), pendingRequest: null,
  // Sensores e interpretación
  neutral: null, gravityCal: null, shakeEnabled: false,
  oriState: null, oriResult: null, shakeState: initialShakeState(), shakeBusy: false, linState: null,
  vertical: null, verticalSource: '—', lastSampleAt: null, hzWindow: [],
  calibrating: null, holding: false, firstDataTimer: null, renderPending: false
};

ui.setValue('credito-practica', CREDITS.practica);
ui.setValue('credito-autor', `${CREDITS.autor} (${CREDITS.matricula}) · ${CREDITS.anio}`);

const localSender = createLocalSender(CONTROL_CONFIG.localLatencyMs);
let restSender = null;
const controller = createCommandController({ config: CONTROL_CONFIG, symbols: SYMBOLS, sender: localSender });
const sensors = createSensorManager({ onSample });

// ===== Compatibilidad =====
const support = checkSupport(window);
{
  const partes = [
    support.secure ? 'contexto seguro ✓' : 'SIN contexto seguro (usa HTTPS o localhost)',
    support.orientation ? 'DeviceOrientation ✓' : 'DeviceOrientation no disponible',
    support.motion ? 'DeviceMotion ✓' : 'DeviceMotion no disponible',
    support.needsPermission.orientation || support.needsPermission.motion ? 'requiere permiso (iOS)' : 'sin permiso explícito'
  ];
  ui.setValue('txt-soporte', partes.join(' · '));
  ui.log(`Compatibilidad: ${partes.join(' · ')}. Swagger: ${SWAGGER_URL}`, support.secure ? 'info' : 'err');
  if (!support.secure) ui.setIndicator('sensores', 'err', 'Requiere HTTPS');
}

// ===== Sensores: activar / desactivar =====
$('btn-sensores').addEventListener('click', async () => {
  if (sensors.active && sensors.source === 'sensores') { desactivarSensores('sensores desactivados por el usuario'); return; }
  if ($('chk-sim').checked) { ui.log('Desactiva la simulación de escritorio para usar sensores reales.', 'warn'); return; }
  if (!support.secure) { ui.log('Los sensores requieren HTTPS (o localhost). Abre la URL de GitHub Pages.', 'err'); return; }
  if (!support.orientation && !support.motion) {
    ui.setIndicator('sensores', 'err', 'No disponibles');
    ui.log('Este navegador no expone DeviceOrientationEvent ni DeviceMotionEvent. Usa la simulación de escritorio.', 'err');
    return;
  }
  // Se piden permisos dentro del gesto del usuario (requisito de iOS).
  const perm = await requestPermissions(window);
  ui.log(`Permisos: orientación ${perm.orientation} · movimiento ${perm.motion}`, perm.orientation === 'denied' || perm.motion === 'denied' ? 'err' : 'info');
  if (perm.orientation === 'denied' || perm.orientation.startsWith('error')) {
    ui.setIndicator('sensores', 'err', 'Permiso denegado');
    ui.log('Permiso de orientación denegado. En iOS: Ajustes → Safari → Movimiento y orientación, o recarga y vuelve a pulsar.', 'err');
    return;
  }
  if (perm.motion === 'denied') ui.log('Permiso de movimiento denegado: la sacudida queda deshabilitada.', 'warn');
  sensors.start();
  ui.setIndicator('sensores', 'warn', 'Esperando datos…');
  ui.setValue('btn-sensores', 'Desactivar sensores');
  $('btn-calibrar').disabled = false;
  clearTimeout(app.firstDataTimer);
  app.firstDataTimer = setTimeout(() => {
    const o = sensors.latest().orientation;
    if (!o || !validateOrientation(o).ok) {
      ui.setIndicator('sensores', 'err', 'Sin datos');
      ui.log('No llegan lecturas válidas (alpha/beta/gamma nulos). En escritorio no hay giroscopio: usa la simulación local.', 'err');
    }
  }, 2000);
  ui.log('Listeners deviceorientation y devicemotion registrados.', 'ok');
});

function desactivarSensores(motivo) {
  if (controller.getState().mode !== STATES.DESARMADO && controller.getState().mode !== STATES.ERROR) controller.disarm(motivo);
  sensors.stop();
  clearTimeout(app.firstDataTimer);
  resetInterpretacion();
  app.neutral = null; app.gravityCal = null; app.shakeEnabled = false;
  ui.setIndicator('sensores', 'off', 'Inactivos');
  ui.setValue('btn-sensores', 'Activar sensores');
  $('btn-calibrar').disabled = true;
  ui.setCalibration('Sin calibrar.');
  ui.setValue('v-shake', 'Sin calibrar');
  ui.renderReadings({});
  ui.log(`${motivo}: listeners retirados.`, 'info');
  refreshHold();
}

function resetInterpretacion() {
  app.oriState = null; app.oriResult = null; app.shakeState = initialShakeState(); app.shakeBusy = false;
  app.linState = null; app.vertical = null; app.hzWindow = []; app.lastSampleAt = null;
}

// ===== Flujo de cada muestra =====
function onSample({ kind, orientation, motion }) {
  const t = kind === 'motion' ? motion.t : orientation?.t ?? performance.now();
  app.lastSampleAt = t;
  if (kind === 'orientation') { app.hzWindow.push(t); while (app.hzWindow.length && t - app.hzWindow[0] > 1000) app.hzWindow.shift(); }
  if (app.calibrating && kind === 'orientation' && orientation) {
    app.calibrating.samples.push({ ...orientation, accG: motion?.accG ?? null, acc: motion?.acc ?? null });
  }

  const check = validateOrientation(orientation);
  const fresh = orientation && t - orientation.t <= SENSOR_CONFIG.staleMs;
  const ori = interpretOrientation(orientation, app.neutral, ORIENTATION_CONFIG, GESTURE_MAP, app.oriState);
  app.oriState = ori.state; app.oriResult = ori;

  let shake = { busy: app.shakeBusy, event: null };
  if (kind === 'motion' && app.shakeEnabled) {
    const lin = linearVertical(motion, check.ok && fresh ? orientation : null, app.gravityCal, app.linState, SHAKE_CONFIG);
    app.linState = lin.state; app.vertical = lin.value; app.verticalSource = lin.source;
    if (lin.value !== null) {
      const r = stepShake(app.shakeState, { t, v: lin.value }, SHAKE_CONFIG, GESTURE_MAP);
      app.shakeState = r.state; app.shakeBusy = r.busy;
      shake = { busy: r.busy, event: r.event };
      if (r.event) onShakeEvent(r.event);
    }
  } else if (kind === 'motion') {
    app.vertical = null; app.verticalSource = app.neutral ? 'sacudida deshabilitada' : 'sin calibrar';
  }

  const valid = check.ok && fresh && app.neutral !== null;
  const reason = !check.ok ? check.reason : !fresh ? 'orientación atrasada' : !app.neutral ? 'sin calibrar' : '';
  controller.update({ t, valid, reason, orientation: ori.candidate, shake });

  if (check.ok) ui.setIndicator('sensores', sensors.source === 'simulación' ? 'warn' : 'ok', sensors.source === 'simulación' ? 'SIMULACIÓN' : 'Recibiendo');
  scheduleRender();
}

function onShakeEvent(e) {
  if (e.type === 'START') ui.setValue('v-shake', `fase 1 ${e.dir === 'UP' ? '↑' : '↓'} (inclinación suspendida)`);
  if (e.type === 'SHAKE') {
    ui.setValue('v-shake', `${e.dir === 'UP' ? 'arriba' : 'abajo'} · pico ${e.peak.toFixed(1)} m/s² · frenado a ${e.ms} ms`);
    ui.setValue('v-gesto', `Sacudida ${e.dir === 'UP' ? 'arriba' : 'abajo'} → ${SYMBOLS[e.symbol].etiqueta}`);
    ui.log(`Sacudida reconocida ${e.dir === 'UP' ? 'arriba' : 'abajo'} (pico ${e.peak.toFixed(1)} m/s², frenado a ${e.ms} ms) → ${e.symbol}`, 'info');
  }
  if (e.type === 'REJECT') { ui.setValue('v-shake', `descartada: ${e.reason}`); ui.log(`Sacudida descartada: ${e.reason}`, 'warn'); }
}

function scheduleRender() {
  if (app.renderPending) return;
  app.renderPending = true;
  setTimeout(() => requestAnimationFrame(() => {
    app.renderPending = false;
    const { orientation, motion } = sensors.latest();
    ui.renderReadings({
      orientation, motion, rel: app.oriResult?.filtered ?? null, vertical: app.vertical, verticalSource: app.verticalSource,
      hz: app.hzWindow.length, ageMs: app.lastSampleAt === null ? NaN : performance.now() - app.lastSampleAt,
      activeAxis: app.oriResult?.candidate?.axis ?? null
    });
  }), 1000 / SENSOR_CONFIG.uiFps);
}

// Vigilancia de datos obsoletos (también cuando dejan de llegar muestras).
setInterval(() => {
  const t = performance.now();
  controller.tick(t);
  if (sensors.active && app.lastSampleAt !== null && t - app.lastSampleAt > SENSOR_CONFIG.staleMs) {
    ui.setIndicator('sensores', 'warn', 'Datos obsoletos');
  }
  refreshHold();
}, 100);

// ===== Calibración neutral (y validación de gravedad para la sacudida) =====
$('btn-calibrar').addEventListener('click', () => {
  if (!sensors.active) return;
  if (app.holding) { ui.log('Suelta la habilitación antes de calibrar.', 'warn'); return; }
  if (controller.getState().mode === STATES.LOCAL || controller.getState().mode === STATES.ARMADO) controller.disarm('calibración');
  app.calibrating = { samples: [], start: performance.now() };
  $('btn-calibrar').disabled = true;
  ui.setCalibration('Calibrando: mantén el teléfono quieto en tu posición cómoda…');
  const tick = setInterval(() => {
    const f = (performance.now() - app.calibrating.start) / SENSOR_CONFIG.calibrationMs;
    ui.setCalibrationProgress(f);
    if (f >= 1) { clearInterval(tick); terminarCalibracion(); }
  }, 50);
});

function terminarCalibracion() {
  const { samples } = app.calibrating;
  app.calibrating = null;
  ui.setCalibrationProgress(null);
  $('btn-calibrar').disabled = false;
  const r = captureNeutral(samples, { maxSpreadDeg: SENSOR_CONFIG.calibrationMaxSpreadDeg, maxTiltDeg: ORIENTATION_CONFIG.maxCalibrationTiltDeg });
  if (!r.ok) {
    ui.setCalibration(`Calibración rechazada: ${r.reason}. Intenta de nuevo.`, 'err');
    ui.log(`Calibración rechazada: ${r.reason}`, 'err');
    return;
  }
  app.neutral = r.neutral;
  resetInterpretacion();
  const n = r.neutral;
  const g = validateGravity(samples, SHAKE_CONFIG);
  const conAcc = samples.some((s) => s.acc);
  if (g.ok) {
    app.gravityCal = g; app.shakeEnabled = true;
    ui.setValue('v-shake', `lista · gravedad ${g.magnitude.toFixed(2)} m/s² (signo ${g.sign > 0 ? '+' : '−'}) · fuente ${conAcc ? 'acceleration' : 'estimación de gravedad'}`);
  } else if (conAcc) {
    app.gravityCal = { ok: true, sign: 1, magnitude: null, assumed: true }; app.shakeEnabled = true;
    ui.setValue('v-shake', 'lista con acceleration · signo NO validado (verifica arriba/abajo)');
    ui.log(`Gravedad no validada (${g.reason}); se usa acceleration con signo W3C sin validar.`, 'warn');
  } else {
    app.gravityCal = null; app.shakeEnabled = false;
    ui.setValue('v-shake', `deshabilitada: ${g.reason}`);
    ui.log(`Sacudida deshabilitada: ${g.reason}`, 'warn');
  }
  const txt = `Neutral: beta ${n.beta.toFixed(1)}°, gamma ${n.gamma.toFixed(1)}°, alpha ${n.alpha === null ? 'no disponible (cabina deshabilitada)' : `${n.alpha.toFixed(1)}°`}, pantalla ${n.screenAngle}°`;
  ui.setCalibration(`${txt}.`, 'ok');
  ui.log(`Calibración aceptada (${samples.length} muestras). ${txt}.`, 'ok');
  refreshHold();
}

// Girar la pantalla invalida la neutral (los ejes cambian): desarma y exige recalibrar.
const onScreenChange = () => {
  if (!app.neutral) return;
  controller.disarm('cambio de orientación de pantalla');
  app.neutral = null; resetInterpretacion();
  ui.setCalibration('La pantalla giró: recalibra en la nueva posición.', 'warn');
  ui.log('Cambio de orientación de pantalla: neutral invalidada, recalibra.', 'warn');
  refreshHold();
};
if (screen.orientation?.addEventListener) screen.orientation.addEventListener('change', onScreenChange);
else window.addEventListener('orientationchange', onScreenChange);

// ===== Controlador → UI =====
controller.on((e) => {
  switch (e.type) {
    case 'state':
      ui.setControlState(e.state);
      refreshHold();
      break;
    case 'stable': {
      const c = e.candidate;
      const txt = c.symbol ? `${SYMBOLS[c.symbol].etiqueta} (${c.axis})` : `${c.kind}${c.reason ? ` · ${c.reason}` : ''}`;
      ui.setValue('v-gesto', txt);
      if (c.kind !== 'NEUTRAL') ui.log(`Gesto estable: ${txt}`, c.kind === 'CONFLICT' ? 'warn' : 'info');
      break;
    }
    case 'gesture':
      if (e.kind === 'TOUCH') ui.setValue('v-gesto', `Botón táctil: ${SYMBOLS[e.symbol].etiqueta}`);
      if (e.kind === 'INVALID') { ui.setValue('v-gesto', `Postura inválida: ${e.reason}`); ui.log(`Postura inválida: ${e.reason}`, 'warn'); }
      break;
    case 'request':
      app.pendingRequest = { symbol: e.symbol, at: performance.now() };
      ui.setValue('v-comando', `${SYMBOLS[e.symbol].etiqueta} (código ${e.codigo})`);
      ui.setValue('v-http', 'pendiente…');
      ui.log(`Solicitud ${e.symbol} · código ${e.codigo}${modeSuffix()}`, 'cmd');
      break;
    case 'response':
      if (e.ok) {
        registrarRespuesta(e.symbol, e.response);
        ui.setValue('v-http', describeResponse(e.response));
        ui.log(`Aceptado ${e.symbol}: ${describeResponse(e.response)}${latencia()}`, 'ok');
      } else {
        app.lastError = e.error;
        ui.setValue('v-http', `Error: ${e.error?.message ?? e.error}`);
        ui.log(`Rechazado ${e.symbol}: ${e.error?.message ?? e.error}`, 'err');
      }
      app.pendingRequest = null;
      break;
    case 'ignored':
      ui.log(`Ignorado${e.symbol ? ` ${e.symbol}` : ''}: ${e.reason}`, 'warn');
      break;
    case 'stop':
      if (e.sent) app.pendingRequest = { symbol: 'DETENER', at: performance.now() };
      ui.setValue('v-comando', `${SYMBOLS.DETENER.etiqueta} · ${e.reason}`);
      ui.log(`DETENER (${e.reason})${e.sent ? modeSuffix() : ` · ${e.detail}`}`, e.sent ? 'cmd' : 'warn');
      break;
    case 'stop-response':
      registrarRespuesta('DETENER', e.response);
      ui.setValue('v-http', `DETENER: ${describeResponse(e.response)}`);
      ui.log(`DETENER aceptado: ${describeResponse(e.response)}${latencia()}`, 'ok');
      app.pendingRequest = null;
      break;
    case 'error': {
      ui.log(e.reason, 'err');
      const { texto, accion } = explicarError(e.error ?? app.lastError, e.reason);
      app.lastError = null;
      ui.setValue('txt-error', texto);
      ui.setValue('txt-error-accion', accion);
      $('caja-error').hidden = false;
      ui.log(`Motivo: ${texto} ${accion}`, 'err');
      break;
    }
    default:
  }
});

/**
 * Traduce la causa de un ERROR a algo accionable. Los textos salen del contrato real del backend
 * (operaciones.py): sin ESP, la API entrega el comando solo a observadores con ?recibir_comandos=1;
 * si no hay ninguno responde 409 "No hay un dispositivo WebSocket conectado".
 */
function explicarError(err, reason = '') {
  const st = err?.status;
  const det = String(err?.detail ?? err?.message ?? '');
  if (err?.kind === 'network' || err?.kind === 'timeout' || /pérdida de red|API no disponible/.test(reason)) {
    return { texto: 'La API no respondió (red del teléfono o instancia EC2).', accion: 'Revisa la conexión; no se puede afirmar que DETENER llegó. Luego usa Rearme manual.' };
  }
  if (st === 409 && /dispositivo WebSocket/i.test(det)) {
    return {
      texto: 'La API no tuvo a quién entregar el comando: no hay ESP conectado ni un observador con recibir_comandos=1.',
      accion: 'Probablemente se cerró el WebSocket de Postman. Reconéctalo con un ticket nuevo y …?ticket=…&recibir_comandos=1, después Rearme manual.'
    };
  }
  if (st === 409) return { texto: `La API rechazó la orden (409): ${det}`, accion: 'Espera a que termine la orden anterior y usa Rearme manual.' };
  if (st === 401) return { texto: 'La sesión venció o fue cerrada (401).', accion: 'Inicia sesión otra vez y usa Rearme manual.' };
  if (st === 403) return { texto: `La cuenta no tiene permiso para ese comando o unidad (403): ${det}`, accion: 'Usa otra cuenta o evita ese comando; luego Rearme manual.' };
  if (st === 404) return { texto: 'La unidad o el comando no existen para esta cuenta (404).', accion: 'Elige otra unidad y usa Rearme manual.' };
  if (st === 504) return { texto: 'El ESP está conectado pero no confirmó el comando (504).', accion: 'Revisa el dispositivo; luego Rearme manual.' };
  if (/WSS desconectado/.test(reason)) {
    return { texto: `Se cayó el WebSocket de ESTA app (${reason.replace(/^WSS desconectado\s*/, '')}).`, accion: 'Sin él no hay evento verificable. Espera a que el indicador WSS vuelva a Conectado y usa Rearme manual.' };
  }
  return { texto: reason || det || 'error desconocido', accion: 'Revisa la consola y usa Rearme manual.' };
}

function modeSuffix() { return controller.getState().mode === STATES.LOCAL ? ' · simulado (sin red)' : ''; }
function latencia() { return app.pendingRequest ? ` · ${Math.round(performance.now() - app.pendingRequest.at)} ms` : ''; }
function describeResponse(r) {
  if (!r) return '—';
  if (r.simulated) return 'SIM · simulado localmente (no se llamó a la API)';
  return `HTTP ${r.status} · ${r.estado}${r.id_solicitud ? ` · id …${r.id_solicitud.slice(-6)}` : ''}`;
}

// ===== Correlación solicitud REST ↔ evento WSS (por id_solicitud) =====
function registrarRespuesta(symbol, r) {
  if (!r?.id_solicitud) return;
  const sentAt = app.pendingRequest?.at ?? performance.now();
  app.requests.set(r.id_solicitud, { symbol, sentAt });
  const previo = app.events.get(r.id_solicitud);
  if (previo) ui.log(`Correlación: ${symbol} · evento ${previo.tipo} llegó ${Math.round(previo.at - sentAt)} ms tras la solicitud (antes que la respuesta HTTP).`, 'ok');
  recortar(app.requests);
}
function recortar(map) { while (map.size > 50) map.delete(map.keys().next().value); }

function onWsEvent(evt) {
  const now = performance.now();
  const hora = new Date().toLocaleTimeString('es-MX', { hour12: false });
  const partes = [evt.tipo];
  if (evt.comando) partes.push(String(evt.comando));
  if (Number.isInteger(evt.codigo)) partes.push(`código ${evt.codigo}`);
  if (typeof evt.estado === 'string') partes.push(evt.estado);
  if (evt.tipo === 'dispositivo_estado') partes.push(evt.conectado ? 'ESP conectado' : 'ESP desconectado');
  if (typeof evt.id_solicitud === 'string') partes.push(`id …${evt.id_solicitud.slice(-6)}`);
  const texto = partes.join(' · ');
  ui.setValue('v-evento', `${texto} · ${hora}`);
  ui.log(`Evento WSS: ${texto}`, 'info');
  if (typeof evt.id_solicitud === 'string') {
    app.events.set(evt.id_solicitud, { tipo: evt.tipo, at: now });
    recortar(app.events);
    const req = app.requests.get(evt.id_solicitud);
    if (req) ui.log(`Correlación: ${req.symbol} · ${evt.tipo} a ${Math.round(now - req.sentAt)} ms de la solicitud (evento ≠ ejecución física).`, 'ok');
  }
  if (evt.tipo === 'error') ui.log(`El backend reportó un error por WSS: ${String(evt.mensaje ?? '')}`, 'err');
}

// ===== Habilitación mantenida (hombre muerto) =====
function realReady() {
  if (!app.session) return 'Inicia sesión para el envío real.';
  if (!app.vehicleId) return 'Elige una unidad.';
  if (!app.apiOk) return 'La API no responde.';
  if (!app.catalogMap) return 'El catálogo real aún no está cargado.';
  if (app.wsStatus !== WS_STATUS.CONECTADO) return 'El WSS debe estar conectado (sin él no hay evento verificable).';
  return '';
}
function sensorReady() {
  if (!sensors.active) return 'Activa los sensores (o la simulación de escritorio).';
  if (!app.neutral) return 'Calibra la posición neutral.';
  if (app.lastSampleAt === null || performance.now() - app.lastSampleAt > SENSOR_CONFIG.staleMs) return 'No llegan datos frescos del sensor.';
  return '';
}

let lastHoldKey = '';
/** Recalcula la habilitación; solo toca el DOM si algo cambió (se llama cada 100 ms). */
function refreshHold() {
  const { mode, latched } = controller.getState();
  const armed = mode === STATES.LOCAL || mode === STATES.ARMADO;
  const local = $('chk-local').checked;
  let motivo = mode === STATES.ERROR ? 'ERROR: pulsa “Rearme manual” para continuar.' : sensorReady();
  if (!motivo && !local) motivo = realReady();
  const reason = armed
    ? (latched ? 'Habilitado: lleva el teléfono a neutral para desenclavar.' : `Habilitado (${mode}): inclina, rota o sacude.`)
    : motivo || (local ? 'Listo: mantén presionado para mover (modo local, sin red).' : 'Listo: mantén presionado para enviar comandos REALES.');
  const key = [mode, armed, latched, local, reason, Object.keys(app.catalogMap ?? {}).length].join('|');
  if (key === lastHoldKey) return;
  lastHoldKey = key;
  ui.setHold({ enabled: armed || !motivo, holding: armed, reason });
  $('btn-rearmar').disabled = mode !== STATES.ERROR;
  ui.setTouchEnabled(armed, local ? null : new Set(Object.keys(app.catalogMap ?? {})));
  ui.setIndicator('modo', local ? 'ok' : 'warn', local ? 'Local (simulado)' : 'REAL (AWS)');
}

function armar() {
  if (app.holding) return;
  app.holding = true;
  if (controller.getState().mode === STATES.ERROR) { noArmar('En ERROR: rearme manual obligatorio.'); return; }
  const s = sensorReady();
  if (s) { noArmar(s); return; }
  if ($('chk-local').checked) {
    if (controller.start(STATES.LOCAL, localSender)) ui.log('Habilitación mantenida: modo LOCAL. Lleva el teléfono a neutral.', 'ok');
    return;
  }
  const motivo = realReady();
  if (motivo) { noArmar(motivo); return; }
  if (controller.start(STATES.ARMADO, restSender)) ui.log(`Habilitación mantenida: envío REAL a la unidad ${app.vehicleId}. Lleva el teléfono a neutral.`, 'warn');
}
/** No se pudo armar: se avisa en el propio botón (la consola queda lejos en el teléfono). */
function noArmar(motivo) {
  ui.log(`No se armó: ${motivo}`, 'warn');
  ui.setValue('hold-hint', motivo);
  ui.nudgeHold();
}
function soltar(motivo = 'habilitación soltada') {
  if (!app.holding) return;
  app.holding = false;
  const { mode } = controller.getState();
  if (mode === STATES.LOCAL || mode === STATES.ARMADO) controller.disarm(motivo);
  refreshHold();
}

const btnHold = $('btn-hold');
btnHold.addEventListener('pointerdown', (ev) => {
  if (ev.pointerType === 'mouse' && ev.button !== 0) return;
  ev.preventDefault();
  try { btnHold.setPointerCapture(ev.pointerId); } catch { /* */ }
  armar();
});
for (const tipo of ['pointerup', 'pointercancel', 'lostpointercapture']) btnHold.addEventListener(tipo, () => soltar());
btnHold.addEventListener('contextmenu', (ev) => ev.preventDefault());
// Evita que la pulsación larga seleccione texto o abra el menú del navegador (iOS/Android).
btnHold.addEventListener('touchstart', (ev) => ev.preventDefault(), { passive: false });
document.addEventListener('selectstart', (ev) => { if (app.holding) ev.preventDefault(); });
btnHold.addEventListener('keydown', (ev) => {
  if ((ev.key === ' ' || ev.key === 'Enter') && !ev.repeat) { ev.preventDefault(); armar(); }
});
btnHold.addEventListener('keyup', (ev) => { if (ev.key === ' ' || ev.key === 'Enter') { ev.preventDefault(); soltar(); } });
btnHold.addEventListener('blur', () => soltar('habilitación perdió el foco'));
window.addEventListener('blur', () => soltar('ventana sin foco'));

$('btn-rearmar').addEventListener('click', () => {
  if (controller.reset()) {
    $('caja-error').hidden = true;
    ui.log('Rearme manual: control DESARMADO (los WebSockets no se tocan). Vuelve a mantener la habilitación.', 'ok');
  }
});

$('chk-local').addEventListener('change', () => {
  soltar('cambio de modo');
  if (controller.getState().mode !== STATES.DESARMADO && controller.getState().mode !== STATES.ERROR) controller.disarm('cambio de modo');
  ui.log($('chk-local').checked ? 'Modo local activado (simulado).' : 'Modo local desactivado: la habilitación enviará comandos REALES.', $('chk-local').checked ? 'info' : 'warn');
  refreshHold();
});

// Botones táctiles (mecanismos restantes del catálogo)
ui.renderTouchButtons(TOUCH_SYMBOLS.map((s) => ({ symbol: s, ...SYMBOLS[s] })), (symbol) => {
  if (controller.press(symbol)) return;
  // No se envió: se avisa en el propio botón de habilitación (la consola queda lejos en el teléfono).
  const { mode, activeSymbol } = controller.getState();
  const armed = mode === STATES.LOCAL || mode === STATES.ARMADO;
  ui.setValue('hold-hint', !armed ? `Para ${SYMBOLS[symbol].etiqueta}: mantén presionado este botón` : activeSymbol ? 'Vuelve a neutral antes de usar los botones' : 'Espera a que termine la orden en curso');
  ui.nudgeHold();
});

// ===== DETENER: botón y tecla Escape (prioridad inmediata) =====
async function detener(origen) {
  const { mode } = controller.getState();
  if (mode === STATES.LOCAL || mode === STATES.ARMADO) { controller.stop(origen); return; }
  if (app.session && app.vehicleId && !$('chk-local').checked) {
    ui.log(`DETENER (${origen}) directo a la API (control ${mode}).`, 'cmd');
    app.pendingRequest = { symbol: 'DETENER', at: performance.now() };
    try {
      const r = await api.stopVehicle(app.session.token, app.vehicleId);
      registrarRespuesta('DETENER', r);
      ui.setValue('v-http', `DETENER: ${describeResponse(r)}`);
      ui.log(`DETENER aceptado: ${describeResponse(r)}`, 'ok');
    } catch (error) {
      ui.log(`DETENER no confirmado: ${error.message}. No se puede afirmar que el vehículo se detuvo.`, 'err');
    } finally { app.pendingRequest = null; }
    return;
  }
  controller.stop(origen);
}
$('btn-stop').addEventListener('click', () => detener('botón DETENER'));
document.addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { ev.preventDefault(); detener('tecla Escape'); } });

// Ocultar la pantalla o salir: desarmar y DETENER (no se confía en el cierre de página para detener hardware).
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') soltar('pantalla oculta');
  if (document.visibilityState === 'hidden' && controller.getState().mode !== STATES.DESARMADO && controller.getState().mode !== STATES.ERROR) controller.disarm('pantalla oculta');
});
window.addEventListener('pagehide', () => soltar('página cerrada'));

// ===== Simulación local de escritorio =====
const sim = { timer: null, shake: null, frozen: false, nulls: 0 };
const simVal = (id) => Number($(id).value);
for (const [id, out] of [['sim-alpha', 'o-alpha'], ['sim-beta', 'o-beta'], ['sim-gamma', 'o-gamma']]) {
  $(id).addEventListener('input', () => ui.setValue(out, $(id).value));
}
$('chk-sim').addEventListener('change', () => {
  const on = $('chk-sim').checked;
  soltar('cambio de fuente de datos');
  if (on) {
    if (sensors.active) desactivarSensores('cambio a simulación');
    $('chk-local').checked = true; $('chk-local').disabled = true;
    sensors.startSimulation();
    resetInterpretacion();
    sim.timer = setInterval(simStep, 20);
    ui.setIndicator('sensores', 'warn', 'SIMULACIÓN');
    $('btn-calibrar').disabled = false;
    $('btn-sensores').disabled = true;
    ui.log('Simulación local de escritorio ACTIVADA: lecturas sintéticas, envío real bloqueado. Calibra para empezar.', 'warn');
  } else {
    clearInterval(sim.timer); sim.timer = null;
    $('chk-local').disabled = false;
    $('btn-sensores').disabled = false;
    desactivarSensores('simulación desactivada');
  }
  ui.setSimulation(on);
  refreshHold();
});

function simStep() {
  if (sim.frozen) return;
  if (sim.nulls > 0) { sim.nulls -= 1; sensors.pushSimulated({ alpha: null, beta: null, gamma: null }); return; }
  const alpha = simVal('sim-alpha'); const beta = simVal('sim-beta'); const gamma = simVal('sim-gamma');
  let a = 0;
  if (sim.shake) {
    const el = performance.now() - sim.shake.start;
    const seg = sim.shake.profile.find(([end]) => el <= end);
    if (seg) a = seg[1]; else sim.shake = null;
  }
  const up = worldUpInDevice(beta, gamma);
  const g = SHAKE_CONFIG.standardGravity;
  sensors.pushSimulated({
    alpha, beta, gamma,
    acc: { x: up.x * a, y: up.y * a, z: up.z * a },
    accG: { x: up.x * (a + g), y: up.y * (a + g), z: up.z * (a + g) }
  });
}
const perfil = {
  up: [[150, 8], [280, -6], [400, 0]],
  down: [[150, -8], [280, 7], [400, 0]],
  vibra: [[30, 8], [60, -8], [90, 8], [120, -8], [200, 0]]
};
$('sim-up').addEventListener('click', () => { sim.shake = { start: performance.now(), profile: perfil.up }; });
$('sim-down').addEventListener('click', () => { sim.shake = { start: performance.now(), profile: perfil.down }; });
$('sim-vibra').addEventListener('click', () => { sim.shake = { start: performance.now(), profile: perfil.vibra }; });
$('sim-neutral').addEventListener('click', () => {
  const n = app.neutral;
  $('sim-alpha').value = String(n?.alpha === null || !n ? 0 : Math.round(((n.alpha % 360) + 360) % 360));
  $('sim-beta').value = String(n ? Math.round(n.beta) : 40);
  $('sim-gamma').value = String(n ? Math.round(n.gamma) : 0);
  for (const [id, out] of [['sim-alpha', 'o-alpha'], ['sim-beta', 'o-beta'], ['sim-gamma', 'o-gamma']]) ui.setValue(out, $(id).value);
});
$('sim-null').addEventListener('click', () => { sim.nulls = 5; ui.log('Simulación: 5 lecturas null.', 'warn'); });
$('sim-freeze').addEventListener('click', () => {
  sim.frozen = !sim.frozen;
  $('sim-freeze').setAttribute('aria-pressed', String(sim.frozen));
  $('sim-freeze').textContent = sim.frozen ? 'Reanudar datos' : 'Congelar datos';
  ui.log(sim.frozen ? 'Simulación: datos congelados (prueba de datos obsoletos).' : 'Simulación: datos reanudados.', 'warn');
});

$('btn-limpiar').addEventListener('click', () => ui.clearLog());

// ===== WSS =====
let ws = { close() {}, connect() {}, simulateDrop() { return false; }, status: WS_STATUS.DESCONECTADO };
function crearWs(idVehiculo) {
  ws.close();
  ws = createWsClient({
    url: wsUrl(idVehiculo),
    vehicleId: idVehiculo,
    eventTypes: WS_EVENT_TYPES,
    reconnect: WS_RECONNECT,
    getTicket: () => (app.session ? api.getWsTicket(app.session.token, idVehiculo) : Promise.reject(new Error('sin sesión'))),
    onStatus: ({ status, detail }) => {
      app.wsStatus = status;
      const nivel = status === WS_STATUS.CONECTADO ? 'ok' : status === WS_STATUS.CONECTANDO ? 'warn' : status === WS_STATUS.ERROR ? 'err' : 'off';
      const texto = { conectado: 'Conectado', conectando: 'Conectando…', desconectado: 'Desconectado', error: 'Error' }[status];
      ui.setIndicator('wss', nivel, texto);
      if (detail) ui.log(`WSS ${texto.toLowerCase()}: ${detail}`, nivel === 'err' ? 'err' : 'info');
      else if (status === WS_STATUS.CONECTADO) ui.log(`WSS conectado a la unidad ${idVehiculo} (observador).`, 'ok');
      refreshHold();
    },
    onClose: ({ code, reason, intentional }) => {
      // Sin WSS no hay evento verificable: se desarma, se intenta DETENER por REST y se exige rearme.
      if (!intentional && controller.getState().mode === STATES.ARMADO) {
        app.holding = false;
        controller.fail(`WSS desconectado (cierre ${code}${reason ? ` · ${reason}` : ''})`);
      }
    },
    onEvent: onWsEvent
  });
  return ws;
}
$('btn-wss').addEventListener('click', () => { if (app.session && app.vehicleId) ws.connect(); });
$('btn-wss-caida').addEventListener('click', () => {
  ui.log('Prueba D: simulando caída del WSS…', 'warn');
  if (!ws.simulateDrop()) ui.log('No hay WSS abierto que cerrar.', 'warn');
});

// ===== Sesión =====
const loginForm = $('form-login');
loginForm.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const email = $('login-email'); const password = $('login-password'); const btn = $('btn-login');
  btn.disabled = true;
  try {
    const s = await api.login(email.value, password.value);
    password.value = '';
    iniciarSesion(s);
    ui.log(`Sesión iniciada: ${s.usuario.nombre} (${s.usuario.rol}).`, 'ok');
  } catch (error) {
    password.value = '';
    ui.log(`No se pudo iniciar sesión: ${error.message}`, 'err');
  } finally { btn.disabled = false; }
});
$('btn-logout').addEventListener('click', () => cerrarSesion('sesión cerrada por el usuario', true));
const selUnidad = $('sel-unidad');
selUnidad.addEventListener('change', () => elegirUnidad(Number(selUnidad.value)));

function iniciarSesion(s) {
  app.session = s;
  api.sessionStore.save(s);
  loginForm.hidden = true; $('sesion-activa').hidden = false;
  ui.setValue('sesion-usuario', `${s.usuario.nombre} · ${s.usuario.rol}`);
  programarRenovacion();
  cargarUnidades();
}

async function cargarUnidades() {
  try {
    const unidades = await api.listVehicles(app.session.token, app.session.usuario.rol);
    if (unidades.length === 0) {
      selUnidad.replaceChildren(new Option('Sin unidades asignadas', ''));
      selUnidad.disabled = true;
      ui.log('La cuenta no tiene unidades asignadas (la API responde 404 para unidades ajenas).', 'err');
      return;
    }
    selUnidad.disabled = false;
    selUnidad.replaceChildren(...unidades.map((u) => {
      const esp = u.dispositivo_conectado === null ? '' : u.dispositivo_conectado ? ' · ESP conectado' : ' · ESP desconectado';
      return new Option(`#${u.id_vehiculo} · ${u.nombre || 'sin nombre'}${u.tipo_unidad ? ` (${u.tipo_unidad})` : ''}${esp}`, String(u.id_vehiculo));
    }));
    const guardada = Number(sessionStorage.getItem(VEHICLE_KEY));
    const elegida = unidades.some((u) => u.id_vehiculo === guardada) ? guardada : unidades[0].id_vehiculo;
    selUnidad.value = String(elegida);
    elegirUnidad(elegida);
  } catch (error) {
    ui.log(`No se pudieron consultar las unidades: ${error.message}`, 'err');
    if (error.status === 401) cerrarSesion('La sesión no es válida. Inicia sesión de nuevo.');
  }
}

async function elegirUnidad(id) {
  if (!Number.isInteger(id) || id <= 0 || id === app.vehicleId) return;
  if (controller.getState().mode === STATES.ARMADO) await controller.disarm('cambio de unidad');
  app.vehicleId = id;
  sessionStorage.setItem(VEHICLE_KEY, String(id));
  app.catalogMap = null; restSender = null;
  ui.log(`Unidad seleccionada: #${id}.`, 'info');
  refreshHold();
  await cargarCatalogo();
  crearWs(id).connect();
}

async function cerrarSesion(motivo, avisarServidor = false) {
  if (controller.getState().mode === STATES.ARMADO) await controller.disarm(motivo);
  ws.close();
  clearTimeout(app.renewTimer);
  const token = app.session?.token;
  app.session = null; app.catalogMap = null; restSender = null; app.vehicleId = null;
  selUnidad.replaceChildren();
  api.sessionStore.clear();
  loginForm.hidden = false; $('sesion-activa').hidden = true;
  ui.setValue('sesion-catalogo', '—');
  if (avisarServidor && token) { try { await api.logout(token); } catch { /* la sesión vence sola */ } }
  ui.setIndicator('wss', 'off', 'Sin conectar');
  ui.log(motivo, 'info');
  refreshHold();
}

function programarRenovacion() {
  clearTimeout(app.renewTimer);
  const espera = Math.max(5000, app.session.expiraEn - Date.now() - RENEW_BEFORE_MS);
  app.renewTimer = setTimeout(async () => {
    try {
      const s = await api.renew(app.session.token);
      app.session = s; api.sessionStore.save(s);
      ui.log('Token renovado.', 'info');
      programarRenovacion();
    } catch (error) {
      cerrarSesion(`La sesión terminó (${error.message}). Inicia sesión de nuevo.`);
    }
  }, espera);
}

async function cargarCatalogo() {
  try {
    const idVehiculo = app.vehicleId;
    const catalogo = await api.getCatalog(app.session.token, idVehiculo);
    if (idVehiculo !== app.vehicleId) return;
    const { map, missing } = mapSymbolsToCatalog(SYMBOLS, catalogo);
    if (Object.keys(map).length === 0) throw new Error('ningún símbolo coincide con el catálogo de la unidad');
    app.catalogMap = map;
    restSender = createRestSender({
      execute: (id) => api.executeCommand(app.session.token, idVehiculo, id),
      stop: () => api.stopVehicle(app.session.token, idVehiculo),
      catalogMap: map
    });
    const total = Object.keys(SYMBOLS).length - 1;
    ui.setValue('sesion-catalogo', `${Object.keys(map).length}/${total} símbolos mapeados`);
    ui.log(`Catálogo real: ${catalogo.length} comandos de fábrica activos · ${catalogo.map((c) => `${c.codigo}=${c.nombre}`).join(', ')}`, 'ok');
    ui.log(`Mapa: ${Object.entries(map).map(([s, c]) => `${s}→id ${c.id_comando}`).join(', ')}`, 'info');
    if (missing.length) ui.log(`Sin comando en el catálogo (deshabilitado): ${missing.join(', ')}`, 'warn');
  } catch (error) {
    app.catalogMap = null;
    ui.setValue('sesion-catalogo', 'error');
    ui.log(`No se pudo cargar el catálogo: ${error.message}`, 'err');
    if (error.status === 401) cerrarSesion('La sesión no es válida. Inicia sesión de nuevo.');
  }
  refreshHold();
}

// ===== Diagnóstico real de API y RDS =====
async function revisarSalud() {
  try {
    const r = await api.checkApi();
    app.apiOk = true;
    ui.setIndicator('api', 'ok', `En línea${r.entorno ? ` (${r.entorno})` : ''}`);
  } catch (error) {
    if (app.apiOk) ui.log(`API no disponible: ${error.message}`, 'err');
    app.apiOk = false;
    ui.setIndicator('api', 'err', 'Sin conexión');
    if (controller.getState().mode === STATES.ARMADO) controller.fail(`API no disponible: ${error.message}`);
  }
  try {
    await api.checkRds();
    ui.setIndicator('rds', 'ok', 'Conectada');
  } catch (error) {
    // 503 = la API responde pero RDS no; sin red no se puede verificar.
    ui.setIndicator('rds', error.status === 503 ? 'err' : 'off', error.status === 503 ? 'Sin conexión' : 'Sin verificar');
  }
  refreshHold();
}
revisarSalud();
setInterval(revisarSalud, HEALTH_INTERVAL_MS);
window.addEventListener('offline', () => {
  ui.log('El navegador perdió la red.', 'err');
  app.apiOk = false; ui.setIndicator('api', 'err', 'Sin red');
  if (controller.getState().mode === STATES.ARMADO) controller.fail('pérdida de red (no se puede afirmar DETENER remoto)');
});
window.addEventListener('online', () => { ui.log('Red recuperada: el control sigue sin armar hasta el rearme manual.', 'info'); revisarSalud(); });

// ===== Arranque =====
{
  const s = api.sessionStore.load();
  if (s) { iniciarSesion(s); ui.log('Sesión restaurada de esta pestaña.', 'info'); }
}
refreshHold();
ui.log('Aplicación lista: DESARMADO y en modo local. Activa los sensores y calibra.', 'info');

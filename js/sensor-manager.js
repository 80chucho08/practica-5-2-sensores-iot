// Gestor de sensores inerciales (DeviceOrientationEvent + DeviceMotionEvent). Sin DOM de la interfaz:
// solo usa `window` (inyectable para pruebas). Se encarga de:
//  - comprobar contexto seguro (HTTPS/localhost) y disponibilidad de las APIs;
//  - pedir permisos con requestPermission (iOS 13+) DESDE un gesto del usuario;
//  - registrar y RETIRAR los listeners;
//  - normalizar cada lectura con marca de tiempo monotónica (performance.now) y ángulo de pantalla.
// Las lecturas se procesan localmente: nunca se transmiten.

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const num = (x) => (finite(x) ? x : null);
const vec = (v) => (v && finite(v.x) && finite(v.y) && finite(v.z) ? { x: v.x, y: v.y, z: v.z } : null);

/** Diagnóstico de soporte (no pide permisos). */
export function checkSupport(win = globalThis) {
  const secure = win.isSecureContext === true;
  const DOE = win.DeviceOrientationEvent;
  const DME = win.DeviceMotionEvent;
  return {
    secure,
    orientation: typeof DOE === 'function',
    motion: typeof DME === 'function',
    needsPermission: {
      orientation: typeof DOE?.requestPermission === 'function',
      motion: typeof DME?.requestPermission === 'function'
    }
  };
}

/**
 * Solicita permisos cuando el navegador lo exige. DEBE llamarse dentro de un gesto del usuario (click).
 * @returns {Promise<{orientation:string, motion:string}>} 'granted' | 'denied' | 'not-required' | 'unavailable' | 'error: …'
 */
export async function requestPermissions(win = globalThis) {
  const ask = async (Ctor) => {
    if (typeof Ctor !== 'function') return 'unavailable';
    if (typeof Ctor.requestPermission !== 'function') return 'not-required';
    try {
      const r = await Ctor.requestPermission();
      return r === 'granted' ? 'granted' : 'denied';
    } catch (error) {
      return `error: ${error?.message ?? error}`;
    }
  };
  // Se piden en paralelo para que ambas solicitudes conserven la activación del gesto del usuario (iOS).
  const [orientation, motion] = await Promise.all([ask(win.DeviceOrientationEvent), ask(win.DeviceMotionEvent)]);
  return { orientation, motion };
}

/** Ángulo actual de la pantalla en grados (0 | 90 | 180 | 270). */
export function currentScreenAngle(win = globalThis) {
  const a = win.screen?.orientation?.angle ?? win.orientation ?? 0;
  return ((Math.round(Number(a) || 0) % 360) + 360) % 360;
}

/** Normaliza un DeviceOrientationEvent (puro). */
export function normalizeOrientationEvent(ev, t, screenAngle) {
  return { t, alpha: num(ev?.alpha), beta: num(ev?.beta), gamma: num(ev?.gamma), absolute: ev?.absolute === true, screenAngle };
}

/** Normaliza un DeviceMotionEvent (puro). */
export function normalizeMotionEvent(ev, t) {
  const rr = ev?.rotationRate;
  return {
    t,
    acc: vec(ev?.acceleration),                       // m/s², sin gravedad (puede ser null)
    accG: vec(ev?.accelerationIncludingGravity),      // m/s², con gravedad
    rotationRate: rr && finite(rr.alpha) && finite(rr.beta) && finite(rr.gamma) ? { alpha: rr.alpha, beta: rr.beta, gamma: rr.gamma } : null, // °/s
    intervalMs: num(ev?.interval)
  };
}

/**
 * @param {object} o
 * @param {(e:{kind:'orientation'|'motion', orientation:object|null, motion:object|null, source:string}) => void} o.onSample
 * @param {Window} [o.win]
 * @param {() => number} [o.now]
 */
export function createSensorManager({ onSample, win = globalThis, now = () => performance.now() }) {
  let active = false;
  let source = 'ninguna';
  let lastOrientation = null;
  let lastMotion = null;
  const counts = { orientation: 0, motion: 0 };

  const emit = (kind) => onSample?.({ kind, orientation: lastOrientation, motion: lastMotion, source });

  const onOrientation = (ev) => {
    lastOrientation = normalizeOrientationEvent(ev, now(), currentScreenAngle(win));
    counts.orientation += 1;
    emit('orientation');
  };
  const onMotion = (ev) => {
    lastMotion = normalizeMotionEvent(ev, now());
    counts.motion += 1;
    emit('motion');
  };

  return {
    get active() { return active; },
    get source() { return source; },
    get counts() { return { ...counts }; },
    latest() { return { orientation: lastOrientation, motion: lastMotion, source }; },
    /** Registra los listeners reales. */
    start() {
      if (active) return;
      win.addEventListener('deviceorientation', onOrientation);
      win.addEventListener('devicemotion', onMotion);
      active = true; source = 'sensores'; lastOrientation = null; lastMotion = null;
      counts.orientation = 0; counts.motion = 0;
    },
    /** Retira los listeners y olvida las lecturas (no quedan datos obsoletos utilizables). */
    stop() {
      win.removeEventListener('deviceorientation', onOrientation);
      win.removeEventListener('devicemotion', onMotion);
      active = false; source = 'ninguna'; lastOrientation = null; lastMotion = null;
    },
    /** Simulación local de escritorio: inyecta lecturas sintéticas con el mismo formato. */
    startSimulation() {
      this.stop();
      active = true; source = 'simulación';
      counts.orientation = 0; counts.motion = 0;
    },
    pushSimulated({ alpha, beta, gamma, acc = null, accG = null }) {
      if (!active || source !== 'simulación') return;
      const t = now();
      lastOrientation = { t, alpha, beta, gamma, absolute: false, screenAngle: currentScreenAngle(win) };
      counts.orientation += 1;
      emit('orientation');
      lastMotion = { t, acc, accG, rotationRate: null, intervalMs: 20 };
      counts.motion += 1;
      emit('motion');
    }
  };
}

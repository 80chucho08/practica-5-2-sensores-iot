// Motor de sacudidas: PURO (sin DOM, sin red). Detecta una sacudida vertical (arriba / abajo) a partir
// de la aceleración LINEAL proyectada al eje vertical del mundo.
//
// Gesto: primera fase (aceleración ≥ umbral en un sentido) + frenado contrario dentro de la ventana.
// Arriba → la primera fase es positiva (hacia el cielo). El frenado NO es otra orden: tras reconocer el
// gesto se entra en bloqueo y se exige calma antes de volver a escuchar.
//
// Unidades: aceleración en m/s². Orientación en grados (W3C, marco del DISPOSITIVO, sin remapeo de pantalla).

const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const isVec = (v) => v && finite(v.x) && finite(v.y) && finite(v.z);
const RAD = Math.PI / 180;

/**
 * Vector "arriba" del mundo expresado en el marco del dispositivo: fila 3 de R = Rz(α)·Rx(β)·Ry(γ).
 * No depende de alpha. Plano boca arriba → (0,0,1); vertical en retrato → (0,1,0).
 */
export function worldUpInDevice(beta, gamma) {
  const cb = Math.cos(beta * RAD); const sb = Math.sin(beta * RAD);
  const cg = Math.cos(gamma * RAD); const sg = Math.sin(gamma * RAD);
  return { x: -cb * sg, y: sb, z: cb * cg };
}

/** Componente vertical (mundo) de un vector del dispositivo. */
export function verticalComponent(vec, beta, gamma) {
  const u = worldUpInDevice(beta, gamma);
  return vec.x * u.x + vec.y * u.y + vec.z * u.z;
}

/** Estimador de gravedad por paso bajo sobre accelerationIncludingGravity (pura). */
export function updateGravity(prev, accG, dtMs, tauMs) {
  if (!isVec(accG)) return prev ?? null;
  if (!prev || !(dtMs > 0)) return { x: accG.x, y: accG.y, z: accG.z };
  const k = 1 - Math.exp(-dtMs / tauMs);
  return { x: prev.x + k * (accG.x - prev.x), y: prev.y + k * (accG.y - prev.y), z: prev.z + k * (accG.z - prev.z) };
}

/**
 * Valida la gravedad con el teléfono quieto (se hace al calibrar). Determina el SIGNO de la convención
 * del navegador: en reposo la componente vertical de accelerationIncludingGravity debe valer ≈ +g
 * (W3C) o ≈ −g (algunas versiones antiguas de iOS). Si no se parece a ninguna, la sacudida se deshabilita.
 * @param {Array<{accG:{x,y,z}|null, beta:number, gamma:number}>} samples
 * @returns {{ok:true, sign:1|-1, magnitude:number} | {ok:false, reason:string}}
 */
export function validateGravity(samples, cfg) {
  const valid = (samples ?? []).filter((s) => isVec(s.accG) && finite(s.beta) && finite(s.gamma));
  if (valid.length < 5) return { ok: false, reason: 'accelerationIncludingGravity no disponible' };
  const verticals = valid.map((s) => verticalComponent(s.accG, s.beta, s.gamma));
  const mean = verticals.reduce((a, b) => a + b, 0) / verticals.length;
  const mag = Math.abs(mean);
  if (Math.abs(mag - cfg.standardGravity) > cfg.gravityTolMs2) {
    return { ok: false, reason: `gravedad no fiable: ${mean.toFixed(2)} m/s² (se esperaba ±${cfg.standardGravity.toFixed(2)})` };
  }
  return { ok: true, sign: mean > 0 ? 1 : -1, magnitude: mag };
}

/**
 * Aceleración lineal vertical de una muestra de movimiento (pura).
 * Usa `acceleration` (sin gravedad) si existe; si es null, accG − gravedad estimada.
 * @param {{t:number, acc:{x,y,z}|null, accG:{x,y,z}|null}} motion
 * @param {{beta:number, gamma:number}|null} orientation orientación VÁLIDA (marco del dispositivo)
 * @param {{ok:boolean, sign:1|-1}|null} gravityCal resultado de validateGravity
 * @param {{t:number, gravity:{x,y,z}}|null} prev estado del estimador
 */
export function linearVertical(motion, orientation, gravityCal, prev, cfg) {
  if (!orientation || !finite(orientation.beta) || !finite(orientation.gamma)) {
    return { value: null, source: 'sin orientación válida', state: prev };
  }
  if (!gravityCal?.ok) return { value: null, source: 'gravedad sin validar', state: prev };
  const { beta, gamma } = orientation;
  if (isVec(motion?.acc)) {
    return { value: gravityCal.sign * verticalComponent(motion.acc, beta, gamma), source: 'acceleration', state: prev };
  }
  if (isVec(motion?.accG)) {
    const dt = prev ? motion.t - prev.t : 0;
    const gravity = updateGravity(prev?.gravity ?? null, motion.accG, dt, cfg.gravityTauMs);
    const lin = { x: motion.accG.x - gravity.x, y: motion.accG.y - gravity.y, z: motion.accG.z - gravity.z };
    return { value: gravityCal.sign * verticalComponent(lin, beta, gamma), source: 'estimación de gravedad', state: { t: motion.t, gravity } };
  }
  return { value: null, source: 'sin datos de aceleración', state: prev };
}

export const SHAKE_PHASES = Object.freeze({ IDLE: 'IDLE', PHASE1: 'PHASE1', LOCKOUT: 'LOCKOUT' });
export const initialShakeState = () => ({ phase: SHAKE_PHASES.IDLE, dir: 0, t0: 0, peak: 0, until: 0 });

/**
 * Un paso de la máquina de sacudidas (pura).
 * @param {{phase:string, dir:number, t0:number, peak:number, until:number}} s estado
 * @param {{t:number, v:number|null}} input aceleración lineal vertical (m/s²) y tiempo monotónico (ms)
 * @param {object} cfg SHAKE_CONFIG
 * @param {object} gestureMap GESTURE_MAP
 * @returns {{state:object, event:null|{type:'START'|'SHAKE'|'REJECT', dir?:'UP'|'DOWN', symbol?:string, reason?:string, peak?:number, ms?:number}, busy:boolean}}
 */
export function stepShake(s, { t, v }, cfg, gestureMap) {
  const brake = cfg.thresholdMs2 * cfg.brakeRatio;
  const dirName = (d) => (d > 0 ? 'UP' : 'DOWN');
  const out = (state, event = null) => ({ state, event, busy: state.phase !== SHAKE_PHASES.IDLE });
  const lock = (ms) => ({ phase: SHAKE_PHASES.LOCKOUT, dir: 0, t0: 0, peak: 0, until: t + ms });

  switch (s.phase) {
    case SHAKE_PHASES.IDLE:
      if (!finite(v) || Math.abs(v) < cfg.thresholdMs2) return out(s);
      return out({ phase: SHAKE_PHASES.PHASE1, dir: Math.sign(v), t0: t, peak: Math.abs(v), until: 0 }, { type: 'START', dir: dirName(Math.sign(v)) });

    case SHAKE_PHASES.PHASE1: {
      const elapsed = t - s.t0;
      if (!finite(v)) return out(lock(cfg.rejectLockoutMs), { type: 'REJECT', reason: 'datos inválidos durante la sacudida' });
      if (elapsed < 0) return out(lock(cfg.rejectLockoutMs), { type: 'REJECT', reason: 'muestra atrasada' });
      if (Math.sign(v) === -s.dir && Math.abs(v) >= brake) {
        if (elapsed < cfg.windowMinMs) return out(lock(cfg.rejectLockoutMs), { type: 'REJECT', reason: `frenado a ${Math.round(elapsed)} ms (< ${cfg.windowMinMs} ms): vibración` });
        const dir = dirName(s.dir);
        return out(lock(cfg.lockoutMs), { type: 'SHAKE', dir, symbol: gestureMap.shake[dir], peak: s.peak, ms: Math.round(elapsed) });
      }
      if (elapsed > cfg.windowMaxMs) return out(lock(cfg.rejectLockoutMs), { type: 'REJECT', reason: `sin frenado en ${cfg.windowMaxMs} ms` });
      return out({ ...s, peak: Math.max(s.peak, Math.sign(v) === s.dir ? Math.abs(v) : 0) });
    }

    case SHAKE_PHASES.LOCKOUT:
      // Termina el bloqueo solo con calma: el rebote del frenado no inicia otra sacudida.
      if (t >= s.until && (!finite(v) || Math.abs(v) < brake)) return out(initialShakeState());
      return out(s);

    default:
      return out(initialShakeState());
  }
}

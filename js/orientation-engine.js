// Motor de orientación: PURO (sin DOM, sin red, sin estado global). Recibe muestras, calibración y
// configuración; devuelve ángulos relativos y un candidato de comando. Reutilizable en CONTROL.
//
// Convenciones W3C (DeviceOrientationEvent), en grados:
//   alpha ∈ [0, 360)  rotación alrededor de Z (vertical del mundo con el teléfono plano; antihorario +)
//   beta  ∈ [−180, 180) rotación alrededor de X (inclinación delante/atrás)
//   gamma ∈ [−90, 90)  rotación alrededor de Y (inclinación lateral)
// Son ángulos de orientación, no aceleraciones (m/s²) ni velocidades angulares (°/s).
// NO se promete ángulo físico exacto de la cabina: el ángulo del teléfono solo elige la dirección.

/** Normaliza a [−180, 180). */
export function normalizeAngle(deg) {
  const r = ((((deg + 180) % 360) + 360) % 360) - 180;
  return Object.is(r, -0) ? 0 : r;
}

/** Diferencia circular a − b en [−180, 180): cruza 359°/0° sin saltos. */
export function angleDiff(a, b) {
  return normalizeAngle(a - b);
}

const finite = (x) => typeof x === 'number' && Number.isFinite(x);

/** Ángulo de pantalla normalizado a 0 | 90 | 180 | 270 (cualquier otro valor → null). */
export function normalizeScreenAngle(angle) {
  if (!finite(angle)) return 0;
  const a = ((Math.round(angle) % 360) + 360) % 360;
  return [0, 90, 180, 270].includes(a) ? a : null;
}

/**
 * Lleva beta/gamma del marco del dispositivo al marco de la PANTALLA, para que "delante" y "lateral"
 * sigan siendo los del usuario si gira la pantalla. Aproximación válida para inclinaciones moderadas;
 * por eso un cambio de orientación de pantalla exige recalibrar (ver interpretOrientation).
 */
export function remapToScreen(beta, gamma, screenAngle) {
  switch (screenAngle) {
    case 90: return { beta: -gamma, gamma: beta };
    case 180: return { beta: -beta, gamma: -gamma };
    case 270: return { beta: gamma, gamma: -beta };
    default: return { beta, gamma };
  }
}

/** Valida una lectura de orientación. alpha puede faltar (algunos navegadores): se informa aparte. */
export function validateOrientation(o) {
  if (!o) return { ok: false, reason: 'sin lectura de orientación' };
  if (!finite(o.beta) || !finite(o.gamma)) return { ok: false, reason: 'beta/gamma nulos o inválidos' };
  if (o.beta < -180 || o.beta > 180 || o.gamma < -90 || o.gamma > 90) return { ok: false, reason: 'beta/gamma fuera de rango' };
  return { ok: true, alphaAvailable: finite(o.alpha) };
}

/** Media circular de ángulos en grados. */
export function circularMean(angles) {
  let s = 0; let c = 0;
  for (const a of angles) { s += Math.sin(a * Math.PI / 180); c += Math.cos(a * Math.PI / 180); }
  return normalizeAngle(Math.atan2(s, c) * 180 / Math.PI);
}

/**
 * Captura la orientación neutral a partir de muestras con el teléfono quieto.
 * @param {Array<{alpha:number|null, beta:number, gamma:number, screenAngle:number}>} samples
 * @param {{maxSpreadDeg:number, maxTiltDeg:number}} cfg
 * @returns {{ok:true, neutral:{alpha:number|null, beta:number, gamma:number, screenAngle:number}} | {ok:false, reason:string}}
 */
export function captureNeutral(samples, cfg) {
  const valid = (samples ?? []).filter((s) => validateOrientation(s).ok);
  if (valid.length < 5) return { ok: false, reason: 'muy pocas muestras válidas para calibrar' };
  const screen = valid[0].screenAngle ?? 0;
  if (valid.some((s) => (s.screenAngle ?? 0) !== screen)) return { ok: false, reason: 'la pantalla giró durante la calibración' };
  if (valid.some((s) => Math.abs(s.beta) > cfg.maxTiltDeg)) return { ok: false, reason: `teléfono demasiado vertical (|beta| > ${cfg.maxTiltDeg}°): inclínalo hacia ti` };
  const mapped = valid.map((s) => remapToScreen(s.beta, s.gamma, screen));
  const beta = mapped.reduce((a, s) => a + s.beta, 0) / mapped.length;
  const gamma = mapped.reduce((a, s) => a + s.gamma, 0) / mapped.length;
  const alphas = valid.filter((s) => finite(s.alpha)).map((s) => s.alpha);
  const alpha = alphas.length === valid.length ? circularMean(alphas) : null;
  const spread = Math.max(
    ...mapped.map((s) => Math.abs(s.beta - beta)),
    ...mapped.map((s) => Math.abs(s.gamma - gamma)),
    ...(alpha === null ? [0] : alphas.map((a) => Math.abs(angleDiff(a, alpha))))
  );
  if (spread > cfg.maxSpreadDeg) return { ok: false, reason: `el teléfono se movió durante la calibración (±${spread.toFixed(1)}°)` };
  return { ok: true, neutral: { alpha, beta, gamma, screenAngle: screen } };
}

/**
 * Ángulos relativos a la neutral, en el marco de la pantalla y con los signos de la configuración.
 * pitch > 0 = hacia delante · roll > 0 = a la derecha · yaw > 0 = izquierda (antihorario).
 */
export function relativeAngles(o, neutral, cfg) {
  const m = remapToScreen(o.beta, o.gamma, neutral.screenAngle);
  const yaw = finite(o.alpha) && finite(neutral.alpha) ? angleDiff(o.alpha, neutral.alpha) * cfg.yawSign : null;
  return {
    pitch: normalizeAngle(m.beta - neutral.beta) * cfg.pitchSign,
    roll: normalizeAngle(m.gamma - neutral.gamma) * cfg.rollSign,
    yaw
  };
}

/** Filtro paso bajo exponencial dependiente de dt (pura). Para yaw filtra la diferencia circular. */
export function smoothAngles(prev, rel, dtMs, tauMs) {
  if (!prev || !(dtMs > 0) || !(tauMs > 0)) return { ...rel };
  const k = 1 - Math.exp(-dtMs / tauMs);
  const lerp = (p, x) => (p === null || x === null ? x : p + k * (x - p));
  const yaw = prev.yaw === null || rel.yaw === null ? rel.yaw : normalizeAngle(prev.yaw + k * angleDiff(rel.yaw, prev.yaw));
  return { pitch: lerp(prev.pitch, rel.pitch), roll: lerp(prev.roll, rel.roll), yaw };
}

/** Dirección de un eje con zona muerta e histéresis: 'POS' | 'NEG' | null. */
export function axisDirection(value, prevDir, deadZone, hysteresis) {
  if (value === null || !finite(value)) return null;
  const dir = value > 0 ? 'POS' : 'NEG';
  const mag = Math.abs(value);
  if (mag >= deadZone) return dir;
  if (prevDir === dir && mag >= deadZone - hysteresis) return dir; // sigue activo hasta salir de la histéresis
  return null;
}

const makeCandidate = (kind, extra = {}) => ({ kind, reason: '', ...extra, key: `${kind}:${extra.symbol ?? ''}` });

/**
 * Interpreta una muestra. PURA: devuelve el nuevo estado en lugar de mutarlo.
 * @param {{t:number, alpha:number|null, beta:number|null, gamma:number|null, screenAngle:number|null}} sample
 * @param {{alpha:number|null, beta:number, gamma:number, screenAngle:number}|null} neutral calibración
 * @param {object} cfg ORIENTATION_CONFIG
 * @param {object} gestureMap GESTURE_MAP
 * @param {{t:number, filtered:object, dirs:object}|null} prev estado anterior (o null)
 * @returns {{candidate:object, rel:object|null, filtered:object|null, state:object|null}}
 */
export function interpretOrientation(sample, neutral, cfg, gestureMap, prev = null) {
  if (!neutral) return { candidate: makeCandidate('INVALID', { reason: 'sin calibración neutral' }), rel: null, filtered: null, state: null };
  const check = validateOrientation(sample);
  if (!check.ok) return { candidate: makeCandidate('INVALID', { reason: check.reason }), rel: null, filtered: null, state: null };
  if ((sample.screenAngle ?? 0) !== neutral.screenAngle) {
    return { candidate: makeCandidate('INVALID', { reason: 'cambió la orientación de pantalla: recalibra' }), rel: null, filtered: null, state: null };
  }
  const rel = relativeAngles(sample, neutral, cfg);
  const dt = prev ? sample.t - prev.t : 0;
  // Una muestra atrasada (dt ≤ 0) no se usa para filtrar: se reinicia el filtro con la muestra actual.
  const filtered = dt > 0 ? smoothAngles(prev.filtered, rel, dt, cfg.filterTauMs) : { ...rel };
  const prevDirs = prev?.dirs ?? {};
  const dirs = {
    pitch: axisDirection(filtered.pitch, prevDirs.pitch, cfg.deadZoneTrackDeg, cfg.hysteresisDeg),
    roll: axisDirection(filtered.roll, prevDirs.roll, cfg.deadZoneTrackDeg, cfg.hysteresisDeg),
    yaw: axisDirection(filtered.yaw, prevDirs.yaw, cfg.deadZoneCabinDeg, cfg.hysteresisDeg)
  };
  const state = { t: sample.t, filtered, dirs };

  if (Math.abs(filtered.pitch) > cfg.maxTiltDeg || Math.abs(filtered.roll) > cfg.maxTiltDeg) {
    return { candidate: makeCandidate('INVALID', { reason: `inclinación mayor a ${cfg.maxTiltDeg}°` }), rel, filtered, state };
  }
  const active = Object.entries(dirs).filter(([, d]) => d !== null);
  if (active.length === 0) return { candidate: makeCandidate('NEUTRAL', { reason: 'posición neutral' }), rel, filtered, state };
  if (active.length > 1) {
    const names = active.map(([axis, d]) => gestureMap[axis][d]).join(' + ');
    return { candidate: makeCandidate('CONFLICT', { reason: `conflicto: ${names}` }), rel, filtered, state };
  }
  const [axis, dir] = active[0];
  const symbol = gestureMap[axis][dir];
  return { candidate: makeCandidate('MOVE', { symbol, axis, reason: `${axis} ${dir}` }), rel, filtered, state };
}

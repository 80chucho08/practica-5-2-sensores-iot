// Filtro temporal, arbitraje y máquina de estados de seguridad. SIN DOM y SIN red: el envío (local
// simulado o REST real) se inyecta como "sender" (adaptador), así se reutiliza en CONTROL.
//
// Estados: DESARMADO · LOCAL (envío simulado) · ARMADO (envío real) · ENVIANDO (solicitud en vuelo) · ERROR.
// API: start(modo, sender) · update(entrada) · tick(t) · stop(motivo) · disarm(motivo) · press(símbolo)
//      · fail(motivo) · reset() · on(listener) · getState()
// Reglas:
//  - Solo hay envío mientras la habilitación se MANTIENE (start al presionar, disarm al soltar).
//  - Al armar se exige ver la posición neutral estable antes del primer comando (desenclavar).
//  - Un candidato debe ser estable `stableMs`; se envía UNA vez por transición, nunca por muestra.
//  - Un solo movimiento activo; cambio de dirección = DETENER y después el nuevo movimiento.
//  - Conflicto sostenido `conflictMs` o postura inválida: DETENER y exigir neutral.
//  - Datos inválidos u obsoletos (`staleMs`): desarmar (con DETENER).
//  - Sacudida en curso: inclinación/rotación suspendidas; si había movimiento, DETENER.
//    Sacudida reconocida: pulso = comando + DETENER a los `pulseMs`; después se exige neutral.
//  - DETENER es prioritario: invalida respuestas pendientes (se ignoran al llegar) y no se reanuda solo.
//  - Error de envío: intento de DETENER + ERROR; exige rearme manual (reset()).
//  - Una respuesta HTTP aceptada NO es ejecución física: aquí nunca se reporta como tal.

export const STATES = Object.freeze({
  DESARMADO: 'DESARMADO', LOCAL: 'LOCAL', ARMADO: 'ARMADO', ENVIANDO: 'ENVIANDO', ERROR: 'ERROR'
});

/** Adaptador de envío simulado (modo local): no usa red. */
export function createLocalSender(latencyMs = 100) {
  const wait = () => new Promise((r) => setTimeout(r, latencyMs));
  return {
    kind: 'local',
    async send(symbol, def) { await wait(); return { simulated: true, status: 'SIM', estado: 'simulado', codigo: def?.codigo }; },
    async stop() { await wait(); return { simulated: true, status: 'SIM', estado: 'simulado', codigo: 0 }; }
  };
}

/**
 * @param {object} o
 * @param {object} o.config CONTROL_CONFIG
 * @param {object} o.symbols SYMBOLS
 * @param {object} [o.sender]
 * @param {() => number} [o.now] reloj monotónico (ms)
 * @param {(fn:Function, ms:number) => any} [o.schedule]
 * @param {(id:any) => void} [o.cancel]
 */
export function createCommandController({
  config, symbols, sender = null, now = () => performance.now(),
  schedule = (fn, ms) => setTimeout(fn, ms), cancel = (id) => clearTimeout(id)
}) {
  const listeners = new Set();
  let mode = STATES.DESARMADO;
  let activeSender = sender;
  let activeSymbol = null;
  let inFlight = null;          // { symbol, gen }
  let stopPromise = null;
  let pulse = null;             // { symbol, timer }
  let generation = 0;
  let latched = true;
  let lastSampleAt = null;
  let cand = { key: null, since: 0, handled: false, data: null };
  let lastStableKey = null;

  const emit = (type, data = {}) => {
    const evt = { type, at: now(), ...data };
    for (const fn of listeners) { try { fn(evt); } catch { /* un listener no debe romper el control */ } }
  };
  const armed = () => mode === STATES.LOCAL || mode === STATES.ARMADO;
  const state = () => (mode === STATES.ARMADO && (inFlight || stopPromise) ? STATES.ENVIANDO : mode);
  const emitState = (reason = '') => emit('state', { state: state(), mode, activeSymbol, latched, pulse: pulse?.symbol ?? null, reason });
  // Un símbolo fuera del catálogo real de la unidad se ignora (no es un fallo de comunicación).
  const supported = (symbol) => typeof activeSender?.supports !== 'function' || activeSender.supports(symbol);
  const resetCandidate = () => { cand = { key: null, since: 0, handled: false, data: null }; lastStableKey = null; };

  function clearPulse() {
    if (pulse) { cancel(pulse.timer); pulse = null; }
  }

  function stopInternal(reason, { latch = true, force = true } = {}) {
    generation += 1; // invalida respuestas de solicitudes anteriores
    const hadActive = activeSymbol !== null || inFlight !== null || pulse !== null;
    clearPulse();
    activeSymbol = null;
    if (latch) latched = true;
    if (!armed() || !activeSender) {
      emit('stop', { reason, sent: false, detail: 'sin canal de envío habilitado' });
      emitState(reason);
      return Promise.resolve({ sent: false });
    }
    if (!force && !hadActive) { emitState(reason); return Promise.resolve({ sent: false }); }
    if (stopPromise) return stopPromise; // DETENER ya en curso: no se duplica
    const gen = generation;
    emit('stop', { reason, sent: true, hadActive });
    emitState(reason);
    stopPromise = (async () => {
      try {
        const res = await activeSender.stop(reason);
        emit('stop-response', { reason, ok: true, response: res, gen });
        return { sent: true, ok: true, response: res };
      } catch (error) {
        emit('error', { reason: `DETENER falló: ${error?.message ?? error}`, error });
        if (mode === STATES.ARMADO) mode = STATES.ERROR;
        return { sent: true, ok: false, error };
      } finally {
        stopPromise = null;
        emitState();
      }
    })();
    return stopPromise;
  }

  async function dispatch(symbol) {
    const def = symbols[symbol];
    const gen = generation;
    inFlight = { symbol, gen };
    if (def?.tipo === 'sostenido' || def?.tipo === 'pulso') activeSymbol = symbol; // un movimiento activo
    emit('request', { symbol, codigo: def?.codigo, tipo: def?.tipo });
    emitState();
    try {
      const res = await activeSender.send(symbol, def);
      if (gen !== generation) { emit('ignored', { symbol, reason: 'respuesta tardía tras DETENER', response: res }); return; }
      emit('response', { symbol, ok: true, response: res });
    } catch (error) {
      if (gen !== generation) { emit('ignored', { symbol, reason: 'error tardío tras DETENER', error }); return; }
      emit('response', { symbol, ok: false, error });
      fail(`envío de ${symbol} falló: ${error?.message ?? error}`);
    } finally {
      if (inFlight?.gen === gen && inFlight.symbol === symbol) inFlight = null;
      emitState();
    }
  }

  function startPulse(symbol) {
    dispatch(symbol);
    const gen = generation;
    pulse = {
      symbol,
      timer: schedule(() => {
        if (!pulse || gen !== generation) return;
        pulse = null;
        stopInternal(`fin del pulso de ${symbols[symbol]?.etiqueta ?? symbol} (${config.pulseMs} ms)`);
      }, config.pulseMs)
    };
    emitState(`pulso ${symbol}`);
  }

  function fail(reason) {
    const p = stopInternal(reason); // intenta DETENER si el canal sigue disponible
    mode = STATES.ERROR;
    emit('error', { reason });
    emitState(reason);
    return p;
  }

  function disarm(reason = 'desarmado') {
    if (!armed()) { clearPulse(); emitState(reason); return Promise.resolve({ sent: false }); }
    const p = stopInternal(reason);
    mode = STATES.DESARMADO;
    resetCandidate();
    emitState(reason);
    return p;
  }

  function handleShake(shake) {
    if (shake?.event?.type === 'SHAKE') {
      const symbol = shake.event.symbol;
      if (!symbols[symbol]) return true;
      if (!supported(symbol)) { latched = true; emit('ignored', { symbol, reason: 'no está en el catálogo de la unidad (gesto deshabilitado)' }); return true; }
      if (latched || inFlight || stopPromise || pulse) {
        emit('ignored', { symbol, reason: latched ? 'sacudida sin neutral previa' : 'hay una orden en curso' });
        return true;
      }
      if (activeSymbol) { stopInternal(`conflicto: sacudida con ${activeSymbol} activo`); return true; }
      emit('gesture', { kind: 'SHAKE', symbol, detail: shake.event });
      startPulse(symbol);
      latched = true; // tras el pulso se exige neutral
      return true;
    }
    // Intento descartado: también exige volver a neutral antes de cualquier otra orden.
    if (shake?.event?.type === 'REJECT') { latched = true; emitState(`sacudida descartada: ${shake.event.reason ?? ''}`); }
    if (shake?.busy) {
      // Suspende inclinación/rotación. El enclavamiento se aplica al TERMINAR el gesto (arriba), no al
      // empezar: si se enclavara aquí, la propia sacudida se descartaría por "sin neutral".
      if (!pulse && activeSymbol) stopInternal('sacudida en curso: inclinación/rotación suspendidas');
      resetCandidate();
      return true;
    }
    return false;
  }

  /**
   * Procesa una muestra interpretada.
   * @param {{t?:number, valid:boolean, reason?:string, orientation?:object, shake?:{busy:boolean, event:object|null}}} input
   */
  function update(input) {
    if (!input) return;
    const t = input.t ?? now();
    lastSampleAt = t;
    if (!armed()) return;
    if (!input.valid) { disarm(`datos de sensor inválidos: ${input.reason ?? 'sin detalle'}`); return; }
    if (pulse) return; // durante el pulso solo cuenta DETENER
    if (handleShake(input.shake)) return;

    const candidate = input.orientation;
    if (!candidate) return;
    if (candidate.key !== cand.key) cand = { key: candidate.key, since: t, handled: false, data: candidate };
    else cand.data = candidate;
    const elapsed = t - cand.since;

    if (candidate.kind === 'INVALID') {
      if (!cand.handled) { cand.handled = true; emit('gesture', { kind: 'INVALID', reason: candidate.reason }); stopInternal(candidate.reason, { force: false }); latched = true; emitState(candidate.reason); }
      return;
    }
    const need = candidate.kind === 'CONFLICT' ? config.conflictMs : config.stableMs;
    const stable = elapsed >= need;
    if (stable && lastStableKey !== candidate.key) { lastStableKey = candidate.key; emit('stable', { candidate }); }
    if (!stable) return;

    switch (candidate.kind) {
      case 'CONFLICT':
        if (!cand.handled) { cand.handled = true; stopInternal(candidate.reason, { force: false }); latched = true; emitState(candidate.reason); }
        return;
      case 'NEUTRAL':
        if (latched) { latched = false; emitState('neutral: listo para comandos'); }
        // Solo los movimientos (sostenido/pulso) se detienen en neutral; un toggle táctil en vuelo no.
        if (!cand.handled && activeSymbol) { cand.handled = true; stopInternal('posición neutral', { latch: false }); }
        return;
      case 'MOVE': {
        if (cand.handled || latched || inFlight || stopPromise || !activeSender) return;
        if (candidate.symbol === activeSymbol) { cand.handled = true; return; } // duplicado: no se reenvía
        if (!supported(candidate.symbol)) {
          cand.handled = true;
          emit('ignored', { symbol: candidate.symbol, reason: 'no está en el catálogo de la unidad (gesto deshabilitado)' });
          if (activeSymbol) stopInternal(`${candidate.symbol} no disponible`, { latch: false });
          return;
        }
        if (activeSymbol && config.stopBetweenDirections) { stopInternal(`cambio de dirección a ${candidate.symbol}`, { latch: false }); return; }
        cand.handled = true;
        dispatch(candidate.symbol);
        return;
      }
      default:
    }
  }

  return {
    on(fn) { listeners.add(fn); return () => listeners.delete(fn); },
    /** Arma en LOCAL o ARMADO (al presionar la habilitación). Desde ERROR no arma: hace falta reset(). */
    start(newMode, newSender = activeSender) {
      if (newMode !== STATES.LOCAL && newMode !== STATES.ARMADO) throw new Error(`modo inválido: ${newMode}`);
      if (mode === STATES.ERROR) { emit('ignored', { reason: 'en ERROR: rearme manual obligatorio' }); return false; }
      generation += 1;
      clearPulse();
      activeSender = newSender;
      mode = newMode; activeSymbol = null; inFlight = null; latched = true;
      resetCandidate();
      emitState(`armado en ${newMode}: lleva el teléfono a neutral`);
      return true;
    },
    update,
    /** Vigilancia de datos obsoletos: llamar periódicamente (también si no llegan muestras). */
    tick(t = now()) {
      if (!armed()) return;
      if (lastSampleAt === null || t - lastSampleAt > config.staleMs) {
        disarm(`sin datos de sensor por más de ${config.staleMs} ms`);
      }
    },
    /** Botón táctil (toggle): una vez, solo armado y sin movimiento activo. */
    press(symbol) {
      const def = symbols[symbol];
      if (!def || def.tipo !== 'toggle') return false;
      if (!supported(symbol)) { emit('ignored', { symbol, reason: 'no está en el catálogo de la unidad' }); return false; }
      if (!armed()) { emit('ignored', { symbol, reason: 'mantén presionada la habilitación' }); return false; }
      if (activeSymbol || inFlight || stopPromise || pulse) { emit('ignored', { symbol, reason: 'hay un movimiento u orden en curso' }); return false; }
      emit('gesture', { kind: 'TOUCH', symbol });
      dispatch(symbol);
      return true;
    },
    /** DETENER prioritario (botón o sistema). No desarma. */
    stop(reason = 'DETENER') { return stopInternal(reason); },
    disarm,
    fail,
    /** Rearme manual tras ERROR → DESARMADO. */
    reset() {
      if (mode !== STATES.ERROR) return false;
      generation += 1; clearPulse();
      mode = STATES.DESARMADO; activeSymbol = null; inFlight = null; latched = true;
      resetCandidate();
      emitState('rearme manual');
      return true;
    },
    getState() {
      return {
        state: state(), mode, activeSymbol, latched, inFlight: inFlight?.symbol ?? null,
        pulse: pulse?.symbol ?? null, candidate: cand.data, candidateSince: cand.since, stopping: stopPromise !== null
      };
    }
  };
}

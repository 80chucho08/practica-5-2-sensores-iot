import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCommandController, STATES } from '../js/command-controller.js';
import { CONTROL_CONFIG, SYMBOLS } from '../js/config.js';

const tick = () => new Promise((r) => setImmediate(r));

/** Sender falso: registra llamadas; resuelve al instante o cuando se indique. */
function fakeSender({ manual = false, failSend = false } = {}) {
  const calls = []; const pending = [];
  return {
    calls, pending,
    kind: 'fake',
    send(symbol) {
      calls.push(symbol);
      if (failSend) return Promise.reject(new Error('HTTP 500'));
      if (manual) return new Promise((res) => pending.push(() => res({ status: 202, estado: 'enviado' })));
      return Promise.resolve({ status: 202, estado: 'enviado' });
    },
    stop() { calls.push('DETENER'); return Promise.resolve({ status: 202, estado: 'enviado' }); }
  };
}

/** Planificador manual para el pulso. */
function fakeScheduler() {
  const jobs = [];
  return {
    jobs,
    schedule: (fn, ms) => { const j = { fn, ms, done: false }; jobs.push(j); return j; },
    cancel: (j) => { if (j) j.done = true; },
    flush() { for (const j of jobs) if (!j.done) { j.done = true; j.fn(); } }
  };
}

function setup(opts = {}) {
  const sender = fakeSender(opts);
  const sched = fakeScheduler();
  let t = 0;
  const c = createCommandController({ config: CONTROL_CONFIG, symbols: SYMBOLS, sender, now: () => t, schedule: sched.schedule, cancel: sched.cancel });
  const events = [];
  c.on((e) => events.push(e));
  const feed = (orientation, ms = 300, shake = { busy: false, event: null }) => {
    const end = t + ms;
    for (; t <= end; t += 20) c.update({ t, valid: true, orientation, shake });
  };
  return { c, sender, sched, events, feed, setT: (v) => { t = v; }, getT: () => t };
}
const N = { kind: 'NEUTRAL', key: 'NEUTRAL:' };
const M = (symbol) => ({ kind: 'MOVE', symbol, key: `MOVE:${symbol}` });
const C = { kind: 'CONFLICT', key: 'CONFLICT:', reason: 'conflicto' };

test('inicia DESARMADO: no envía nada sin habilitación', async () => {
  const { c, sender, feed } = setup();
  assert.equal(c.getState().state, STATES.DESARMADO);
  feed(N); feed(M('AVANZAR'));
  await tick();
  assert.deepEqual(sender.calls, []);
});

test('exige neutral tras armar; una sola solicitud por transición (sin ráfagas)', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.LOCAL);
  feed(M('AVANZAR'));              // enclavado: sin neutral previa
  await tick();
  assert.deepEqual(sender.calls, []);
  feed(N); feed(M('AVANZAR'), 1000);
  await tick();
  assert.deepEqual(sender.calls, ['AVANZAR']);
});

test('estabilidad 250 ms: un candidato breve no se envía', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.LOCAL); feed(N);
  feed(M('AVANZAR'), 200); feed(N);
  await tick();
  assert.deepEqual(sender.calls, []);
});

test('volver a neutral → DETENER; cambio de dirección → DETENER y luego el nuevo', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.LOCAL); feed(N);
  feed(M('AVANZAR')); await tick();
  feed(M('ORUGAS_DERECHA')); await tick();
  feed(M('ORUGAS_DERECHA')); await tick();
  feed(N); await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER', 'ORUGAS_DERECHA', 'DETENER']);
});

test('conflicto → DETENER y exige neutral', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.LOCAL); feed(N);
  feed(M('AVANZAR')); await tick();
  feed(C, 200); await tick();
  feed(M('AVANZAR')); await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER']);
  assert.equal(c.getState().latched, true);
});

test('datos inválidos → desarma con DETENER', async () => {
  const { c, sender, feed, getT } = setup();
  c.start(STATES.LOCAL); feed(N);
  feed(M('AVANZAR')); await tick();
  c.update({ t: getT(), valid: false, reason: 'beta null' });
  await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER']);
  assert.equal(c.getState().mode, STATES.DESARMADO);
});

test('datos obsoletos (tick sin muestras) → desarma', async () => {
  const { c, feed, getT } = setup();
  c.start(STATES.LOCAL); feed(N);
  c.tick(getT() + CONTROL_CONFIG.staleMs + 50);
  assert.equal(c.getState().mode, STATES.DESARMADO);
});

test('soltar habilitación → desarma y solicita DETENER', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.ARMADO); feed(N); feed(M('RETROCEDER')); await tick();
  await c.disarm('habilitación soltada');
  assert.deepEqual(sender.calls, ['RETROCEDER', 'DETENER']);
  assert.equal(c.getState().state, STATES.DESARMADO);
});

test('sacudida: pulso = comando + DETENER a los 500 ms; luego exige neutral', async () => {
  const { c, sender, sched, feed } = setup();
  c.start(STATES.LOCAL); feed(N);
  c.update({ t: 1000, valid: true, orientation: N, shake: { busy: true, event: { type: 'SHAKE', symbol: 'SUBIR_PALA' } } });
  await tick();
  assert.deepEqual(sender.calls, ['SUBIR_PALA']);
  assert.equal(sched.jobs[0].ms, CONTROL_CONFIG.pulseMs);
  sched.flush(); await tick();
  assert.deepEqual(sender.calls, ['SUBIR_PALA', 'DETENER']);
  assert.equal(c.getState().latched, true);
});

test('regresión: la fase 1 (busy) no enclava antes de reconocer la sacudida', async () => {
  const { c, sender, sched, feed, getT } = setup();
  c.start(STATES.LOCAL); feed(N);
  const t = getT();
  c.update({ t, valid: true, orientation: N, shake: { busy: true, event: { type: 'START', dir: 'UP' } } });
  c.update({ t: t + 60, valid: true, orientation: N, shake: { busy: true, event: null } });
  c.update({ t: t + 140, valid: true, orientation: N, shake: { busy: true, event: { type: 'SHAKE', symbol: 'SUBIR_PALA' } } });
  await tick(); sched.flush(); await tick();
  assert.deepEqual(sender.calls, ['SUBIR_PALA', 'DETENER']);
});

test('regresión: sacudida descartada exige neutral antes de la siguiente orden', async () => {
  const { c, sender, feed, getT } = setup();
  c.start(STATES.LOCAL); feed(N);
  c.update({ t: getT(), valid: true, orientation: N, shake: { busy: true, event: { type: 'REJECT', reason: 'vibración' } } });
  c.update({ t: getT() + 20, valid: true, orientation: N, shake: { busy: false, event: { type: 'SHAKE', symbol: 'BAJAR_PALA' } } });
  await tick();
  assert.deepEqual(sender.calls, []);
});

test('regresión: un toggle en vuelo no provoca DETENER por neutral', async () => {
  const { c, sender, feed } = setup({ manual: true });
  c.start(STATES.LOCAL); feed(N);
  c.press('LUZ');
  feed(N, 400);
  sender.pending[0](); await tick();
  assert.deepEqual(sender.calls, ['LUZ']);
});

test('sacudida en curso suspende la inclinación y detiene el movimiento activo', async () => {
  const { c, sender, feed } = setup();
  c.start(STATES.LOCAL); feed(N); feed(M('AVANZAR')); await tick();
  feed(M('AVANZAR'), 100, { busy: true, event: null }); await tick();
  feed(M('AVANZAR'), 400, { busy: true, event: null }); await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER']);
});

test('sacudida sin neutral previa se ignora', async () => {
  const { c, sender, events } = setup();
  c.start(STATES.LOCAL);
  c.update({ t: 10, valid: true, orientation: N, shake: { busy: true, event: { type: 'SHAKE', symbol: 'BAJAR_PALA' } } });
  await tick();
  assert.deepEqual(sender.calls, []);
  assert.ok(events.some((e) => e.type === 'ignored'));
});

test('DETENER prioritario: la respuesta tardía se ignora y no se reanuda', async () => {
  const { c, sender, events, feed } = setup({ manual: true });
  c.start(STATES.ARMADO); feed(N); feed(M('AVANZAR'));
  assert.equal(c.getState().state, STATES.ENVIANDO);
  c.stop('botón DETENER');
  sender.pending[0](); await tick();
  assert.ok(events.some((e) => e.type === 'ignored' && /tardía/.test(e.reason)));
  feed(M('AVANZAR')); await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER']);
});

test('error HTTP → ERROR; no rearma al presionar; reset() exige rearme manual', async () => {
  const { c, sender, feed } = setup({ failSend: true });
  c.start(STATES.ARMADO); feed(N); feed(M('AVANZAR')); await tick(); await tick();
  assert.equal(c.getState().mode, STATES.ERROR);
  assert.ok(sender.calls.includes('DETENER'));
  assert.equal(c.start(STATES.ARMADO), false);
  assert.equal(c.reset(), true);
  assert.equal(c.getState().mode, STATES.DESARMADO);
});

test('botón táctil (toggle): solo armado y sin movimiento activo', async () => {
  const { c, sender, feed } = setup();
  assert.equal(c.press('LUZ'), false);
  c.start(STATES.LOCAL); feed(N);
  assert.equal(c.press('LUZ'), true); await tick();
  feed(M('AVANZAR')); await tick();
  assert.equal(c.press('LUZ'), false);
  assert.equal(c.press('AVANZAR'), false); // los movimientos no son botones
  assert.deepEqual(sender.calls, ['LUZ', 'AVANZAR']);
});

test('regresión: un gesto fuera del catálogo se ignora (sin ERROR) y detiene el movimiento previo', async () => {
  const { c, sender, events, feed } = setup();
  sender.supports = (s) => s !== 'RETROCEDER';
  c.start(STATES.ARMADO); feed(N);
  feed(M('AVANZAR')); await tick();
  feed(M('RETROCEDER')); await tick();
  assert.deepEqual(sender.calls, ['AVANZAR', 'DETENER']);
  assert.equal(c.getState().mode, STATES.ARMADO);
  assert.ok(events.some((e) => e.type === 'ignored' && e.symbol === 'RETROCEDER'));
});

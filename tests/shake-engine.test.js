import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  worldUpInDevice, verticalComponent, validateGravity, linearVertical, stepShake, initialShakeState, SHAKE_PHASES
} from '../js/shake-engine.js';
import { SHAKE_CONFIG as CFG, GESTURE_MAP } from '../js/config.js';

const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);
const G = CFG.standardGravity;

/** Corre un perfil [[ms, v], …] muestreado cada `step` ms; devuelve los eventos. */
function profile(points, step = 10) {
  let st = initialShakeState(); const events = []; let busyMax = false;
  for (let t = 0; t <= points.at(-1)[0]; t += step) {
    const seg = points.find(([end]) => t <= end);
    const r = stepShake(st, { t, v: seg[1] }, CFG, GESTURE_MAP);
    st = r.state; busyMax ||= r.busy;
    if (r.event) events.push({ ...r.event, t });
  }
  return { events, state: st, busyMax };
}

test('worldUpInDevice: plano y vertical', () => {
  const flat = worldUpInDevice(0, 0);
  near(flat.z, 1); near(flat.y, 0);
  const upright = worldUpInDevice(90, 0);
  near(upright.y, 1); near(upright.z, 0);
  near(verticalComponent({ x: 0, y: 0, z: 9.8 }, 0, 0), 9.8);
});

test('validateGravity: convención W3C (+g), invertida (−g) y no fiable', () => {
  const up = worldUpInDevice(40, 5);
  const at = (k) => Array.from({ length: 10 }, () => ({ accG: { x: up.x * k, y: up.y * k, z: up.z * k }, beta: 40, gamma: 5 }));
  assert.deepEqual({ ...validateGravity(at(G), CFG), magnitude: 0 }, { ok: true, sign: 1, magnitude: 0 });
  assert.equal(validateGravity(at(-G), CFG).sign, -1);
  assert.equal(validateGravity(at(3), CFG).ok, false);
  assert.equal(validateGravity([{ accG: null, beta: 0, gamma: 0 }], CFG).ok, false);
});

test('linearVertical: usa acceleration; sin ella estima gravedad; sin orientación → null', () => {
  const cal = { ok: true, sign: 1 };
  const o = { beta: 0, gamma: 0 };
  assert.equal(linearVertical({ t: 0, acc: { x: 0, y: 0, z: 6 }, accG: null }, o, cal, null, CFG).value, 6);
  let st = null;
  for (let t = 0; t <= 2000; t += 20) st = linearVertical({ t, acc: null, accG: { x: 0, y: 0, z: G } }, o, cal, st, CFG).state;
  const r = linearVertical({ t: 2020, acc: null, accG: { x: 0, y: 0, z: G + 7 } }, o, cal, st, CFG);
  assert.ok(r.value > 5 && r.value < 7, `estimado ${r.value}`);
  assert.equal(linearVertical({ t: 0, acc: { x: 0, y: 0, z: 6 } }, null, cal, null, CFG).value, null);
  assert.equal(linearVertical({ t: 0, acc: { x: 0, y: 0, z: 6 } }, o, { ok: false }, null, CFG).value, null);
});

test('sacudida arriba: fase positiva + frenado negativo → SUBIR_PALA una sola vez', () => {
  const { events } = profile([[40, 0], [180, 8], [300, -6], [500, 0], [1500, 0]]);
  const shakes = events.filter((e) => e.type === 'SHAKE');
  assert.equal(shakes.length, 1);
  assert.equal(shakes[0].symbol, 'SUBIR_PALA');
});

test('sacudida abajo → BAJAR_PALA; el frenado (positivo) no cuenta como subir', () => {
  const { events } = profile([[40, 0], [180, -8], [300, 7], [420, -3], [1500, 0]]);
  const shakes = events.filter((e) => e.type === 'SHAKE');
  assert.deepEqual(shakes.map((e) => e.symbol), ['BAJAR_PALA']);
});

test('sacudidas repetidas: el bloqueo de 800 ms evita contar el rebote', () => {
  // Rebote fuerte justo después del frenado (dentro del bloqueo): no genera otra orden.
  const { events } = profile([[40, 0], [180, 8], [300, -6], [420, 8], [520, -6], [2000, 0]]);
  assert.equal(events.filter((e) => e.type === 'SHAKE').length, 1);
});

test('sacudida tras el bloqueo sí se reconoce de nuevo', () => {
  const { events } = profile([[40, 0], [180, 8], [300, -6], [1200, 0], [1340, -8], [1460, 6], [2500, 0]]);
  assert.deepEqual(events.filter((e) => e.type === 'SHAKE').map((e) => e.symbol), ['SUBIR_PALA', 'BAJAR_PALA']);
});

test('vibración (frenado < 100 ms) → REJECT', () => {
  const { events } = profile([[40, 0], [70, 8], [100, -6], [600, 0]]);
  assert.equal(events.some((e) => e.type === 'SHAKE'), false);
  assert.ok(events.some((e) => e.type === 'REJECT' && /vibración/.test(e.reason)));
});

test('aceleración sin frenado (> 300 ms) → REJECT', () => {
  const { events } = profile([[40, 0], [500, 7], [900, 0]]);
  assert.equal(events.some((e) => e.type === 'SHAKE'), false);
  assert.ok(events.some((e) => e.type === 'REJECT'));
});

test('movimiento cotidiano bajo el umbral: sin eventos', () => {
  const pts = Array.from({ length: 100 }, (_, i) => [i * 20 + 20, Math.sin(i / 3) * 3]);
  const { events, busyMax } = profile(pts);
  assert.equal(events.length, 0);
  assert.equal(busyMax, false);
});

test('datos null durante la fase 1 → REJECT; busy mientras dura', () => {
  let st = initialShakeState();
  let r = stepShake(st, { t: 0, v: 8 }, CFG, GESTURE_MAP);
  assert.equal(r.busy, true);
  r = stepShake(r.state, { t: 20, v: null }, CFG, GESTURE_MAP);
  assert.equal(r.event.type, 'REJECT');
  assert.equal(r.state.phase, SHAKE_PHASES.LOCKOUT);
});

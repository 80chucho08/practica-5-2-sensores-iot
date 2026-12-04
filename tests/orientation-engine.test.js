import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeAngle, angleDiff, remapToScreen, captureNeutral, relativeAngles, axisDirection,
  interpretOrientation, circularMean, validateOrientation
} from '../js/orientation-engine.js';
import { ORIENTATION_CONFIG as CFG, GESTURE_MAP } from '../js/config.js';

const NEUTRAL = { alpha: 10, beta: 40, gamma: 0, screenAngle: 0 };
const s = (t, alpha, beta, gamma, screenAngle = 0) => ({ t, alpha, beta, gamma, screenAngle });
const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≈ ${b}`);

/** Alimenta una serie de muestras y devuelve el último resultado. */
function run(samples, neutral = NEUTRAL) {
  let prev = null; let r = null;
  for (const x of samples) { r = interpretOrientation(x, neutral, CFG, GESTURE_MAP, prev); prev = r.state; }
  return r;
}
const hold = (alpha, beta, gamma, ms = 600, step = 20) => Array.from({ length: ms / step }, (_, i) => s(i * step, alpha, beta, gamma));

test('normalizeAngle y angleDiff: rango −180…180 y cruce 359°/0°', () => {
  assert.equal(normalizeAngle(190), -170);
  assert.equal(normalizeAngle(-190), 170);
  assert.equal(normalizeAngle(360), 0);
  assert.equal(angleDiff(1, 359), 2);
  assert.equal(angleDiff(359, 1), -2);
  assert.equal(angleDiff(0, 180), -180);
});

test('circularMean cruza 0° sin promediar a 180°', () => {
  near(circularMean([358, 2, 0]), 0, 1e-6);
});

test('remapToScreen: transforma ejes al girar la pantalla', () => {
  assert.deepEqual(remapToScreen(10, 5, 0), { beta: 10, gamma: 5 });
  assert.deepEqual(remapToScreen(10, 5, 90), { beta: -5, gamma: 10 });
  assert.deepEqual(remapToScreen(10, 5, 180), { beta: -10, gamma: -5 });
  assert.deepEqual(remapToScreen(10, 5, 270), { beta: 5, gamma: -10 });
});

test('validateOrientation: null y fuera de rango', () => {
  assert.equal(validateOrientation({ alpha: null, beta: null, gamma: null }).ok, false);
  assert.equal(validateOrientation({ alpha: null, beta: 10, gamma: 0 }).alphaAvailable, false);
  assert.equal(validateOrientation({ alpha: 0, beta: 10, gamma: 120 }).ok, false);
});

test('captureNeutral: promedio, rechaza movimiento y teléfono vertical', () => {
  const ok = captureNeutral([s(0, 359, 40, 1), s(1, 1, 41, -1), s(2, 0, 39, 0), s(3, 359.5, 40, 0), s(4, 0.5, 40, 0)], { maxSpreadDeg: 3, maxTiltDeg: 75 });
  assert.equal(ok.ok, true);
  near(ok.neutral.alpha, 0, 0.5);
  near(ok.neutral.beta, 40, 1e-9);
  const moved = captureNeutral([s(0, 0, 40, 0), s(1, 0, 40, 0), s(2, 0, 50, 0), s(3, 0, 40, 0), s(4, 0, 40, 0)], { maxSpreadDeg: 3, maxTiltDeg: 75 });
  assert.equal(moved.ok, false);
  const upright = captureNeutral(Array.from({ length: 6 }, (_, i) => s(i, 0, 85, 0)), { maxSpreadDeg: 3, maxTiltDeg: 75 });
  assert.equal(upright.ok, false);
  assert.equal(captureNeutral([s(0, 0, null, 0)], { maxSpreadDeg: 3, maxTiltDeg: 75 }).ok, false);
});

test('relativeAngles: signos (delante = beta menor → pitch +)', () => {
  const r = relativeAngles(s(0, 30, 20, 15), NEUTRAL, CFG);
  assert.equal(r.pitch, 20);   // beta 40 → 20: inclinado hacia delante
  assert.equal(r.roll, 15);    // derecha
  assert.equal(r.yaw, 20);     // antihorario → izquierda
});

test('axisDirection: zona muerta e histéresis', () => {
  assert.equal(axisDirection(9, null, 10, 4), null);
  assert.equal(axisDirection(10, null, 10, 4), 'POS');
  assert.equal(axisDirection(7, 'POS', 10, 4), 'POS');   // dentro de la histéresis: sigue activo
  assert.equal(axisDirection(5, 'POS', 10, 4), null);    // sale
  assert.equal(axisDirection(-7, 'POS', 10, 4), null);   // otro sentido no hereda histéresis
});

test('neutral con ruido ±3° → NEUTRAL', () => {
  const noisy = Array.from({ length: 50 }, (_, i) => s(i * 20, 10 + Math.sin(i) * 3, 40 + Math.cos(i * 1.7) * 3, Math.sin(i * 2.3) * 3));
  assert.equal(run(noisy).candidate.kind, 'NEUTRAL');
});

test('inclinación delante/atrás → AVANZAR / RETROCEDER', () => {
  assert.equal(run(hold(10, 20, 0)).candidate.symbol, 'AVANZAR');
  assert.equal(run(hold(10, 60, 0)).candidate.symbol, 'RETROCEDER');
});

test('inclinación lateral → giro de orugas', () => {
  assert.equal(run(hold(10, 40, 15)).candidate.symbol, 'ORUGAS_DERECHA');
  assert.equal(run(hold(10, 40, -15)).candidate.symbol, 'ORUGAS_IZQUIERDA');
});

test('rotación horizontal: zona muerta de cabina 15°', () => {
  assert.equal(run(hold(22, 40, 0)).candidate.kind, 'NEUTRAL');           // 12° < 15°
  assert.equal(run(hold(30, 40, 0)).candidate.symbol, 'CABINA_IZQUIERDA');
  assert.equal(run(hold(350, 40, 0)).candidate.symbol, 'CABINA_DERECHA'); // −20°
});

test('cruce 359°/0° con neutral cerca de 0: sin saltos falsos', () => {
  const n = { ...NEUTRAL, alpha: 358 };
  const across = Array.from({ length: 40 }, (_, i) => s(i * 20, i % 2 ? 359 : 3, 40, 0)); // ±5° alrededor de 358/0
  assert.equal(run(across, n).candidate.kind, 'NEUTRAL');
  assert.equal(run(hold(20, 40, 0), n).candidate.symbol, 'CABINA_IZQUIERDA'); // 358 → 20 = +22°
});

test('dos ejes a la vez → CONFLICT', () => {
  const r = run(hold(10, 20, 20));
  assert.equal(r.candidate.kind, 'CONFLICT');
});

test('inclinación excesiva o null → INVALID', () => {
  assert.equal(run(hold(10, -30, 0)).candidate.kind, 'INVALID'); // 70° de inclinación relativa
  assert.equal(interpretOrientation(s(0, 10, null, 0), NEUTRAL, CFG, GESTURE_MAP).candidate.kind, 'INVALID');
  assert.equal(interpretOrientation(s(0, 10, 40, 0), null, CFG, GESTURE_MAP).candidate.kind, 'INVALID');
});

test('cambio de orientación de pantalla → INVALID (recalibrar)', () => {
  const r = interpretOrientation(s(0, 10, 40, 0, 90), NEUTRAL, CFG, GESTURE_MAP);
  assert.equal(r.candidate.kind, 'INVALID');
  assert.match(r.candidate.reason, /recalibra/);
});

test('sin alpha: el eje de cabina queda deshabilitado, el resto funciona', () => {
  const n = { ...NEUTRAL, alpha: null };
  const r = run(hold(null, 20, 0), n);
  assert.equal(r.rel.yaw, null);
  assert.equal(r.candidate.symbol, 'AVANZAR');
});

test('muestra atrasada (dt ≤ 0) reinicia el filtro sin romper', () => {
  let r = interpretOrientation(s(100, 10, 40, 0), NEUTRAL, CFG, GESTURE_MAP);
  r = interpretOrientation(s(50, 10, 20, 0), NEUTRAL, CFG, GESTURE_MAP, r.state);
  assert.equal(r.candidate.symbol, 'AVANZAR');
});

test('filtro: un pico de una sola muestra no supera la zona muerta', () => {
  const series = [...hold(10, 40, 0, 200), s(200, 10, 25, 0), s(220, 10, 40, 0), s(240, 10, 40, 0)];
  let prev = null; let kinds = new Set();
  for (const x of series) { const r = interpretOrientation(x, NEUTRAL, CFG, GESTURE_MAP, prev); prev = r.state; kinds.add(r.candidate.kind); }
  assert.deepEqual([...kinds], ['NEUTRAL']);
});

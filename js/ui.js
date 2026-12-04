// Capa de interfaz: SOLO DOM. Todo texto (incluidos mensajes remotos) se escribe con textContent.
import { LOG_MAX_LINES, ORIENTATION_CONFIG } from './config.js';

const $ = (id) => document.getElementById(id);
const fmt = (x, d = 1, unit = '') => (typeof x === 'number' && Number.isFinite(x) ? `${x.toFixed(d)}${unit}` : '—');
const signed = (x, d = 1) => (typeof x === 'number' && Number.isFinite(x) ? `${x >= 0 ? '+' : ''}${x.toFixed(d)}` : '—');

function hora() {
  const d = new Date();
  return `${d.toLocaleTimeString('es-MX', { hour12: false })}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

/** Dibuja marcas y zona muerta de la brújula una sola vez. */
function initGauges() {
  const ticks = $('compass-ticks');
  for (let a = 0; a < 360; a += 30) {
    const l = document.createElementNS('http://www.w3.org/2000/svg', 'line');
    const r = (a * Math.PI) / 180;
    l.setAttribute('x1', String(Math.sin(r) * 48)); l.setAttribute('y1', String(-Math.cos(r) * 48));
    l.setAttribute('x2', String(Math.sin(r) * 54)); l.setAttribute('y2', String(-Math.cos(r) * 54));
    ticks.append(l);
  }
  const dz = ORIENTATION_CONFIG.deadZoneCabinDeg * Math.PI / 180;
  const R = 54;
  $('compass-dead').setAttribute('d', `M0 0 L${-Math.sin(dz) * R} ${-Math.cos(dz) * R} A${R} ${R} 0 0 1 ${Math.sin(dz) * R} ${-Math.cos(dz) * R} Z`);
  // Nivel: escala ±40° → ±54 px; zona muerta de orugas.
  const s = (ORIENTATION_CONFIG.deadZoneTrackDeg / 40) * 54;
  const dead = $('level-dead');
  dead.setAttribute('x', String(-s)); dead.setAttribute('y', String(-s));
  dead.setAttribute('width', String(2 * s)); dead.setAttribute('height', String(2 * s));
}

export function createUi() {
  initGauges();
  const consola = $('consola');

  return {
    log(msg, level = 'info') {
      const li = document.createElement('li');
      const t = document.createElement('time'); t.textContent = hora();
      const span = document.createElement('span'); span.textContent = String(msg); span.className = `l-${level}`;
      li.append(t, span);
      consola.append(li);
      while (consola.children.length > LOG_MAX_LINES) consola.firstElementChild.remove();
      consola.scrollTop = consola.scrollHeight;
    },
    clearLog() { consola.replaceChildren(); },
    setValue(id, text) { const el = $(id); if (el) el.textContent = String(text); },
    setControlState(state) { const b = $('estado-control'); b.dataset.state = state; b.textContent = state; },
    setIndicator(name, level, text) {
      const el = $(`ind-${name}`); if (!el) return;
      el.dataset.level = level;
      el.querySelector('b').textContent = text;
    },
    // El botón NUNCA se deshabilita: un botón `disabled` no recibe el toque y el navegador lo trata
    // como pulsación larga sobre el texto de atrás. Si falta algo, se indica con aria-disabled y la pista.
    setHold({ enabled, holding, reason }) {
      const b = $('btn-hold');
      b.setAttribute('aria-disabled', String(!enabled));
      b.classList.toggle('holding', holding);
      b.setAttribute('aria-pressed', String(holding));
      b.querySelector('.hold-label').textContent = holding ? 'HABILITADO · suelta para detener' : 'Mantener para mover';
      $('hold-hint').textContent = reason;
      $('txt-arm').textContent = reason;
      document.body.classList.toggle('holding', holding);
    },
    /** Sacude el botón para indicar que no se pudo armar. */
    nudgeHold() {
      const b = $('btn-hold');
      b.classList.remove('nudge'); void b.offsetWidth; b.classList.add('nudge');
      navigator.vibrate?.(80);
    },
    renderTouchButtons(items, onPress) {
      const box = $('touch-buttons');
      box.replaceChildren(...items.map(({ symbol, etiqueta, codigo }) => {
        const b = document.createElement('button');
        b.type = 'button'; b.className = 'btn btn-sm btn-outline-light';
        b.textContent = `${etiqueta} · ${codigo}`;
        b.dataset.symbol = symbol;
        b.setAttribute('aria-disabled', 'true');
        // pointerdown (no click): el navegador móvil no genera `click` para un segundo dedo mientras
        // otro sigue en la pantalla (el de la habilitación). Un pointerdown llega por cada dedo.
        b.addEventListener('pointerdown', (ev) => {
          if (ev.pointerType === 'mouse' && ev.button !== 0) return;
          ev.preventDefault();
          b.classList.add('pulsado'); setTimeout(() => b.classList.remove('pulsado'), 180);
          onPress(symbol);
        });
        b.addEventListener('touchstart', (ev) => ev.preventDefault(), { passive: false });
        b.addEventListener('contextmenu', (ev) => ev.preventDefault());
        // Teclado (Enter/Espacio) genera click con detail 0; los toques ya se atendieron en pointerdown.
        b.addEventListener('click', (ev) => { if (ev.detail === 0) onPress(symbol); });
        return b;
      }));
    },
    setTouchEnabled(enabled, available = null) {
      // aria-disabled (no `disabled`): un botón deshabilitado no recibe el toque. press() ya rechaza si no procede.
      for (const b of $('touch-buttons').querySelectorAll('button')) {
        b.setAttribute('aria-disabled', String(!enabled || (available !== null && !available.has(b.dataset.symbol))));
      }
    },
    setCalibration(text, level = 'info') {
      const p = $('txt-calibracion');
      p.textContent = text;
      p.className = `small mb-0 ${level === 'ok' ? 'text-success' : level === 'err' ? 'text-danger' : level === 'warn' ? 'text-warning' : ''}`;
    },
    setCalibrationProgress(fraction) {
      const box = $('calib-progress');
      box.hidden = fraction === null;
      if (fraction === null) return;
      const pct = Math.round(Math.min(1, Math.max(0, fraction)) * 100);
      box.setAttribute('aria-valuenow', String(pct));
      box.firstElementChild.style.width = `${pct}%`;
    },
    setSimulation(on) {
      $('banner-sim').hidden = !on;
      $('sim-controles').hidden = !on;
    },
    /**
     * @param {object} d {orientation, motion, rel, vertical, verticalSource, hz, ageMs, activeAxis}
     */
    renderReadings(d) {
      const o = d.orientation; const m = d.motion; const rel = d.rel;
      $('r-alpha').textContent = fmt(o?.alpha, 1, '°');
      $('r-beta').textContent = fmt(o?.beta, 1, '°');
      $('r-gamma').textContent = fmt(o?.gamma, 1, '°');
      $('r-alpha-rel').textContent = `rel ${signed(rel?.yaw)}`;
      $('r-beta-rel').textContent = `rel ${signed(rel?.pitch)}`;
      $('r-gamma-rel').textContent = `rel ${signed(rel?.roll)}`;
      $('r-ax').textContent = fmt(m?.acc?.x, 2); $('r-ay').textContent = fmt(m?.acc?.y, 2); $('r-az').textContent = fmt(m?.acc?.z, 2);
      $('r-gx').textContent = `c/g ${fmt(m?.accG?.x, 2)}`; $('r-gy').textContent = `c/g ${fmt(m?.accG?.y, 2)}`; $('r-gz').textContent = `c/g ${fmt(m?.accG?.z, 2)}`;
      $('r-vert').textContent = fmt(d.vertical, 2);
      $('r-vert-src').textContent = d.verticalSource ?? '—';
      const rr = m?.rotationRate;
      $('r-rot').textContent = rr ? `${rr.alpha.toFixed(0)} ${rr.beta.toFixed(0)} ${rr.gamma.toFixed(0)}` : '—';
      $('r-hz').textContent = d.hz ? `${d.hz.toFixed(0)} Hz` : '—';
      $('r-age').textContent = `edad ${Number.isFinite(d.ageMs) ? `${Math.round(d.ageMs)} ms` : '—'}`;
      this.renderViz(o, rel, d.activeAxis);
    },
    /** Teléfono 3D, brújula y nivel. Con calibración muestra ángulos relativos; sin ella, absolutos. */
    renderViz(o, rel, activeAxis) {
      $('viz-modo').textContent = rel ? 'relativa a la neutral' : 'absoluta';
      const pitch = rel ? rel.pitch : (Number.isFinite(o?.beta) ? -(o.beta) : 0);
      const roll = rel ? rel.roll : (o?.gamma ?? 0);
      const yaw = rel ? (rel.yaw ?? 0) : (o?.alpha ?? 0);
      // pitch + = parte superior lejos del usuario; roll + = derecha; yaw + = antihorario.
      $('phone').style.transform = `rotateZ(${-yaw}deg) rotateX(${pitch}deg) rotateY(${roll}deg)`;
      // Atributo SVG (no CSS) para que el giro sea siempre alrededor del centro del viewBox.
      $('compass-needle').setAttribute('transform', `rotate(${(-yaw).toFixed(1)})`);
      const clamp = (x) => Math.max(-54, Math.min(54, (x / 40) * 54));
      const dot = $('level-dot');
      dot.setAttribute('transform', `translate(${clamp(roll).toFixed(1)} ${clamp(-pitch).toFixed(1)})`);
      dot.classList.toggle('active', activeAxis === 'pitch' || activeAxis === 'roll');
    }
  };
}

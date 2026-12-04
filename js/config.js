// Configuración central de la práctica 5.2. SIN SECRETOS: aquí no van tokens, contraseñas ni claves.
// Contratos REST/WSS del backend real (vehiculo_iot_api, OpenAPI v1.2.0), los mismos que verificó la 5.1.
// Los umbrales son valores iniciales AJUSTABLES: se afinan con el teléfono real (README → tabla de umbrales).

// ===== Backend existente (no se modifica; solo se consume) =====
export const API_BASE = 'https://vehiculo-iot-itp.duckdns.org';
export const SWAGGER_URL = `${API_BASE}/docs`;
// La unidad NO es fija: sale de las unidades visibles para la cuenta (la API responde 404 por una ajena).
export const wsUrl = (idVehiculo) => `${API_BASE.replace(/^http/, 'ws')}/ws/vehiculos/${encodeURIComponent(idVehiculo)}`;
const v = (id) => `/api/vehiculos/${encodeURIComponent(id)}`;
export const ROUTES = Object.freeze({
  apiHealth: '/',
  dbHealth: '/health/db',
  login: '/api/auth/login',
  renew: '/api/auth/renovar',
  logout: '/api/auth/logout',
  wsTicket: '/api/ws/ticket',
  myVehicles: '/api/mis-vehiculos',       // comprador / invitado: solo sus unidades
  allVehicles: '/api/vehiculos',          // admin
  catalog: (idVehiculo) => `${v(idVehiculo)}/comandos`,
  execute: (idVehiculo, idComando) => `${v(idVehiculo)}/comandos/${encodeURIComponent(idComando)}/ejecutar`,
  stop: (idVehiculo) => `${v(idVehiculo)}/detener`
});
export const VEHICLE_KEY = 'sensores-iot-unidad';  // última unidad elegida (sessionStorage)
export const SESSION_KEY = 'sensores-iot-sesion';  // sessionStorage: se borra al cerrar la pestaña
export const REQUEST_TIMEOUT_MS = 8000;
// El backend espera el ACK del firmware hasta 3 s: DETENER debe esperar más para no marcar ERROR en falso.
export const STOP_TIMEOUT_MS = 4500;
export const HEALTH_INTERVAL_MS = 30000;
export const RENEW_BEFORE_MS = 5 * 60 * 1000;
// Reconexión WSS: espera creciente con límite. Nunca reenvía comandos al reconectar.
export const WS_RECONNECT = Object.freeze({ baseMs: 1000, maxMs: 15000, maxAttempts: 6 });
export const WS_EVENT_TYPES = Object.freeze([
  'estado_inicial', 'dispositivo_estado', 'estado_actualizado', 'comando_individual', 'comando_individual_completado',
  'comando_demo', 'demo_iniciada', 'demo_completada', 'demo_cancelada', 'demo_error', 'reserva_finalizada', 'error'
]);

// ===== Símbolos → código del catálogo real (firmware wifi_excavadora) =====
// El id_comando real se obtiene del catálogo de la unidad (GET …/comandos) y se relaciona por CÓDIGO.
// tipo 'sostenido': el motor sigue hasta DETENER · 'toggle': pulso único · 'stop': ruta propia.
export const SYMBOLS = Object.freeze({
  AVANZAR: Object.freeze({ codigo: 12, tipo: 'sostenido', etiqueta: 'Avanzar' }),
  RETROCEDER: Object.freeze({ codigo: 10, tipo: 'sostenido', etiqueta: 'Retroceder' }),
  ORUGAS_IZQUIERDA: Object.freeze({ codigo: 4, tipo: 'sostenido', etiqueta: 'Orugas: girar a la izquierda' }),
  ORUGAS_DERECHA: Object.freeze({ codigo: 2, tipo: 'sostenido', etiqueta: 'Orugas: girar a la derecha' }),
  CABINA_IZQUIERDA: Object.freeze({ codigo: 11, tipo: 'sostenido', etiqueta: 'Cabina: girar a la izquierda' }),
  CABINA_DERECHA: Object.freeze({ codigo: 9, tipo: 'sostenido', etiqueta: 'Cabina: girar a la derecha' }),
  SUBIR_PALA: Object.freeze({ codigo: 1, tipo: 'pulso', etiqueta: 'Subir pala' }),
  BAJAR_PALA: Object.freeze({ codigo: 3, tipo: 'pulso', etiqueta: 'Bajar pala' }),
  // Mecanismos restantes del catálogo: solo con botón táctil (nunca por sensor).
  LUZ: Object.freeze({ codigo: 8, tipo: 'toggle', etiqueta: 'Luz (alternar)' }),
  SONIDO: Object.freeze({ codigo: 6, tipo: 'toggle', etiqueta: 'Sonido' }),
  VELOCIDAD_X2: Object.freeze({ codigo: 7, tipo: 'toggle', etiqueta: 'Velocidad ×2' }),
  CONTROL_ON_OFF: Object.freeze({ codigo: 5, tipo: 'toggle', etiqueta: 'Control ON/OFF' }),
  DETENER: Object.freeze({ codigo: 0, tipo: 'stop', etiqueta: 'DETENER (APAGAR_TODO)' })
});
// Botones táctiles que se muestran (el código 13, demo local del firmware, se excluye a propósito).
export const TOUCH_SYMBOLS = Object.freeze(['LUZ', 'SONIDO', 'VELOCIDAD_X2', 'CONTROL_ON_OFF']);

// ===== Mapa de gestos (eje relativo → símbolo) =====
export const GESTURE_MAP = Object.freeze({
  pitch: Object.freeze({ POS: 'AVANZAR', NEG: 'RETROCEDER' }),           // beta relativo (tras aplicar signo)
  roll: Object.freeze({ POS: 'ORUGAS_DERECHA', NEG: 'ORUGAS_IZQUIERDA' }), // gamma relativo
  yaw: Object.freeze({ POS: 'CABINA_IZQUIERDA', NEG: 'CABINA_DERECHA' }),  // alpha relativo (antihorario +)
  shake: Object.freeze({ UP: 'SUBIR_PALA', DOWN: 'BAJAR_PALA' })
});

// ===== Orientación (valores iniciales ajustables) =====
export const ORIENTATION_CONFIG = Object.freeze({
  // Signos: verificar con el teléfono real. beta DISMINUYE al inclinar la parte superior lejos del usuario,
  // por eso pitchSign = −1 hace que "hacia delante" sea positivo (AVANZAR).
  pitchSign: -1,
  rollSign: 1,     // gamma crece al inclinar a la derecha
  yawSign: 1,      // alpha crece al girar en sentido antihorario visto desde arriba → izquierda
  deadZoneTrackDeg: 10,   // zona muerta de orugas (avance/retroceso y giro de orugas)
  deadZoneCabinDeg: 15,   // zona muerta de cabina (rotación horizontal)
  hysteresisDeg: 4,       // para salir de un eje activo hay que bajar de (zona muerta − histéresis)
  maxTiltDeg: 60,         // más allá: postura inválida (teléfono volteado / bloqueo cardán) → DETENER
  maxCalibrationTiltDeg: 75, // |beta| absoluta máxima para aceptar la neutral (cerca de 90° alpha/gamma son inestables)
  filterTauMs: 120        // filtro paso bajo exponencial (constante de tiempo)
});

// ===== Sacudidas (valores iniciales ajustables) =====
export const SHAKE_CONFIG = Object.freeze({
  thresholdMs2: 5,        // umbral de la primera fase (aceleración vertical lineal, m/s²)
  brakeRatio: 0.6,        // el frenado contrario debe superar thresholdMs2 · brakeRatio
  windowMinMs: 100,       // el frenado debe llegar entre 100 …
  windowMaxMs: 300,       // … y 300 ms tras el inicio de la primera fase
  lockoutMs: 800,         // bloqueo tras un gesto (el frenado y el rebote no cuentan como otra orden)
  rejectLockoutMs: 300,   // bloqueo corto tras un intento rechazado
  gravityTauMs: 400,      // estimación de gravedad por paso bajo si `acceleration` es null
  gravityTolMs2: 1.5,     // la gravedad validada debe medir 9.81 ± 1.5 m/s² en reposo
  standardGravity: 9.80665
});

// ===== Sensores =====
export const SENSOR_CONFIG = Object.freeze({
  staleMs: 300,           // sin muestras nuevas en este tiempo = datos obsoletos → DETENER
  calibrationMs: 1500,    // tiempo de captura de la neutral
  calibrationMaxSpreadDeg: 3, // dispersión máxima durante la captura (teléfono quieto)
  uiFps: 20               // refresco de lecturas en pantalla
});

// ===== Filtro temporal, arbitraje y seguridad =====
export const CONTROL_CONFIG = Object.freeze({
  stableMs: 250,          // un candidato debe mantenerse este tiempo para aceptarse
  conflictMs: 100,        // conflicto sostenido → DETENER
  pulseMs: 500,           // pulso simulado de pala: comando + DETENER a los 500 ms
  staleMs: SENSOR_CONFIG.staleMs,
  stopBetweenDirections: true,
  localLatencyMs: 120     // latencia simulada en modo local
});

export const LOG_MAX_LINES = 150;

export const CREDITS = Object.freeze({
  autor: 'Navarro Carbajal Jesus Alfonso',
  matricula: '22200964',
  practica: 'Práctica 5.2 · Electrónica sensorial para IoT',
  anio: 2026
});

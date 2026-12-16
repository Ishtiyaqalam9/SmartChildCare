/**
 * SmartChildCare Dashboard
 * - Reads telemetry from Blynk Cloud REST API
 * - Writes control pins (V10, V11, V12, V13) back to Blynk
 * - Polls on a configurable interval (default 3s)
 */
(() => {
  'use strict';

  // --------------------------------------------------
  // Config & storage
  // --------------------------------------------------
  const STORAGE_KEY = 'smartchildcare.blynk';
  const THEME_KEY = 'smartchildcare.theme';
  const DEFAULTS = {
    server: 'blynk.cloud',
    token: '',
    interval: 3
  };

  const ALLOWED_SERVERS = new Set([
    'blynk.cloud',
    'sgp1.blynk.cloud',
    'blr1.blynk.cloud',
    'fra1.blynk.cloud',
    'lon1.blynk.cloud',
    'ny3.blynk.cloud'
  ]);

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULTS };
      const parsed = JSON.parse(raw);
      return {
        server: ALLOWED_SERVERS.has(parsed.server) ? parsed.server : DEFAULTS.server,
        token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
        interval: normalizeInterval(parsed.interval)
      };
    } catch {
      return { ...DEFAULTS };
    }
  }

  function saveConfig(cfg) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  }

  function normalizeInterval(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULTS.interval;
    return Math.min(60, Math.max(2, Math.round(n)));
  }

  function isConfigured(cfg) {
    return Boolean(cfg.token && cfg.token.trim().length > 0);
  }

  // --------------------------------------------------
  // State
  // --------------------------------------------------
  let config = loadConfig();
  let pollTimer = null;
  let pollInFlight = false;
  let lastPollId = 0;
  let lastData = null;          // last known pin values (object with v0.. keys)
  let lastConnected = null;     // boolean or null
  let lastUpdated = null;       // Date
  let lastError = '';
  let prevSnapshot = null;      // for event log diffing
  let logEntries = [];
  const MAX_LOG = 80;

  // --------------------------------------------------
  // DOM helpers
  // --------------------------------------------------
  const $ = (id) => document.getElementById(id);
  const qsa = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const els = {
    connectionPill: $('connectionPill'),
    connectionDot: $('connectionDot'),
    connectionText: $('connectionText'),
    themeToggle: $('themeToggle'),
    settingsBtn: $('settingsBtn'),
    statusBanner: $('statusBanner'),
    statusIconWrap: $('statusIconWrap'),
    statusIcon: $('statusIcon'),
    statusTitle: $('statusTitle'),
    statusSub: $('statusSub'),
    metaWifi: $('metaWifi'),
    metaUpdated: $('metaUpdated'),
    metaHardware: $('metaHardware'),
    globalError: $('globalError'),
    envBadge: $('envBadge'),
    // settings
    settingsModal: $('settingsModal'),
    closeSettingsBtn: $('closeSettingsBtn'),
    cancelSettingsBtn: $('cancelSettingsBtn'),
    settingsForm: $('settingsForm'),
    serverInput: $('serverInput'),
    tokenInput: $('tokenInput'),
    intervalInput: $('intervalInput'),
    toggleTokenBtn: $('toggleTokenBtn'),
    settingsError: $('settingsError'),
    // controls
    controlFeedback: $('controlFeedback'),
    resetAlertsBtn: $('resetAlertsBtn'),
    clearLogBtn: $('clearLogBtn'),
    eventLog: $('eventLog'),
    logEmpty: $('logEmpty'),
    footerInterval: $('footerInterval')
  };

  // --------------------------------------------------
  // Theme
  // --------------------------------------------------
  function loadTheme() {
    const stored = localStorage.getItem(THEME_KEY);
    if (stored === 'light' || stored === 'dark') return stored;
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(THEME_KEY, theme);
    const label = theme === 'dark' ? 'Switch to light mode' : 'Switch to dark mode';
    els.themeToggle.setAttribute('aria-label', label);
    els.themeToggle.title = label;
  }

  function toggleTheme() {
    const current = document.documentElement.getAttribute('data-theme') || 'light';
    applyTheme(current === 'dark' ? 'light' : 'dark');
  }

  // --------------------------------------------------
  // Utilities
  // --------------------------------------------------
  function clamp(n, min, max) {
    return Math.min(max, Math.max(min, n));
  }

  function toNumber(value) {
    if (value === null || value === undefined || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }

  function fmtNumber(value, digits = 1) {
    const n = toNumber(value);
    if (n === null) return '--';
    // Keep integers clean, show decimals when needed
    if (Number.isInteger(n)) return String(n);
    return n.toFixed(digits);
  }

  function fmtTime(date) {
    if (!date) return 'Never';
    return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function pinValue(data, pin) {
    if (!data || typeof data !== 'object') return undefined;
    // Blynk getAll returns keys like "v0", "v1" ...
    const key = String(pin).toLowerCase();
    if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
    // Fallback: case-insensitive lookup
    const found = Object.keys(data).find((k) => k.toLowerCase() === key);
    return found ? data[found] : undefined;
  }

  function hasPin(data, pin) {
    return pinValue(data, pin) !== undefined;
  }

  function isPinOn(value) {
    // Blynk may return 1, "1", true
    return value === 1 || value === '1' || value === true;
  }

  function isPinOff(value) {
    return value === 0 || value === '0' || value === false;
  }

  function setText(id, text) {
    const el = $(id);
    if (el) el.textContent = text;
  }

  // --------------------------------------------------
  // Blynk API
  // --------------------------------------------------
  function buildUrl(path, params = {}) {
    const base = `https://${config.server}/external/api/${path}`;
    const url = new URL(base);
    url.searchParams.set('token', config.token.trim());
    for (const [k, v] of Object.entries(params)) {
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async function apiFetch(path, params = {}, options = {}) {
    const url = buildUrl(path, params);
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs || 10000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const res = await fetch(url, {
        method: 'GET',
        cache: 'no-store',
        signal: controller.signal,
        mode: 'cors'
      });
      const text = await res.text();
      let payload = text;
      try { payload = text ? JSON.parse(text) : null; } catch { /* keep as text */ }

      if (!res.ok) {
        const msg = extractApiError(payload, res.status);
        const err = new Error(msg);
        err.status = res.status;
        err.payload = payload;
        throw err;
      }
      return payload;
    } catch (err) {
      if (err.name === 'AbortError') {
        throw new Error('Request timed out. Check your network or Blynk server.');
      }
      // Network errors in browsers surface as TypeError
      if (err instanceof TypeError) {
        throw new Error('Network error. Check internet connection, server region, or CORS/browser restrictions.');
      }
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function extractApiError(payload, status) {
    if (payload && typeof payload === 'object') {
      if (payload.error && payload.error.message) return `Blynk error: ${payload.error.message}`;
      if (payload.message) return `Blynk error: ${payload.message}`;
    }
    if (typeof payload === 'string' && payload.trim()) {
      const trimmed = payload.trim();
      // Common Blynk responses
      if (/invalid token/i.test(trimmed)) return 'Invalid auth token. Check your device token in Settings.';
      if (/device.*not.*found/i.test(trimmed)) return 'Device not found for this token. Check the token and server region.';
      if (/limit/i.test(trimmed)) return 'Blynk rate limit reached. Try a longer polling interval.';
      return `Blynk error (${status}): ${trimmed.slice(0, 160)}`;
    }
    if (status === 400) return 'Bad request. Check token and server region.';
    if (status === 401 || status === 403) return 'Invalid or unauthorized token.';
    if (status === 404) return 'Device not found. Check token/server region.';
    if (status === 429) return 'Too many requests. Increase the polling interval.';
    return `Request failed (HTTP ${status}).`;
  }

  async function fetchAll() {
    return apiFetch('getAll');
  }

  async function fetchIsHardwareConnected() {
    const res = await apiFetch('isHardwareConnected');
    // Blynk returns true/false (sometimes as "true"/"false")
    if (res === true || res === 'true') return true;
    if (res === false || res === 'false') return false;
    // Unexpected response, treat cautiously
    return Boolean(res);
  }

  async function writePin(pin, value) {
    // pin like "V10" or "v10"
    const pinKey = String(pin).toUpperCase();
    const params = { [pinKey]: value };
    // API expects /update?token=...&V10=1
    return apiFetch('update', params);
  }

  // --------------------------------------------------
  // Rendering: connection / banner
  // --------------------------------------------------
  function setConnectionPill(state, text) {
    els.connectionDot.className = 'dot ' + (state || '');
    els.connectionText.textContent = text;
  }

  function showGlobalError(message) {
    if (!message) {
      els.globalError.textContent = '';
      els.globalError.classList.remove('show');
      els.globalError.setAttribute('aria-hidden', 'true');
      return;
    }
    els.globalError.textContent = message;
    els.globalError.classList.add('show');
    els.globalError.setAttribute('aria-hidden', 'false');
  }

  const STATUS_ICONS = {
    safe: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12 2.5 2.5 4.8-5.2"/>',
    warning: '<path d="M10.3 4.5 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3l-7.9-13.5a2 2 0 0 0-3.4 0Z"/><path d="M12 9v4"/><circle cx="12" cy="16.5" r="1" fill="currentColor" stroke="none"/>',
    danger: '<path d="M12 3 20.5 7.2V12c0 5.2-3.6 8.4-8.5 9.8-4.9-1.4-8.5-4.6-8.5-9.8V7.2L12 3Z"/><path d="M9.5 9.5 14.5 14.5M14.5 9.5 9.5 14.5"/>',
    emergency: '<path d="M12 3 20.5 7.2V12c0 5.2-3.6 8.4-8.5 9.8-4.9-1.4-8.5-4.6-8.5-9.8V7.2L12 3Z"/><path d="M12 7.5v4.5"/><circle cx="12" cy="15.2" r="1" fill="currentColor" stroke="none"/>',
    paused: '<circle cx="12" cy="12" r="9"/><path d="M10 8.5v7M14 8.5v7"/>',
    offline: '<path d="M3 3l18 18"/><path d="M2 8.5A16 16 0 0 1 22 8.5"/><path d="M5.5 12.2a11 11 0 0 1 13 0"/><path d="M9.2 15.8a5.5 5.5 0 0 1 5.6 0"/><circle cx="12" cy="19" r="1" fill="currentColor" stroke="none"/>',
    unknown: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'
  };

  function setBanner(kind, title, sub) {
    const cls = {
      safe: 'status-safe',
      warning: 'status-warning',
      danger: 'status-danger',
      emergency: 'status-emergency',
      paused: 'status-paused',
      offline: 'status-offline',
      unknown: 'status-unknown'
    }[kind] || 'status-unknown';

    els.statusBanner.className = 'status-banner ' + cls;
    els.statusTitle.textContent = title;
    els.statusSub.textContent = sub;
    els.statusIcon.innerHTML = STATUS_ICONS[kind] || STATUS_ICONS.unknown;
  }

  function computeBannerState(data, connected, configured, error) {
    if (!configured) {
      return { kind: 'unknown', title: 'Awaiting connection', sub: 'Open Settings and enter your Blynk server and device auth token to start monitoring.' };
    }
    if (error && !data) {
      return { kind: 'offline', title: 'Connection error', sub: error };
    }
    if (connected === false) {
      return { kind: 'offline', title: 'Device offline', sub: 'The Blynk Cloud reports this device is not connected. Check ESP32 power, WiFi, and the Blynk agent.' };
    }
    if (!data) {
      return { kind: 'unknown', title: 'Connecting…', sub: 'Fetching live data from Blynk Cloud.' };
    }

    const v6 = toNumber(pinValue(data, 'v6')); // safety status 0/1/2
    const v7 = toNumber(pinValue(data, 'v7')); // alert status
    const v9 = toNumber(pinValue(data, 'v9')); // emergency
    const v12 = toNumber(pinValue(data, 'v12')); // monitoring

    // Monitoring paused takes precedence as an operational state, but emergency still surfaces
    const monitoringPaused = isPinOff(pinValue(data, 'v12')) || v12 === 0;

    if (v9 === 1) {
      return { kind: 'emergency', title: 'EMERGENCY', sub: 'Fire or gas/smoke emergency reported by the device (V9). Check the child and the environment immediately.' };
    }
    if (monitoringPaused) {
      return { kind: 'paused', title: 'Monitoring Paused', sub: 'The monitoring master switch (V12) is OFF. Sensor readings may still update, but active monitoring is paused.' };
    }
    if (v6 === 2) {
      return { kind: 'danger', title: 'DANGER', sub: 'A dangerous condition is detected. Review the sensor cards below and respond immediately.' };
    }
    if (v6 === 1 || v7 === 1) {
      return { kind: 'warning', title: 'WARNING', sub: 'A warning condition needs attention. Check the highlighted sensors below.' };
    }
    if (v6 === 0) {
      return { kind: 'safe', title: 'SAFE', sub: 'All monitored conditions are within safe limits. Monitoring is active.' };
    }

    // Fallback when V6 not present: infer from known danger/warn pins
    const inferred = inferOverallFromPins(data);
    if (inferred === 'danger') return { kind: 'danger', title: 'DANGER', sub: 'A dangerous condition is detected. Review the sensor cards below.' };
    if (inferred === 'warning') return { kind: 'warning', title: 'WARNING', sub: 'A warning condition needs attention. Review the sensor cards below.' };
    return { kind: 'unknown', title: 'Status unknown', sub: 'Live data received, but safety status (V6) is not available.' };
  }

  function inferOverallFromPins(data) {
    const v0 = toNumber(pinValue(data, 'v0'));
    const v23 = toNumber(pinValue(data, 'v23'));
    const v2 = toNumber(pinValue(data, 'v2'));
    const v17 = toNumber(pinValue(data, 'v17'));
    const v19 = toNumber(pinValue(data, 'v19'));
    const v20 = toNumber(pinValue(data, 'v20'));
    const v21 = toNumber(pinValue(data, 'v21'));
    const v22 = toNumber(pinValue(data, 'v22'));
    const v3 = toNumber(pinValue(data, 'v3'));
    const v18 = toNumber(pinValue(data, 'v18'));
    const v9 = toNumber(pinValue(data, 'v9'));

    const danger = (v9 === 1) || (v0 !== null && v0 >= 45) || (v23 !== null && v23 >= 45) ||
      (v2 !== null && v2 >= 100) || (v17 === 1) || (v19 !== null && v19 > 0 && v19 <= 30) ||
      (v20 !== null && v20 >= 1800) || (v21 !== null && v21 >= 1800) || (v22 !== null && v22 >= 1800);
    if (danger) return 'danger';

    const warn = (v3 === 1) || (v18 === 1);
    if (warn) return 'warning';
    return 'safe';
  }

  // --------------------------------------------------
  // Rendering: sensor cards
  // --------------------------------------------------
  function setCardState(cardId, state) {
    const card = $(cardId);
    if (!card) return;
    card.classList.remove('state-safe', 'state-warn', 'state-danger');
    if (state) card.classList.add('state-' + state);
  }

  function setPill(id, text, tone) {
    const el = $(id);
    if (!el) return;
    el.textContent = text;
    el.className = 'status-pill ' + (tone || 'neutral');
  }

  function setBar(id, percent, level) {
    const el = $(id);
    if (!el) return;
    const pct = clamp(Number(percent) || 0, 0, 100);
    el.style.width = pct + '%';
    el.classList.remove('level-warn', 'level-danger');
    if (level) el.classList.add('level-' + level);
  }

  function renderEnvironment(data) {
    // V0: Room temp (DHT22)
    const v0 = toNumber(pinValue(data, 'v0'));
    setText('val-v0', fmtNumber(v0, 1));
    if (v0 === null) {
      setText('note-v0', 'No reading');
      setBar('bar-v0', 0);
      setCardState('card-v0', null);
    } else {
      const danger = v0 >= 45;
      const warn = !danger && v0 >= 38;
      setText('note-v0', danger ? 'High temperature danger' : warn ? 'Temperature elevated' : 'DHT22 sensor');
      // Scale 0-60°C for visual bar, mark at 45
      setBar('bar-v0', (v0 / 60) * 100, danger ? 'danger' : warn ? 'warn' : null);
      setCardState('card-v0', danger ? 'danger' : warn ? 'warn' : 'safe');
    }

    // V23: Probe temp (DS18B20)
    const v23raw = pinValue(data, 'v23');
    const v23 = toNumber(v23raw);
    const v23Missing = v23 === null || v23 === -127 || v23 === 85; // common DS18B20 error values
    if (v23Missing) {
      setText('val-v23', '--');
      setText('note-v23', v23raw === undefined ? 'No reading (probe may be absent)' : 'Probe disconnected / unavailable');
      setBar('bar-v23', 0);
      setCardState('card-v23', null);
    } else {
      const danger = v23 >= 45;
      const warn = !danger && v23 >= 38;
      setText('val-v23', fmtNumber(v23, 1));
      setText('note-v23', danger ? 'High probe temperature danger' : warn ? 'Temperature elevated' : 'DS18B20 waterproof probe');
      setBar('bar-v23', (v23 / 80) * 100, danger ? 'danger' : warn ? 'warn' : null);
      setCardState('card-v23', danger ? 'danger' : warn ? 'warn' : 'safe');
    }

    // V1: Humidity
    const v1 = toNumber(pinValue(data, 'v1'));
    setText('val-v1', fmtNumber(v1, 0));
    if (v1 === null) {
      setText('note-v1', 'No reading');
      setBar('bar-v1', 0);
      setCardState('card-v1', null);
    } else {
      setText('note-v1', v1 < 30 ? 'Dry air' : v1 > 60 ? 'Humid' : 'Comfortable range');
      setBar('bar-v1', v1, null);
      setCardState('card-v1', 'safe');
    }
  }

  function renderSafety(data) {
    // V18: Door
    const v18 = pinValue(data, 'v18');
    if (v18 === undefined) {
      setPill('pill-v18', 'Unknown', 'neutral');
      setText('note-v18', 'No data');
      setCardState('card-v18', null);
    } else if (isPinOn(v18)) {
      setPill('pill-v18', 'Open', 'warn');
      setText('note-v18', 'Door is open');
      setCardState('card-v18', 'warn');
    } else {
      setPill('pill-v18', 'Closed', 'safe');
      setText('note-v18', 'Door is closed');
      setCardState('card-v18', 'safe');
    }

    // V4: Motion
    const v4 = pinValue(data, 'v4');
    if (v4 === undefined) {
      setPill('pill-v4', 'Unknown', 'neutral');
      setText('note-v4', 'No data');
      setCardState('card-v4', null);
    } else if (isPinOn(v4)) {
      setPill('pill-v4', 'Motion detected', 'warn');
      setText('note-v4', 'Movement sensed by PIR');
      setCardState('card-v4', 'warn');
    } else {
      setPill('pill-v4', 'No motion', 'safe');
      setText('note-v4', 'No movement detected');
      setCardState('card-v4', 'safe');
    }

    // V19: Ultrasonic distance
    const v19 = toNumber(pinValue(data, 'v19'));
    if (v19 === null) {
      setText('val-v19', '--');
      setText('note-v19', 'No reading');
      setBar('bar-v19', 0);
      setCardState('card-v19', null);
    } else {
      setText('val-v19', fmtNumber(v19, 0));
      const danger = v19 > 0 && v19 <= 30;
      const warn = !danger && v19 > 0 && v19 <= 60;
      setText('note-v19', danger ? 'Obstacle very close' : warn ? 'Object nearby' : 'Clearance OK');
      // Show closer = more filled (inverted): 0cm => 100%, 200cm+ => 0%
      const proximityPct = v19 <= 0 ? 0 : clamp(((200 - v19) / 200) * 100, 0, 100);
      setBar('bar-v19', proximityPct, danger ? 'danger' : warn ? 'warn' : null);
      setCardState('card-v19', danger ? 'danger' : warn ? 'warn' : 'safe');
    }

    // V17: Water
    const v17 = pinValue(data, 'v17');
    if (v17 === undefined) {
      setPill('pill-v17', 'Unknown', 'neutral');
      setText('note-v17', 'No data');
      setCardState('card-v17', null);
    } else if (isPinOn(v17)) {
      setPill('pill-v17', 'Water detected', 'danger');
      setText('note-v17', 'Wetness / leak detected');
      setCardState('card-v17', 'danger');
    } else {
      setPill('pill-v17', 'Dry', 'safe');
      setText('note-v17', 'No water detected');
      setCardState('card-v17', 'safe');
    }

    // V2: Vibration
    const v2 = toNumber(pinValue(data, 'v2'));
    if (v2 === null) {
      setPill('pill-v2', 'Unknown', 'neutral');
      setText('note-v2', 'No data');
      setCardState('card-v2', null);
    } else if (v2 >= 100) {
      setPill('pill-v2', 'Detected', 'danger');
      setText('note-v2', 'Vibration/shock detected');
      setCardState('card-v2', 'danger');
    } else {
      setPill('pill-v2', 'None', 'safe');
      setText('note-v2', 'No vibration detected');
      setCardState('card-v2', 'safe');
    }

    // V3: Sound
    const v3 = pinValue(data, 'v3');
    if (v3 === undefined) {
      setPill('pill-v3', 'Unknown', 'neutral');
      setText('note-v3', 'No data');
      setCardState('card-v3', null);
    } else if (isPinOn(v3)) {
      setPill('pill-v3', 'Sound detected', 'warn');
      setText('note-v3', 'Noise trigger active');
      setCardState('card-v3', 'warn');
    } else {
      setPill('pill-v3', 'Quiet', 'safe');
      setText('note-v3', 'No sound trigger');
      setCardState('card-v3', 'safe');
    }
  }

  function renderAirQuality(data) {
    const mqPins = ['v20', 'v21', 'v22'];
    const present = mqPins.filter((p) => hasPin(data, p));
    const mqDisabled = $('mqDisabled');
    const mqCards = $('mqCards');

    if (present.length === 0) {
      mqDisabled.classList.remove('hidden');
      mqCards.classList.remove('show');
      mqCards.setAttribute('aria-hidden', 'true');
      // hide individual cards
      mqPins.forEach((p) => { const c = $('card-' + p); if (c) c.classList.remove('show'); });
      return;
    }

    mqDisabled.classList.add('hidden');
    mqCards.classList.add('show');
    mqCards.setAttribute('aria-hidden', 'false');

    const defs = {
      v20: { label: 'Chemical Gas (MQ135)', danger: 1800, max: 4095 },
      v21: { label: 'Smoke (MQ2)', danger: 1800, max: 4095 },
      v22: { label: 'Kitchen Gas (MQ5)', danger: 1800, max: 4095 }
    };

    mqPins.forEach((pin) => {
      const card = $('card-' + pin);
      if (!card) return;
      if (!hasPin(data, pin)) {
        card.classList.remove('show');
        return;
      }
      card.classList.add('show');
      const val = toNumber(pinValue(data, pin));
      const def = defs[pin];
      setText('val-' + pin, fmtNumber(val, 0));
      if (val === null) {
        setText('note-' + pin, 'No reading');
        setBar('bar-' + pin, 0);
        setCardState('card-' + pin, null);
      } else {
        const danger = val >= def.danger;
        const warn = !danger && val >= 1400;
        setText('note-' + pin, danger ? 'Danger threshold exceeded' : warn ? 'Elevated reading' : 'Reading normal');
        setBar('bar-' + pin, (val / def.max) * 100, danger ? 'danger' : warn ? 'warn' : null);
        setCardState('card-' + pin, danger ? 'danger' : warn ? 'warn' : 'safe');
      }
    });
  }

  function renderControls(data) {
    // V8 alert count
    const v8 = toNumber(pinValue(data, 'v8'));
    const v8El = $('val-v8');
    v8El.textContent = v8 === null ? '0' : String(Math.max(0, Math.round(v8)));
    v8El.classList.toggle('has-alerts', (v8 || 0) > 0);

    // Toggles V10, V11, V12
    syncToggle('toggle-v10', pinValue(data, 'v10'));
    syncToggle('toggle-v11', pinValue(data, 'v11'));
    syncToggle('toggle-v12', pinValue(data, 'v12'));
  }

  function syncToggle(id, value) {
    const btn = $(id);
    if (!btn) return;
    // Don't override a toggle the user is actively pressing
    if (btn.dataset.busy === '1') return;
    const on = isPinOn(value);
    const known = value !== undefined;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-checked', on ? 'true' : 'false');
    btn.disabled = !isConfigured(config);
    btn.title = !isConfigured(config) ? 'Configure Blynk in Settings to use controls' : (known ? (on ? 'On — click to turn off' : 'Off — click to turn on') : 'Unknown state — click to toggle');
  }

  function setToggleBusy(btn, busy) {
    btn.dataset.busy = busy ? '1' : '0';
    btn.classList.toggle('busy', busy);
    btn.disabled = busy || !isConfigured(config);
  }

  function showControlFeedback(message, type) {
    els.controlFeedback.textContent = message || '';
    els.controlFeedback.className = 'control-feedback' + (type ? ' ' + type : '');
    if (message) {
      clearTimeout(showControlFeedback._t);
      showControlFeedback._t = setTimeout(() => {
        if (els.controlFeedback.textContent === message) {
          els.controlFeedback.textContent = '';
          els.controlFeedback.className = 'control-feedback';
        }
      }, 4000);
    }
  }

  async function handleToggleClick(btn) {
    if (!isConfigured(config)) {
      openSettings('Enter your Blynk token to use controls.');
      return;
    }
    const pin = btn.dataset.pin; // e.g. V10
    const currentlyOn = btn.getAttribute('aria-checked') === 'true';
    const nextValue = currentlyOn ? 0 : 1;

    setToggleBusy(btn, true);
    showControlFeedback(`Updating ${pin}…`, null);

    try {
      await writePin(pin, nextValue);
      // Optimistically update local state
      if (!lastData) lastData = {};
      lastData[pin.toLowerCase()] = nextValue;
      btn.classList.toggle('on', nextValue === 1);
      btn.setAttribute('aria-checked', nextValue === 1 ? 'true' : 'false');
      setToggleBusy(btn, false);

      const name = controlName(pin);
      showControlFeedback(`${name} turned ${nextValue === 1 ? 'ON' : 'OFF'}.`, 'success');
      addLog(`${name} turned ${nextValue === 1 ? 'ON' : 'OFF'}`, 'info', `${pin}=${nextValue}`);

      // If monitoring toggled, refresh banner immediately
      if (pin === 'V12') {
        renderBannerAndMeta();
      }
    } catch (err) {
      setToggleBusy(btn, false);
      showControlFeedback(`Failed to update ${pin}: ${err.message}`, 'error');
      addLog(`Failed to update ${controlName(pin)}`, 'danger', err.message);
    }
  }

  async function handleResetAlerts() {
    if (!isConfigured(config)) {
      openSettings('Enter your Blynk token to use controls.');
      return;
    }
    const btn = els.resetAlertsBtn;
    btn.disabled = true;
    showControlFeedback('Resetting alert count…', null);
    try {
      await writePin('V13', 1);
      // V13 is a push button; reflect V8 reset optimistically
      if (!lastData) lastData = {};
      lastData.v13 = 1;
      lastData.v8 = 0;
      renderControls(lastData);
      showControlFeedback('Alert count reset command sent (V13=1).', 'success');
      addLog('Alert count reset requested', 'info', 'V13=1, V8→0');
    } catch (err) {
      showControlFeedback(`Failed to reset alerts: ${err.message}`, 'error');
      addLog('Alert reset failed', 'danger', err.message);
    } finally {
      btn.disabled = false;
    }
  }

  function controlName(pin) {
    return ({ V10: 'Buzzer', V11: 'Status LEDs', V12: 'Monitoring', V13: 'Alert reset' })[pin] || pin;
  }

  // --------------------------------------------------
  // Event log
  // --------------------------------------------------
  function addLog(message, level = 'info', detail = '') {
    const entry = {
      time: new Date(),
      message,
      level,
      detail
    };
    logEntries.unshift(entry);
    if (logEntries.length > MAX_LOG) logEntries.length = MAX_LOG;
    renderLog();
  }

  function renderLog() {
    const log = els.eventLog;
    // remove all except nothing; rebuild simple
    log.innerHTML = '';
    if (logEntries.length === 0) {
      const li = document.createElement('li');
      li.className = 'log-empty';
      li.id = 'logEmpty';
      li.textContent = 'No events yet. Events will appear when sensor states change.';
      log.appendChild(li);
      return;
    }

    for (const entry of logEntries) {
      const li = document.createElement('li');
      li.className = 'log-item';

      const time = document.createElement('span');
      time.className = 'log-time';
      time.textContent = entry.time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

      const dot = document.createElement('span');
      dot.className = 'log-dot ' + (entry.level || 'info');

      const msg = document.createElement('span');
      msg.className = 'log-msg';
      msg.innerHTML = '<strong>' + escapeHtml(entry.message) + '</strong>' + (entry.detail ? ' <span style="color:var(--ink-muted)">— ' + escapeHtml(entry.detail) + '</span>' : '');

      li.appendChild(time);
      li.appendChild(dot);
      li.appendChild(msg);
      log.appendChild(li);
    }
  }

  function clearLog() {
    logEntries = [];
    renderLog();
  }

  /**
   * Compare previous and current data snapshots and emit human-readable log entries.
   */
  function diffAndLog(prev, curr, prevConnected, currConnected) {
    if (!curr) return;

    // Connection transitions
    if (prevConnected !== null && currConnected !== prevConnected) {
      if (currConnected === true) addLog('Device connected', 'safe', 'Blynk reports hardware online');
      else if (currConnected === false) addLog('Device disconnected', 'danger', 'Blynk reports hardware offline');
    } else if (prevConnected === null && currConnected !== null) {
      addLog(currConnected ? 'Device is online' : 'Device is offline', currConnected ? 'safe' : 'danger', 'Initial status');
    }

    if (!prev) {
      // First successful fetch: log key active states
      summarizeInitialState(curr);
      return;
    }

    const checks = [
      { pin: 'v6', name: 'Safety status', map: { '0': ['Safe', 'safe'], '1': ['Warning', 'warn'], '2': ['Danger', 'danger'] } },
      { pin: 'v7', name: 'Alert status', map: { '0': ['Clear', 'safe'], '1': ['Active alert', 'warn'] } },
      { pin: 'v9', name: 'Emergency status', map: { '0': ['Normal', 'safe'], '1': ['FIRE/GAS EMERGENCY', 'danger'] } },
      { pin: 'v18', name: 'Door', map: { '0': ['Closed', 'info'], '1': ['Opened', 'warn'] } },
      { pin: 'v4', name: 'Motion', map: { '0': ['No motion', 'info'], '1': ['Motion detected', 'warn'] } },
      { pin: 'v17', name: 'Water/wetness', map: { '0': ['Dry', 'safe'], '1': ['Water detected', 'danger'] } },
      { pin: 'v2', name: 'Vibration', map: { '0': ['None', 'info'], '100': ['Detected', 'danger'] } },
      { pin: 'v3', name: 'Sound', map: { '0': ['Quiet', 'info'], '1': ['Sound detected', 'warn'] } },
      { pin: 'v10', name: 'Buzzer (device)', map: { '0': ['Disabled', 'info'], '1': ['Enabled', 'info'] } },
      { pin: 'v11', name: 'Status LEDs (device)', map: { '0': ['Disabled', 'info'], '1': ['Enabled', 'info'] } },
      { pin: 'v12', name: 'Monitoring', map: { '0': ['Paused', 'warn'], '1': ['Resumed', 'safe'] } }
    ];

    for (const c of checks) {
      const pv = normalizePinValue(pinValue(prev, c.pin));
      const cv = normalizePinValue(pinValue(curr, c.pin));
      if (cv === null || pv === cv) continue;
      const entry = c.map[String(cv)];
      if (entry) {
        addLog(`${c.name}: ${entry[0]}`, entry[1], `${c.pin.toUpperCase()} ${pv ?? '—'} → ${cv}`);
      } else {
        addLog(`${c.name} changed`, 'info', `${c.pin.toUpperCase()} ${pv ?? '—'} → ${cv}`);
      }
    }

    // Alert count
    const prevCount = toNumber(pinValue(prev, 'v8'));
    const currCount = toNumber(pinValue(curr, 'v8'));
    if (currCount !== null && prevCount !== currCount) {
      if (currCount > (prevCount ?? 0)) {
        addLog('Alert count increased', 'warn', `V8 ${prevCount ?? 0} → ${currCount}`);
      } else {
        addLog('Alert count decreased', 'info', `V8 ${prevCount ?? 0} → ${currCount}`);
      }
    }

    // Temperature danger transitions (edge-based to avoid spam)
    checkThresholdCross(prev, curr, 'v0', 45, 'Room temperature', '°C', 'danger', 'above');
    checkThresholdCross(prev, curr, 'v23', 45, 'Probe temperature', '°C', 'danger', 'above');
    // Distance danger: <= 30 is bad (only when > 0)
    checkDistanceDanger(prev, curr);
    // MQ thresholds
    checkThresholdCross(prev, curr, 'v20', 1800, 'Chemical gas (MQ135)', 'ADC', 'danger', 'above');
    checkThresholdCross(prev, curr, 'v21', 1800, 'Smoke (MQ2)', 'ADC', 'danger', 'above');
    checkThresholdCross(prev, curr, 'v22', 1800, 'Kitchen gas (MQ5)', 'ADC', 'danger', 'above');
  }

  function normalizePinValue(v) {
    if (v === undefined || v === null || v === '') return null;
    // normalize booleans/number-like strings for comparison
    if (v === true) return 1;
    if (v === false) return 0;
    const n = Number(v);
    if (Number.isFinite(n)) return n;
    return String(v);
  }

  function checkThresholdCross(prev, curr, pin, threshold, label, unit, level, direction) {
    const p = toNumber(pinValue(prev, pin));
    const c = toNumber(pinValue(curr, pin));
    if (c === null) return;
    if (p === null) {
      // first time seeing a value: only log if already in danger
      if (direction === 'above' && c >= threshold) addLog(`${label} is high`, level, `${c} ${unit} (>= ${threshold})`);
      return;
    }
    if (direction === 'above') {
      if (p < threshold && c >= threshold) addLog(`${label} crossed danger threshold`, level, `${c} ${unit} (>= ${threshold})`);
      else if (p >= threshold && c < threshold) addLog(`${label} returned below danger threshold`, 'safe', `${c} ${unit} (< ${threshold})`);
    }
  }

  function checkDistanceDanger(prev, curr) {
    const p = toNumber(pinValue(prev, 'v19'));
    const c = toNumber(pinValue(curr, 'v19'));
    if (c === null) return;
    const wasDanger = p !== null && p > 0 && p <= 30;
    const isDanger = c > 0 && c <= 30;
    if (!wasDanger && isDanger) addLog('Obstacle too close', 'danger', `Distance ${c} cm (<= 30 cm)`);
    else if (wasDanger && !isDanger) addLog('Obstacle distance safe', 'safe', `Distance ${c} cm`);
  }

  function summarizeInitialState(data) {
    const v9 = toNumber(pinValue(data, 'v9'));
    const v6 = toNumber(pinValue(data, 'v6'));
    const v12 = toNumber(pinValue(data, 'v12'));
    if (v9 === 1) addLog('Emergency is ACTIVE', 'danger', 'V9=1');
    else if (v6 === 2) addLog('Safety status: DANGER', 'danger', 'V6=2');
    else if (v6 === 1) addLog('Safety status: WARNING', 'warn', 'V6=1');
    else if (v6 === 0) addLog('Safety status: SAFE', 'safe', 'V6=0');
    if (v12 === 0) addLog('Monitoring is paused', 'warn', 'V12=0');
    addLog('Dashboard connected', 'info', `Server: ${config.server}`);
  }

  // --------------------------------------------------
  // Main render / poll
  // --------------------------------------------------
  function renderBannerAndMeta() {
    const banner = computeBannerState(lastData, lastConnected, isConfigured(config), lastError);
    setBanner(banner.kind, banner.title, banner.sub);

    // Meta: wifi
    const wifi = toNumber(pinValue(lastData, 'v15'));
    if (wifi === null) {
      els.metaWifi.textContent = '--';
    } else {
      const pct = clamp(Math.round(wifi), 0, 100);
      els.metaWifi.textContent = pct + '%';
    }

    // Meta: updated
    els.metaUpdated.textContent = fmtTime(lastUpdated);

    // Meta: hardware
    if (!isConfigured(config)) {
      els.metaHardware.textContent = 'Not configured';
    } else if (lastConnected === true) {
      els.metaHardware.textContent = 'Online';
    } else if (lastConnected === false) {
      els.metaHardware.textContent = 'Offline';
    } else {
      els.metaHardware.textContent = 'Unknown';
    }

    // Connection pill
    if (!isConfigured(config)) {
      setConnectionPill('', 'Not connected');
    } else if (lastConnected === true) {
      setConnectionPill('online', 'Device online');
    } else if (lastConnected === false) {
      setConnectionPill('offline', 'Device offline');
    } else if (lastError) {
      setConnectionPill('offline', 'Connection issue');
    } else {
      setConnectionPill('', 'Connecting…');
    }

    // Environment badge
    if (!isConfigured(config)) {
      els.envBadge.textContent = 'Not configured';
    } else if (lastError && !lastData) {
      els.envBadge.textContent = 'Error';
    } else if (lastConnected === false) {
      els.envBadge.textContent = 'Offline';
    } else {
      els.envBadge.textContent = 'Live';
    }
  }

  function renderAll() {
    renderBannerAndMeta();
    const data = lastData || {};
    renderEnvironment(data);
    renderSafety(data);
    renderAirQuality(data);
    renderControls(data);
    els.footerInterval.textContent = String(config.interval);
  }

  async function pollOnce() {
    if (pollInFlight) return;
    if (!isConfigured(config)) {
      lastError = '';
      lastData = null;
      lastConnected = null;
      renderAll();
      showGlobalError('');
      return;
    }

    pollInFlight = true;
    const thisPoll = ++lastPollId;
    try {
      // Fetch values and connection status in parallel.
      // If one fails, we still try to use the other.
      const [allResult, connResult] = await Promise.allSettled([
        fetchAll(),
        fetchIsHardwareConnected()
      ]);

      // If a newer poll was started (e.g. config changed), ignore this result
      if (thisPoll !== lastPollId) return;

      let newData = null;
      let newConnected = lastConnected;
      let errors = [];

      if (allResult.status === 'fulfilled') {
        newData = normalizeBlynkData(allResult.value);
      } else {
        errors.push(allResult.reason?.message || 'Failed to fetch sensor data.');
      }

      if (connResult.status === 'fulfilled') {
        newConnected = connResult.value;
      } else {
        // isHardwareConnected can fail independently; don't block data display
        // but note it if we have no data either
        if (allResult.status !== 'fulfilled') {
          errors.push(connResult.reason?.message || 'Failed to check device status.');
        }
      }

      if (newData) {
        diffAndLog(lastData, newData, lastConnected, newConnected);
        lastData = newData;
        lastConnected = newConnected;
        lastUpdated = new Date();
        lastError = '';
        showGlobalError('');
        renderAll();
      } else {
        // No data this time - keep last known data visible but show error
        lastConnected = (connResult.status === 'fulfilled') ? newConnected : lastConnected;
        lastError = errors[0] || 'Unable to fetch data.';
        showGlobalError(lastError + ' Showing last known values if available.');
        renderBannerAndMeta();
        // Keep last data on screen (don't wipe)
        renderControls(lastData || {});
      }
    } catch (err) {
      if (thisPoll !== lastPollId) return;
      lastError = err.message || 'Unexpected error.';
      showGlobalError(lastError);
      renderBannerAndMeta();
    } finally {
      if (thisPoll === lastPollId) pollInFlight = false;
    }
  }

  /**
   * Normalize Blynk getAll response to a plain object with lowercase keys (v0, v1, ...).
   * Blynk may return { "v0": 1, ... } or in some cases other shapes.
   */
  function normalizeBlynkData(payload) {
    if (payload === null || payload === undefined) {
      throw new Error('Empty response from Blynk.');
    }
    if (typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Unexpected response format from Blynk getAll.');
    }
    const out = {};
    for (const [k, v] of Object.entries(payload)) {
      out[String(k).toLowerCase()] = v;
    }
    return out;
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  function startPolling() {
    stopPolling();
    // Do an immediate poll, then schedule
    pollOnce();
    pollTimer = setInterval(pollOnce, config.interval * 1000);
  }

  function restartPolling() {
    stopPolling();
    lastPollId++; // invalidate in-flight
    pollInFlight = false;
    startPolling();
  }

  // --------------------------------------------------
  // Settings modal
  // --------------------------------------------------
  function openSettings(message) {
    els.serverInput.value = config.server;
    els.tokenInput.value = config.token;
    els.intervalInput.value = String(config.interval);
    els.settingsError.textContent = '';
    els.settingsError.classList.remove('show');
    if (message) {
      els.settingsError.textContent = message;
      els.settingsError.classList.add('show');
    }
    // reset token visibility
    els.tokenInput.type = 'password';
    els.toggleTokenBtn.textContent = 'Show';
    els.toggleTokenBtn.setAttribute('aria-label', 'Show token');

    els.settingsModal.classList.add('show');
    els.settingsModal.setAttribute('aria-hidden', 'false');
    document.body.style.overflow = 'hidden';
    // focus token if server is already fine
    setTimeout(() => {
      (config.token ? els.tokenInput : els.tokenInput).focus();
    }, 50);
  }

  function closeSettings() {
    els.settingsModal.classList.remove('show');
    els.settingsModal.setAttribute('aria-hidden', 'true');
    document.body.style.overflow = '';
    els.settingsBtn.focus();
  }

  function saveSettingsFromForm(e) {
    e.preventDefault();
    const server = els.serverInput.value.trim();
    const token = els.tokenInput.value.trim();
    const interval = normalizeInterval(els.intervalInput.value);

    if (!ALLOWED_SERVERS.has(server)) {
      showSettingsError('Please select a valid Blynk server.');
      return;
    }
    if (!token) {
      showSettingsError('Device Auth Token is required.');
      return;
    }
    if (token.length < 10) {
      showSettingsError('That token looks too short. Please paste the full Blynk device auth token.');
      return;
    }
    if (!/^[A-Za-z0-9_-]+$/.test(token)) {
      showSettingsError('Token contains unexpected characters. Use the exact token from Blynk Console.');
      return;
    }

    const prevToken = config.token;
    const prevServer = config.server;
    config = { server, token, interval };
    saveConfig(config);

    // Reset state if connection target changed
    if (prevToken !== token || prevServer !== server) {
      lastData = null;
      lastConnected = null;
      lastUpdated = null;
      lastError = '';
      prevSnapshot = null;
      addLog('Settings updated', 'info', `Server: ${server}, interval: ${interval}s`);
    } else {
      addLog('Polling interval updated', 'info', `${interval}s`);
    }

    els.footerInterval.textContent = String(interval);
    closeSettings();
    renderAll();
    restartPolling();
  }

  function showSettingsError(msg) {
    els.settingsError.textContent = msg;
    els.settingsError.classList.add('show');
  }

  function toggleTokenVisibility() {
    const isHidden = els.tokenInput.type === 'password';
    els.tokenInput.type = isHidden ? 'text' : 'password';
    els.toggleTokenBtn.textContent = isHidden ? 'Hide' : 'Show';
    els.toggleTokenBtn.setAttribute('aria-label', isHidden ? 'Hide token' : 'Show token');
  }

  // --------------------------------------------------
  // Wire up events
  // --------------------------------------------------
  function bindEvents() {
    els.themeToggle.addEventListener('click', toggleTheme);
    els.settingsBtn.addEventListener('click', () => openSettings());
    els.closeSettingsBtn.addEventListener('click', closeSettings);
    els.cancelSettingsBtn.addEventListener('click', closeSettings);
    els.settingsForm.addEventListener('submit', saveSettingsFromForm);
    els.toggleTokenBtn.addEventListener('click', toggleTokenVisibility);

    // Close modal when clicking backdrop (but not the modal itself)
    els.settingsModal.addEventListener('click', (e) => {
      if (e.target === els.settingsModal) closeSettings();
    });

    // Escape closes modal
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && els.settingsModal.classList.contains('show')) {
        closeSettings();
      }
    });

    // Toggles
    qsa('.toggle[data-pin]').forEach((btn) => {
      btn.addEventListener('click', () => handleToggleClick(btn));
    });

    // Reset alerts
    els.resetAlertsBtn.addEventListener('click', handleResetAlerts);

    // Clear log
    els.clearLogBtn.addEventListener('click', clearLog);

    // Pause polling when tab is hidden to be gentle; resume on return
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopPolling();
      } else {
        if (isConfigured(config)) {
          // Refresh immediately when returning
          restartPolling();
        }
      }
    });
  }

  // --------------------------------------------------
  // Init
  // --------------------------------------------------
  function init() {
    applyTheme(loadTheme());
    bindEvents();
    renderAll();

    if (!isConfigured(config)) {
      showGlobalError('');
      openSettings();
      setConnectionPill('', 'Not connected');
      addLog('Welcome to SmartChildCare', 'info', 'Configure your Blynk device to begin.');
    } else {
      addLog('Dashboard ready', 'info', `Server: ${config.server}`);
      startPolling();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

})();

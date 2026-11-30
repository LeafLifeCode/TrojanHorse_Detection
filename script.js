/* Hardware Trojan Detection System - Simulator Logic & UI
 * Offline vanilla JS mapped directly to 74xx digital logic ICs:
 * - 7486: Quad 2-Input XOR Gates (bit-by-bit comparator)
 * - 7404: Hex Inverters (NOT gates on XOR outputs and X -> MISMATCH)
 * - 7408: Quad 2-Input AND Gates (combines NOT outputs into X)
 * - 7474: Dual D Flip-Flop (active-low /PRE latches Q=1 on fault; active-low /CLR resets)
 * - 7493: 4-Bit Binary Counter (increments on mismatch up to 15, then saturates)
 */

'use strict';

/* ============================================================================
 * 1. CORE PURE HARDWARE LOGIC FUNCTIONS
 * ========================================================================== */

/**
 * 7486 XOR Array: compares Reference bits (a) and Monitored bits (b) bit by bit.
 * Bit 0 is the rightmost (LSB) character; bit (n - 1) is leftmost (MSB).
 * Returns an n-bit string where '0' = match and '1' = mismatch.
 */
function xorBits(a, b) {
  let out = '';
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    out += a[i] === b[i] ? '0' : '1';
  }
  return out;
}

/**
 * Finds all differing bit indices in XOR output string x.
 * Bit 0 is the rightmost bit. Returned in descending order (MSB to LSB),
 * e.g. "000100" -> [2], "1111" -> [3, 2, 1, 0].
 */
function mismatchPositions(x) {
  const positions = [];
  const n = x.length;
  for (let i = 0; i < n; i += 1) {
    if (x[i] === '1') {
      positions.push(n - 1 - i);
    }
  }
  return positions;
}

/**
 * 7404 NOT + 7408 AND Gate Tree:
 * X = NOT(D_{n-1}) AND ... AND NOT(D1) AND NOT(D0)
 * Returns 1 when every bit matches (all D[i] == '0'), otherwise 0.
 */
function computeX(x) {
  for (let i = 0; i < x.length; i += 1) {
    if (x[i] === '1') {
      return 0;
    }
  }
  return 1;
}

/**
 * 7404 Inverter on X:
 * MISMATCH = NOT(X). Returns true if one or more bits differ, false otherwise.
 */
function anyMismatch(x) {
  return computeX(x) === 0;
}

/**
 * Formats bit indices into readable projector text, e.g. "bit 2" or "bits 3, 2, 1, 0".
 */
function formatBitPositions(positions) {
  if (!positions || positions.length === 0) {
    return 'None';
  }
  if (positions.length === 1) {
    return `bit ${positions[0]}`;
  }
  return `bits ${positions.join(', ')}`;
}

/* ============================================================================
 * 2. SIMULATOR STATE & PURE STATE TRANSITIONS
 * ========================================================================== */

const S = {
  count: 0,
  latched: false,
  tests: 0,
  log: []
};

const MAX_COUNTER = 15;
const MAX_LOG_ENTRIES = 20;
const BIT_STEP_DELAY_MS = 120;

const UI = {
  width: 6,
  displayA: '101101',
  displayB: '101101',
  displayXor: '000000',
  lastMismatch: null, // null before any test / after Clear all; boolean after a test
  revealedCount: 6,
  isAnimating: false,
  animTimers: [],
  pendingStep: null,
  clrPulseActive: false,
  clrPulseTimer: null,
  buzzerJustFired: false,
  lastBuzzerAt: 0,
  streaming: false,
  streamTimer: null,
  streamCleanStreak: 0,
  lastStreamA: ''
};

const SCENARIOS_BY_WIDTH = {
  4: {
    1: { a: '1010', b: '1010' },
    2: { a: '1010', b: '1110' },
    3: { a: '0000', b: '1111' },
    4: { a: '1100', b: '1100' }
  },
  6: {
    1: { a: '101101', b: '101101' },
    2: { a: '101101', b: '101001' },
    3: { a: '000000', b: '111111' },
    4: { a: '110010', b: '110010' }
  },
  8: {
    1: { a: '00101101', b: '00101101' },
    2: { a: '00101101', b: '00101001' },
    3: { a: '00000000', b: '11111111' },
    4: { a: '00110010', b: '00110010' }
  }
};

/**
 * Evaluates a single comparison against a state object (7486 -> 7404 -> 7408 -> 7474 / 7493).
 * Used by both the live UI state S and the hidden self-tests.
 */
function applyComparisonToState(state, a, b) {
  const xor = xorBits(a, b);
  const xVal = computeX(xor);
  const mismatch = anyMismatch(xor);
  const positions = mismatchPositions(xor);

  state.tests += 1;

  if (mismatch) {
    // 7474 D Flip-Flop: X = 0 pulls active-low /PRE to 0, latching Q = 1
    state.latched = true;
    // 7493 4-bit Counter: increments on mismatch and saturates at 15 (1111)
    if (state.count < MAX_COUNTER) {
      state.count += 1;
    }
  }

  state.log.unshift({
    id: state.tests,
    a,
    b,
    xor,
    mismatch
  });

  if (state.log.length > MAX_LOG_ENTRIES) {
    state.log.length = MAX_LOG_ENTRIES;
  }

  return { a, b, xor, xVal, mismatch, positions };
}

/**
 * 7474 Active-low /CLR: clears the alert latch Q back to 0.
 * Keeps the 7493 mismatch counter and test log intact.
 */
function resetLatchState(state) {
  state.latched = false;
}

/**
 * Full reset: clears latch, counter, test count, and test log.
 */
function clearAllState(state) {
  state.count = 0;
  state.latched = false;
  state.tests = 0;
  state.log = [];
}

/* ============================================================================
 * 3. WEB AUDIO BUZZER (OFF BY DEFAULT, USER-GESTURE INITIALIZED)
 * ========================================================================== */

let audioCtx = null;

function ensureAudioContext() {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) {
      return null;
    }
    if (!audioCtx) {
      audioCtx = new Ctx();
    }
    if (audioCtx.state === 'suspended') {
      audioCtx.resume().catch(() => {});
    }
    return audioCtx;
  } catch (err) {
    return null;
  }
}

/**
 * Plays a 0.6 s alternating alert tone (880 Hz / 660 Hz) when enabled.
 */
function playBuzzer() {
  const buzzerCheckbox = document.getElementById('buzzer-checkbox');
  if (!buzzerCheckbox || !buzzerCheckbox.checked) {
    return;
  }

  const nowMs = Date.now();
  if (nowMs - UI.lastBuzzerAt < 650) {
    return;
  }
  UI.lastBuzzerAt = nowMs;

  const ctx = ensureAudioContext();
  if (!ctx) {
    return;
  }

  try {
    const start = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const freqs = [880, 660, 880, 660];
    const segLen = 0.15; // 4 x 0.15 s = 0.60 s total

    osc.type = 'square';
    freqs.forEach((freq, idx) => {
      osc.frequency.setValueAtTime(freq, start + idx * segLen);
    });

    gain.gain.setValueAtTime(0.0001, start);
    gain.gain.exponentialRampToValueAtTime(0.06, start + 0.015);
    gain.gain.setValueAtTime(0.06, start + 0.56);
    gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.6);

    osc.connect(gain);
    gain.connect(ctx.destination);

    osc.start(start);
    osc.stop(start + 0.61);
  } catch (err) {
    // Ignore audio errors on restricted environments
  }
}

/* ============================================================================
 * 4. DOM REFERENCES & INPUT HELPERS
 * ========================================================================== */

const dom = {};

function cacheDom() {
  dom.widthBtns = Array.from(document.querySelectorAll('.width-btn'));
  dom.scenarioBtns = Array.from(document.querySelectorAll('.scenario-btn'));
  dom.buzzerCheckbox = document.getElementById('buzzer-checkbox');
  dom.inputA = document.getElementById('input-a');
  dom.inputB = document.getElementById('input-b');
  dom.countA = document.getElementById('count-a');
  dom.countB = document.getElementById('count-b');
  dom.validationMsg = document.getElementById('validation-msg');
  dom.btnRun = document.getElementById('btn-run');
  dom.btnReset = document.getElementById('btn-reset');
  dom.btnClear = document.getElementById('btn-clear');

  dom.btnStream = document.getElementById('btn-stream');
  dom.streamBtnLabel = document.getElementById('stream-btn-label');
  dom.streamMode = document.getElementById('stream-mode');
  dom.streamRate = document.getElementById('stream-rate');

  dom.comparatorMeta = document.getElementById('comparator-meta');
  dom.rowA = document.getElementById('row-a');
  dom.rowB = document.getElementById('row-b');
  dom.rowXor = document.getElementById('row-xor');
  dom.rowPos = document.getElementById('row-pos');

  dom.statusBanner = document.getElementById('status-banner');
  dom.bannerTag = document.getElementById('banner-tag');
  dom.bannerText = document.getElementById('banner-text');
  dom.safeLedCard = document.getElementById('safe-led-card');
  dom.safeLedState = document.getElementById('safe-led-state');
  dom.alertLedCard = document.getElementById('alert-led-card');
  dom.alertLedState = document.getElementById('alert-led-state');
  dom.metricLatch = document.getElementById('metric-latch');
  dom.metricCounter = document.getElementById('metric-counter');
  dom.metricDiffBits = document.getElementById('metric-diff-bits');
  dom.metricTests = document.getElementById('metric-tests');

  dom.svgContainer = document.getElementById('logic-svg-container');
  dom.logTbody = document.getElementById('log-tbody');
}

function setValidationMessage(text, mode) {
  dom.validationMsg.textContent = text;
  dom.validationMsg.classList.toggle('is-error', mode === 'error');
  dom.validationMsg.classList.toggle('is-streaming', mode === 'stream');
}

function updateCharCounters() {
  const lenA = dom.inputA.value.length;
  const lenB = dom.inputB.value.length;
  dom.countA.textContent = `${lenA} / ${UI.width} bits`;
  dom.countB.textContent = `${lenB} / ${UI.width} bits`;
  dom.countA.classList.toggle('is-invalid', lenA !== UI.width);
  dom.countB.classList.toggle('is-invalid', lenB !== UI.width);
}

function clearInputInvalidStyles() {
  dom.inputA.classList.remove('invalid');
  dom.inputB.classList.remove('invalid');
}

function handleBinaryInput(inputEl, fieldLabel) {
  if (UI.streaming) {
    stopStream();
  }

  const raw = inputEl.value;
  const filtered = raw.replace(/[^01]/g, '').slice(0, UI.width);
  const hadInvalidChars = /[^01]/.test(raw);

  if (raw !== filtered) {
    inputEl.value = filtered;
  }

  clearScenarioActive();
  updateCharCounters();
  inputEl.classList.remove('invalid');

  if (hadInvalidChars) {
    setValidationMessage(
      `${fieldLabel}: only 0 and 1 are allowed (non-binary characters removed).`,
      'error'
    );
  } else if (dom.inputA.value.length === UI.width && dom.inputB.value.length === UI.width) {
    setValidationMessage(`Ready to compare ${UI.width}-bit outputs A and B.`, 'idle');
  } else {
    setValidationMessage(`Enter ${UI.width} binary bits (0 or 1) for A and B.`, 'idle');
  }
}

function validateInputsForRun() {
  const valA = dom.inputA.value;
  const valB = dom.inputB.value;
  const binaryRe = /^[01]+$/;

  clearInputInvalidStyles();

  if ((valA && !binaryRe.test(valA)) || (valB && !binaryRe.test(valB))) {
    if (valA && !binaryRe.test(valA)) {
      dom.inputA.classList.add('invalid');
    }
    if (valB && !binaryRe.test(valB)) {
      dom.inputB.classList.add('invalid');
    }
    setValidationMessage('Only binary digits 0 and 1 are allowed. Comparison did not run.', 'error');
    return null;
  }

  const badA = valA.length !== UI.width;
  const badB = valB.length !== UI.width;

  if (badA || badB) {
    if (badA) {
      dom.inputA.classList.add('invalid');
    }
    if (badB) {
      dom.inputB.classList.add('invalid');
    }

    if (badA && badB) {
      setValidationMessage(
        `Inputs A and B must each be exactly ${UI.width} bits (currently ${valA.length} and ${valB.length}).`,
        'error'
      );
    } else if (badA) {
      setValidationMessage(
        `Input A must be exactly ${UI.width} bits (currently ${valA.length}).`,
        'error'
      );
    } else {
      setValidationMessage(
        `Input B must be exactly ${UI.width} bits (currently ${valB.length}).`,
        'error'
      );
    }
    return null;
  }

  setValidationMessage(`Comparing ${UI.width}-bit reference A against monitored B.`, 'idle');
  return { a: valA, b: valB };
}

function adjustInputWidth(value, targetWidth) {
  const clean = value.replace(/[^01]/g, '');
  if (clean.length === 0) {
    return '0'.repeat(targetWidth);
  }
  if (clean.length > targetWidth) {
    return clean.slice(-targetWidth);
  }
  return clean.padStart(targetWidth, '0');
}

function clearScenarioActive() {
  dom.scenarioBtns.forEach((btn) => btn.classList.remove('active'));
}

/* ============================================================================
 * 5. ANIMATION & RENDERING: COMPARATOR, INDICATORS, LOG, LIVE SVG
 * ========================================================================== */

function prefersReducedMotion() {
  return window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function clearAnimTimers() {
  UI.animTimers.forEach((id) => clearTimeout(id));
  UI.animTimers = [];
}

function flushPendingComparison() {
  clearAnimTimers();
  if (UI.pendingStep) {
    const step = UI.pendingStep;
    UI.pendingStep = null;
    UI.isAnimating = false;
    finalizeComparison(step.a, step.b, true);
  } else {
    UI.isAnimating = false;
  }
}

function renderComparator() {
  const n = UI.width;
  const a = UI.displayA.padStart(n, '0').slice(-n);
  const b = UI.displayB.padStart(n, '0').slice(-n);
  const xor = UI.displayXor.padStart(n, '0').slice(-n);

  dom.comparatorMeta.textContent = `7486 XOR Array \u2022 ${n}-bit (b${n - 1}..b0)`;

  dom.rowA.innerHTML = '';
  dom.rowB.innerHTML = '';
  dom.rowXor.innerHTML = '';
  dom.rowPos.innerHTML = '';

  for (let i = 0; i < n; i += 1) {
    const bitNum = n - 1 - i;
    const isRevealed = i < UI.revealedCount;
    const isDiff = isRevealed && xor[i] === '1';

    const boxA = document.createElement('div');
    boxA.className = `bit-box${isDiff ? ' is-mismatch' : ''}`;
    boxA.textContent = a[i];

    const boxB = document.createElement('div');
    boxB.className = `bit-box${isDiff ? ' is-mismatch' : ''}`;
    boxB.textContent = b[i];

    const boxXor = document.createElement('div');
    if (!isRevealed) {
      boxXor.className = 'bit-box is-pending';
      boxXor.textContent = '\u00b7';
    } else {
      boxXor.className = `bit-box ${isDiff ? 'is-mismatch' : 'is-xor-match'}${
        UI.isAnimating && i === UI.revealedCount - 1 ? ' is-revealed' : ''
      }`;
      boxXor.textContent = xor[i];
    }

    const posLabel = document.createElement('div');
    posLabel.className = `bit-pos-label${isDiff ? ' is-mismatch' : ''}`;
    posLabel.textContent = `b${bitNum}`;

    dom.rowA.appendChild(boxA);
    dom.rowB.appendChild(boxB);
    dom.rowXor.appendChild(boxXor);
    dom.rowPos.appendChild(posLabel);
  }
}

function renderIndicators() {
  const q = S.latched ? 1 : 0;
  const qBar = q === 1 ? 0 : 1;
  const positions = mismatchPositions(UI.displayXor);
  const currentMatches = !anyMismatch(UI.displayXor);

  // LEDs
  dom.safeLedCard.classList.toggle('is-on', q === 0);
  dom.safeLedState.textContent = q === 0 ? 'ON (Q = 0)' : 'OFF (Q = 1)';

  dom.alertLedCard.classList.toggle('is-on', q === 1);
  dom.alertLedState.textContent = q === 1 ? 'ON (Q = 1)' : 'OFF (Q = 0)';

  // Metrics
  dom.metricLatch.textContent = String(q);
  dom.metricLatch.classList.toggle('is-alert', q === 1);

  const satBadge = S.count >= MAX_COUNTER ? ' MAX' : '';
  dom.metricCounter.innerHTML = `${S.count} <small>/ 15${satBadge}</small>`;
  dom.metricCounter.classList.toggle('is-alert', S.count > 0);

  dom.metricDiffBits.textContent = formatBitPositions(positions);
  dom.metricDiffBits.classList.toggle('is-alert', positions.length > 0);

  dom.metricTests.textContent = String(S.tests);

  // Status banner
  dom.statusBanner.classList.remove('status-safe', 'status-alert', 'status-latched');

  if (UI.lastMismatch === true && q === 1) {
    dom.statusBanner.classList.add('status-alert');
    dom.bannerTag.textContent = 'ALERT';
    dom.bannerText.textContent = `TROJAN ALERT: mismatch at ${formatBitPositions(positions)} (XOR = ${UI.displayXor})`;
  } else if (currentMatches && q === 1) {
    dom.statusBanner.classList.add('status-latched');
    dom.bannerTag.textContent = 'LATCHED';
    dom.bannerText.textContent = 'Outputs match now, but the alert is latched until Reset.';
  } else if (q === 0 && UI.lastMismatch === true) {
    dom.statusBanner.classList.add('status-safe');
    dom.bannerTag.textContent = 'SAFE';
    dom.bannerText.textContent = `SAFE: alert latch reset (Q = 0, Q-bar = ${qBar})`;
  } else {
    dom.statusBanner.classList.add('status-safe');
    dom.bannerTag.textContent = 'SAFE';
    dom.bannerText.textContent = 'SAFE: all bits match';
  }
}

function renderLog() {
  if (S.log.length === 0) {
    dom.logTbody.innerHTML =
      '<tr class="empty-row"><td colspan="5">No tests run yet. Load a scenario, click Run comparison, or start Mass Stream.</td></tr>';
    return;
  }

  const rowsHtml = S.log
    .map((entry) => {
      const pillClass = entry.mismatch ? 'pill-mismatch' : 'pill-match';
      const pillText = entry.mismatch ? 'MISMATCH' : 'MATCH';
      return `<tr>
        <td class="mono-cell">${entry.id}</td>
        <td class="mono-cell">${entry.a}</td>
        <td class="mono-cell">${entry.b}</td>
        <td class="mono-cell">${entry.xor}</td>
        <td><span class="result-pill ${pillClass}">${pillText}</span></td>
      </tr>`;
    })
    .join('');

  dom.logTbody.innerHTML = rowsHtml;
}

/**
 * Renders the live inline SVG schematic in dark theme matching the current bit width and state.
 * Wires are bright green (#22C55E) when logic 1, cool grey (#64748B) when logic 0.
 */
function renderSchematic() {
  const n = UI.width;
  const a = UI.displayA.padStart(n, '0').slice(-n);
  const b = UI.displayB.padStart(n, '0').slice(-n);
  const d = UI.displayXor.padStart(n, '0').slice(-n);

  const xVal = computeX(d); // 1 = all match, 0 = mismatch
  const mismatchVal = xVal === 1 ? 0 : 1;
  const qVal = S.latched ? 1 : 0;
  const qBarVal = qVal === 1 ? 0 : 1;
  const clrVal = UI.clrPulseActive ? 0 : 1;

  const C_ONE = '#22C55E';
  const C_ZERO = '#64748B';
  const C_INK = '#F1F5F9';
  const C_GATE_STROKE = '#93C5FD';
  const C_GATE_FILL = '#162032';
  const C_MUTED = '#94A3B8';
  const C_ALERT = '#EF4444';
  const C_SAFE = '#22C55E';
  const C_PILL_ON_BG = '#052E16';
  const C_PILL_ON_TXT = '#86EFAC';
  const C_PILL_OFF_BG = '#1E293B';

  const wireCol = (bit) => (bit === 1 || bit === '1' ? C_ONE : C_ZERO);
  const wireW = (bit) => (bit === 1 || bit === '1' ? '2.5' : '2');

  const countBin = S.count.toString(2).padStart(4, '0');
  const buzzerOn = Boolean(dom.buzzerCheckbox && dom.buzzerCheckbox.checked);
  const buzzerActive = UI.buzzerJustFired && buzzerOn;

  let leftStageSvg = '';

  if (n === 4) {
    const ys = [32, 74, 116, 158];
    const notOuts = [];

    ys.forEach((cy, idx) => {
      const bitNum = 3 - idx;
      const aBit = Number(a[idx]);
      const bBit = Number(b[idx]);
      const dBit = Number(d[idx]);
      const nBit = dBit === 1 ? 0 : 1;
      notOuts.push(nBit);

      leftStageSvg += `
        <text x="6" y="${cy - 4}" font-size="10.5" font-family="IBM Plex Mono, monospace" font-weight="600" fill="${C_INK}">A${bitNum}=${aBit}</text>
        <text x="6" y="${cy + 10}" font-size="10.5" font-family="IBM Plex Mono, monospace" font-weight="600" fill="${C_INK}">B${bitNum}=${bBit}</text>
        <line x1="44" y1="${cy - 7}" x2="72" y2="${cy - 7}" stroke="${wireCol(aBit)}" stroke-width="${wireW(aBit)}" />
        <line x1="44" y1="${cy + 7}" x2="72" y2="${cy + 7}" stroke="${wireCol(bBit)}" stroke-width="${wireW(bBit)}" />

        <!-- 7486 XOR gate -->
        <path d="M 67 ${cy - 12} Q 74 ${cy} 67 ${cy + 12}" fill="none" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
        <path d="M 73 ${cy - 12} Q 80 ${cy} 73 ${cy + 12} L 89 ${cy + 12} Q 103 ${cy + 11} 109 ${cy} Q 103 ${cy - 11} 89 ${cy - 12} Z"
              fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

        <!-- D[i] wire -->
        <line x1="109" y1="${cy}" x2="150" y2="${cy}" stroke="${wireCol(dBit)}" stroke-width="${wireW(dBit)}" />
        <text x="114" y="${cy - 5}" font-size="10" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${dBit === 1 ? C_PILL_ON_TXT : C_MUTED}">D${bitNum}=${dBit}</text>

        <!-- 7404 NOT gate -->
        <polygon points="150,${cy - 10} 150,${cy + 10} 170,${cy}" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
        <circle cx="174" cy="${cy}" r="3.2" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

        <!-- NOT(D[i]) wire -->
        <line x1="177" y1="${cy}" x2="218" y2="${cy}" stroke="${wireCol(nBit)}" stroke-width="${wireW(nBit)}" />
      `;
    });

    const pTop = notOuts[0] & notOuts[1];
    const pBot = notOuts[2] & notOuts[3];

    leftStageSvg += `
      <text x="72" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">7486 XOR</text>
      <text x="144" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">7404 NOT</text>
      <text x="234" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">7408 AND</text>

      <!-- Route N3, N2 into Top AND (y=53) -->
      <polyline points="218,32 218,45 230,45" fill="none" stroke="${wireCol(notOuts[0])}" stroke-width="${wireW(notOuts[0])}" />
      <polyline points="218,74 218,61 230,61" fill="none" stroke="${wireCol(notOuts[1])}" stroke-width="${wireW(notOuts[1])}" />
      <path d="M 230 37 L 248 37 A 16 16 0 0 1 248 69 L 230 69 Z" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

      <!-- Route N1, N0 into Bottom AND (y=137) -->
      <polyline points="218,116 218,129 230,129" fill="none" stroke="${wireCol(notOuts[2])}" stroke-width="${wireW(notOuts[2])}" />
      <polyline points="218,158 218,145 230,145" fill="none" stroke="${wireCol(notOuts[3])}" stroke-width="${wireW(notOuts[3])}" />
      <path d="M 230 121 L 248 121 A 16 16 0 0 1 248 153 L 230 153 Z" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

      <!-- Route intermediate ANDs to Final AND (y=95) -->
      <polyline points="264,53 282,53 282,87 296,87" fill="none" stroke="${wireCol(pTop)}" stroke-width="${wireW(pTop)}" />
      <polyline points="264,137 282,137 282,103 296,103" fill="none" stroke="${wireCol(pBot)}" stroke-width="${wireW(pBot)}" />
      <path d="M 296 79 L 314 79 A 16 16 0 0 1 314 111 L 296 111 Z" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

      <!-- X wire leaving final AND -->
      <line x1="330" y1="95" x2="365" y2="95" stroke="${wireCol(xVal)}" stroke-width="${wireW(xVal)}" />
    `;
  } else {
    const topY = n === 6 ? 30 : 25;
    const stepY = n === 6 ? 25 : 19.5;
    const boxTop = 20;
    const boxBot = topY + (n - 1) * stepY + 12;

    leftStageSvg += `
      <text x="58" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">${n}\u00d7 XOR (7486)</text>
      <text x="140" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">NOT</text>
      <text x="210" y="13" font-size="10.5" font-weight="700" fill="${C_MUTED}">AND (7408)</text>
    `;

    for (let idx = 0; idx < n; idx += 1) {
      const bitNum = n - 1 - idx;
      const cy = topY + idx * stepY;
      const aBit = Number(a[idx]);
      const bBit = Number(b[idx]);
      const dBit = Number(d[idx]);
      const nBit = dBit === 1 ? 0 : 1;

      leftStageSvg += `
        <text x="5" y="${cy + 3.5}" font-size="10" font-family="IBM Plex Mono, monospace" font-weight="600" fill="${C_INK}">b${bitNum}:${aBit},${bBit}</text>
        <line x1="53" y1="${cy - 3}" x2="67" y2="${cy - 3}" stroke="${wireCol(aBit)}" stroke-width="${wireW(aBit)}" />
        <line x1="53" y1="${cy + 3}" x2="67" y2="${cy + 3}" stroke="${wireCol(bBit)}" stroke-width="${wireW(bBit)}" />

        <!-- Compact XOR symbol -->
        <path d="M 64 ${cy - 7} Q 68 ${cy} 64 ${cy + 7}" fill="none" stroke="${C_GATE_STROKE}" stroke-width="1.4" />
        <path d="M 68 ${cy - 7} Q 72 ${cy} 68 ${cy + 7} L 79 ${cy + 7} Q 88 ${cy + 6} 92 ${cy} Q 88 ${cy - 6} 79 ${cy - 7} Z"
              fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.4" />

        <!-- D[i] wire to NOT -->
        <line x1="92" y1="${cy}" x2="144" y2="${cy}" stroke="${wireCol(dBit)}" stroke-width="${wireW(dBit)}" />
        <text x="105" y="${cy - 3}" font-size="9.5" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${dBit === 1 ? C_PILL_ON_TXT : C_MUTED}">D${bitNum}=${dBit}</text>

        <!-- Compact NOT gate -->
        <polygon points="144,${cy - 6} 144,${cy + 6} 157,${cy}" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.4" />
        <circle cx="160" cy="${cy}" r="2.5" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.4" />

        <!-- NOT(D[i]) wire into collective AND block -->
        <line x1="162.5" y1="${cy}" x2="205" y2="${cy}" stroke="${wireCol(nBit)}" stroke-width="${wireW(nBit)}" />
      `;
    }

    const blockH = Math.max(120, boxBot - boxTop);
    const blockMidY = boxTop + blockH / 2;
    leftStageSvg += `
      <rect x="205" y="${boxTop}" width="122" height="${blockH}" rx="10" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
      <text x="266" y="${blockMidY - 12}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${C_INK}">AND of all</text>
      <text x="266" y="${blockMidY + 4}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${C_INK}">NOT outputs</text>
      <text x="266" y="${blockMidY + 21}" text-anchor="middle" font-size="10" font-family="IBM Plex Mono, monospace" fill="${C_MUTED}">(${n}-input 7408)</text>

      <!-- X wire leaving AND block -->
      <line x1="327" y1="95" x2="365" y2="95" stroke="${wireCol(xVal)}" stroke-width="${wireW(xVal)}" />
    `;
  }

  const rightStageSvg = `
    <!-- X split node -->
    <circle cx="365" cy="95" r="3.5" fill="${wireCol(xVal)}" />
    <rect x="342" y="64" width="46" height="20" rx="5" fill="${xVal === 1 ? C_PILL_ON_BG : C_PILL_OFF_BG}" stroke="${wireCol(xVal)}" stroke-width="1.4" />
    <text x="365" y="78" text-anchor="middle" font-size="11" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${xVal === 1 ? C_PILL_ON_TXT : C_INK}">X = ${xVal}</text>

    <!-- X routed to 7474 active-low /PRE -->
    <polyline points="365,95 404,95 404,48 456,48" fill="none" stroke="${wireCol(xVal)}" stroke-width="${wireW(xVal)}" />
    <circle cx="461" cy="48" r="4" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

    <!-- X routed down through NOT gate to MISMATCH -->
    <polyline points="365,95 365,196 382,196" fill="none" stroke="${wireCol(xVal)}" stroke-width="${wireW(xVal)}" />
    <polygon points="382,186 382,206 402,196" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
    <circle cx="406" cy="196" r="3.2" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />

    <!-- MISMATCH wire to 7493 Counter -->
    <line x1="409" y1="196" x2="465" y2="196" stroke="${wireCol(mismatchVal)}" stroke-width="${wireW(mismatchVal)}" />
    <rect x="392" y="157" width="84" height="20" rx="5" fill="${mismatchVal === 1 ? C_PILL_ON_BG : C_PILL_OFF_BG}" stroke="${wireCol(mismatchVal)}" stroke-width="1.4" />
    <text x="434" y="171" text-anchor="middle" font-size="10.5" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${mismatchVal === 1 ? C_PILL_ON_TXT : C_INK}">MISMATCH=${mismatchVal}</text>

    <!-- 7493 4-bit Counter -->
    <rect x="465" y="168" width="136" height="62" rx="10" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
    <text x="533" y="185" text-anchor="middle" font-size="11.5" font-weight="700" fill="${C_INK}">7493 4-Bit Counter</text>
    <text x="533" y="202" text-anchor="middle" font-size="10.5" font-family="IBM Plex Mono, monospace" fill="${C_MUTED}">CLK &larr; MISMATCH</text>
    <text x="533" y="220" text-anchor="middle" font-size="12" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${S.count > 0 ? '#FCA5A5' : C_INK}">${countBin} (${S.count}/15)</text>

    <!-- 7474 D Flip-Flop (Alert Latch) -->
    <rect x="465" y="28" width="114" height="118" rx="10" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
    <text x="522" y="45" text-anchor="middle" font-size="11.5" font-weight="700" fill="${C_INK}">7474 D-FF</text>
    <text x="522" y="59" text-anchor="middle" font-size="9.5" font-weight="600" fill="${C_MUTED}">Alert Latch</text>

    <!-- /PRE label -->
    <text x="472" y="52" font-size="10" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${xVal === 0 ? '#FCA5A5' : C_INK}">PRE</text>

    <!-- D and CLK static inputs -->
    <line x1="436" y1="81" x2="465" y2="81" stroke="${C_ZERO}" stroke-width="2" />
    <text x="424" y="84" font-size="10" font-family="IBM Plex Mono, monospace" fill="${C_MUTED}">0</text>
    <text x="472" y="84" font-size="10" font-family="IBM Plex Mono, monospace" fill="${C_MUTED}">D</text>

    <line x1="436" y1="103" x2="465" y2="103" stroke="${C_ZERO}" stroke-width="2" />
    <polygon points="465,98 473,103 465,108" fill="none" stroke="${C_GATE_STROKE}" stroke-width="1.4" />
    <text x="476" y="106" font-size="10" font-family="IBM Plex Mono, monospace" fill="${C_MUTED}">CLK</text>

    <!-- /CLR (Reset) -->
    <line x1="420" y1="129" x2="456" y2="129" stroke="${wireCol(clrVal)}" stroke-width="${wireW(clrVal)}" />
    <circle cx="461" cy="129" r="4" fill="${C_GATE_FILL}" stroke="${C_GATE_STROKE}" stroke-width="1.8" />
    <text x="387" y="132" font-size="10" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${clrVal === 0 ? '#FDE68A' : C_MUTED}">RESET</text>
    <text x="472" y="132" font-size="10" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${C_INK}">CLR</text>

    <!-- Q and Q-bar outputs -->
    <text x="562" y="64" text-anchor="end" font-size="11" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${C_INK}">Q</text>
    <line x1="579" y1="60" x2="642" y2="60" stroke="${wireCol(qVal)}" stroke-width="${wireW(qVal)}" />
    <rect x="588" y="34" width="44" height="19" rx="5" fill="${qVal === 1 ? C_PILL_ON_BG : C_PILL_OFF_BG}" stroke="${wireCol(qVal)}" stroke-width="1.4" />
    <text x="610" y="47" text-anchor="middle" font-size="11" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${qVal === 1 ? C_PILL_ON_TXT : C_INK}">Q=${qVal}</text>

    <text x="562" y="122" text-anchor="end" font-size="11" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${C_INK}">Q&#772;</text>
    <line x1="579" y1="118" x2="642" y2="118" stroke="${wireCol(qBarVal)}" stroke-width="${wireW(qBarVal)}" />
    <rect x="588" y="92" width="44" height="19" rx="5" fill="${qBarVal === 1 ? C_PILL_ON_BG : C_PILL_OFF_BG}" stroke="${wireCol(qBarVal)}" stroke-width="1.4" />
    <text x="610" y="105" text-anchor="middle" font-size="11" font-family="IBM Plex Mono, monospace" font-weight="700" fill="${qBarVal === 1 ? C_PILL_ON_TXT : C_INK}">Q&#772;=${qBarVal}</text>

    <!-- Red ALERT LED + Buzzer -->
    ${qVal === 1 ? `<circle cx="655" cy="60" r="19" fill="rgba(239,68,68,0.28)" />` : ''}
    <circle cx="655" cy="60" r="12" fill="${qVal === 1 ? C_ALERT : '#334155'}" stroke="${qVal === 1 ? '#FCA5A5' : '#475569'}" stroke-width="2" />
    <text x="655" y="85" text-anchor="middle" font-size="10" font-weight="700" fill="${qVal === 1 ? '#FCA5A5' : C_MUTED}">ALERT LED</text>

    <!-- Buzzer branch off Q -->
    <polyline points="628,60 628,24 679,24 679,34" fill="none" stroke="${wireCol(qVal)}" stroke-width="1.6" />
    <rect x="654" y="10" width="58" height="22" rx="6" fill="${buzzerActive ? 'rgba(239,68,68,0.25)' : C_GATE_FILL}" stroke="${buzzerActive ? C_ALERT : (qVal === 1 && buzzerOn ? '#93C5FD' : '#475569')}" stroke-width="1.5" />
    <text x="683" y="25" text-anchor="middle" font-size="10" font-weight="700" fill="${buzzerActive ? '#FCA5A5' : C_INK}">BUZZER</text>

    <!-- Green SAFE LED -->
    ${qBarVal === 1 ? `<circle cx="655" cy="118" r="19" fill="rgba(34,197,94,0.28)" />` : ''}
    <circle cx="655" cy="118" r="12" fill="${qBarVal === 1 ? C_SAFE : '#334155'}" stroke="${qBarVal === 1 ? '#86EFAC' : '#475569'}" stroke-width="2" />
    <text x="655" y="143" text-anchor="middle" font-size="10" font-weight="700" fill="${qBarVal === 1 ? '#86EFAC' : C_MUTED}">SAFE LED</text>
  `;

  dom.svgContainer.innerHTML = `
    <svg viewBox="0 0 720 238" preserveAspectRatio="xMidYMid meet" role="img" aria-label="Live hardware Trojan detection logic diagram: X=${xVal}, MISMATCH=${mismatchVal}, Q=${qVal}, Counter=${S.count}">
      ${leftStageSvg}
      ${rightStageSvg}
    </svg>
  `;
}

function renderAll() {
  renderComparator();
  renderIndicators();
  renderSchematic();
  renderLog();
}

/* ============================================================================
 * 6. CONTINUOUS MASS STREAM GENERATOR ("ONE DATA AFTER ANOTHER")
 * ========================================================================== */

function randomBinaryVector(n) {
  let out = '';
  for (let i = 0; i < n; i += 1) {
    out += Math.random() < 0.5 ? '1' : '0';
  }
  return out;
}

function injectTrojanFault(a) {
  const chars = a.split('');
  const n = chars.length;
  // Flip 1 bit usually (80% single-bit fault, 20% 2-bit fault) so bit highlighting shines
  const flipCount = Math.random() < 0.8 ? 1 : 2;
  const flipped = new Set();
  while (flipped.size < flipCount) {
    flipped.add(Math.floor(Math.random() * n));
  }
  flipped.forEach((idx) => {
    chars[idx] = chars[idx] === '1' ? '0' : '1';
  });
  return chars.join('');
}

function generateNextStreamPair() {
  const n = UI.width;
  let a = randomBinaryVector(n);
  if (a === UI.lastStreamA) {
    // Flip rightmost bit so consecutive cycles look visibly dynamic
    a = a.slice(0, -1) + (a.endsWith('1') ? '0' : '1');
  }
  UI.lastStreamA = a;

  const mode = dom.streamMode ? dom.streamMode.value : 'mixed';
  let triggerFault = false;

  if (mode === 'fault') {
    triggerFault = true;
  } else if (mode === 'clean') {
    triggerFault = false;
  } else {
    // Mixed: ~20% random fault, guaranteed at least once every 6 cycles for crisp live demos
    triggerFault = UI.streamCleanStreak >= 5 || Math.random() < 0.2;
  }

  if (triggerFault) {
    UI.streamCleanStreak = 0;
    return { a, b: injectTrojanFault(a) };
  }

  UI.streamCleanStreak += 1;
  return { a, b: a };
}

function updateStreamButtonUI() {
  dom.btnStream.classList.toggle('is-active', UI.streaming);
  dom.btnStream.setAttribute('aria-pressed', String(UI.streaming));
  dom.streamBtnLabel.textContent = UI.streaming ? 'Stop Mass Stream' : 'Start Mass Stream';
}

function runStreamCycle() {
  if (!UI.streaming) {
    return;
  }

  flushPendingComparison();

  const { a, b } = generateNextStreamPair();
  dom.inputA.value = a;
  dom.inputB.value = b;
  clearInputInvalidStyles();
  clearScenarioActive();
  updateCharCounters();

  const rateMs = Number(dom.streamRate ? dom.streamRate.value : 280) || 280;
  setValidationMessage(`Mass streaming cycle #${S.tests + 1} (${rateMs} ms/step)...`, 'stream');

  if (rateMs >= 700 && !prefersReducedMotion()) {
    // Demo speed: brisk 60 ms/bit XOR reveal before next cycle
    runAnimatedComparison(a, b, 60);
  } else {
    finalizeComparison(a, b, false);
  }

  UI.streamTimer = setTimeout(runStreamCycle, rateMs);
}

function startStream() {
  if (UI.streaming) {
    return;
  }
  ensureAudioContext();
  UI.streaming = true;
  UI.streamCleanStreak = 0;
  updateStreamButtonUI();
  runStreamCycle();
}

function stopStream() {
  if (!UI.streaming && !UI.streamTimer) {
    return;
  }
  UI.streaming = false;
  if (UI.streamTimer) {
    clearTimeout(UI.streamTimer);
    UI.streamTimer = null;
  }
  updateStreamButtonUI();
  setValidationMessage(`Mass stream paused after ${S.tests} total test(s).`, 'idle');
}

function toggleStream() {
  if (UI.streaming) {
    stopStream();
  } else {
    startStream();
  }
}

/* ============================================================================
 * 7. USER ACTIONS & KEYBOARD SHORTCUTS
 * ========================================================================== */

function finalizeComparison(a, b, skipAudio) {
  const result = applyComparisonToState(S, a, b);
  UI.displayA = result.a;
  UI.displayB = result.b;
  UI.displayXor = result.xor;
  UI.lastMismatch = result.mismatch;
  UI.revealedCount = UI.width;
  UI.buzzerJustFired = result.mismatch && !skipAudio;

  renderAll();

  if (result.mismatch && !skipAudio) {
    playBuzzer();
  }
}

function runAnimatedComparison(a, b, stepMs) {
  const xor = xorBits(a, b);
  const n = UI.width;

  UI.isAnimating = true;
  UI.pendingStep = { a, b };
  UI.displayA = a;
  UI.displayB = b;
  UI.displayXor = xor;
  UI.revealedCount = 0;
  UI.buzzerJustFired = false;
  renderComparator();

  for (let i = 0; i < n; i += 1) {
    const revealTimer = setTimeout(() => {
      UI.revealedCount = i + 1;
      renderComparator();
    }, i * stepMs);
    UI.animTimers.push(revealTimer);
  }

  const finishTimer = setTimeout(() => {
    clearAnimTimers();
    UI.pendingStep = null;
    UI.isAnimating = false;
    finalizeComparison(a, b, false);
  }, n * stepMs);
  UI.animTimers.push(finishTimer);
}

function runComparison() {
  ensureAudioContext();
  if (UI.streaming) {
    stopStream();
  }
  flushPendingComparison();

  const validated = validateInputsForRun();
  if (!validated) {
    return;
  }

  const { a, b } = validated;

  if (prefersReducedMotion()) {
    finalizeComparison(a, b, false);
    return;
  }

  // Animate XOR row bit-by-bit, left to right (~120 ms per bit)
  runAnimatedComparison(a, b, BIT_STEP_DELAY_MS);
}

function resetAlert() {
  clearAnimTimers();
  UI.pendingStep = null;
  UI.isAnimating = false;
  UI.buzzerJustFired = false;

  resetLatchState(S);

  // Brief visual pulse on active-low /CLR line in the schematic
  if (UI.clrPulseTimer) {
    clearTimeout(UI.clrPulseTimer);
  }
  UI.clrPulseActive = true;
  renderAll();

  UI.clrPulseTimer = setTimeout(() => {
    UI.clrPulseActive = false;
    renderSchematic();
  }, 380);
}

function clearAll() {
  stopStream();
  clearAnimTimers();
  UI.pendingStep = null;
  UI.isAnimating = false;
  UI.buzzerJustFired = false;
  UI.streamCleanStreak = 0;

  if (UI.clrPulseTimer) {
    clearTimeout(UI.clrPulseTimer);
    UI.clrPulseActive = false;
  }

  clearAllState(S);
  const zeros = '0'.repeat(UI.width);
  UI.displayA = zeros;
  UI.displayB = zeros;
  UI.displayXor = zeros;
  UI.lastMismatch = null;
  UI.revealedCount = UI.width;

  const defaultPair = SCENARIOS_BY_WIDTH[UI.width][1];
  dom.inputA.value = defaultPair.a;
  dom.inputB.value = defaultPair.b;
  clearInputInvalidStyles();
  clearScenarioActive();
  updateCharCounters();
  setValidationMessage(`Cleared all state. Ready for ${UI.width}-bit test.`, 'idle');
  renderAll();
}

function setBitWidth(newWidth) {
  if (![4, 6, 8].includes(newWidth) || newWidth === UI.width) {
    return;
  }

  if (UI.streaming) {
    stopStream();
  }
  flushPendingComparison();
  UI.width = newWidth;

  dom.widthBtns.forEach((btn) => {
    const active = Number(btn.dataset.width) === newWidth;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', String(active));
  });

  dom.inputA.maxLength = newWidth;
  dom.inputB.maxLength = newWidth;
  dom.inputA.value = adjustInputWidth(dom.inputA.value, newWidth);
  dom.inputB.value = adjustInputWidth(dom.inputB.value, newWidth);

  const zeros = '0'.repeat(newWidth);
  UI.displayA = adjustInputWidth(UI.displayA, newWidth);
  UI.displayB = adjustInputWidth(UI.displayB, newWidth);
  UI.displayXor = xorBits(UI.displayA, UI.displayB) || zeros;
  UI.revealedCount = newWidth;

  clearInputInvalidStyles();
  clearScenarioActive();
  updateCharCounters();
  setValidationMessage(`Switched to ${newWidth}-bit width. Ready to compare.`, 'idle');
  renderAll();
}

function loadScenario(scenarioNum) {
  if (UI.streaming) {
    stopStream();
  }

  const scenarioSet = SCENARIOS_BY_WIDTH[UI.width] || SCENARIOS_BY_WIDTH[6];
  const pair = scenarioSet[scenarioNum];
  if (!pair) {
    return;
  }

  dom.inputA.value = pair.a;
  dom.inputB.value = pair.b;
  clearInputInvalidStyles();
  updateCharCounters();

  dom.scenarioBtns.forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.scenario) === scenarioNum);
  });

  setValidationMessage(
    `Scenario ${scenarioNum} loaded (${UI.width}-bit). Press Run comparison or Enter.`,
    'idle'
  );
}

function bindEvents() {
  dom.widthBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      setBitWidth(Number(btn.dataset.width));
      if (e.detail > 0) {
        btn.blur();
      }
    });
  });

  dom.scenarioBtns.forEach((btn) => {
    btn.addEventListener('click', (e) => {
      loadScenario(Number(btn.dataset.scenario));
      if (e.detail > 0) {
        btn.blur();
      }
    });
  });

  dom.inputA.addEventListener('input', () => handleBinaryInput(dom.inputA, 'Input A'));
  dom.inputB.addEventListener('input', () => handleBinaryInput(dom.inputB, 'Input B'));

  dom.buzzerCheckbox.addEventListener('change', () => {
    ensureAudioContext();
    renderSchematic();
  });

  dom.btnRun.addEventListener('click', runComparison);
  dom.btnReset.addEventListener('click', resetAlert);
  dom.btnClear.addEventListener('click', clearAll);
  dom.btnStream.addEventListener('click', toggleStream);

  document.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) {
      return;
    }

    const active = document.activeElement;
    const isTextField =
      active && active.tagName === 'INPUT' && (active.type === 'text' || active.type === 'search');

    if (e.key === 'Enter') {
      if (active && active.tagName === 'BUTTON') {
        return;
      }
      e.preventDefault();
      runComparison();
      return;
    }

    if (isTextField) {
      return;
    }

    if (e.key === 's' || e.key === 'S') {
      e.preventDefault();
      toggleStream();
      return;
    }

    if (e.key === 'r' || e.key === 'R') {
      e.preventDefault();
      resetAlert();
      return;
    }

    if (e.key >= '1' && e.key <= '4') {
      e.preventDefault();
      loadScenario(Number(e.key));
    }
  });
}

/* ============================================================================
 * 8. HIDDEN SELF-TESTS (DOES NOT MUTATE LIVE STATE S OR DOM)
 * ========================================================================== */

function runSelfTests() {
  const results = [];
  const assert = (name, cond, detail) => {
    results.push({ name, pass: Boolean(cond), detail });
    if (!cond) {
      console.error(`[FAIL] ${name}: ${detail}`);
    } else {
      console.log(`[PASS] ${name}`);
    }
  };

  // Test 1: A=1010, B=1010 -> XOR 0000, no mismatch
  const x1 = xorBits('1010', '1010');
  assert(
    'Test 1: A=1010, B=1010 -> XOR 0000, no mismatch',
    x1 === '0000' && !anyMismatch(x1) && computeX(x1) === 1 && mismatchPositions(x1).length === 0,
    `got XOR=${x1}, X=${computeX(x1)}`
  );

  // Test 2: A=1010, B=1110 -> XOR 0100, mismatch at bit 2
  const x2 = xorBits('1010', '1110');
  const pos2 = mismatchPositions(x2);
  assert(
    'Test 2: A=1010, B=1110 -> XOR 0100, mismatch at bit 2',
    x2 === '0100' && anyMismatch(x2) && computeX(x2) === 0 && pos2.length === 1 && pos2[0] === 2,
    `got XOR=${x2}, positions=${JSON.stringify(pos2)}`
  );

  // Test 3: A=0000, B=1111 -> XOR 1111, mismatch at bits 3, 2, 1, 0
  const x3 = xorBits('0000', '1111');
  const pos3 = mismatchPositions(x3);
  assert(
    'Test 3: A=0000, B=1111 -> XOR 1111, mismatch at bits 3, 2, 1, 0',
    x3 === '1111' &&
      anyMismatch(x3) &&
      formatBitPositions(pos3) === 'bits 3, 2, 1, 0',
    `got XOR=${x3}, formatted=${formatBitPositions(pos3)}`
  );

  // Test 4: A=101101, B=101001 -> XOR 000100, mismatch at bit 2
  const simState = { count: 0, latched: false, tests: 0, log: [] };
  const r4 = applyComparisonToState(simState, '101101', '101001');
  assert(
    'Test 4: A=101101, B=101001 -> XOR 000100, mismatch at bit 2',
    r4.xor === '000100' &&
      r4.positions.length === 1 &&
      r4.positions[0] === 2 &&
      simState.latched === true &&
      simState.count === 1,
    `got XOR=${r4.xor}, latched=${simState.latched}, count=${simState.count}`
  );

  // Test 5: After test 4, A=110010, B=110010 keeps latch Q=1 and counter unchanged until Reset
  const r5 = applyComparisonToState(simState, '110010', '110010');
  const latchBeforeReset = simState.latched;
  const countBeforeReset = simState.count;
  resetLatchState(simState);
  assert(
    'Test 5: Matching test keeps Q=1 and counter unchanged until Reset',
    !r5.mismatch &&
      r5.xVal === 1 &&
      latchBeforeReset === true &&
      countBeforeReset === 1 &&
      simState.latched === false &&
      simState.count === 1,
    `beforeReset(Q=${latchBeforeReset}, count=${countBeforeReset}), afterReset(Q=${simState.latched}, count=${simState.count})`
  );

  // Test 6: Counter saturates at 15
  const satState = { count: 0, latched: false, tests: 0, log: [] };
  for (let i = 0; i < 20; i += 1) {
    applyComparisonToState(satState, '101101', '101001');
  }
  assert(
    'Test 6: Counter saturates at 15',
    satState.count === 15 && satState.tests === 20,
    `got count=${satState.count}, tests=${satState.tests}`
  );

  const passed = results.filter((r) => r.pass).length;
  console.log(`Hardware Trojan Simulator self-tests: ${passed}/${results.length} passed.`);
  return { passed, total: results.length, results };
}

window.runSelfTests = runSelfTests;

/* ============================================================================
 * 9. BOOTSTRAP
 * ========================================================================== */

document.addEventListener('DOMContentLoaded', () => {
  cacheDom();
  bindEvents();

  // Initialize neutral clean display (000000) while keeping Scenario 1 values ready in inputs
  UI.displayA = '000000';
  UI.displayB = '000000';
  UI.displayXor = '000000';
  UI.revealedCount = UI.width;
  updateCharCounters();
  updateStreamButtonUI();
  renderAll();

  // Run verification suite silently in console
  runSelfTests();
});

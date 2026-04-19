// ---------- Canvas setup ----------
const canvas = document.getElementById('game');
const ctx = canvas.getContext('2d');
const video = document.getElementById('webcam');

function resizeCanvas() {
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
}
window.addEventListener('resize', resizeCanvas);
resizeCanvas();

// Mouse tracking for the homepage mascot — eyes follow the cursor
// when no hand is detected (start & end screens).
window.addEventListener('mousemove', (e) => {
  if (!STATE.hand.detected && (STATE.screen === 'start' || STATE.screen === 'end')) {
    STATE.crosshair.x = e.clientX;
    STATE.crosshair.y = e.clientY;
  }
});

// ---------- Game state ----------
// Hand slots: "right" = aim hand (peace = track, palm = freeze)
//             "left"  = shoot hand (palm = ready, fist = fire)
const emptyHand = () => ({
  detected: false,
  gesture: 'none',
  prevGesture: 'none',
  rawGesture: 'none',
  rawStreak: 0,
  x: 0.5, y: 0.5,
  lastSeenAt: 0,
  fistHeldSince: 0,
  palmSize: 0.15,         // wrist-to-mid-knuckle distance, normalized
});

const STATE = {
  screen: 'start',           // start | calibrate | playing | end
  hand: emptyHand(),         // single tracked hand
  crosshair: { x: window.innerWidth / 2, y: window.innerHeight / 2 },
  crosshairActive: false,    // true when the hand is showing open palm
  lastShotAt: 0,
  // Calibration progress checklist
  calib: {
    handDetected: false,
    palmSeen: false,
    fistSeen: false,
  },
  // Calibration auto-tune samples
  calibPalmSamples: [],
  calibPalmSize: 0.15,
  rapidFireSeenAt: 0,
  lastRapidFireAt: 0,
  endIdleSince: 0,
  targets: [],
  particles: [],
  shots: [],
  score: 0,
  integrity: 100,
  timeLeft: 30,
  falsePositives: 0,
  killStreak: 0,
  roundStart: 0,
  lastSpawn: 0,
  // Googly eyes — pupil positions lerp toward target for lag effect
  eyes: {
    leftPupil:  { x: 0, y: 0 },
    rightPupil: { x: 0, y: 0 },
    nextBlinkAt: 0,
    blinkStart: 0,
  },
};

const CONFIG = {
  // One-euro filter (aim smoothing). Tuned at calibration based on palm size.
  oneEuroMinCutoff: 1.0,        // lower = steadier when still
  oneEuroBeta: 0.015,           // higher = snappier when moving fast
  handRangeMargin: 0.12,        // remap hand 0.12..0.88 → 0..1 (full screen reach)
  handLostGraceMs: 180,         // keep last hand state this long after detection drops
  gestureStableFrames: 3,       // default stable-frame requirement
  fistStableFrames: 1,          // fist triggers faster — feels more responsive
  fistCurlThreshold: 3,         // 3 of 4 fingers curled is enough
  shootCooldownMs: 220,
  rapidFireDelayMs: 280,        // hold fist longer than this → rapid fire engages
  rapidFireIntervalMs: 220,     // time between auto shots while holding
  calibPalmSizeDefault: 0.15,   // fallback; real value auto-measured during calibration
  rampSeconds: 45,              // difficulty reaches max after this many seconds
  coreRadius: 70,
  spawnIntervalStart: 1400,
  spawnIntervalEnd: 500,
  malwareSpeedStart: 50,        // px/sec
  malwareSpeedEnd: 140,
  safeSpawnChance: 0.28,
  trojanDisguiseChance: 0.5,    // chance a trojan spawns as disguised
  integrityPerMalware: 10,
  integrityPerFalsePositive: 5,
  wormDuplicateIntervalMs: 3500,  // avg time between duplications per worm
  wormDuplicateChancePerSec: 0.18, // probability each second a given worm spawns a copy
  wormMaxOnScreen: 10,             // safety cap so worms cant overrun everything
};

// ---------- Utility ----------
const rand = (a, b) => a + Math.random() * (b - a);
const lerp = (a, b, t) => a + (b - a) * t;
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---------- One-Euro filter ----------
// Low-lag low-jitter smoothing (Casiez et al.). One instance per axis.
class OneEuro {
  constructor(minCutoff, beta, dCutoff = 1.0) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.xPrev = null;
    this.dxPrev = 0;
    this.tPrev = null;
  }
  _alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }
  reset() { this.xPrev = null; this.dxPrev = 0; this.tPrev = null; }
  filter(x, tMs) {
    if (this.tPrev == null) {
      this.tPrev = tMs; this.xPrev = x; this.dxPrev = 0;
      return x;
    }
    const dt = Math.max(1e-3, (tMs - this.tPrev) / 1000);
    const dx = (x - this.xPrev) / dt;
    const aD = this._alpha(this.dCutoff, dt);
    const dxHat = aD * dx + (1 - aD) * this.dxPrev;
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = this._alpha(cutoff, dt);
    const xHat = a * x + (1 - a) * this.xPrev;
    this.tPrev = tMs; this.xPrev = xHat; this.dxPrev = dxHat;
    return xHat;
  }
}
const aimFilterX = new OneEuro(CONFIG.oneEuroMinCutoff, CONFIG.oneEuroBeta);
const aimFilterY = new OneEuro(CONFIG.oneEuroMinCutoff, CONFIG.oneEuroBeta);

// ---------- Target definitions ----------
const MALWARE_TYPES = [
  { id: 'virus',   name: 'Virus',   color: '#ff4060', img: 'virus.png',   hp: 1, score: 10, speedMul: 1.0 },
  { id: 'trojan',  name: 'Trojan',  color: '#ff7030', img: 'trojan.png',  hp: 2, score: 20, speedMul: 0.85 },
  { id: 'worm',    name: 'Worm',    color: '#ff4090', img: 'worm.png',    hp: 1, score: 15, speedMul: 1.2, zigzag: true },
  { id: 'spyware', name: 'Spyware', color: '#c040ff', img: 'spyware.png', hp: 1, score: 25, speedMul: 1.0, small: true },
];

const SAFE_TYPES = [
  { id: 'browser',  name: 'Browser',  color: '#33aaff', img: 'browser.png' },
  { id: 'document', name: 'Document', color: '#e8e8e8', img: 'document.png' },
  { id: 'image',    name: 'Image',    color: '#66ff99', img: 'image-file.png' },
  { id: 'music',    name: 'Music',    color: '#cc99ff', img: 'music-file.png' },
];

// ---------- Image assets ----------
const IMAGES = {};
function loadImage(name) {
  const img = new Image();
  img.src = 'assets/images/' + name;
  IMAGES[name] = img;
  return img;
}
['crosshair.png', 'system-core.png', 'bg-motherboard.png', 'disguised-file.png',
 'browser.png', 'document.png', 'image-file.png', 'music-file.png',
 'virus.png', 'trojan.png', 'worm.png', 'spyware.png'].forEach(loadImage);

function drawImageCentered(img, x, y, size) {
  if (!img || !img.complete || img.naturalWidth === 0) return false;
  ctx.drawImage(img, x - size / 2, y - size / 2, size, size);
  return true;
}

const FLAVOR_MALWARE_KILL = [
  'THREAT NEUTRALIZED', 'QUARANTINED', 'MALWARE REMOVED',
  'INFECTION CLEARED', 'PROCESS TERMINATED',
];
const FLAVOR_FALSE_POSITIVE = [
  'FALSE POSITIVE', 'LEGITIMATE PROCESS TERMINATED',
  'CRITICAL FILE DAMAGED', 'SYSTEM FILE DESTROYED',
  'WHY DID YOU SHOOT THAT',
];
const FLAVOR_CORE_HIT = [
  'INFECTION SPREADING', 'CORE BREACH', 'SYSTEM INTEGRITY DROPPING',
  'THIS IS YOUR FAULT',
];

// ---------- Particles & effects ----------
function spawnParticles(x, y, color, count = 12) {
  for (let i = 0; i < count; i++) {
    STATE.particles.push({
      x, y,
      vx: rand(-200, 200),
      vy: rand(-200, 200),
      life: 1,
      color,
      size: rand(2, 5),
    });
  }
}

// ---------- Target spawning ----------
function difficultyT() {
  const elapsed = (performance.now() - STATE.roundStart) / 1000;
  return clamp(elapsed / CONFIG.rampSeconds, 0, 1);
}

function spawnTarget() {
  const t = difficultyT();
  const speed = lerp(CONFIG.malwareSpeedStart, CONFIG.malwareSpeedEnd, t);

  // Spawn on edge
  const edge = Math.floor(rand(0, 4));
  let x, y;
  const m = 60;
  if (edge === 0)      { x = rand(m, canvas.width - m); y = -m; }
  else if (edge === 1) { x = canvas.width + m; y = rand(m, canvas.height - m); }
  else if (edge === 2) { x = rand(m, canvas.width - m); y = canvas.height + m; }
  else                 { x = -m; y = rand(m, canvas.height - m); }

  const isSafe = Math.random() < CONFIG.safeSpawnChance;

  if (isSafe) {
    const type = SAFE_TYPES[Math.floor(Math.random() * SAFE_TYPES.length)];
    STATE.targets.push(makeTarget({ x, y, speed: speed * 0.7, kind: 'safe', type }));
    return;
  }

  const malwareType = MALWARE_TYPES[Math.floor(Math.random() * MALWARE_TYPES.length)];

  // Only trojans can be disguised
  if (malwareType.id === 'trojan' && Math.random() < CONFIG.trojanDisguiseChance) {
    const safeSkin = SAFE_TYPES[Math.floor(Math.random() * SAFE_TYPES.length)];
    STATE.targets.push(makeTarget({
      x, y, speed: speed * malwareType.speedMul,
      kind: 'disguised',
      type: safeSkin,
      revealAt: performance.now() + rand(1500, 3000),
      malwareType,
    }));
  } else {
    STATE.targets.push(makeTarget({ x, y, speed: speed * malwareType.speedMul, kind: 'malware', type: malwareType }));
  }
}

function makeTarget(opts) {
  const size = opts.type.small ? 38 : (opts.type.heavy ? 64 : 50);
  return {
    ...opts,
    size,
    hp: opts.type.hp || 1,
    maxHp: opts.type.hp || 1,
    spawnAt: performance.now(),
    zigPhase: Math.random() * Math.PI * 2,
    nextDupeAt: performance.now() + rand(CONFIG.wormDuplicateIntervalMs * 0.6,
                                          CONFIG.wormDuplicateIntervalMs * 1.4),
  };
}

function duplicateWorm(parent) {
  // Spawn a copy next to the parent, slightly offset, with a brief birth flash
  const angle = Math.random() * Math.PI * 2;
  const offset = parent.size * 1.1;
  const child = makeTarget({
    x: parent.x + Math.cos(angle) * offset,
    y: parent.y + Math.sin(angle) * offset,
    speed: parent.speed,
    kind: 'malware',
    type: parent.type,
  });
  child.birthAt = performance.now();
  STATE.targets.push(child);
  spawnParticles(parent.x, parent.y, parent.type.color, 10);
  playBeep(520, 0.05, 'triangle');
}

// ---------- Hit detection ----------
function handleShot() {
  const now = performance.now();
  if (now - STATE.lastShotAt < CONFIG.shootCooldownMs) return;
  STATE.lastShotAt = now;

  STATE.shots.push({ x: STATE.crosshair.x, y: STATE.crosshair.y, life: 1 });
  playBeep(880, 0.05, 'square');

  // Find best target under crosshair (closest to center)
  let hit = null;
  let bestDist = Infinity;
  for (const tgt of STATE.targets) {
    const d = dist(STATE.crosshair, tgt);
    if (d < tgt.size && d < bestDist) {
      hit = tgt;
      bestDist = d;
    }
  }

  if (!hit) return;

  const effectiveKind = hit.kind === 'disguised' && performance.now() > hit.revealAt
    ? 'malware' : hit.kind;

  if (effectiveKind === 'safe') {
    // FALSE POSITIVE
    STATE.falsePositives++;
    STATE.integrity = Math.max(0, STATE.integrity - CONFIG.integrityPerFalsePositive);
    STATE.killStreak = 0;
    spawnParticles(hit.x, hit.y, '#ffffff', 20);
    showFlavor(pick(FLAVOR_FALSE_POSITIVE), 'safe-err');
    playBeep(120, 0.2, 'sawtooth');
    hit.dead = true;
  } else {
    // Malware (real or disguised)
    hit.hp--;
    spawnParticles(hit.x, hit.y, hit.type.color, 8);
    playBeep(660, 0.05, 'triangle');
    if (hit.hp <= 0) {
      const base = (hit.malwareType || hit.type).score;
      STATE.killStreak++;
      const bonus = STATE.killStreak >= 3 ? Math.floor(base * 0.5) : 0;
      STATE.score += base + bonus;
      spawnParticles(hit.x, hit.y, (hit.malwareType || hit.type).color, 18);
      showFlavor(pick(FLAVOR_MALWARE_KILL));
      hit.dead = true;
    }
  }
}

function pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

// ---------- Flavor text ----------
let flavorTimer = 0;
function showFlavor(text, mode) {
  const el = document.getElementById('flavor-text');
  el.textContent = text;
  el.classList.toggle('safe', mode === 'safe-err' ? false : false);
  el.classList.add('show');
  clearTimeout(flavorTimer);
  flavorTimer = setTimeout(() => el.classList.remove('show'), 900);
}

// ---------- Audio (simple WebAudio beeps) ----------
let audioCtx = null;
function ensureAudio() {
  if (!audioCtx) {
    try { audioCtx = new (window.AudioContext || window.webkitAudioContext)(); }
    catch (e) { audioCtx = null; }
  }
}
function playBeep(freq, dur, type = 'sine') {
  if (!audioCtx) return;
  const o = audioCtx.createOscillator();
  const g = audioCtx.createGain();
  o.type = type;
  o.frequency.value = freq;
  g.gain.value = 0.06;
  g.gain.exponentialRampToValueAtTime(0.0001, audioCtx.currentTime + dur);
  o.connect(g).connect(audioCtx.destination);
  o.start();
  o.stop(audioCtx.currentTime + dur);
}

// ---------- MediaPipe Hands ----------
let mpHands = null;
let mpCamera = null;

async function initHands() {
  // Try self-hosted MediaPipe first; fall back to CDN if a local file 404s.
  const LOCAL_BASE = 'assets/vendor/mediapipe/';
  const CDN_BASE = 'https://cdn.jsdelivr.net/npm/@mediapipe/hands/';
  let base = CDN_BASE;
  try {
    const r = await fetch(LOCAL_BASE + 'hands.binarypb', { method: 'HEAD' });
    if (r.ok) base = LOCAL_BASE;
  } catch (_) { /* keep CDN */ }
  mpHands = new Hands({
    locateFile: (f) => base + f,
  });
  mpHands.setOptions({
    maxNumHands: 1,
    modelComplexity: 0,
    minDetectionConfidence: 0.6,
    minTrackingConfidence: 0.5,
  });
  mpHands.onResults(onHandsResults);

  mpCamera = new Camera(video, {
    onFrame: async () => { await mpHands.send({ image: video }); },
    width: 640,
    height: 480,
  });
  await mpCamera.start();
}

// Classify a hand's landmarks into one of: 'fist' | 'palm' | 'other'
function classifyGesture(lm) {
  const palmCenter = { x: lm[9].x, y: lm[9].y };
  const fingers = [[8, 6], [12, 10], [16, 14], [20, 18]];
  const curled = fingers.map(([tipI, pipI]) => {
    const tip = lm[tipI], pip = lm[pipI];
    const dTip = Math.hypot(tip.x - palmCenter.x, tip.y - palmCenter.y);
    const dPip = Math.hypot(pip.x - palmCenter.x, pip.y - palmCenter.y);
    return dTip < dPip * 1.05;
  }).filter(Boolean).length;

  if (curled >= CONFIG.fistCurlThreshold) return 'fist';
  if (curled <= 1) return 'palm';
  return 'other';
}

// Palm center in 0..1, mirrored horizontally to match the mirrored preview.
// Remap the usable range so the player doesn't need to stretch to the webcam edges.
function palmPosition(lm) {
  const rawX = (lm[0].x + lm[5].x + lm[9].x + lm[13].x + lm[17].x) / 5;
  const rawY = (lm[0].y + lm[5].y + lm[9].y + lm[13].y + lm[17].y) / 5;
  const m = CONFIG.handRangeMargin;
  const remap = (v) => clamp((v - m) / (1 - 2 * m), 0, 1);
  return { x: 1 - remap(rawX), y: remap(rawY) };
}

function onHandsResults(results) {
  const hand = STATE.hand;
  const now = performance.now();

  const lmLists = results.multiHandLandmarks || [];
  if (lmLists.length === 0) {
    // Grace period: keep last hand state for a short window so a single
    // dropped MediaPipe frame doesn't snap the crosshair or reset gesture.
    if (hand.detected && now - hand.lastSeenAt < CONFIG.handLostGraceMs) return;
    hand.prevGesture = hand.gesture;
    hand.detected = false;
    hand.rawGesture = 'none';
    hand.rawStreak = 0;
    hand.gesture = 'none';
    return;
  }

  const lm = lmLists[0];
  hand.detected = true;
  hand.lastSeenAt = now;

  // Palm size = normalized wrist-to-middle-knuckle. Used to auto-tune filter.
  hand.palmSize = Math.hypot(lm[0].x - lm[9].x, lm[0].y - lm[9].y);
  if (STATE.screen === 'calibrate') {
    STATE.calibPalmSamples.push(hand.palmSize);
    if (STATE.calibPalmSamples.length > 120) STATE.calibPalmSamples.shift();
  }

  const raw = classifyGesture(lm);

  // Hysteresis: a new gesture only becomes "real" after N stable frames.
  // This kills jitter-fires when a palm briefly mis-classifies as fist.
  if (raw === hand.rawGesture) {
    hand.rawStreak++;
  } else {
    hand.rawGesture = raw;
    hand.rawStreak = 1;
  }

  hand.prevGesture = hand.gesture;
  // Asymmetric hysteresis: fist promotes faster than palm/other
  const needed = raw === 'fist' ? CONFIG.fistStableFrames : CONFIG.gestureStableFrames;
  if (hand.rawStreak >= needed || hand.gesture === 'none') {
    hand.gesture = raw;
  }

  const pos = palmPosition(lm);
  hand.x = pos.x;
  hand.y = pos.y;
}

// ---------- Game loop ----------
let lastFrame = performance.now();
function loop(now) {
  const dt = Math.min(0.05, (now - lastFrame) / 1000);
  lastFrame = now;

  update(dt, now);
  draw(now);

  requestAnimationFrame(loop);
}
requestAnimationFrame(loop);

function update(dt, now) {
  const hand = STATE.hand;

  // AIM: open palm → crosshair tracks hand (one-euro filtered).
  STATE.crosshairActive = (hand.detected && hand.gesture === 'palm');
  if (STATE.crosshairActive) {
    const targetX = hand.x * canvas.width;
    const targetY = hand.y * canvas.height;
    STATE.crosshair.x = aimFilterX.filter(targetX, now);
    STATE.crosshair.y = aimFilterY.filter(targetY, now);
    STATE.aimLatch = { x: STATE.crosshair.x, y: STATE.crosshair.y };
  }

  // FIRE: edge transition into 'fist' → shoot. Uses latched palm position so
  // the shot doesn't drag with any hand-shift during the fist.
  const fistEdge = hand.detected && hand.gesture === 'fist' && hand.prevGesture !== 'fist';
  if (fistEdge) {
    hand.fistHeldSince = now;
    if (STATE.aimLatch) {
      STATE.crosshair.x = STATE.aimLatch.x;
      STATE.crosshair.y = STATE.aimLatch.y;
    }
    if (STATE.screen === 'playing') handleShot();
    else if (STATE.screen === 'calibrate') {
      STATE.shots.push({ x: STATE.crosshair.x, y: STATE.crosshair.y, life: 1 });
      playBeep(880, 0.05, 'square');
    }
  }

  // RAPID FIRE: holding the fist past the delay auto-fires at the rapid interval
  if (hand.detected && hand.gesture === 'fist' &&
      now - hand.fistHeldSince > CONFIG.rapidFireDelayMs &&
      now - STATE.lastRapidFireAt > CONFIG.rapidFireIntervalMs) {
    STATE.lastRapidFireAt = now;
    if (STATE.screen === 'playing') { handleShot(); }
    else if (STATE.screen === 'calibrate') {
      STATE.shots.push({ x: STATE.crosshair.x, y: STATE.crosshair.y, life: 1 });
      playBeep(720, 0.04, 'square');
      STATE.rapidFireSeenAt = now;
    }
  }

  // Calibration checklist tracking
  if (STATE.screen === 'calibrate') {
    const c = STATE.calib;
    if (hand.detected) c.handDetected = true;
    if (hand.gesture === 'palm') c.palmSeen = true;
    if (fistEdge) c.fistSeen = true;
    if (STATE.rapidFireSeenAt > 0) c.rapidFireSeen = true;

    updateCalibrationUI();
  }

  // Gesture indicator box (bottom-right during gameplay)
  updateGestureBox();

  // Idle reset: on the end screen, if no hand is seen for 60s, auto-return home
  if (STATE.screen === 'end') {
    if (hand.detected) STATE.endIdleSince = now;
    if (!STATE.endIdleSince) STATE.endIdleSince = now;
    if (now - STATE.endIdleSince > 60000) {
      STATE.endIdleSince = 0;
      showScreen('start');
    }
  } else {
    STATE.endIdleSince = 0;
  }

  // Hover-to-shoot UI: highlight any enabled button under the crosshair,
  // and click it on fist edge.
  updateButtonHover();
  if (fistEdge && (STATE.screen === 'calibrate' || STATE.screen === 'end')) {
    triggerHoveredButton();
  }

  if (STATE.screen !== 'playing') {
    // still advance particles for visuals
    updateParticles(dt);
    updateShots(dt);
    return;
  }

  // Spawning (difficulty ramps with elapsed time)
  const t = difficultyT();
  const spawnInterval = lerp(CONFIG.spawnIntervalStart, CONFIG.spawnIntervalEnd, t);
  if (now - STATE.lastSpawn > spawnInterval) {
    spawnTarget();
    STATE.lastSpawn = now;
  }

  // Worm duplication — count current worms first to respect the cap
  let wormCount = 0;
  for (const t of STATE.targets) if (t.type && t.type.id === 'worm' && t.kind === 'malware') wormCount++;
  const worms = STATE.targets.filter(t => t.type && t.type.id === 'worm' && t.kind === 'malware');
  for (const w of worms) {
    if (wormCount >= CONFIG.wormMaxOnScreen) break;
    if (now < w.nextDupeAt) continue;
    // Roll each scheduled tick
    if (Math.random() < CONFIG.wormDuplicateChancePerSec) {
      duplicateWorm(w);
      wormCount++;
    }
    w.nextDupeAt = now + rand(CONFIG.wormDuplicateIntervalMs * 0.6,
                              CONFIG.wormDuplicateIntervalMs * 1.4);
  }

  // Move targets toward core
  const core = { x: canvas.width / 2, y: canvas.height / 2 };
  for (const tgt of STATE.targets) {
    const dx = core.x - tgt.x;
    const dy = core.y - tgt.y;
    const d = Math.hypot(dx, dy) || 1;
    let vx = (dx / d) * tgt.speed;
    let vy = (dy / d) * tgt.speed;
    if (tgt.type.zigzag) {
      tgt.zigPhase += dt * 6;
      const perpX = -dy / d, perpY = dx / d;
      vx += perpX * Math.sin(tgt.zigPhase) * 80;
      vy += perpY * Math.sin(tgt.zigPhase) * 80;
    }
    tgt.x += vx * dt;
    tgt.y += vy * dt;

    // Reached core?
    if (dist(tgt, core) < CONFIG.coreRadius + tgt.size * 0.5) {
      if (tgt.kind === 'safe') {
        // safe target reaching core is fine, just disappears
        tgt.dead = true;
      } else {
        const dmg = tgt.type.heavy ? CONFIG.integrityPerMalware * 1.5 : CONFIG.integrityPerMalware;
        STATE.integrity = Math.max(0, STATE.integrity - dmg);
        STATE.killStreak = 0;
        spawnParticles(tgt.x, tgt.y, tgt.type.color, 20);
        showFlavor(pick(FLAVOR_CORE_HIT), 'safe-err');
        playBeep(180, 0.3, 'sawtooth');
        tgt.dead = true;
      }
    }
  }

  // Remove dead
  STATE.targets = STATE.targets.filter(t => !t.dead);

  // Update HUD
  document.getElementById('score-value').textContent = STATE.score;
  document.getElementById('integrity-value').textContent = Math.round(STATE.integrity) + '%';
  document.getElementById('integrity-fill').style.width = STATE.integrity + '%';

  updateParticles(dt);
  updateShots(dt);

  // End condition: integrity depleted (no more timer)
  if (STATE.integrity <= 0) {
    endRound();
  }
}

function updateParticles(dt) {
  for (const p of STATE.particles) {
    p.x += p.vx * dt;
    p.y += p.vy * dt;
    p.vx *= 0.92;
    p.vy *= 0.92;
    p.life -= dt * 1.8;
  }
  STATE.particles = STATE.particles.filter(p => p.life > 0);
}

function updateShots(dt) {
  for (const s of STATE.shots) s.life -= dt * 4;
  STATE.shots = STATE.shots.filter(s => s.life > 0);
}

// ---------- Drawing ----------
function draw(now) {
  // Skip canvas work entirely when the slideshow covers the screen.
  if (STATE.screen === 'story') return;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  drawBackground(now);

  if (STATE.screen === 'playing' || STATE.screen === 'calibrate') {
    if (STATE.screen === 'playing') drawCore(now);
    drawTargets(now);
    drawParticles();
    drawShots();
    drawCrosshair();
  }

  if (STATE.screen === 'end') {
    drawShots();
    drawCrosshair();
  }
}

function drawBackground(now) {
  // Dark base
  ctx.fillStyle = '#020a07';
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  // Motherboard image (cover)
  const bg = IMAGES['bg-motherboard.png'];
  if (bg && bg.complete && bg.naturalWidth > 0) {
    ctx.globalAlpha = 0.55;
    // cover fit
    const ir = bg.naturalWidth / bg.naturalHeight;
    const cr = canvas.width / canvas.height;
    let dw, dh;
    if (cr > ir) { dw = canvas.width; dh = canvas.width / ir; }
    else         { dh = canvas.height; dw = canvas.height * ir; }
    ctx.drawImage(bg, (canvas.width - dw) / 2, (canvas.height - dh) / 2, dw, dh);
    ctx.globalAlpha = 1;
  }

  // Subtle grid overlay
  ctx.strokeStyle = 'rgba(0, 255, 156, 0.06)';
  ctx.lineWidth = 1;
  const gs = 60;
  for (let x = 0; x < canvas.width; x += gs) {
    ctx.beginPath();
    ctx.moveTo(x, 0); ctx.lineTo(x, canvas.height); ctx.stroke();
  }
  for (let y = 0; y < canvas.height; y += gs) {
    ctx.beginPath();
    ctx.moveTo(0, y); ctx.lineTo(canvas.width, y); ctx.stroke();
  }
}

function drawCore(now, opts = {}) {
  const cx = opts.cx ?? canvas.width / 2;
  const cy = opts.cy ?? canvas.height / 2;
  const baseR = opts.r ?? CONFIG.coreRadius;
  const pulse = 1 + Math.sin(now / 300) * 0.08;
  const r = baseR * pulse;

  // Outer glow
  const grad = ctx.createRadialGradient(cx, cy, r * 0.3, cx, cy, r * 2);
  const health = STATE.integrity / 100;
  const coreColor = health > 0.5 ? '#00ff9c' : (health > 0.25 ? '#ffaa00' : '#ff4060');
  grad.addColorStop(0, coreColor);
  grad.addColorStop(0.4, coreColor + '88');
  grad.addColorStop(1, 'transparent');
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(cx, cy, r * 2, 0, Math.PI * 2);
  ctx.fill();

  // Core image
  const coreImg = IMAGES['system-core.png'];
  const drewCore = drawImageCentered(coreImg, cx, cy, r * 2);
  if (!drewCore) {
    ctx.fillStyle = coreColor;
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#001a0e';
    ctx.font = 'bold 18px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('SYSTEM', cx, cy - 6);
    ctx.fillText('CORE', cx, cy + 12);
  }

  // Ring
  ctx.strokeStyle = coreColor;
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  // Googly eyes
  drawGooglyEyes(cx, cy, r, coreColor, now);

  // Name label below the core, matching target-label style
  ctx.fillStyle = '#7affc7';
  ctx.font = '11px monospace';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('System', cx, cy + r + 14);
}

function drawGooglyEyes(cx, cy, r, coreColor, now) {
  // HORIZONTAL pill eyes — wider than tall
const eyeSpacing = r * 0.4;
const eyeRX = r * 0.22;        // narrower eye width
const eyeRY = r * 0.15;        // flatter / shorter eye height
const pupilR = eyeRY * 0.8;   // pupils almost fill the eye height

const travelX = Math.max(1, eyeRX - pupilR - 1);
const travelY = Math.max(1, eyeRY - pupilR * 0.92);

  // Health-based mood: happy / neutral / worried / panicked
  const h = STATE.integrity;
  const mood = h > 70 ? 'happy' : h > 40 ? 'neutral' : h > 20 ? 'worried' : 'panicked';
  const pupilColor = mood === 'panicked' ? '#ff2040' : '#0a0a0a';

  const eyeY = cy - r * 0.12;
  const leftEye  = { x: cx - eyeSpacing, y: eyeY };
  const rightEye = { x: cx + eyeSpacing, y: eyeY };

  // Pupil tracking (clamped to rectangular travel region, lerped for lag)
  for (const [eye, pupilKey] of [[leftEye, 'leftPupil'], [rightEye, 'rightPupil']]) {
    const dx = STATE.crosshair.x - eye.x;
    const dy = STATE.crosshair.y - eye.y;
    const tx = clamp(dx, -travelX, travelX);
    const ty = clamp(dy, -travelY, travelY);
    const p = STATE.eyes[pupilKey];
    p.x = lerp(p.x, tx, 0.22);
    p.y = lerp(p.y, ty, 0.22);
  }

  // Blink every 3–6s
  if (STATE.eyes.nextBlinkAt === 0) STATE.eyes.nextBlinkAt = now + rand(3000, 6000);
  let blinkK = 0;
  if (now >= STATE.eyes.nextBlinkAt && STATE.eyes.blinkStart === 0) STATE.eyes.blinkStart = now;
  if (STATE.eyes.blinkStart > 0) {
    const t = (now - STATE.eyes.blinkStart) / 140;
    if (t >= 1) {
      STATE.eyes.blinkStart = 0;
      STATE.eyes.nextBlinkAt = now + rand(3000, 6000);
    } else {
      blinkK = 1 - Math.abs(t * 2 - 1);
    }
  }

  const wob = Math.sin(now / 200) * 0.8;

  // ---------- Eyes ----------
  // Oval eyes (ellipse)
  for (const [eye, pupilKey] of [[leftEye, 'leftPupil'], [rightEye, 'rightPupil']]) {
    const openY = eyeRY * (1 - blinkK);
    const h = Math.max(1, openY);

    // White oval — no outline
    ctx.fillStyle = '#ffffff';
    ctx.beginPath();
    ctx.ellipse(eye.x, eye.y, eyeRX, h, 0, 0, Math.PI * 2);
    ctx.fill();

    // Pupil clipped to oval
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(eye.x, eye.y, eyeRX, h, 0, 0, Math.PI * 2);
    ctx.clip();

    const p = STATE.eyes[pupilKey];
    ctx.fillStyle = pupilColor;
    ctx.beginPath();
    ctx.arc(eye.x + p.x + wob, eye.y + p.y, pupilR, 0, Math.PI * 2);
    ctx.fill();

    ctx.restore();
  }

  // ---------- Eyebrows ----------
  // Chunky short floating bars above each eye
  let browAngle = 0;
  let browLift = r * 0.14;
  if (mood === 'happy')        { browAngle =  0.00; }
  else if (mood === 'neutral') { browAngle =  0.00; }
  else if (mood === 'worried') { browAngle = -0.30; browLift = r * 0.10; }
  else                         { browAngle = -0.50; browLift = r * 0.08; }

  if (mood === 'panicked') browLift += Math.sin(now / 60) * 1.5;

  const browLen = eyeRX * 1;         // wider
  const browThick = Math.max(2, r * 0.10);
  const browY = eyeY - eyeRY - browLift;

  drawBrow(leftEye.x,  browY, browLen, browThick, -browAngle);
  drawBrow(rightEye.x, browY, browLen, browThick,  browAngle);

  // ---------- Mouth ----------
  const mouthY = cy + r * 0.1;
  const mouthW = r * 0.2;
  drawMouth(cx, mouthY, mouthW, mood, now);
}

function drawBrow(cx, cy, len, thick, angle) {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.rotate(angle);
  ctx.fillStyle = '#0a1a14';
  ctx.beginPath();
  // Rounded rect brow
  const hl = len / 2;
  const ht = thick / 2;
  ctx.moveTo(-hl + ht, -ht);
  ctx.lineTo( hl - ht, -ht);
  ctx.quadraticCurveTo(hl, -ht, hl, 0);
  ctx.quadraticCurveTo(hl, ht, hl - ht, ht);
  ctx.lineTo(-hl + ht, ht);
  ctx.quadraticCurveTo(-hl, ht, -hl, 0);
  ctx.quadraticCurveTo(-hl, -ht, -hl + ht, -ht);
  ctx.fill();
  ctx.restore();
}

function drawMouth(cx, cy, w, mood, now) {
  ctx.strokeStyle = '#0a0a0a';
  ctx.fillStyle = '#0a0a0a';
  ctx.lineWidth = Math.max(6, w * 0.32);
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  if (mood === 'happy' || mood === 'neutral') {
    // Tiny centered "u" smile — matches reference art
    const h = w * 0.7;
    ctx.beginPath();
    ctx.moveTo(cx - w / 2, cy - h * 0.2);
    ctx.quadraticCurveTo(cx, cy + h, cx + w / 2, cy - h * 0.2);
    ctx.stroke();
  } else if (mood === 'worried') {
    // Small flat frown / wavy line
    ctx.beginPath();
    const steps = 4;
    const amp = w * 0.12;
    const stepW = w / steps;
    ctx.moveTo(cx - w / 2, cy);
    for (let i = 1; i <= steps; i++) {
      const x = cx - w / 2 + stepW * i;
      const y = cy + (i % 2 === 0 ? -amp : amp);
      ctx.lineTo(x, y);
    }
    ctx.stroke();
  } else {
    // Panicked — open O with tongue
    const jitter = Math.sin(now / 50) * 1.5;
    const mh = w * 0.6 + jitter;
    ctx.beginPath();
    ctx.ellipse(cx, cy + w * 0.15, w * 0.45, mh, 0, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#ff4060';
    ctx.beginPath();
    ctx.ellipse(cx, cy + w * 0.35, w * 0.3, mh * 0.45, 0, 0, Math.PI);
    ctx.fill();
  }
}

function drawTargets(now) {
  for (const tgt of STATE.targets) {
    const revealed = tgt.kind === 'disguised' && now > tgt.revealAt;
    const displayType = revealed ? tgt.malwareType : tgt.type;
    const displayKind = revealed ? 'malware' : tgt.kind;

    ctx.save();
    ctx.translate(tgt.x, tgt.y);

    // Halo/glow under icon
    const glowColor = displayKind === 'malware' ? displayType.color
                    : displayKind === 'safe'    ? '#00ff9c' : '#ffaa00';
    const glow = ctx.createRadialGradient(0, 0, 4, 0, 0, tgt.size * 0.9);
    glow.addColorStop(0, glowColor + '66');
    glow.addColorStop(1, 'transparent');
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(0, 0, tgt.size * 0.9, 0, Math.PI * 2);
    ctx.fill();

    // Birth flash (newly duplicated worm)
    if (tgt.birthAt && now - tgt.birthAt < 350) {
      const k = 1 - (now - tgt.birthAt) / 350;
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2 + 4 * k;
      ctx.globalAlpha = k;
      ctx.beginPath();
      ctx.arc(0, 0, tgt.size * (0.6 + 0.6 * (1 - k)), 0, Math.PI * 2);
      ctx.stroke();
      ctx.globalAlpha = 1;
    }

    // Pick image: disguised shows its safe skin until reveal, then flips to malware
    let imgName;
    if (tgt.kind === 'disguised' && !revealed) imgName = tgt.type.img;
    else if (revealed) imgName = tgt.malwareType.img;
    else imgName = displayType.img;

    const img = IMAGES[imgName];
    let drew = drawImageCentered(img, 0, 0, tgt.size);

    // Malware jitter: quick redraw offset for glitch feel
    if (displayKind === 'malware' && drew) {
      const jitter = Math.sin(now / 60 + tgt.spawnAt) * 2;
      if (Math.random() < 0.15) {
        ctx.globalAlpha = 0.4;
        ctx.drawImage(img, -tgt.size / 2 + jitter, -tgt.size / 2, tgt.size, tgt.size);
        ctx.globalAlpha = 1;
      }
    }

    // Fallback shape if image not ready
    if (!drew) {
      ctx.fillStyle = displayType.color + '44';
      ctx.strokeStyle = displayType.color;
      ctx.lineWidth = 2;
      ctx.beginPath();
      roundRect(ctx, -tgt.size / 2, -tgt.size / 2, tgt.size, tgt.size, 8);
      ctx.fill();
      ctx.stroke();
    }

    // HP pips for tankier enemies
    if (displayKind === 'malware' && tgt.maxHp > 1) {
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 12px monospace';
      ctx.textAlign = 'center';
      ctx.fillText(tgt.hp + '/' + tgt.maxHp, 0, -tgt.size / 2 - 6);
    }

    // Name label
    ctx.fillStyle = displayKind === 'malware' ? '#ff8090' : '#7affc7';
    ctx.font = '11px monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(displayType.name, 0, tgt.size / 2 + 12);

    ctx.restore();
  }
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.moveTo(x + r, y);
  ctx.lineTo(x + w - r, y);
  ctx.quadraticCurveTo(x + w, y, x + w, y + r);
  ctx.lineTo(x + w, y + h - r);
  ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  ctx.lineTo(x + r, y + h);
  ctx.quadraticCurveTo(x, y + h, x, y + h - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
}

function drawParticles() {
  for (const p of STATE.particles) {
    ctx.globalAlpha = clamp(p.life, 0, 1);
    ctx.fillStyle = p.color;
    ctx.fillRect(p.x - p.size / 2, p.y - p.size / 2, p.size, p.size);
  }
  ctx.globalAlpha = 1;
}

function drawShots() {
  for (const s of STATE.shots) {
    ctx.globalAlpha = s.life;
    ctx.strokeStyle = '#00ff9c';
    ctx.lineWidth = 3;
    ctx.beginPath();
    const r = 40 * (1 - s.life) + 20;
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.stroke();
  }
  ctx.globalAlpha = 1;
}

function drawCrosshair() {
  const hand = STATE.hand;
  if (!hand.detected) return;

  const { x, y } = STATE.crosshair;
  // Palm → aim (green, large). Fist → fire (orange, smaller).
  const isFist = hand.gesture === 'fist';
  const color = isFist ? '#ffaa00' : '#00ff9c';
  const size  = isFist ? 72 : 88;

  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 18;

  const img = IMAGES['crosshair.png'];
  const drew = drawImageCentered(img, x, y, size);

  if (!drew) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, 32, 0, Math.PI * 2);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(x, y, 4, 0, Math.PI * 2);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(x - 44, y); ctx.lineTo(x - 14, y);
    ctx.moveTo(x + 14, y); ctx.lineTo(x + 44, y);
    ctx.moveTo(x, y - 44); ctx.lineTo(x, y - 14);
    ctx.moveTo(x, y + 14); ctx.lineTo(x, y + 44);
    ctx.stroke();
  } else if (isFist) {
    ctx.strokeStyle = color;
    ctx.lineWidth = 3;
    ctx.beginPath();
    ctx.arc(x, y, size * 0.55, 0, Math.PI * 2);
    ctx.stroke();
  }

  ctx.restore();

  // Status text under crosshair
  ctx.fillStyle = color;
  ctx.font = 'bold 12px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(isFist ? 'FIRE' : 'AIM', x, y + size / 2 + 16);
}

// ---------- Screen flow ----------
function showScreen(name) {
  STATE.screen = name;
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
  const map = {
    start: 'screen-start',
    calibrate: 'screen-calibrate',
    playing: 'hud',
    end: 'screen-end',
    story: 'screen-story',
  };
  const el = document.getElementById(map[name]);
  if (el) el.classList.add('active');

  // Story button only visible on homepage
  const storyBtn = document.getElementById('btn-story');
  if (storyBtn) storyBtn.classList.toggle('visible', name === 'start');
}

// ---------- Story slideshow ----------
const STORY_SLIDES = 7;
let storyIndex = 1;

function openStory() {
  storyIndex = 1;
  showStorySlide();
  showScreen('story');
  const audio = document.getElementById('story-audio');
  if (audio) {
    audio.currentTime = 0;
    audio.volume = 0.7;
    audio.play().catch(() => {});
  }
}

function showStorySlide() {
  const img = document.getElementById('story-image');
  const cap = document.getElementById('story-caption');
  img.src = `assets/images/story${storyIndex}.png`;
  cap.textContent = storyIndex < STORY_SLIDES ? 'CLICK TO CONTINUE' : 'BACK TO HOME';
}

function advanceStory() {
  if (storyIndex < STORY_SLIDES) {
    storyIndex++;
    showStorySlide();
  } else {
    closeStory();
  }
}

function closeStory() {
  const audio = document.getElementById('story-audio');
  if (audio) { audio.pause(); audio.currentTime = 0; }
  showScreen('start');
}

let handsInitialized = false;
async function startCalibration() {
  ensureAudio();
  resetCalibration();
  showScreen('calibrate');
  if (handsInitialized) return; // MediaPipe already running — skip re-init
  showLoading(true);
  try {
    await initHands();
    handsInitialized = true;
    showLoading(false);
  } catch (e) {
    showLoading(false);
    showCameraError(e.message || String(e));
  }
}

function showLoading(on) {
  const el = document.getElementById('loading-overlay');
  if (el) el.hidden = !on;
}

function showCameraError(msg) {
  const el = document.getElementById('error-overlay');
  const m = document.getElementById('error-message');
  if (m) m.textContent = msg || 'Could not access webcam.';
  if (el) el.hidden = false;
}

function hideCameraError() {
  const el = document.getElementById('error-overlay');
  if (el) el.hidden = true;
}

// ---------- Hover-to-shoot UI ----------
function hoverableButtons() {
  // Only buttons on currently active screens
  const btns = document.querySelectorAll('.screen.active .big-btn');
  return Array.from(btns).filter(b => !b.disabled);
}

function buttonUnderCrosshair() {
  const { x, y } = STATE.crosshair;
  for (const btn of hoverableButtons()) {
    const r = btn.getBoundingClientRect();
    if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return btn;
  }
  return null;
}

function updateButtonHover() {
  const target = buttonUnderCrosshair();
  document.querySelectorAll('.big-btn.hovered').forEach(b => {
    if (b !== target) b.classList.remove('hovered');
  });
  if (target) target.classList.add('hovered');
}

function updateGestureBox() {
  const box = document.getElementById('gesture-box');
  const val = document.getElementById('gb-value');
  if (!box || !val) return;
  const hand = STATE.hand;
  const g = !hand.detected ? 'none' : hand.gesture;
  const labelMap = { palm: 'PALM', fist: 'FIST', other: '...', none: 'NONE' };
  val.textContent = labelMap[g] || '—';
  box.className = 'gesture-box ' + g;
}

function triggerHoveredButton() {
  const target = buttonUnderCrosshair();
  if (target) {
    target.classList.remove('hovered');
    target.click();
    playBeep(880, 0.08, 'square');
  }
}

function resetCalibration() {
  STATE.calib = { handDetected: false, palmSeen: false, fistSeen: false, rapidFireSeen: false };
  STATE.calibPalmSamples = [];
  STATE.rapidFireSeenAt = 0;
  aimFilterX.reset();
  aimFilterY.reset();
  document.querySelectorAll('.checklist li').forEach(li => li.classList.remove('done'));
  const btn = document.getElementById('btn-begin');
  if (btn) btn.disabled = true;
}

// When calibration completes, auto-tune the one-euro filter based on how
// big the player's hand appears in the frame (close player vs far player).
function autoTuneFilter() {
  const samples = STATE.calibPalmSamples;
  if (samples.length < 10) return;
  const avg = samples.reduce((a, b) => a + b, 0) / samples.length;
  STATE.calibPalmSize = avg;
  // Small palm (far away) → noise is a bigger fraction of motion → smooth harder.
  // Big palm (close up) → can afford snappier response.
  const t = clamp((avg - 0.08) / (0.22 - 0.08), 0, 1);
  const minCutoff = lerp(0.6, 1.4, t);
  const beta = lerp(0.008, 0.022, t);
  aimFilterX.minCutoff = minCutoff;
  aimFilterY.minCutoff = minCutoff;
  aimFilterX.beta = beta;
  aimFilterY.beta = beta;
}

const GESTURE_LABEL = {
  palm:  '🖐 OPEN PALM',
  fist:  '✊ FIST',
  other: '… (unclear)',
  none:  'NOT DETECTED',
};

function updateCalibrationUI() {
  const c = STATE.calib;
  const hand = STATE.hand;

  const hg = document.getElementById('hand-gesture');
  if (hg) {
    hg.textContent = hand.detected ? GESTURE_LABEL[hand.gesture] : 'NOT DETECTED';
    hg.className = 'panel-gesture ' +
      (!hand.detected ? 'idle' : (hand.gesture === 'palm' || hand.gesture === 'fist' ? 'good' : ''));
  }

  document.querySelectorAll('.checklist li').forEach(li => {
    const key = li.dataset.key;
    if (c[key]) li.classList.add('done'); else li.classList.remove('done');
  });

  const complete = c.handDetected && c.palmSeen && c.fistSeen && c.rapidFireSeen;
  const panel = document.getElementById('panel-hand');
  const wasComplete = panel.classList.contains('complete');
  panel.classList.toggle('complete', complete);
  document.getElementById('btn-begin').disabled = !complete;
  // On the transition to complete, auto-tune the aim filter once.
  if (complete && !wasComplete) autoTuneFilter();
}

function startRound() {
  STATE.targets = [];
  STATE.particles = [];
  STATE.shots = [];
  STATE.score = 0;
  STATE.integrity = 100;
  STATE.falsePositives = 0;
  STATE.killStreak = 0;
  STATE.roundStart = performance.now();
  STATE.lastSpawn = performance.now();
  showScreen('playing');
}

function endRound() {
  showScreen('end');
  document.getElementById('end-score').textContent = STATE.score;
  document.getElementById('end-fp').textContent = STATE.falsePositives;

  const rank = computeRank();
  document.getElementById('end-rank').textContent = rank.name;
  document.getElementById('end-flavor').textContent = rank.flavor;
  document.getElementById('end-title').textContent = 'SYSTEM COMPROMISED';
  playBeep(220, 0.5, 'sine');
}

function computeRank() {
  const s = STATE.score;
  const fp = STATE.falsePositives;
  const survived = (performance.now() - STATE.roundStart) / 1000;

  if (survived < 10) return { name: 'MALWARE MAGNET', flavor: 'The system died in seconds. You are why.' };
  if (fp >= 5)       return { name: 'CERTIFIED CLICKER', flavor: 'You shot almost everything. Including the important things.' };
  if (s >= 500 && fp <= 1) return { name: 'THREAT HUNTER', flavor: 'Surgical. The firewall is impressed. A little.' };
  if (s >= 300)      return { name: 'JUNIOR ANALYST', flavor: 'Not bad. Still on probation.' };
  if (s >= 150)      return { name: 'SAFE USER', flavor: 'You tried. That counts for something.' };
  return { name: 'PUBLIC WI-FI WARRIOR', flavor: 'Please stop downloading .exe files from forums.' };
}

// ---------- Button wiring ----------
document.getElementById('btn-start').addEventListener('click', () => {
  ensureAudio();
  startCalibration();
});
document.getElementById('btn-begin').addEventListener('click', () => {
  startRound();
});
document.getElementById('btn-again').addEventListener('click', () => {
  startRound();
});
document.getElementById('btn-story').addEventListener('click', (e) => {
  e.stopPropagation();
  openStory();
});
document.getElementById('screen-story').addEventListener('click', () => {
  advanceStory();
});

document.getElementById('btn-retry').addEventListener('click', () => {
  hideCameraError();
  handsInitialized = false;
  startCalibration();
});

// Show story button on initial load (homepage is active by default)
document.getElementById('btn-story').classList.add('visible');

// What the screen draws and says, as pure functions, so the numbers in the layout can be tested.
const TAU = 2 * Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const STAGE_M = 3;
// the stage is fixed so that nothing rescales during a recording
export const FAN = 70 * Math.PI / 180;
export const ARC_POOL = 900;

// Doppler dots are decoration: where one starts and how far it goes is not a distance. They start anywhere on the stage and
// travel off its far edge, so no curve of any distance shows where the sensing "stops".
export const dopplerStart = (rand) => 0.2 + (STAGE_M - 0.4) * rand();
export const dopplerDotAt = (r0, velocity, ageS, calm = false) => (calm ? r0 : r0 - velocity * ageS);
export const dopplerDotFade = (r) => clamp((STAGE_M - r) / 0.3, 0, 1);

// Single modes (Range, Doppler): one stage, laptop at the bottom centre.
export const DESK_BOTTOM = 96;
export function stageLayout(w, h, running) {
  const narrow = w <= 600, top = narrow ? 192 : 160, bottom = !narrow ? DESK_BOTTOM : running ? 248 : 104, inset = narrow ? 16 : 24;
  const o = { x: w / 2, y: h - bottom };
  return { o, top, S: Math.floor((o.y - top) / STAGE_M), left: inset, right: w - inset, inset, w };
}

// All: the radar as the hero, the Doppler strip and the breathing strand beside it (wide) or under it (narrow).
// The side panels' drawings shrink from 176 px as the window gets shorter, so that they end above the stage's foot.
export function allLayout(w, h) {
  const wide = w >= 1000, side = 440;
  if (wide) {
    const sx = w - 24 - side, right = sx - 24, top = 160, o = { x: (24 + right) / 2, y: h - DESK_BOTTOM };
    const dh = clamp(Math.floor((o.y - 304) / 2), 64, 176), by = 216 + dh;
    const panel = (y) => ({ x: sx, y, w: side });
    return {
      wide, hero: { o, top, S: Math.floor((o.y - top) / STAGE_M), left: 24, right, inset: 24, w },
      hairline: { x: sx - 12, y0: 80, y1: o.y },
      range: { x: 24, y: 72, w: right - 24 },
      doppler: { ...panel(80), strip: { x: sx, y: 144, w: side, h: dh }, state: { x: sx, y: 144 + dh } },
      breathing: { ...panel(by), strand: { x: sx, y: by + 64, w: side, h: dh }, state: { x: sx, y: by + 64 + dh } },
      status: { x: sx, w: side },
    };
  }
  // 'device' under 16 px of clear space before the Doppler header, and 16 px between the breathing header and the wave
  const x = 16, wd = w - 32, o = { x: w / 2, y: 376 };
  return {
    wide, hero: { o, top: 376 - 3 * 77, S: 77, left: x, right: w - x, inset: 16, w },
    hairline: null,
    range: { x, y: 68, w: wd },
    doppler: { x, y: 416, w: wd, strip: { x, y: 444, w: wd, h: 60 }, state: { x, y: 488 } },
    breathing: { x, y: 516, w: wd, strand: { x, y: 566, w: wd, h: 46 }, state: { x, y: 618 } },
    status: null,
  };
}

// The widest angle either side of straight ahead at which a point `metres` out still sits inside the fan and the stage edges.
// The left axis labels take 24 px, and no arc is wider than 84% of the canvas, so none touches the edge of a phone.
export function fanLimit(lay, metres) {
  const edge = Math.min(lay.o.x - lay.left - 24, lay.right - lay.o.x, 0.42 * lay.w), px = lay.S * metres;
  return px > 0 ? Math.min(FAN, Math.asin(Math.min(1, edge / px))) : FAN;
}

// ---- Room arcs: one dot per spacing along a circle round the laptop. ----
export const arcSpacing = (excessDb) => clamp(16 - excessDb / 2, 7, 14);
export const arcAlpha = (excessDb) => clamp(0.45 + excessDb / 40, 0.45, 0.7);
export const ARC_FLOOR = 0.45, DOT_MIN = 1.8; // the least alpha and radius that survive video compression
// slow and small: 22% at T plus 12% at T / 2.7, so the fastest part is about 1.1 s and the swing under 35%
export const arcFlicker = (d, t) => 1 + 0.22 * Math.sin(TAU * t / d.T + d.p1) + 0.12 * Math.sin(TAU * t * 2.7 / d.T + d.p2);
export function arcFade(arc, now, calm) {
  const inn = clamp((now - arc.born) / (calm ? 150 : 600), 0, 1);
  const out = arc.gone === null ? 1 : clamp(1 - (now - arc.gone) / (calm ? 150 : 900), 0, 1);
  return inn * out;
}

const arcCount = (echo, lay, factor) => Math.max(1, Math.round(2 * fanLimit(lay, echo.range) * lay.S * echo.range / (arcSpacing(echo.excessDb) * factor)));

// u is the place across the fan, -1 to 1, so the dot keeps its place when the window is resized.
export function arcDots(echo, lay, rand, gauss, factor = 1) {
  return Array.from({ length: arcCount(echo, lay, factor) }, () => ({
    u: 2 * rand() - 1, dr: clamp(0.03 * gauss(), -0.06, 0.06), T: 3 + 4 * rand(), p1: TAU * rand(), p2: TAU * rand(),
  }));
}

// Limit: spacing of arcs that already exist is not widened when a new one pushes the total past the pool; the pool cap in the drawing code holds.
export function spacingFactor(echoes, lay) {
  const total = echoes.reduce((t, e) => t + arcCount(e, lay, 1), 0);
  return Math.max(1, total / ARC_POOL);
}

// arcs: {range, excessDb, born, gone, dots, id}. An echo with the arc's track id is that arc, so a track keeps its arc as its range settles;
// without an id, or for a new track, an echo within 6 cm of a live arc is that arc; otherwise it is a new one, and the old one fades.
export function reconcileArcs(arcs, echoes, now, build) {
  const used = new Set(), next = [];
  for (const a of arcs) {
    if (a.gone !== null) { if (now - a.gone <= 900) next.push(a); continue; }
    let best = a.id === undefined ? null : echoes.find((e) => !used.has(e) && e.id === a.id) ?? null;
    if (!best) {
      for (const e of echoes) {
        if (!used.has(e) && e.id === undefined && Math.abs(e.range - a.range) <= 0.06 && (!best || Math.abs(e.range - a.range) < Math.abs(best.range - a.range))) best = e;
      }
    }
    if (best) { used.add(best); a.excessDb = best.excessDb; } else a.gone = now;
    next.push(a);
  }
  for (const e of echoes) if (!used.has(e)) next.push({ range: e.range, excessDb: e.excessDb, id: e.id, born: now, gone: null, dots: build(e) });
  return next;
}

// ---- Dot-letter labels: WALL written in dots above the middle of an arc. ----
// 5 columns by 7 rows per letter; only the letters WALL needs.
const GLYPHS = {
  W: ['10001', '10001', '10001', '10101', '10101', '10101', '01010'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
};
export const LABEL_PITCH = 5, LABEL_ALPHA = 0.8;
export const WALL_MIN_M = 1.5, WALL_HOLD_S = 10;

// The wall is the only steady echo the screen draws: the farthest track, if it is beyond 1.5 m, has held 10 s and sits on the stage.
// It is a guess from distance and steadiness. Every other track is only recorded (objects were dropped on purpose).
export function wallEcho(echoes) {
  const far = (echoes ?? []).reduce((a, b) => (!a || b.range > a.range ? b : a), null);
  return far && far.range > WALL_MIN_M && far.range <= STAGE_M && far.heldS >= WALL_HOLD_S ? far : null;
}

export const labelSize = (text) => ({ w: (text.length * 6 - 2) * LABEL_PITCH + 2 * DOT_MIN, h: 6 * LABEL_PITCH + 2 * DOT_MIN });

// Dots of the word, each with its own slow flicker and a small delay so the word forms and fades dot by dot.
export function labelDots(text, rand) {
  const out = [];
  [...text].forEach((ch, k) => GLYPHS[ch].forEach((row, y) => [...row].forEach((on, x) => {
    if (on === '1') out.push({ col: k * 6 + x, row: y, T: 3 + 4 * rand(), p1: TAU * rand(), p2: TAU * rand(), delay: 400 * rand() });
  })));
  return out;
}

// label: {born, gone}; the dot's own delay staggers the 300 ms fade, so the whole word is in or out within 700 ms.
export function labelFade(label, d, now, calm) {
  const inn = clamp((now - label.born - (calm ? 0 : d.delay)) / (calm ? 150 : 300), 0, 1);
  const out = label.gone === null ? 1 : clamp(1 - (now - label.gone - (calm ? 0 : d.delay)) / (calm ? 150 : 300), 0, 1);
  return inn * out;
}
export const labelAlpha = (d, now, fade, calm) => Math.min(1, calm ? LABEL_ALPHA * fade : Math.max(ARC_FLOOR, LABEL_ALPHA * arcFlicker(d, now / 1000)) * fade);

// items: {key, text, range}. Each word is centred on the laptop's axis, above the top of its arc, or just inside the arc where there is
// no room above. Words are kept off each other (a 6 px gap) by nudging along the axis, off the ruler's labels, and inside the stage;
// one that cannot be placed is left out. Returns [{key, text, x, y, w, h}] (x, y: top left of the word's box).
export function layoutLabels(items, lay) {
  const gap = 0.06 * lay.S + 8, placed = [], floor = lay.o.y - 18, ruler = lay.left + 64;
  const clear = (y, h) => placed.every((b) => y + h + 6 <= b.y || b.y + b.h + 6 <= y);
  for (const it of [...items].sort((a, b) => b.range - a.range)) {
    const { w, h } = labelSize(it.text), arcY = lay.o.y - lay.S * it.range;
    const x = clamp(lay.o.x - w / 2, ruler, Math.max(ruler, lay.w - 8 - w));
    for (const [from, dir] of [[arcY - gap - h, -1], [arcY + gap, 1]]) {
      let y = from;
      while (y >= lay.top && y + h <= floor && !clear(y, h)) y += dir * 4;
      if (y >= lay.top && y + h <= floor) { placed.push({ key: it.key, text: it.text, x, y, w, h }); break; }
    }
  }
  return placed;
}

// ---- Words ----
export const roundTo = (v, step) => Math.round(v / step) * step;
const digits = (v, step) => roundTo(v, step).toFixed(step >= 0.1 ? 1 : 2);
export const metresText = (v, step) => `${digits(v, step)} m`;

// chirp: 'ok', 'lost' (heard before, not now), 'none' (the tone leaves no room to send one) or 'off' (?chirp=0). room: null when lost.
// scanned: the chirps have stopped, so the wall (or its absence) is what the scan found, not a live reading.
export function roomLine({ room, status, chirp, step, scanned = false }) {
  if (chirp === 'off') return 'ROOM no chirps: switched off by ?chirp=0';
  if (chirp === 'none') return 'ROOM no chirps: the tone is too low to leave room for them';
  if (chirp === 'lost' || room === null) return "ROOM the mic can't pick out the chirp";
  if (status !== 'live') return 'ROOM learning';
  const wall = wallEcho(room);
  if (scanned) return wall ? `ROOM wall at ${metresText(wall.range, step)} (from the scan)` : 'ROOM no wall found in the scan';
  return wall ? `ROOM wall at ${metresText(wall.range, step)}` : 'ROOM no wall confirmed';
}

// ---- Room scan (Doppler and All). The chirp weakens the tone's echoes, so the chirps run only until a wall has been shown. ----
// The self-test: 0.3 s of quiet, 1 s lead-in, 0.5 s per tone tried, 0.8 s tail. The scan lasts at least twice that, and until the
// wall has been shown (wallEcho) for 2 s, but never past 30 s: with no wall by then it ends with nothing room-related drawn.
export const SCAN = { capS: 30, afterWallS: 2 };
export const selfTestSeconds = (tones) => 0.3 + 1 + tones * 0.5 + 0.8;
export const scanMinS = (tones) => 2 * selfTestSeconds(tones);
export const scanStart = () => ({ phase: 'scanning', wallAt: null, wall: null, endedAt: null });

// scan: the last state; elapsedS: seconds of chirps heard; wall: wallEcho(room) now, or null. A finished scan is returned as it is.
export function scanStep(scan, elapsedS, wall, minS = 0) {
  if (scan.phase === 'done') return scan;
  const wallAt = wall ? scan.wallAt ?? elapsedS : null;
  const over = elapsedS >= SCAN.capS || (wallAt !== null && elapsedS - wallAt >= SCAN.afterWallS && elapsedS >= minS);
  return { phase: over ? 'done' : 'scanning', wallAt, wall, endedAt: over ? elapsedS : null };
}

export const scanText = (elapsedS) => `Scanning the room: ${Math.floor(elapsedS)} s. Keep still.`;

// The range readout's empty word. "No echo" would contradict the wall when it is drawn: it only means nothing moves.
export const noEchoLabel = (room) => (wallEcho(room) ? 'No motion' : 'No echo');

// Doppler strip scale: a hand's speed reads as a clear sideways step, faster ones sit at the end.
export const STRIP_MAX_MS = 1.2;

// Doppler strip: zero in the middle, away to the left, toward to the right, `vmax` at the ends (8 px in).
export const stripX = (v, vmax, strip) => strip.x + strip.w / 2 + clamp(v / vmax, -1, 1) * (strip.w / 2 - 8);

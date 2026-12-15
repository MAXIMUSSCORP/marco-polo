// What the screen draws and says, as pure functions, so the numbers in the layout can be tested.
const TAU = 2 * Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const STAGE_M = 3;
const RANGE_MIN = 0.15;           // the same as RANGE.min in dsp.js           // the stage is fixed so that nothing rescales during a recording
export const FAN = 70 * Math.PI / 180;
export const ARC_POOL = 900;

// Single modes (Range, Doppler): one stage, laptop at the bottom centre.
// noteH: the height of the note under the stage on a wide screen, so that the `laptop` label keeps 16 px clear of it.
export const deskBottom = (noteH) => Math.max(96, noteH + 12 + 16 + 22);
export function stageLayout(w, h, running, noteH = 0) {
  const narrow = w <= 600, top = narrow ? 192 : 160, bottom = !narrow ? deskBottom(noteH) : running ? 248 : 104, inset = narrow ? 16 : 24;
  const o = { x: w / 2, y: h - bottom };
  return { o, top, S: Math.floor((o.y - top) / STAGE_M), left: inset, right: w - inset, inset, w };
}

// All: the radar as the hero, the Doppler strip and the breathing strand beside it (wide) or under it (narrow).
// The side panels' drawings shrink from 176 px as the window gets shorter, so that they end above the stage's foot.
export function allLayout(w, h, noteH = 0) {
  const wide = w >= 1000, side = 440;
  if (wide) {
    const sx = w - 24 - side, right = sx - 24, top = 160, o = { x: (24 + right) / 2, y: h - deskBottom(noteH) };
    const dh = clamp(Math.floor((o.y - 304) / 2), 64, 176), by = 216 + dh;
    const panel = (y) => ({ x: sx, y, w: side });
    return {
      wide, hero: { o, top, S: Math.floor((o.y - top) / STAGE_M), left: 24, right, inset: 24, w },
      hairline: { x: sx - 12, y0: 80, y1: o.y },
      range: { x: 24, y: 72, w: right - 24 },
      doppler: { ...panel(80), strip: { x: sx, y: 144, w: side, h: dh }, state: { x: sx, y: 144 + dh } },
      breathing: { ...panel(by), strand: { x: sx, y: by + 64, w: side, h: dh }, state: { x: sx, y: by + 64 + dh } },
      note: { x: (24 + right) / 2, w: right - 24 }, status: { x: sx, w: side },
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
    note: null, status: null,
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

// arcs: {range, excessDb, born, gone, dots}. An echo within 6 cm of a live arc is that arc; otherwise it is a new one, and the old one fades.
export function reconcileArcs(arcs, echoes, now, build) {
  const used = new Set(), next = [];
  for (const a of arcs) {
    if (a.gone !== null) { if (now - a.gone <= 900) next.push(a); continue; }
    let best = null;
    for (const e of echoes) {
      if (!used.has(e) && Math.abs(e.range - a.range) <= 0.06 && (!best || Math.abs(e.range - a.range) < Math.abs(best.range - a.range))) best = e;
    }
    if (best) { used.add(best); a.excessDb = best.excessDb; } else a.gone = now;
    next.push(a);
  }
  for (const e of echoes) if (!used.has(e)) next.push({ range: e.range, excessDb: e.excessDb, born: now, gone: null, dots: build(e) });
  return next;
}

// ---- Words ----
export const roundTo = (v, step) => Math.round(v / step) * step;
const digits = (v, step) => roundTo(v, step).toFixed(step >= 0.1 ? 1 : 2);
export const metresText = (v, step) => `${digits(v, step)} m`;

// Two labels closer than `gap` px: the stronger echo's stays.
export function pickLabels(items, gap = 18) {
  const kept = [];
  for (const it of [...items].sort((a, b) => b.excessDb - a.excessDb)) {
    if (kept.every((k) => Math.hypot(k.x - it.x, k.y - it.y) >= gap)) kept.push(it);
  }
  return kept;
}

// chirp: 'ok', 'lost' (heard before, not now) or 'none' (the tone leaves no room to send one). room: null when lost.
export function roomLine({ room, status, chirp, step, blindM = 0 }) {
  if (chirp === 'none') return 'ROOM no chirps: the tone is too low to leave room for them';
  if (chirp === 'lost' || room === null) return "ROOM the mic can't pick out the chirp";
  if (status !== 'live') return 'ROOM learning';
  const shown = room.filter((e) => e.range <= STAGE_M).map((e) => e.range).sort((a, b) => a - b);
  const beyond = room.length - shown.length, blind = blindM > RANGE_MIN ? `, closer than ${digits(Math.ceil(blindM / step) * step, step)} m not measured` : '';
  const tail = (beyond ? `, ${beyond} beyond 3 m not drawn` : '') + blind;
  if (!shown.length) return `ROOM no steady echo${tail}`;
  if (shown.length === 1) return `ROOM 1 steady echo at ${metresText(shown[0], step)}${tail}`;
  return `ROOM ${shown.length} steady echoes, ${digits(shown[0], step)} to ${metresText(shown.at(-1), step)}${tail}`;
}

// The range readout's empty word. "No echo" would contradict a steady echo that is drawn: it only means nothing moves.
export const noEchoLabel = (room) => (room?.some((e) => e.range <= STAGE_M) ? 'No motion' : 'No echo');

// Doppler strip scale: a hand's speed reads as a clear sideways step, faster ones sit at the end.
export const STRIP_MAX_MS = 1.2;

// guard: the slowest speed that shows, m/s. chirp 'none': Doppler from the tone alone.
export function noteText(name, { guard = 0.1, chirp = 'ok' } = {}) {
  const slow = `Slower than about ${guard.toFixed(1)} m/s does not show.`;
  if (name === 'doppler') {
    return chirp === 'none'
      ? `Only speed, toward or away, is measured. Where the dots sit is decoration. ${slow}`
      : 'Speed, toward or away, comes from the tone. Where the moving dots sit is decoration. '
        + `The arcs come from separate chirps: each is something solid at that distance, direction unknown, not a wall shape. ${slow}`;
  }
  return {
    range: 'Only distance is measured, never direction. An arc is something solid at that distance, direction unknown: not a wall shape, a corner or a floor plan. The sideways spread of the dots is decoration.',
    breathing: 'Chest movement over the last 30 seconds, not to scale. The scatter round the line is decoration.',
    all: 'Measured: distance, speed toward or away, chest movement. Never direction or shape: an arc is something solid at that distance, direction unknown. '
      + 'Where dots scatter is decoration. Range is coarser here than in Range mode, because the chirp shares the band with the tone.',
  }[name];
}

// Doppler strip: zero in the middle, away to the left, toward to the right, `vmax` at the ends (8 px in).
export const stripX = (v, vmax, strip) => strip.x + strip.w / 2 + clamp(v / vmax, -1, 1) * (strip.w / 2 - 8);

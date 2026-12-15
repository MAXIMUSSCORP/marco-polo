// What the screen draws and says, as pure functions, so the numbers in the layout can be tested.
const TAU = 2 * Math.PI;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const STAGE_M = 3;
const RANGE_MIN = 0.15;           // the same as RANGE.min in dsp.js           // the stage is fixed so that nothing rescales during a recording
export const FAN = 70 * Math.PI / 180;
export const ARC_POOL = 900;

// Single modes (Range, Doppler): one stage, laptop at the bottom centre.
export function stageLayout(w, h, running) {
  const narrow = w <= 600, top = narrow ? 150 : 160, bottom = !narrow ? 96 : running ? 208 : 104, inset = narrow ? 16 : 24;
  const o = { x: w / 2, y: h - bottom };
  return { o, top, S: Math.floor((o.y - top) / STAGE_M), left: inset, right: w - inset, inset };
}

// All: the radar as the hero, the Doppler strip and the breathing strand beside it (wide) or under it (narrow).
export function allLayout(w, h) {
  const wide = w >= 1000, side = 440;
  if (wide) {
    const sx = w - 24 - side, right = sx - 24, top = 160, o = { x: (24 + right) / 2, y: h - 96 };
    const panel = (y) => ({ x: sx, y, w: side });
    return {
      wide, hero: { o, top, S: Math.floor((o.y - top) / STAGE_M), left: 24, right, inset: 24 },
      hairline: { x: sx - 12, y0: 80, y1: o.y },
      range: { x: 24, y: 72, w: right - 24 },
      doppler: { ...panel(80), strip: { x: sx, y: 144, w: side, h: 176 }, state: { x: sx, y: 320 } },
      breathing: { ...panel(392), strand: { x: sx, y: 456, w: side, h: 176 }, state: { x: sx, y: 632 } },
      note: { x: (24 + right) / 2, w: right - 24 }, status: { x: sx, w: side },
    };
  }
  const x = 16, wd = w - 32, o = { x: w / 2, y: 392 };
  return {
    wide, hero: { o, top: 392 - 3 * 93, S: 93, left: x, right: w - x, inset: 16 },
    hairline: null,
    range: { x, y: 68, w: wd },
    doppler: { x, y: 412, w: wd, strip: { x, y: 440, w: wd, h: 60 }, state: { x, y: 484 } },
    breathing: { x, y: 512, w: wd, strand: { x, y: 540, w: wd, h: 70 }, state: { x, y: 594 } },
    note: null, status: null,
  };
}

// The widest angle either side of straight ahead at which a point `metres` out still sits inside the fan and the stage edges.
export function fanLimit(lay, metres) {
  const edge = Math.min(lay.o.x - lay.left, lay.right - lay.o.x), px = lay.S * metres;
  return px > 0 ? Math.min(FAN, Math.asin(Math.min(1, edge / px))) : FAN;
}

// ---- Room arcs: one dot per spacing along a circle round the laptop. ----
export const arcSpacing = (excessDb) => clamp(16 - excessDb / 2, 7, 14);
export const arcAlpha = (excessDb) => clamp(0.35 + excessDb / 40, 0.35, 0.7);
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

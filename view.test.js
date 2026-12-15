// The screen's geometry and wording as pure functions: numbers come from the layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stageLayout, allLayout, fanLimit, arcSpacing, arcAlpha, arcFlicker, arcFade, arcDots, spacingFactor,
  reconcileArcs, pickLabels, metresText, roomLine, noteText, stripX, deskBottom, noEchoLabel, ARC_FLOOR, DOT_MIN,
} from './view.js';

const deg = (r) => r * 180 / Math.PI;
const seq = (...v) => { let i = 0; return () => v[i++ % v.length]; };

test('stage: fixed 3 m, sizes from the layout', () => {
  const d = stageLayout(1440, 900, true);
  assert.deepEqual([d.o.x, d.o.y, d.top, d.S, d.left, d.right], [720, 804, 160, 214, 24, 1416]);
  const p = stageLayout(390, 844, true);
  assert.deepEqual([p.o.y, p.top, p.S, p.left, p.right], [596, 192, 134, 16, 374]);
  assert.equal(stageLayout(390, 844, false).o.y, 740);
  assert.equal(stageLayout(1440, 900, false).o.y, stageLayout(1440, 900, true).o.y);
});

test('the foot of a wide stage keeps 16 px between the laptop label and the note', () => {
  assert.equal(deskBottom(0), 96);
  assert.equal(deskBottom(44), 96);
  assert.equal(deskBottom(66), 116);
  assert.equal(stageLayout(1440, 900, true, 88).o.y, 900 - 138);
  assert.equal(allLayout(1100, 800, 88).hero.o.y, 800 - 138);
});

test('fan: 70 degrees, or the screen edge when that is narrower', () => {
  const d = stageLayout(1440, 900, true), p = stageLayout(390, 844, true);
  assert.ok(Math.abs(deg(fanLimit(d, 3)) - 70) < 1e-9);
  assert.ok(Math.abs(deg(fanLimit(d, 0.01)) - 70) < 1e-9);
  // the left axis takes 24 px, so a phone's fan is 155 px a side: 80% of its width, under the 84% cap
  assert.ok(Math.abs(deg(fanLimit(p, 3)) - deg(Math.asin(155 / (134 * 3)))) < 1e-9);
  for (const w of [320, 390, 600]) {
    const l = stageLayout(w, 844, true);
    assert.ok(2 * l.S * 3 * Math.sin(fanLimit(l, 3)) <= 0.84 * w + 1e-9, `${w}`);
  }
  assert.ok(deg(fanLimit(allLayout(1440, 900).hero, 3)) < 70);
});

test('All view: the the layout rectangles', () => {
  const a = allLayout(1440, 900);
  assert.equal(a.wide, true);
  assert.deepEqual([a.hero.o.x, a.hero.o.y, a.hero.S, a.hero.left, a.hero.right, a.hero.top], [488, 804, 214, 24, 952, 160]);
  assert.deepEqual(a.hairline, { x: 964, y0: 80, y1: 804 });
  assert.deepEqual([a.doppler.x, a.doppler.y, a.doppler.w], [976, 80, 440]);
  assert.deepEqual(a.doppler.strip, { x: 976, y: 144, w: 440, h: 176 });
  assert.equal(a.breathing.y, 392);
  assert.deepEqual(a.breathing.strand, { x: 976, y: 456, w: 440, h: 176 });
  const p = allLayout(390, 844);
  assert.equal(p.wide, false);
  assert.equal(p.hairline, null);
  assert.deepEqual([p.hero.o.x, p.hero.o.y, p.hero.S, p.range.y], [195, 376, 77, 68]);
  assert.deepEqual([p.doppler.y, p.doppler.strip.y, p.doppler.strip.h, p.breathing.y, p.breathing.strand.y, p.breathing.strand.h], [416, 444, 60, 516, 566, 46]);
  assert.ok(p.doppler.y - (p.hero.o.y + 22) >= 16, 'device label clears the Doppler header');
  assert.ok(p.breathing.strand.y - (p.breathing.y + 31) >= 16, 'wave clears the breathing header');
  assert.equal(p.doppler.strip.w, 358);
});

test('All, short windows: the side panels end above the stage foot, and 900 tall is unchanged', () => {
  for (const [w, h] of [[1280, 600], [1100, 800], [1440, 900], [1000, 560]]) {
    const a = allLayout(w, h), end = a.breathing.state.y + 24;
    assert.ok(end <= a.hero.o.y, `${w}x${h}: panels end at ${end}`);
    assert.ok(a.breathing.y >= a.doppler.state.y + 24, `${w}x${h}: panels do not overlap`);
  }
  assert.equal(allLayout(1280, 600).doppler.strip.h, 100);
});

test('arcs: stronger echo, denser and brighter, within the caps', () => {
  assert.equal(arcSpacing(0), 14);
  assert.equal(arcSpacing(40), 7);
  assert.equal(arcSpacing(20), 7);
  assert.equal(arcSpacing(12), 10);
  assert.equal(ARC_FLOOR, 0.45);
  assert.ok(DOT_MIN >= 1.8);
  assert.equal(arcAlpha(0), 0.45);
  assert.equal(arcAlpha(8), 0.65);
  assert.equal(arcAlpha(80), 0.7);
});

test('arc flicker is slow and small, and the drawn alpha never goes under .45', () => {
  const d = { T: 3, p1: 0, p2: 0 };
  let lo = 9, hi = 0;
  for (let t = 0; t < 30; t += 0.01) { const f = arcFlicker(d, t); lo = Math.min(lo, f); hi = Math.max(hi, f); }
  assert.ok(lo >= 0.66 - 1e-9 && hi <= 1.34 + 1e-9);
  // 1.1 s is the fastest component: a quarter second step never moves it by more than a few percent
  assert.ok(Math.abs(arcFlicker(d, 0.25) - arcFlicker(d, 0)) < 0.3);
  assert.equal(arcFade({ born: 0, gone: null }, 300, false), 0.5);
  assert.equal(arcFade({ born: 0, gone: null }, 5000, false), 1);
  assert.equal(arcFade({ born: 0, gone: 1000 }, 1450, false), 0.5);
  assert.equal(arcFade({ born: 0, gone: null }, 75, true), 0.5);
});

test('arc dots: count follows length and spacing, spread is 3 cm and never more than 6', () => {
  const lay = stageLayout(1440, 900, true);
  const rand = seq(0.1, 0.9, 0.5, 0.3), gauss = seq(0, 5, -5, 1);
  const weak = arcDots({ range: 1, excessDb: 0 }, lay, rand, gauss), strong = arcDots({ range: 1, excessDb: 40 }, lay, rand, gauss);
  const len = 2 * fanLimit(lay, 1) * lay.S * 1;
  assert.equal(weak.length, Math.round(len / 14));
  assert.equal(strong.length, Math.round(len / 7));
  assert.equal(arcDots({ range: 1, excessDb: 0 }, lay, rand, gauss, 2).length, Math.round(len / 28));
  for (const d of strong) assert.ok(Math.abs(d.u) <= 1 && Math.abs(d.dr) <= 0.06 && d.T >= 3 && d.T <= 7);
  assert.ok(strong.some((d) => d.dr === 0.06) && strong.some((d) => d.dr === -0.06));
});

test('arc pool: nothing changes under 900 dots, a common factor above', () => {
  const lay = stageLayout(1440, 900, true);
  assert.equal(spacingFactor([{ range: 1, excessDb: 0 }], lay), 1);
  const many = Array.from({ length: 8 }, () => ({ range: 3, excessDb: 40 }));
  const f = spacingFactor(many, lay);
  assert.ok(f > 1);
  const n = many.reduce((t, e) => t + arcDots(e, lay, () => 0.5, () => 0, f).length, 0);
  assert.ok(n <= 900 + 8);
});

test('arcs follow the echo list: held, faded out, replaced when it moves more than 6 cm', () => {
  const build = (e) => [{ e }];
  let arcs = reconcileArcs([], [{ range: 1, excessDb: 20 }], 0, build);
  assert.equal(arcs.length, 1);
  const dots = arcs[0].dots;
  arcs = reconcileArcs(arcs, [{ range: 1.05, excessDb: 24 }], 100, build);
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0].dots, dots);
  assert.equal(arcs[0].excessDb, 24);
  arcs = reconcileArcs(arcs, [{ range: 1.2, excessDb: 24 }], 200, build);
  assert.equal(arcs.length, 2);
  assert.equal(arcs[0].gone, 200);
  assert.equal(arcs[1].gone, null);
  arcs = reconcileArcs(arcs, [{ range: 1.2, excessDb: 24 }], 1200, build);
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0].range, 1.2);
  arcs = reconcileArcs(arcs, [], 1300, build);
  assert.equal(arcs[0].gone, 1300);
  assert.deepEqual(reconcileArcs(arcs, [], 2300, build), []);
});

test('labels: rounded, and the stronger of two close ones wins', () => {
  assert.equal(metresText(2.3512, 0.05), '2.35 m');
  assert.equal(metresText(2.3512, 0.1), '2.4 m');
  assert.equal(metresText(0.8, 0.05), '0.80 m');
  const kept = pickLabels([
    { x: 100, y: 100, excessDb: 10, text: 'a' }, { x: 100, y: 110, excessDb: 30, text: 'b' }, { x: 100, y: 140, excessDb: 5, text: 'c' },
  ], 18);
  assert.deepEqual(kept.map((k) => k.text).sort(), ['b', 'c']);
});

test('the range readout does not say NO ECHO next to a drawn steady echo', () => {
  assert.equal(noEchoLabel([]), 'No echo');
  assert.equal(noEchoLabel(null), 'No echo');
  assert.equal(noEchoLabel([{ range: 3.4 }]), 'No echo');
  assert.equal(noEchoLabel([{ range: 1.3 }]), 'No motion');
});

test('ROOM line: the layout wording', () => {
  const live = { status: 'live', chirp: 'ok', step: 0.05 };
  assert.equal(roomLine({ ...live, room: [] }), 'ROOM no steady echo');
  assert.equal(roomLine({ ...live, room: [{ range: 0.85, excessDb: 9 }] }), 'ROOM 1 steady echo at 0.85 m');
  assert.equal(roomLine({ ...live, room: [{ range: 2.351, excessDb: 9 }, { range: 0.849, excessDb: 9 }, { range: 1.3, excessDb: 9 }] }), 'ROOM 3 steady echoes, 0.85 to 2.35 m');
  assert.equal(roomLine({ ...live, step: 0.1, room: [{ range: 0.86, excessDb: 9 }, { range: 2.36, excessDb: 9 }] }), 'ROOM 2 steady echoes, 0.9 to 2.4 m');
  assert.equal(roomLine({ ...live, room: [{ range: 1, excessDb: 9 }, { range: 3.4, excessDb: 9 }] }), 'ROOM 1 steady echo at 1.00 m, 1 beyond 3 m not drawn');
  assert.equal(roomLine({ ...live, room: [{ range: 3.4, excessDb: 9 }] }), 'ROOM no steady echo, 1 beyond 3 m not drawn');
  assert.equal(roomLine({ ...live, blindM: 0.1, room: [] }), 'ROOM no steady echo', 'inside the nearest range there is nothing to say');
  assert.equal(roomLine({ ...live, blindM: 1.0254, room: [] }), 'ROOM no steady echo, closer than 1.05 m not measured');
  assert.equal(roomLine({ ...live, blindM: 0.443, step: 0.1, room: [{ range: 1.3, excessDb: 9 }, { range: 3.4, excessDb: 9 }] }), 'ROOM 1 steady echo at 1.3 m, 1 beyond 3 m not drawn, closer than 0.5 m not measured');
  assert.equal(roomLine({ ...live, blindM: 1.0254, status: 'calibrating', room: [] }), 'ROOM learning');

  assert.equal(roomLine({ ...live, status: 'locking', room: [] }), 'ROOM learning');
  assert.equal(roomLine({ ...live, room: null, chirp: 'lost' }), "ROOM the mic can't pick out the chirp");
  assert.equal(roomLine({ ...live, room: [], chirp: 'none' }), 'ROOM no chirps: the tone is too low to leave room for them');
});

test('notes: the the layout sentences', () => {
  assert.equal(noteText('range'), 'Only distance is measured, never direction. An arc is something solid at that distance, direction unknown: not a wall shape, a corner or a floor plan. The sideways spread of the dots is decoration.');
  assert.equal(noteText('doppler', { guard: 0.108 }), 'Speed, toward or away, comes from the tone. Where the moving dots sit is decoration. The arcs come from separate chirps: each is something solid at that distance, direction unknown, not a wall shape. Slower than about 0.1 m/s does not show.');
  assert.equal(noteText('doppler', { guard: 0.108, chirp: 'none' }), 'Only speed, toward or away, is measured. Where the dots sit is decoration. Slower than about 0.1 m/s does not show.');
  assert.equal(noteText('all'), 'Measured: distance, speed toward or away, chest movement. Never direction or shape: an arc is something solid at that distance, direction unknown. Where dots scatter is decoration. Range is coarser here than in Range mode, because the chirp shares the band with the tone.');
  assert.equal(noteText('breathing'), 'Chest movement over the last 30 seconds, not to scale. The scatter round the line is decoration.');
});

test('velocity strip: zero in the middle, away left, toward right, clamped to the pipeline limit', () => {
  const strip = { x: 976, w: 440 };
  assert.equal(stripX(0, 2, strip), 1196);
  assert.equal(stripX(2, 2, strip), 1196 + 212);
  assert.equal(stripX(-1, 2, strip), 1196 - 106);
  assert.equal(stripX(9, 2, strip), 1196 + 212);
});

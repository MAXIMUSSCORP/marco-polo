// The screen's geometry and wording as pure functions: numbers come from the layout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  stageLayout, allLayout, fanLimit, arcSpacing, arcAlpha, arcFlicker, arcFade, arcDots, spacingFactor,
  reconcileArcs, metresText, roomLine, stripX, DESK_BOTTOM, noEchoLabel, ARC_FLOOR, DOT_MIN,
  wallEcho, labelSize, labelDots, labelFade, labelAlpha, layoutLabels, LABEL_PITCH,
  STAGE_M, dopplerStart, dopplerDotAt, dopplerDotFade, selfTestSeconds, scanMinS, scanStart, scanStep, scanText,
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

test('the foot of a wide stage is 96 px up whatever the screen says: there is no note under it', () => {
  assert.equal(DESK_BOTTOM, 96);
  assert.equal(stageLayout(1440, 900, true).o.y, 900 - 96);
  assert.equal(allLayout(1100, 800).hero.o.y, 800 - 96);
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

test('distances are rounded to the step', () => {
  assert.equal(metresText(2.3512, 0.05), '2.35 m');
  assert.equal(metresText(2.3512, 0.1), '2.4 m');
  assert.equal(metresText(0.8, 0.05), '0.80 m');
});

test('a track keeps its arc by id as its range settles; an echo without an id still matches by position', () => {
  const build = () => [];
  let arcs = reconcileArcs([], [{ id: 7, range: 2.8, excessDb: 20 }], 0, build);
  arcs = reconcileArcs(arcs, [{ id: 7, range: 2.9, excessDb: 22 }], 100, build);
  assert.equal(arcs.length, 1);
  assert.equal(arcs[0].gone, null);
  assert.equal(arcs[0].excessDb, 22);
  arcs = reconcileArcs(arcs, [{ id: 8, range: 2.9, excessDb: 22 }], 200, build);
  assert.equal(arcs.length, 2, 'another track at the same place is another arc');
  assert.equal(arcs[0].gone, 200);
});

const echo = (id, range, heldS = 60) => ({ id, range, heldS, excessDb: 12 });

test('the range readout says NO MOTION only when the wall is drawn, otherwise NO ECHO', () => {
  assert.equal(noEchoLabel([]), 'No echo');
  assert.equal(noEchoLabel(null), 'No echo');
  assert.equal(noEchoLabel([echo(1, 3.4)]), 'No echo', 'beyond the stage');
  assert.equal(noEchoLabel([echo(1, 1.3)]), 'No echo', 'a steady echo that is not drawn');
  assert.equal(noEchoLabel([echo(1, 2.8, 9)]), 'No echo', 'a wall not confirmed yet');
  assert.equal(noEchoLabel([echo(1, 2.8)]), 'No motion');
});

test('ROOM line: says only the wall, once confirmed', () => {
  const live = { status: 'live', chirp: 'ok', step: 0.05 };
  assert.equal(roomLine({ ...live, room: [] }), 'ROOM no wall confirmed');
  assert.equal(roomLine({ ...live, room: [echo(1, 0.85)] }), 'ROOM no wall confirmed');
  assert.equal(roomLine({ ...live, room: [echo(1, 2.8, 4)] }), 'ROOM no wall confirmed');
  assert.equal(roomLine({ ...live, room: [echo(1, 2.351), echo(2, 0.849), echo(3, 1.3)] }), 'ROOM wall at 2.35 m');
  assert.equal(roomLine({ ...live, step: 0.1, room: [echo(1, 0.86), echo(2, 2.36)] }), 'ROOM wall at 2.4 m');
  assert.equal(roomLine({ ...live, room: [echo(1, 1), echo(2, 3.4)] }), 'ROOM no wall confirmed');
  assert.equal(roomLine({ ...live, status: 'calibrating', room: [] }), 'ROOM learning');
  assert.equal(roomLine({ ...live, status: 'locking', room: [] }), 'ROOM learning');
  assert.equal(roomLine({ ...live, room: null, chirp: 'lost' }), "ROOM the mic can't pick out the chirp");
  assert.equal(roomLine({ ...live, room: [], chirp: 'none' }), 'ROOM no chirps: the tone is too low to leave room for them');
  assert.equal(roomLine({ ...live, room: [], chirp: 'off' }), 'ROOM no chirps: switched off by ?chirp=0');
});

test('ROOM line says nothing about how near the room is not measured, and the page carries no notes or warnings', async () => {
  const room = roomLine({ status: 'live', chirp: 'ok', step: 0.1, room: [], blindM: 1.0 });
  assert.equal(room, 'ROOM no wall confirmed');
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('./index.html', import.meta.url), 'utf8');
  assert.ok(!/id="note"|id="panel-warn"/.test(html));
  const view = await import('./view.js');
  assert.equal(view.noteText, undefined);
});

test('only the wall is drawn: the farthest steady echo beyond 1.5 m that has held 10 s and sits on the stage; no OBJECT exists', () => {
  assert.equal(wallEcho([echo(1, 2.8)]).id, 1);
  assert.equal(wallEcho([echo(1, 2.8), echo(2, 1.2), echo(3, 0.6)]).id, 1, 'the others are not drawn');
  assert.equal(wallEcho([echo(1, 2.8, 9.9)]), null, 'not held 10 s yet');
  assert.equal(wallEcho([echo(1, 1.5)]), null, 'must be beyond 1.5 m');
  assert.equal(wallEcho([echo(1, 1.6, 10)]).id, 1);
  assert.equal(wallEcho([echo(1, 2.8, 5), echo(2, 2.0)]), null, 'a far new echo is not the wall, and the nearer one is not the farthest');
  assert.equal(wallEcho([echo(1, 3.4), echo(2, 2.0)]), null, 'the farthest is off the stage');
  assert.equal(wallEcho([]), null);
  assert.equal(wallEcho(null), null);
});

test('the wall is always the farthest: a nearer echo is never shown, never labelled, never turned into the wall later', () => {
  // t = 12 s: a nearer echo (2.0 m) has held 12 s and is alone: it is the farthest, so it is the wall
  assert.equal(wallEcho([echo(1, 2.0, 12)]).id, 1);
  // a farther one (2.8 m) appears and is confirmed (4 s): nothing is shown, not even the nearer one
  assert.equal(wallEcho([echo(1, 2.0, 16), echo(2, 2.8, 4)]), null);
  assert.equal(wallEcho([echo(1, 2.0, 25), echo(2, 2.8, 9.9)]), null);
  // the farther one has held 10 s: it becomes the wall, and only it
  assert.equal(wallEcho([echo(1, 2.0, 26), echo(2, 2.8, 10)]).id, 2);
  // a nearer track, however old, is never drawn while the farther one is still to confirm: it is not shown as an object first
  const seen = [];
  for (let t = 0; t <= 40; t += 0.5) seen.push(wallEcho([echo(1, 1.8, 30 + t), echo(2, 2.6, t)])?.id ?? null);
  assert.deepEqual([...new Set(seen)], [null, 2], 'nothing, then the far echo; the near one never');
  // before the farther echo is confirmed there is no OBJECT word to convert: the only words that exist are WALL
  assert.equal(labelDots('WALL', () => 0.5).length > 0, true);
  assert.throws(() => labelDots('OBJECT', () => 0.5));
});

test('labels: dots from a 5 by 7 grid per letter, in a box that fits the word', () => {
  const rand = () => 0.5;
  for (const text of ['WALL']) {
    const dots = labelDots(text, rand), { w, h } = labelSize(text);
    assert.ok(dots.length > 30 && dots.length < 140, `${text} ${dots.length}`);
    assert.ok(dots.every((d) => d.col >= 0 && d.col <= text.length * 6 - 2 && d.row >= 0 && d.row <= 6 && d.T >= 3 && d.T <= 7));
    assert.equal(w, (text.length * 6 - 2) * LABEL_PITCH + 2 * DOT_MIN);
    assert.equal(h, 6 * LABEL_PITCH + 2 * DOT_MIN);
    assert.equal(new Set(dots.map((d) => `${d.col},${d.row}`)).size, dots.length, 'no two dots on one place');
  }
  // the W has its two verticals and a middle stroke; the L is a vertical and a foot
  const w = labelDots('W', rand);
  assert.ok(w.some((d) => d.col === 0 && d.row === 0) && w.some((d) => d.col === 4 && d.row === 0) && w.some((d) => d.col === 2 && d.row === 5));
  assert.ok(!labelDots('L', rand).some((d) => d.col === 4 && d.row < 6));
});

test('labels: fade in and out dot by dot, never under .45 and never over 1 while shown', () => {
  const label = { born: 1000, gone: null }, d = { T: 3, p1: 0, p2: 0, delay: 200 };
  assert.equal(labelFade(label, d, 1000, false), 0);
  assert.equal(labelFade(label, d, 1200, false), 0, 'this dot waits its delay');
  assert.equal(labelFade(label, d, 1350, false), 0.5);
  assert.equal(labelFade(label, d, 3000, false), 1);
  assert.equal(labelFade({ born: 0, gone: 5000 }, d, 5200, false), 1);
  assert.equal(labelFade({ born: 0, gone: 5000 }, d, 5500, false), 0);
  assert.equal(labelFade(label, d, 1075, true), 0.5, 'reduced motion: plain 150 ms');
  for (let t = 0; t < 30; t += 0.05) {
    const a = labelAlpha(d, t * 1000, 1, false);
    assert.ok(a >= ARC_FLOOR - 1e-9 && a <= 1);
  }
  assert.equal(labelAlpha(d, 0, 0.5, false) <= 0.5, true);
});

test('labels: centred above the middle of the arc, kept apart, off the ruler and inside the stage', () => {
  const overlap = (a, b) => !(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y);
  const word = (key, range, text = 'WALL') => ({ key, text, range });
  for (const lay of [stageLayout(1440, 900, true), allLayout(1440, 900).hero, stageLayout(390, 844, true), allLayout(390, 844).hero, stageLayout(360, 640, true)]) {
    const one = layoutLabels([word(1, 1.0)], lay)[0];
    assert.equal(one.x + one.w / 2, lay.o.x, 'centred on the axis');
    assert.ok(one.y + one.h < lay.o.y - lay.S * 1.0, 'above the arc');
    // seven steady echoes 12 cm apart, all in a row: no two boxes meet, nothing leaves the stage or touches the ruler's labels
    const many = layoutLabels([0.5, 0.62, 0.74, 0.86, 0.98, 1.1, 1.22, 2.8].map((r, i) => word(i, r, 'WALL')), lay);
    for (let i = 0; i < many.length; i++) {
      const b = many[i];
      assert.ok(b.y >= lay.top && b.y + b.h <= lay.o.y && b.x >= lay.left + 64 && b.x + b.w <= lay.w - 8, `${lay.w}: ${JSON.stringify(b)}`);
      for (let j = i + 1; j < many.length; j++) assert.ok(!overlap(many[i], many[j]), `${lay.w}: ${many[i].text} and ${many[j].text}`);
    }
    assert.ok(many.length >= 1);
  }
  // no room above a far arc on a phone's All view: the word goes just inside the arc
  const lay = allLayout(390, 844).hero, far = layoutLabels([word(1, 2.9, 'WALL')], lay)[0];
  assert.ok(far && far.y >= lay.top && far.y > lay.o.y - lay.S * 2.9);
});
test('velocity strip: zero in the middle, away left, toward right, clamped to the pipeline limit', () => {
  const strip = { x: 976, w: 440 };
  assert.equal(stripX(0, 2, strip), 1196);
  assert.equal(stripX(2, 2, strip), 1196 + 212);
  assert.equal(stripX(-1, 2, strip), 1196 - 106);
  assert.equal(stripX(9, 2, strip), 1196 + 212);
});

test('doppler dots: start anywhere on the stage and travel with the speed, with no cap curve', () => {
  assert.equal(dopplerStart(() => 0), 0.2);
  assert.ok(dopplerStart(() => 0.999) > STAGE_M - 0.3);
  assert.ok(dopplerStart(() => 0.5) > 1.45, 'the middle of the spread is past the old cap');
  // a receding dot keeps going past 1.45 m, an approaching one falls into the laptop
  assert.ok(dopplerDotAt(1.4, -1.2, 0.7) > 2.2);
  assert.ok(dopplerDotAt(1.4, 1.2, 0.7) < 0.6);
  assert.equal(dopplerDotAt(1.4, 1.2, 0.7, true), 1.4);
  // faded out only toward the stage's own top edge, not at a distance well inside it
  assert.equal(dopplerDotFade(1.45), 1);
  assert.equal(dopplerDotFade(2.5), 1);
  assert.equal(dopplerDotFade(STAGE_M), 0);
  assert.ok(dopplerDotFade(STAGE_M - 0.1) > 0 && dopplerDotFade(STAGE_M - 0.1) < 1);
});

// ---- Room scan (Doppler and All): tone and chirps together until a wall is shown, then the chirps stop ----

test('scan: length is at least double the self-test, ends 2 s after the wall is shown, capped at 30 s', () => {
  assert.ok(Math.abs(selfTestSeconds(9) - 6.6) < 1e-9);
  assert.ok(Math.abs(scanMinS(9) - 13.2) < 1e-9);
  const wall = echo(1, 2.4, 12);
  let s = scanStart();
  assert.equal(s.phase, 'scanning');
  // no wall: runs to the cap and ends with nothing found
  for (let t = 0; t < 30; t += 0.5) { s = scanStep(s, t, null, scanMinS(9)); assert.equal(s.phase, 'scanning'); }
  s = scanStep(s, 30, null, scanMinS(9));
  assert.equal(s.phase, 'done');
  assert.equal(s.wall, null);
  // a wall shown at 12.6 s: not over before 14.6 s, and not before double the self-test
  s = scanStart();
  for (let t = 0; t < 12.6; t += 0.5) s = scanStep(s, t, null, 13.2);
  s = scanStep(s, 12.6, wall, 13.2);
  assert.equal(s.wallAt, 12.6);
  s = scanStep(s, 14.0, wall, 13.2);
  assert.equal(s.phase, 'scanning', 'less than 2 s after the wall');
  s = scanStep(s, 14.7, wall, 13.2);
  assert.equal(s.phase, 'done');
  assert.equal(s.wall, wall);
  assert.equal(s.endedAt, 14.7);
  // a wall shown early still waits for double the self-test
  s = scanStep(scanStart(), 3, wall, 13.2);
  s = scanStep(s, 6, wall, 13.2);
  assert.equal(s.phase, 'scanning');
  s = scanStep(s, 13.2, wall, 13.2);
  assert.equal(s.phase, 'done');
});

test('scan: a wall that goes restarts the 2 s, and a finished scan never restarts', () => {
  const wall = echo(1, 2.4, 12);
  let s = scanStep(scanStart(), 12, wall, 13.2);
  s = scanStep(s, 13, null, 13.2);
  assert.equal(s.wallAt, null);
  s = scanStep(s, 14, wall, 13.2);
  s = scanStep(s, 15.5, wall, 13.2);
  assert.equal(s.phase, 'scanning');
  s = scanStep(s, 16, wall, 13.2);
  assert.equal(s.phase, 'done');
  const done = s;
  assert.equal(scanStep(done, 17, null, 13.2), done, 'done stays done');
  assert.equal(scanStep(done, 40, wall, 13.2), done);
});

test('scan words', () => {
  assert.equal(scanText(0), 'Scanning the room: 0 s. Keep still.');
  assert.equal(scanText(7.9), 'Scanning the room: 7 s. Keep still.');
  const live = { status: 'live', chirp: 'ok', step: 0.1, scanned: true };
  assert.equal(roomLine({ ...live, room: [echo(1, 2.351)] }), 'ROOM wall at 2.4 m (from the scan)');
  assert.equal(roomLine({ ...live, room: [] }), 'ROOM no wall found in the scan');
  assert.equal(roomLine({ ...live, room: null, chirp: 'lost' }), "ROOM the mic can't pick out the chirp");
});

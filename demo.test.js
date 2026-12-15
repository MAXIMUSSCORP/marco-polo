// The ?demo signals must produce real dsp.js detections, and none while the room is being learned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from './demo.js';
import { DUAL, demodulate, dopplerFrame, breathing, dualSignal, makeChirp, rangeStep } from './dsp.js';

const FS = 48000, FC = 19000;

function take(mode, seconds) {
  const next = simulate(mode, FS, FC), chunks = [];
  for (let n = 0; n < seconds * FS; n += chunks.at(-1).length) chunks.push(next());
  return chunks;
}

const join = (chunks) => Float32Array.from(chunks.flatMap((c) => [...c]));

// The page's own two-signal path: the tone's baseband for Doppler and breathing, the chirps for the room.
function run(mode, seconds) {
  const d = dualSignal(FC, FS), next = simulate(mode, FS, d.tone);
  let raw = new Float32Array(0), n0 = 0, re = [], im = [], state = null, frames = 0, calib = null;
  const slow = { re: [], im: [], r: 0, i: 0, n: 0 }, out = { hits: [], room: [], bpm: null };
  for (let t = 0; t < seconds * FS;) {
    const x = next(); t += x.length;
    const all = new Float32Array(raw.length + x.length); all.set(raw); all.set(x, raw.length);
    const bb = demodulate(all, FS, d.tone, n0, true);
    raw = all.slice(bb.consumed); n0 += bb.consumed; re.push(...bb.re); im.push(...bb.im);
    for (let i = 0; i < bb.re.length; i++) {
      slow.r += bb.re[i] / 50; slow.i += bb.im[i] / 50;
      if (++slow.n === 50) { slow.re.push(slow.r); slow.im.push(slow.i); slow.r = slow.i = slow.n = 0; }
    }
    while (re.length >= 256) {
      const f = dopplerFrame(re.slice(0, 256), im.slice(0, 256), bb.rate, d.tone, calib && frames >= 64 ? calib : null, DUAL.dopplerMaxHz);
      re.splice(0, 32); im.splice(0, 32);
      if (frames++ < 64) { calib = calib ? calib.map((v, i) => Math.max(v, f.power[i])) : f.power; continue; }
      out.hits.push(...f.hits.map((h) => ({ ...h, t: t / FS })));
    }
    const r = rangeStep(state, x, d.tx, FS, 0, d);
    state = r.state;
    out.room.push(...r.room.map((e) => ({ ...e, t: t / FS })));
  }
  if (slow.re.length > 600) { slow.re.splice(0, slow.re.length - 600); slow.im.splice(0, slow.im.length - 600); }
  out.bpm = breathing(slow.re, slow.im, 20).bpm;
  return out;
}

test('demo doppler: quiet first, then motion both ways, and the room shows its still reflector', () => {
  const { hits, room } = run('doppler', 30);
  assert.equal(hits.filter((h) => h.t < 3.5).length, 0);
  const moving = hits.filter((h) => h.t >= 4);
  assert.ok(moving.some((h) => h.velocity > 0.2) && moving.some((h) => h.velocity < -0.2));
  assert.ok(room.some((e) => Math.abs(e.range - 1.3) < 0.1));
});

test('demo all: the chest, the hand bursts and the room come out of the one signal', () => {
  const { hits, room, bpm } = run('all', 50);
  assert.equal(hits.filter((h) => h.t < 3.5).length, 0);
  assert.ok(hits.some((h) => h.t >= 4 && h.t < 11) && hits.filter((h) => h.t > 14 && h.t < 48).length === 0);
  assert.ok(room.some((e) => Math.abs(e.range - 1.3) < 0.1));
  assert.ok(Math.abs(bpm - 15) < 1, `${bpm}`);
});

test('demo range: quiet first, then a target that moves', () => {
  const tx = makeChirp(FS);
  let state = null;
  const seen = take('range', 12).map((c, i) => {
    const r = rangeStep(state, c, tx, FS);
    state = r.state;
    return { t: i * c.length / FS, hit: r.hits[0] };
  });
  assert.ok(seen.every((s) => s.t > 4 || !s.hit));
  const ranges = seen.filter((s) => s.hit).map((s) => s.hit.range);
  assert.ok(ranges.length > 100);
  assert.ok(Math.min(...ranges) < 0.4 && Math.max(...ranges) > 0.75, `${Math.min(...ranges)} ${Math.max(...ranges)}`);
});

test('demo breathing: a steady rate the signal code can read', () => {
  const bb = demodulate(join(take('breathing', 30)), FS, FC), n = Math.floor(bb.re.length / 50);
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n * 50; i++) {
    re[(i / 50) | 0] += bb.re[i] / 50;
    im[(i / 50) | 0] += bb.im[i] / 50;
  }
  assert.ok(Math.abs(breathing(re, im, bb.rate / 50).bpm - 15) < 1);
});

// A chirp's sidelobes must not draw a second hand: one hand, one hit per period, at either end of the tone range.
// (After the burst ends, the hand's fading trail in the learned background can still show for a second or two; that is not tested here.)
for (const fc of [19000, 20000]) {
  test(`dual chirps at tone ${fc}: one moving hand is never two hits`, () => {
    const d = dualSignal(fc, FS), next = simulate('doppler', FS, d.tone);
    let state = null, many = 0, seen = 0;
    for (let p = 0; p < 11.5 * FS / 2048; p++) {
      const r = rangeStep(state, next(), d.tx, FS, 0, d);
      state = r.state;
      if (r.status === 'live' && r.hits.length) { seen++; if (r.hits.length > 1) many++; }
    }
    assert.ok(seen > 100, `${seen} periods with a hit`);
    assert.equal(many, 0, `${many} periods drew more than one hand`);
  });
}

test('simulate with chirps off is the tone alone in Doppler and All', () => {
  for (const mode of ['doppler', 'all']) {
    const next = simulate(mode, FS, FC, false), a = next();
    assert.equal(a.length, 1024, `${mode}: blocks of the tone-only path`);
  }
});

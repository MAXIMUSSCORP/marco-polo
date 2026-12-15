// Every signal here is simulated, with a known answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  C, RANGE_PERIOD, fft, demodulate, unwrap, dopplerFrame, breathing, interChannel,
  makeChirp, matchedFilter, rangeStep, pickCarrier, dualSignal, ROOM, RANGE, DUAL as DUAL_LIMITS,
} from './dsp.js';

const FS = 48000, FC = 19000, TAU = 2 * Math.PI;
const LEAK = 0.5, ECHO = 0.005, NOISE = 0.001;

function rng(seed) {
  let s = seed >>> 0;
  const u = () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) + 1) / 4294967297;
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(TAU * u());
}

// distance(t) in metres, or null for no moving target
function scene({ seconds, distance = null, leak = LEAK, noise = NOISE, fs = FS, seed = 1 }) {
  const g = rng(seed), x = new Float32Array(Math.round(seconds * fs));
  for (let n = 0; n < x.length; n++) {
    const t = n / fs, w = TAU * FC * t;
    let v = leak * Math.cos(w + 0.7) + (leak ? 0.02 * Math.cos(w + 2.1) : 0) + noise * g();
    if (distance) v += ECHO * Math.cos(w - TAU * FC * 2 * distance(t) / C);
    x[n] = v;
  }
  return x;
}

function dopplerHits(x, fs = FS) {
  const bb = demodulate(x, fs, FC);
  const frames = [];
  for (let i = 0; i + 256 <= bb.re.length; i += 64) {
    frames.push(dopplerFrame(bb.re.subarray(i, i + 256), bb.im.subarray(i, i + 256), bb.rate, FC).hits);
  }
  return frames;
}

const strongest = (hits) => hits.reduce((a, b) => (b.excessDb > a.excessDb ? b : a));

test('fft finds a complex tone and inverts', () => {
  const re = Float64Array.from({ length: 64 }, (_, n) => Math.cos(TAU * 5 * n / 64));
  const im = Float64Array.from({ length: 64 }, (_, n) => Math.sin(TAU * 5 * n / 64));
  const re0 = re.slice();
  fft(re, im);
  assert.ok(Math.abs(re[5] - 64) < 1e-9 && Math.abs(re[59]) < 1e-9);
  fft(re, im, true);
  assert.ok(re.every((v, i) => Math.abs(v - re0[i]) < 1e-9));
});

test('unwrap removes 2 pi jumps', () => {
  const truth = Array.from({ length: 100 }, (_, i) => i * 0.3);
  const out = unwrap(truth.map((p) => Math.atan2(Math.sin(p), Math.cos(p))));
  assert.ok(out.every((v, i) => Math.abs(v - truth[i]) < 1e-9));
});

for (const [v, fs] of [[0.5, 48000], [-1.0, 48000], [0.3, 44100]]) {
  test(`doppler: ${v} m/s toward the laptop at ${fs} Hz`, () => {
    const frames = dopplerHits(scene({ seconds: 1, fs, distance: (t) => 0.8 - v * t }), fs);
    for (const hits of frames) {
      assert.ok(hits.length, 'target detected');
      assert.ok(Math.abs(strongest(hits).velocity - v) < 0.05, `got ${strongest(hits).velocity}`);
      assert.ok(hits.every((h) => Math.sign(h.velocity) === Math.sign(v)), 'no wrong-sign arc');
    }
  });
}

test('doppler: still room, strong leakage, noise: nothing', () => {
  assert.deepEqual(dopplerHits(scene({ seconds: 10 })).flat(), []);
});

test('doppler: pure noise, no carrier: nothing', () => {
  assert.deepEqual(dopplerHits(scene({ seconds: 10, leak: 0, seed: 7 })).flat(), []);
});

test('doppler: calibrated floor hides a steady interferer', () => {
  const x = scene({ seconds: 1 });
  for (let n = 0; n < x.length; n++) x[n] += 0.002 * Math.cos(TAU * (FC + 60) * n / FS);
  const bb = demodulate(x, FS, FC);
  const a = dopplerFrame(bb.re.subarray(0, 256), bb.im.subarray(0, 256), bb.rate, FC);
  assert.ok(a.hits.length > 0);
  const b = dopplerFrame(bb.re.subarray(64, 320), bb.im.subarray(64, 320), bb.rate, FC, a.power);
  assert.equal(b.hits.length, 0);
});

// Same averaging the page does: 1 kHz baseband down to 20 Hz.
function slow(x) {
  const bb = demodulate(x, FS, FC), n = Math.floor(bb.re.length / 50);
  const re = new Float64Array(n), im = new Float64Array(n);
  for (let i = 0; i < n * 50; i++) {
    re[(i / 50) | 0] += bb.re[i] / 50;
    im[(i / 50) | 0] += bb.im[i] / 50;
  }
  return breathing(re, im, bb.rate / 50);
}

for (const [bpm, mm] of [[15, 4], [24, 2], [12, 0.3]]) {
  test(`breathing: ${bpm} per minute, ${mm} mm chest movement`, () => {
    const x = scene({ seconds: 30, distance: (t) => 0.5 + (mm / 1000) * Math.sin(TAU * (bpm / 60) * t) });
    const r = slow(x);
    assert.ok(r.bpm !== null, r.reason);
    assert.ok(Math.abs(r.bpm - bpm) < 1, `got ${r.bpm}`);
    assert.ok(r.wave.length > 0);
  });
}

test('breathing: still room, pure noise, one step, steady drift: no figure', () => {
  assert.equal(slow(scene({ seconds: 30 })).bpm, null);
  assert.equal(slow(scene({ seconds: 30, leak: 0, seed: 9 })).bpm, null);
  assert.equal(slow(scene({ seconds: 30, distance: (t) => (t < 14 ? 0.5 : 0.53) })).bpm, null);
  assert.equal(slow(scene({ seconds: 30, distance: (t) => 0.5 + 0.0002 * t })).bpm, null);
});

// Slow baseband (20 Hz) shaped like the measured trace on a laptop at 0.5 m: carrier 1, noise 0.8 % of it
// (the trace's floor), breathing as about 0.075 rad rms of phase, and a wander of 0.05 to 0.14 Hz (as strong as the
// breathing itself in the trace) plus a slow random walk.
function walk(seed, step) {
  const g = rng(seed), w = [0];
  for (let i = 1; i < 2000; i++) w.push(w[i - 1] + step * g());
  return (t) => w[Math.min(1999, Math.round(t * 20))];
}

function trace20({ seconds, bpm = 0, swing = 0.106, ampSwing = 0, wander = 0.1, noise = 0.008, seed = 1, tone = null }) {
  const g = rng(seed), n = Math.round(seconds * 20), re = new Float64Array(n), im = new Float64Array(n);
  const pw = walk(seed + 100, wander / 25), aw = walk(seed + 200, wander / 400), g2 = rng(seed + 300);
  const ph = [0.05, 0.08, 0.11, 0.14].map((f) => [f, TAU * (g2() % 1)]);
  const slowWander = (t) => wander * ph.reduce((s, [f, p]) => s + Math.sin(TAU * f * t + p), 0) / 2;
  for (let i = 0; i < n; i++) {
    const t = i / 20, b = Math.sin(TAU * (bpm / 60) * t + 1);
    const a = 1 + aw(t) + ampSwing * b, p = 0.9 + pw(t) + slowWander(t) + swing * b;
    re[i] = a * Math.cos(p) + noise * g() + (tone ? tone.amp * Math.cos(TAU * tone.hz * t) : 0);
    im[i] = a * Math.sin(p) + noise * g() + (tone ? tone.amp * Math.sin(TAU * tone.hz * t) : 0);
  }
  return breathing(re, im, 20);
}

for (const [bpm, seed, seconds] of [[14, 1, 30], [14, 2, 30], [14, 3, 25], [13, 4, 30], [18, 5, 30], [22, 6, 25], [14, 7, 30]]) {
  test(`breathing: measured-size ${bpm} per minute (${seconds} s, seed ${seed}) with drift and noise`, () => {
    const r = trace20({ seconds, bpm, seed });
    assert.ok(r.bpm !== null, r.reason);
    assert.ok(Math.abs(r.bpm - bpm) < 2, `got ${r.bpm}`);
  });
}

test('breathing: measured-size breathing seen as amplitude only', () => {
  const r = trace20({ seconds: 30, bpm: 14, swing: 0, ampSwing: 0.1 });
  assert.ok(r.bpm !== null, r.reason);
  assert.ok(Math.abs(r.bpm - 14) < 2, `got ${r.bpm}`);
});

// The second trace (a deep breather, carrier 4x weaker, noise 0.9 % of it): the echo rides on the carrier as
// carrier * (1 + echo * e^(j swing sin)), so a swing of 1 to 2.5 rad wraps the echo's own phase while the whole vector
// moves about as much as in the first trace. Wander as in trace20 plus lumps at 0.11 to 0.17 Hz, and a breath rate that drifts.
function deepTrace({ seconds = 30, bpm = 0, swing = 1, echo = 0.1, noise = 0.009, lump = 0, jitter = 0, harm = 0, seed = 1, tone = null, wander = 0.1 }) {
  const g = rng(seed), g2 = rng(seed + 300), g3 = rng(seed + 500), n = Math.round(seconds * 20), re = new Float64Array(n), im = new Float64Array(n);
  const ph = [0.05, 0.08, 0.11, 0.14].map((f) => [f, TAU * (g2() % 1)]);
  const lumps = [0.11, 0.14, 0.17].map((f) => [f * (1 + 0.1 * g3()), TAU * (g3() % 1), lump * (0.5 + Math.abs(g3()))]);
  let w = 0, fm = 0, bph = 1;
  for (let i = 0; i < n; i++) {
    const t = i / 20;
    w += (wander / 25) * g(); fm = 0.98 * fm + 0.02 * g3();
    bph += TAU * (bpm / 60) * (1 + 4 * jitter * fm) / 20;
    const p = 0.9 + w + wander * ph.reduce((a, [f, q]) => a + Math.sin(TAU * f * t + q), 0) / 2 + lumps.reduce((a, [f, q, m]) => a + m * Math.sin(TAU * f * t + q), 0);
    const phi = bpm ? swing * (Math.sin(bph) + harm * Math.sin(2 * bph + 2)) : 0;
    const x = 1 + echo * Math.cos(phi), y = echo * Math.sin(phi), mag = Math.hypot(x, y), a = p + Math.atan2(y, x);
    re[i] = mag * Math.cos(a) + noise * g() + (tone ? tone.amp * Math.cos(TAU * tone.hz * t) : 0);
    im[i] = mag * Math.sin(a) + noise * g() + (tone ? tone.amp * Math.sin(TAU * tone.hz * t) : 0);
  }
  return breathing(re, im, 20);
}

test('breathing: wander lumps near 0.11 to 0.17 Hz and a drifting breath rate still read within 2 per minute', () => {
  let ok = 0, all = 0;
  for (let seed = 1; seed <= 12; seed++) for (const bpm of [15, 17, 19]) {
    const r = deepTrace({ bpm, seed, lump: 0.025, jitter: 0.06, swing: 1.06 });
    all++;
    if (r.bpm !== null && Math.abs(r.bpm - bpm) < 2) ok++;
  }
  assert.ok(ok >= 0.85 * all, `${ok} of ${all}`);
});

test('breathing: deep breathing (echo phase swing 1 to 2.5 rad, 16 to 20 per minute) at the measured noise level', () => {
  for (const bpm of [16, 18, 20]) for (const swing of [1, 1.5, 2.5]) for (const seed of [1, 2]) for (const seconds of [25, 30]) {
    const r = deepTrace({ bpm, swing, seed, seconds });
    assert.ok(r.bpm !== null && Math.abs(r.bpm - bpm) < 2, `${bpm}/min, swing ${swing}, seed ${seed}, ${seconds} s: ${r.bpm ?? r.reason}`);
  }
  for (const swing of [1, 2]) for (const seed of [1, 2]) {
    const r = deepTrace({ bpm: 17, swing, seed, harm: 0.3 });
    assert.ok(r.bpm !== null && Math.abs(r.bpm - 17) < 2, `with a second harmonic, swing ${swing}, seed ${seed}: ${r.bpm ?? r.reason}`);
  }
});

test('breathing: weaker carrier (noise 1.8 % of it, twice the measured) with a deep breath', () => {
  for (const bpm of [14, 17]) for (const seed of [1, 2, 3]) {
    const r = deepTrace({ bpm, swing: 1.5, seed, noise: 0.018 });
    assert.ok(r.bpm !== null && Math.abs(r.bpm - bpm) < 2, `${bpm}/min, seed ${seed}: ${r.bpm ?? r.reason}`);
  }
});

test('breathing: humming over deep breathing, or alone: no figure', () => {
  for (const hz of [0.7, 1.5, 3.1]) {
    assert.equal(deepTrace({ tone: { hz, amp: 0.05 } }).bpm, null, `${hz} Hz hum, no breathing`);
    assert.equal(deepTrace({ bpm: 17, swing: 1.5, tone: { hz, amp: 0.3 } }).bpm, null, `${hz} Hz hum louder than deep breathing`);
  }
});

test('breathing: wander, noise and humming without breathing: no figure', () => {
  for (let seed = 1; seed <= 12; seed++) {
    assert.equal(trace20({ seconds: 30, seed }).bpm, null, `drift and noise only, seed ${seed}`);
    assert.equal(trace20({ seconds: 25, seed, wander: 0.2 }).bpm, null, `strong wander, seed ${seed}`);
  }
  assert.equal(trace20({ seconds: 30, wander: 0, swing: 0, noise: 0.001 }).bpm, null, 'still room, very quiet');
  assert.equal(trace20({ seconds: 30, wander: 0, swing: 0, noise: 0.008, seed: 4 }).bpm, null, 'noise only');
  for (const hz of [0.9, 1.7, 3.1, 5]) {
    assert.equal(trace20({ seconds: 30, tone: { hz, amp: 0.05 } }).bpm, null, `${hz} Hz hum`);
  }
  // a hum that is larger than any breathing, and a breather who is smaller than the hum
  assert.equal(trace20({ seconds: 30, bpm: 14, tone: { hz: 1.2, amp: 0.2 } }).bpm, null, 'loud hum over breathing');
});

test('breathing: under 25 s of data: still collecting, no figure', () => {
  const r = trace20({ seconds: 24, bpm: 14 });
  assert.equal(r.bpm, null);
  assert.equal(r.reason, 'collecting');
});

test('breathing: too little data: no figure', () => {
  assert.equal(slow(scene({ seconds: 8, distance: (t) => 0.5 + 0.004 * Math.sin(TAU * 0.25 * t) })).bpm, null);
});

// One chirp period as the mic hears it: the loop delayed by each path (circular, fractional samples).
function periods(tx, paths, { frames, noise = 0.001, seed = 3 }) {
  const N = tx.length, re = Float64Array.from(tx), im = new Float64Array(N);
  fft(re, im);
  const sr = new Float64Array(N), si = new Float64Array(N);
  for (const [amp, delay] of paths) {
    for (let k = 0; k < N; k++) {
      const f = k <= N / 2 ? k : k - N, a = -TAU * f * delay / N;
      sr[k] += amp * (re[k] * Math.cos(a) - im[k] * Math.sin(a));
      si[k] += amp * (re[k] * Math.sin(a) + im[k] * Math.cos(a));
    }
  }
  fft(sr, si, true);
  const g = rng(seed);
  return Array.from({ length: frames }, () => Float32Array.from(sr, (v) => v + noise * g()));
}

const tx = makeChirp(FS);
const lag = (metres) => 2 * metres / C * FS;
const room = (latency) => [[0.3, latency], [0.02, latency + lag(0.45)], [0.01, latency + lag(1.3)]];

function run(segments, state) {
  const out = [];
  for (const s of segments) {
    const r = rangeStep(state, s, tx, FS);
    state = r.state;
    out.push(r);
  }
  return { out, state };
}

test('chirp: stays inside its band and starts and ends at zero', () => {
  assert.equal(tx.length, RANGE_PERIOD);
  assert.ok(Math.abs(tx[0]) < 1e-9);
  const re = Float64Array.from(tx), im = new Float64Array(tx.length);
  fft(re, im);
  const p = (f) => { const k = Math.round(f * tx.length / FS); return re[k] ** 2 + im[k] ** 2; };
  assert.ok(p(15000) < p(19250) * 1e-4);
});

test('chirp: fades are long enough not to tick', () => {
  const n = 0.01 * FS; // the 10 ms sweep; half a millisecond in it must still be nearly silent
  const edges = [...tx.slice(0, 24), ...tx.slice(n - 24, n)];
  assert.ok(edges.every((v) => Math.abs(v) < 0.12), `edge ${Math.max(...edges.map(Math.abs))}`);
});

test('matched filter peaks at the delay', () => {
  const m = matchedFilter(periods(tx, [[1, 700]], { frames: 1, noise: 0 })[0], tx);
  const mags = Array.from(m.re, (v, i) => Math.hypot(v, m.im[i]));
  assert.equal(mags.indexOf(Math.max(...mags)), 700);
});

for (const metres of [0.3, 0.6, 1.0]) {
  for (const latency of [37, 2030]) {
    test(`range: target at ${metres} m, unknown latency ${latency} samples`, () => {
      const cal = run(periods(tx, room(latency), { frames: 40 }), null);
      assert.equal(cal.out.at(-1).status, 'live');
      const seen = run(periods(tx, [...room(latency), [0.004, latency + lag(metres)]], { frames: 5, seed: 4 }), cal.state);
      for (const r of seen.out) {
        assert.ok(r.hits.length, 'target detected');
        assert.ok(Math.abs(strongest(r.hits).range - metres) < 0.04, `got ${strongest(r.hits).range}`);
      }
    });
  }
}

test('range: static scene gives nothing', () => {
  const r = run(periods(tx, room(500), { frames: 120 }), null);
  assert.deepEqual(r.out.flatMap((o) => o.hits), []);
});

test('range: pure noise never locks and gives nothing', () => {
  const r = run(periods(tx, [], { frames: 80 }), null);
  assert.ok(r.out.every((o) => o.status === 'no-signal' && o.hits.length === 0));
});

test('range: a jump in latency recalibrates and draws nothing meanwhile', () => {
  const a = run(periods(tx, room(500), { frames: 40 }), null);
  const b = run(periods(tx, room(900), { frames: 60, seed: 5 }), a.state);
  assert.deepEqual(b.out.flatMap((o) => o.hits), []);
  assert.equal(b.out.at(-1).status, 'live');
});

// The speaker and mic clocks differ, so every path arrives a little later each period.
function creeping(paths, ppm, frames, seed = 8) {
  const g = rng(seed);
  return Array.from({ length: frames }, (_, f) => {
    const late = f * ppm * 1e-6 * tx.length;
    const [x] = periods(tx, paths.map(([a, d]) => [a, d + late]), { frames: 1, noise: 0 });
    return x.map((v) => v + 0.001 * g());
  });
}

for (const ppm of [0.5, 5]) {
  test(`range: still room, clocks ${ppm} ppm apart for 30 s: no echoes, stays locked`, () => {
    const r = run(creeping(room(500), ppm, 700), null);
    assert.deepEqual(r.out.flatMap((o) => o.hits.map((h) => h.range.toFixed(2))), []);
    assert.ok(r.out.slice(40).every((o) => o.status === 'live'));
  });

  test(`range: moving target found with clocks ${ppm} ppm apart`, () => {
    const g = rng(12);
    const cal = run(creeping(room(500), ppm, 230), null);
    for (let f = 230; f < 330; f++) {
      const metres = 0.6 + 0.2 * Math.sin((f - 230) / 15), late = f * ppm * 1e-6 * tx.length;
      const paths = [...room(500), [0.004, 500 + lag(metres)]].map(([a, d]) => [a, d + late]);
      const seg = periods(tx, paths, { frames: 1, noise: 0 })[0].map((v) => v + 0.001 * g());
      const r = rangeStep(cal.state, seg, tx, FS);
      cal.state = r.state;
      assert.equal(r.status, 'live');
      assert.ok(r.hits.length, `target detected at frame ${f}`);
      assert.ok(Math.abs(strongest(r.hits).range - metres) < 0.06, `got ${strongest(r.hits).range}, want ${metres}`);
    }
  });
}


// ---- Room profile: steady echoes from the learned background ----

const rooms = (r) => r.out.at(-1).room;
const near = (list, metres, tol = 0.04) => list.filter((e) => Math.abs(e.range - metres) < tol);
const STILL = (latency) => [[0.3, latency], [0.005, latency + lag(0.9)], [0.003, latency + lag(2.2)]];

test('room: still reflectors at 0.9 m and 2.2 m are found, and nothing else', () => {
  const r = run(periods(tx, STILL(300), { frames: 140 }), null);
  const list = rooms(r);
  assert.equal(list.length, 2, JSON.stringify(list));
  assert.equal(near(list, 0.9).length, 1);
  assert.equal(near(list, 2.2).length, 1);
  assert.ok(list.every((e) => e.excessDb >= ROOM.minDb));
  assert.ok(list[0].excessDb >= list[1].excessDb, 'strongest first');
  assert.deepEqual(r.out.flatMap((o) => o.hits), [], 'a still room has no moving hits');
});

test('room: directDb drops echoes too far under the direct sound, and its default drops none', () => {
  assert.equal(ROOM.directDb, -90);
  const still = () => rooms(run(periods(tx, STILL(300), { frames: 140 }), null));
  assert.equal(still().length, 2);
  ROOM.directDb = -38; // the 0.9 m echo is 35.6 dB under the direct sound, the 2.2 m one 40 dB
  try {
    const list = still();
    assert.equal(list.length, 1, JSON.stringify(list));
    assert.equal(near(list, 0.9).length, 1);
  } finally { ROOM.directDb = -90; }
});

test('room: an echo is reported only after it has held for about 4 s', () => {
  const r = run(periods(tx, STILL(300), { frames: 140 }), null);
  const live = r.out.findIndex((o) => o.status === 'live');
  const first = r.out.findIndex((o) => o.room.length);
  const seconds = (first - live) * RANGE_PERIOD / FS;
  assert.ok(seconds >= ROOM.confirmSeconds - 0.15 && seconds < ROOM.confirmSeconds + 0.5, `first reported ${seconds} s after going live`);
});

test('room: noise and the direct sound alone give no room echo', () => {
  for (const seed of [9, 10, 11, 12]) {
    const r = run(periods(tx, [[0.3, 300]], { frames: 700, seed }), null);
    assert.ok(r.out.every((o) => o.room.length === 0), `seed ${seed}`);
  }
  const none = run(periods(tx, [], { frames: 100 }), null);
  assert.ok(none.out.every((o) => o.room.length === 0));
});

test('room: echoes that change from period to period are not steady', () => {
  const g = rng(31);
  const frames = Array.from({ length: 200 }, (_, f) => periods(tx, [[0.3, 300], [0.003, 300 + lag(0.5 + 2 * Math.abs(g()))]], { frames: 1, seed: 100 + f })[0]);
  assert.ok(run(frames, null).out.every((o) => o.room.length === 0));
});

test('room: a moving hand is a hit and never a room echo, even a slow one', () => {
  for (const [swing, hz] of [[0.2, 0.4], [0.03, 0.2]]) {
    const cal = run(periods(tx, [[0.3, 300], [0.005, 300 + lag(2.0)]], { frames: 300 }), null);
    assert.equal(near(rooms(cal), 2.0).length, 1);
    const g = rng(14), seen = [];
    let state = cal.state;
    for (let f = 0; f < 700; f++) {
      const hand = 0.7 + swing * Math.sin(TAU * hz * f * RANGE_PERIOD / FS);
      const seg = periods(tx, [[0.3, 300], [0.005, 300 + lag(2.0)], [0.004, 300 + lag(hand)]], { frames: 1, noise: 0 })[0].map((v) => v + 0.001 * g());
      const r = rangeStep(state, seg, tx, FS);
      state = r.state;
      seen.push(...r.room.filter((e) => e.range < 1.5));
    }
    assert.deepEqual(seen, [], `hand swinging ${swing} m reported as room`);
  }
});


// ---- Room tracks: one wall that stays one wall ----

// paths(f) lists [amp, metres] for period f; every period is simulated with its own noise.
function trackRun(frames, paths, noise = 0.0012) {
  const segs = Array.from({ length: frames }, (_, f) => periods(tx, [[0.3, 300], ...paths(f).map(([a, m]) => [a, 300 + lag(m)])], { frames: 1, noise, seed: 500 + f })[0]);
  return run(segs, null).out;
}
// bursts: on for a stretch, off for a stretch, lengths drawn between lo and hi seconds
function bursts(frames, seed, on, off) {
  const g = rng(seed), out = new Array(frames);
  let f = 0, state = false;
  while (f < frames) {
    const [lo, hi] = state ? on : off, len = Math.round((lo + (hi - lo) * Math.min(1, Math.abs(g()))) * FS / RANGE_PERIOD);
    for (let k = 0; k < len && f < frames; k++) out[f++] = state;
    state = !state;
  }
  return out;
}
const FPS = FS / RANGE_PERIOD, secs = (f) => f / FPS;

test('tracks: a wall at 2.8 m with dropouts, a table echo 0.3 m nearer and a half-distance ghost stays one track at 2.8 m', () => {
  const frames = Math.round(100 * FPS);
  const dropout = bursts(frames, 41, [0.2, 0.7], [3, 8]).map((x) => !x); // the wall is missing while this is false
  const table = bursts(frames, 42, [1, 3], [1, 4]), ghost = bursts(frames, 43, [1, 3], [1, 5]);
  const out = trackRun(frames, (f) => [[dropout[f] ? 0.004 : 0, 2.8], [table[f] ? 0.0025 : 0, 2.5], [ghost[f] ? 0.0015 : 0, 1.4]]);
  const first = out.findIndex((o) => o.room.length);
  assert.ok(first >= 0 && secs(first) < 15, `first track after ${secs(first)} s`);
  const after = out.slice(first);
  const bad = after.filter((o) => o.room.length !== 1 || Math.abs(o.room[0].range - 2.8) > 0.05);
  assert.equal(bad.length, 0, `${bad.length} periods without exactly one track at 2.8 m, e.g. ${JSON.stringify(bad[0]?.room)}`);
  assert.equal(new Set(after.map((o) => o.room[0].id)).size, 1, 'the same track throughout');
  const late = out.slice(-Math.round(60 * FPS)).map((o) => o.room[0].range);
  assert.ok(Math.max(...late) - Math.min(...late) < 0.02, `reported range wanders ${Math.max(...late) - Math.min(...late)} m`);
  assert.ok(after.at(-1).room[0].heldS > 80);
});

test('tracks: a table echo within 0.25 m of the wall is the wall, and a steady one further off is another object, never the farthest', () => {
  const frames = Math.round(60 * FPS);
  const near = trackRun(frames, () => [[0.004, 2.8], [0.002, 2.6]]).slice(-100);
  assert.ok(near.every((o) => o.room.length === 1 && Math.abs(o.room[0].range - 2.8) < 0.03), JSON.stringify(near.at(-1).room));
  const apart = trackRun(frames, () => [[0.004, 2.8], [0.002, 2.45]]);
  const last = apart.at(-1).room, ids = new Set(apart.slice(-300).map((o) => o.room.find((e) => Math.abs(e.range - 2.8) < 0.05)?.id));
  assert.ok(last.length <= 2 && Math.max(...last.map((e) => e.range)) > 2.75 && ids.size === 1 && !ids.has(undefined), JSON.stringify(last));
});

test('tracks: an empty room gives no track, for a long run', () => {
  const out = trackRun(Math.round(60 * FPS), () => [], 0.0012);
  assert.ok(out.every((o) => o.room.length === 0));
});

test('tracks: a wall that really disappears stops being reported within 10 s, and nothing else appears', () => {
  const on = Math.round(25 * FPS), off = Math.round(25 * FPS);
  const out = trackRun(on + off, (f) => (f < on ? [[0.004, 2.8]] : []));
  assert.equal(out[on - 1].room.length, 1);
  const gone = out.findIndex((o, f) => f >= on && o.room.length === 0);
  assert.ok(gone >= 0 && secs(gone - on) <= 10, `still reported ${gone < 0 ? 'to the end' : `${secs(gone - on)} s`} after it went`);
  assert.ok(out.slice(gone).every((o) => o.room.length === 0), 'and it does not come back');
});

test('tracks: a wall missing for 1.5 s keeps its track and its place', () => {
  const on = Math.round(20 * FPS), gap = Math.round(1.5 * FPS);
  const out = trackRun(on + gap + Math.round(20 * FPS), (f) => (f < on || f >= on + gap ? [[0.004, 2.8]] : []));
  const id = out[on - 1].room[0].id;
  assert.ok(out.slice(on, on + gap + Math.round(20 * FPS)).every((o) => o.room.length === 1 && o.room[0].id === id && Math.abs(o.room[0].range - 2.8) < 0.03));
});

for (const ppm of [0.5, 5]) {
  test(`room: still room with clocks ${ppm} ppm apart keeps its echoes at the right range`, () => {
    const r = run(creeping(STILL(300), ppm, 500), null);
    const list = rooms(r);
    assert.equal(list.length, 2, JSON.stringify(list));
    assert.equal(near(list, 0.9).length + near(list, 2.2).length, 2);
    assert.deepEqual(r.out.flatMap((o) => o.hits), []);
  });
}

test('range: gate reaches 3 m for a moving hand and stops there', () => {
  assert.equal(RANGE.max, 3);
  for (const [metres, found] of [[2.6, true], [3.4, false]]) {
    const cal = run(periods(tx, room(500), { frames: 40 }), null);
    const seen = run(periods(tx, [...room(500), [0.004, 500 + lag(metres)]], { frames: 5, seed: 4 }), cal.state);
    const hit = seen.out.every((r) => r.hits.length && Math.abs(strongest(r.hits).range - metres) < 0.05);
    assert.equal(hit, found, `${metres} m`);
  }
});

// ---- Tone and range chirps together ----

const DUAL = dualSignal(19950, FS), DUAL_DOPPLER_MAX = DUAL_LIMITS.dopplerMaxHz;

// The mic as it hears the tone and the chirps at once. hand(t): metres, or null for nobody there.
function dualMic({ seconds, hand = () => null, tone = true, chirp = true, seed = 21, noise = NOISE }) {
  const N = RANGE_PERIOD, frames = Math.floor(seconds * FS / N), g = rng(seed), x = new Float32Array(frames * N);
  for (let f = 0; f < frames && chirp; f++) {
    const h = hand((f + 0.5) * N / FS);
    x.set(periods(DUAL.tx, [[0.3, 700], [0.005, 700 + lag(1.8)], ...(h ? [[0.004, 700 + lag(h)]] : [])], { frames: 1, noise: 0 })[0], f * N);
  }
  for (let n = 0; n < x.length; n++) {
    const t = n / FS, w = TAU * DUAL.tone * t, h = hand(t);
    if (tone) x[n] += LEAK * Math.cos(w + 0.7) + 0.02 * Math.cos(w + 2.1) + (h ? ECHO * Math.cos(w - TAU * DUAL.tone * 2 * h / C) : 0);
    x[n] += noise * g();
  }
  return x;
}

const swing = (t) => (t < 4 ? null : 0.8 + 0.2 * Math.sin(TAU * 0.4 * (t - 4)));
const speed = (t) => -0.2 * TAU * 0.4 * Math.cos(TAU * 0.4 * (t - 4)); // toward the laptop is positive, as dopplerFrame says

function bothPipelines(x, notch = DUAL) {
  const bb = demodulate(x, FS, DUAL.tone, 0, true), frames = [];
  for (let i = 0; i + 256 <= bb.re.length; i += 64) {
    frames.push({ t: (i + 128) / bb.rate, ...dopplerFrame(bb.re.subarray(i, i + 256), bb.im.subarray(i, i + 256), bb.rate, DUAL.tone, null, DUAL_DOPPLER_MAX) });
  }
  const periodsOut = [];
  let state = null;
  for (let f = 0; f * RANGE_PERIOD + RANGE_PERIOD <= x.length; f++) {
    const r = rangeStep(state, x.subarray(f * RANGE_PERIOD, (f + 1) * RANGE_PERIOD), DUAL.tx, FS, 0, notch);
    state = r.state;
    periodsOut.push({ t: (f + 0.5) * RANGE_PERIOD / FS, ...r });
  }
  return { frames, periods: periodsOut };
}

test('dual: chirp sits under the tone with a 500 Hz gap, and the tone fits the chirp period', () => {
  assert.ok(DUAL.f1 <= DUAL.tone - 500);
  assert.ok(DUAL.tone <= 20000 + 12);
  assert.equal((DUAL.tone * RANGE_PERIOD / FS) % 1, 0, 'whole cycles per period');
  assert.equal(dualSignal(18500, FS), null, 'a tone this low leaves no band');
  const re = Float64Array.from(DUAL.tx), im = new Float64Array(DUAL.tx.length);
  fft(re, im);
  const p = (f) => { const k = Math.round(f * DUAL.tx.length / FS); return re[k] ** 2 + im[k] ** 2; };
  assert.ok(p(DUAL.tone) < p(18600) * 1e-5, 'no chirp energy at the tone');
  assert.ok(p(DUAL.tone - 500) < p(18600) * 1e-2);
});

test('dual: resolution of the chirp band (reported)', () => {
  const m = matchedFilter(DUAL.tx, DUAL.tx), mag = Array.from(m.re, (v, i) => Math.hypot(v, m.im[i]));
  let w = 0;
  while (mag[w + 1] > mag[0] / Math.SQRT2) w++;
  const full = w * C / FS, ideal = C / (2 * DUAL.bandwidth);
  console.log(`dual band ${DUAL.f0}-${DUAL.f1} Hz = ${DUAL.bandwidth} Hz, tone ${DUAL.tone} Hz; range resolution c/2B = ${(100 * ideal).toFixed(1)} cm, matched filter -3 dB width = ${(100 * full).toFixed(1)} cm`);
  assert.ok(DUAL.bandwidth >= 1500 && ideal < 0.12 && full < 0.15);
});

test('dual: hand echo gives the right Doppler sign and speed and the right range; room reflector found', () => {
  const { frames, periods: ps } = bothPipelines(dualMic({ seconds: 14, hand: swing }));
  let checked = 0;
  for (const f of frames) {
    if (f.t < 5 || !f.hits.length) continue;
    const want = speed(f.t);
    if (Math.abs(want) < 0.3) continue;
    const got = strongest(f.hits).velocity;
    checked++;
    assert.ok(Math.sign(got) === Math.sign(want) && Math.abs(got - want) < 0.15, `t=${f.t.toFixed(2)} got ${got.toFixed(2)} want ${want.toFixed(2)}`);
  }
  assert.ok(checked > 30, `${checked} frames checked`);
  const moving = ps.filter((p) => p.t > 5);
  const right = moving.filter((p) => p.hits.length && Math.abs(strongest(p.hits).range - swing(p.t)) < 0.06);
  assert.ok(right.length >= 0.9 * moving.length, `${right.length} of ${moving.length} periods have the hand at the right range`);
  const list = ps.at(-1).room;
  assert.equal(list.length, 1, JSON.stringify(list));
  assert.ok(Math.abs(list[0].range - 1.8) < 0.04);
});

test('dual: nobody there gives no Doppler hit, no moving range hit, and only the real reflector as room echo', () => {
  const { frames, periods: ps } = bothPipelines(dualMic({ seconds: 14 }));
  assert.deepEqual(frames.flatMap((f) => f.hits), []);
  assert.deepEqual(ps.flatMap((p) => p.hits), []);
  assert.ok(ps.slice(-100).every((p) => p.room.length === 1 && Math.abs(p.room[0].range - 1.8) < 0.04));
});

test('dual: a quiet room with a strong tone gives no room echo but the real one', () => {
  const x = dualMic({ seconds: 25, noise: 0.0002 });
  const { periods: ps } = bothPipelines(x);
  const seen = new Set(ps.flatMap((p) => p.room.map((e) => e.range.toFixed(1))));
  assert.deepEqual([...seen], ['1.8']);
  // without blanking the tone's bin its leak through the chirp's skirt shows up as steady echoes
  const leaky = new Set(bothPipelines(x, { carrier: DUAL.carrier }).periods.flatMap((p) => p.room.map((e) => e.range.toFixed(1))));
  assert.ok(leaky.size > 1, 'the check can fail');
});

test('dual: neither signal disturbs the other', () => {
  const hand = { seconds: 14, hand: swing };
  const both = bothPipelines(dualMic(hand)), toneOnly = bothPipelines(dualMic({ ...hand, chirp: false })), chirpOnly = bothPipelines(dualMic({ ...hand, tone: false }));
  // Doppler: the noise floor of the band the hits are judged in, and the carrier, with the chirps added
  const floor = (fs) => fs.filter((f) => f.t < 4).map((f) => f.carrierDb);
  const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
  assert.ok(Math.abs(mean(floor(both.frames)) - mean(floor(toneOnly.frames))) < 0.5, 'carrier level unchanged by the chirps');
  const power = (fs) => mean(fs.filter((f) => f.t < 4).map((f) => mean(Array.from(f.power).filter((_, i) => { const k = i < 128 ? i : i - 256; return Math.abs(k) > 3 && Math.abs(k) < 90; }))));
  assert.ok(10 * Math.log10(power(both.frames) / power(toneOnly.frames)) < 1, 'chirps raise the Doppler band floor by under 1 dB');
  // range: the profile with the tone added against without it
  const prof = (o) => o.periods.slice(60, 100).map((p) => p.profile.re.slice(0, 900));
  const a = prof(both), b = prof(chirpOnly);
  let diff = 0, ref = 0;
  a.forEach((row, i) => row.forEach((v, j) => { diff += (v - b[i][j]) ** 2; ref += v * v; }));
  assert.ok(10 * Math.log10(diff / ref) < -30, `tone changes the range profile by ${(10 * Math.log10(diff / ref)).toFixed(1)} dB`);
});

const FREQS = [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000, 21500];

// 1 s quiet, then each tone for 0.4 s with a 0.1 s gap, all late by an unknown latency.
function sweep(gains, latency, seed = 11) {
  const g = rng(seed), x = new Float32Array(Math.round(6.5 * FS));
  for (let n = 0; n < x.length; n++) {
    x[n] = 0.0005 * g();
    const t = n / FS - latency - 1, i = Math.floor(t / 0.5);
    if (t >= 0 && i < FREQS.length && t - i * 0.5 < 0.4) x[n] += gains[i] * Math.sin(TAU * FREQS[i] * t);
  }
  return x;
}

test('self-test picks the highest carrier within 10 dB of the best, whatever the latency', () => {
  const gains = [0.1, 0.12, 0.15, 0.3, 0.14, 0.04, 0.02, 0.01, 0.005];
  for (const latency of [0.01, 0.35]) {
    const r = pickCarrier(sweep(gains, latency), FS, FREQS, FS);
    assert.equal(r.freq, 19500);
    assert.ok(r.ok && r.snrDb > 60, `snr ${r.snrDb}`);
  }
});

test('self-test never picks a carrier under the needed level, however close to the best', () => {
  // best sits just over 40 dB; the higher tone is within 10 dB of it but under 40
  const gains = [0, 0, 0, 0.0018, 0.001, 0, 0, 0, 0];
  const r = pickCarrier(sweep(gains, 0.1), FS, FREQS, FS);
  const at = (f) => r.all.find((a) => a.freq === f).snrDb;
  assert.ok(at(19000) >= 40 && at(19500) < 40 && at(19500) > at(19000) - 10, `${at(19000)} ${at(19500)}`);
  assert.equal(r.freq, 19000);
});

test('self-test refuses when the tone is not heard, or the mic gives zeros', () => {
  const none = pickCarrier(sweep(FREQS.map(() => 0), 0.1), FS, FREQS, FS);
  assert.equal(none.ok, false);
  assert.ok(none.snrDb < 20);
  assert.equal(pickCarrier(new Float32Array(6 * FS), FS, FREQS, FS).ok, false);
  const lateMic = sweep(FREQS.map(() => 0), 0.1);
  lateMic.fill(0, 0, FS);
  assert.equal(pickCarrier(lateMic, FS, FREQS, FS).ok, false);
});

test('self-test never picks a carrier above 20 kHz unless that limit is raised', () => {
  const gains = [0, 0, 0, 0, 0, 0.05, 0.1, 0.1, 0.1];
  const r = pickCarrier(sweep(gains, 0.1), FS, FREQS, FS);
  assert.ok(r.ok);
  assert.equal(r.freq, 20000);
  assert.equal(pickCarrier(sweep(gains, 0.1), FS, FREQS, FS, 20500).freq, 20500);
});

// Two mics: the same still direct tone and the same moving echo, the second mic with its own phase and gain.
function twoMics({ echoPhase, directPhase, gain, doppler = 40, seconds = 2 }) {
  const g = rng(5), a = new Float32Array(seconds * FS), b = new Float32Array(seconds * FS);
  for (let n = 0; n < a.length; n++) {
    const w = TAU * FC * n / FS, e = TAU * doppler * n / FS;
    a[n] = LEAK * Math.cos(w) + ECHO * Math.cos(w + e) + NOISE * g();
    b[n] = LEAK * 0.8 * Math.cos(w - directPhase) + gain * ECHO * Math.cos(w + e - echoPhase) + NOISE * g();
  }
  return [demodulate(a, FS, FC), demodulate(b, FS, FC)];
}

test('interChannel: recovers the echo phase, level and the direct tone phase of two mics', () => {
  const [a, b] = twoMics({ echoPhase: 1.0, directPhase: -0.4, gain: 0.5 });
  const r = interChannel(a.re, a.im, b.re, b.im);
  assert.ok(Math.abs(r.phase - 1.0) < 0.05, `phase ${r.phase}`);
  assert.ok(Math.abs(r.levelDb - 6.02) < 0.5, `level ${r.levelDb}`);
  assert.ok(r.coherence > 0.95);
  assert.ok(Math.abs(r.carrierPhase + 0.4) < 0.01, `carrier phase ${r.carrierPhase}`);
  assert.ok(Math.abs(r.carrierLevelDb - 20 * Math.log10(1 / 0.8)) < 0.1);
});

test('interChannel: phase wraps into (-pi, pi] and swapping the channels flips its sign', () => {
  const [a, b] = twoMics({ echoPhase: 3.0 + 0.6, directPhase: 0, gain: 1 }); // 3.6 rad is -2.68 wrapped
  const r = interChannel(a.re, a.im, b.re, b.im), s = interChannel(b.re, b.im, a.re, a.im);
  assert.ok(Math.abs(r.phase - (3.6 - TAU)) < 0.05, `phase ${r.phase}`);
  assert.ok(Math.abs(s.phase + r.phase) < 1e-9 && Math.abs(s.levelDb + r.levelDb) < 1e-9);
});

test('interChannel: unrelated noise on the two mics has no coherence; too little data gives null', () => {
  const g = rng(9), n = 1000, x = () => Float64Array.from({ length: n }, g);
  assert.ok(interChannel(x(), x(), x(), x()).coherence < 0.05);
  assert.equal(interChannel(new Float64Array(1), new Float64Array(1), new Float64Array(1), new Float64Array(1)), null);
});

test('room: a live step reports how near a steady echo cannot be told from the direct sound, and it is nearer for a wider chirp', () => {
  const blind = (fc) => {
    const d = dualSignal(fc, FS);
    let state = null, b = null;
    for (let p = 0; p < 80; p++) {
      const r = rangeStep(state, periods(d.tx, [[0.3, 700]], { frames: 1, seed: p + 1 })[0], d.tx, FS, 0, d);
      state = r.state;
      if (r.status === 'live') b = r.blindM;
      else assert.equal(r.blindM, undefined);
    }
    return b;
  };
  assert.ok(blind(19000) > blind(20000) && blind(20000) > RANGE.min, `${blind(19000)} ${blind(20000)}`);
});

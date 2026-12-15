// The ?demo signals must produce real dsp.js detections, and none while the room is being learned.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simulate } from './demo.js';
import { demodulate, dopplerFrame, breathing, makeChirp, rangeStep } from './dsp.js';

const FS = 48000, FC = 19000;

function take(mode, seconds) {
  const next = simulate(mode, FS, FC), chunks = [];
  for (let n = 0; n < seconds * FS; n += chunks.at(-1).length) chunks.push(next());
  return chunks;
}

const join = (chunks) => Float32Array.from(chunks.flatMap((c) => [...c]));

test('demo doppler: quiet first, then motion both ways', () => {
  const bb = demodulate(join(take('doppler', 8)), FS, FC);
  const hits = (from, to) => {
    const out = [];
    for (let i = from * bb.rate; i + 256 <= to * bb.rate; i += 64) {
      out.push(...dopplerFrame(bb.re.subarray(i, i + 256), bb.im.subarray(i, i + 256), bb.rate, FC).hits);
    }
    return out;
  };
  assert.equal(hits(0, 3.5).length, 0);
  const moving = hits(4, 8);
  assert.ok(moving.some((h) => h.velocity > 0.2) && moving.some((h) => h.velocity < -0.2));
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

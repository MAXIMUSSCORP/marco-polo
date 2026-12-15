// Simulated mic signals for ?demo. They go through the same dsp.js as a real mic, and nothing is played.
import { C, RANGE_PERIOD, fft, makeChirp } from './dsp.js';

const TAU = 2 * Math.PI;
// Scripted distances in metres. The hand holds off until the room has been learned.
const MOTION = {
  doppler: (t) => 0.6 + (t < 4 ? 0 : 0.2 * (1 - Math.cos(TAU * 0.4 * (t - 4)))),
  breathing: (t) => 0.5 + 0.004 * Math.sin(TAU * 0.25 * t),
  range: (t) => (t < 4 ? null : 0.6 - 0.3 * Math.cos(TAU * 0.1 * (t - 4))),
};
const noise = () => 0.002 * (Math.random() - 0.5);

// Returns a function that gives the next block of samples.
export function simulate(mode, fs, fc) {
  let n0 = 0;
  if (mode !== 'range') {
    return () => Float32Array.from({ length: 1024 }, () => {
      const t = n0++ / fs, w = TAU * ((fc * t) % 1);
      return 0.5 * Math.cos(w + 0.7) + 0.005 * Math.cos(w - TAU * fc * 2 * MOTION[mode](t) / C) + noise();
    });
  }
  const n = RANGE_PERIOD, tr = Float64Array.from(makeChirp(fs)), ti = new Float64Array(n);
  fft(tr, ti);
  return () => {
    const hand = MOTION.range(n0 / fs);
    n0 += n;
    // direct sound, two still objects, the hand: [amplitude, metres of extra path out and back]
    const paths = [[0.3, 0], [0.02, 0.45], [0.01, 1.3], ...(hand ? [[0.006, hand]] : [])];
    const re = new Float64Array(n), im = new Float64Array(n);
    for (const [amp, metres] of paths) {
      const delay = 500 + 2 * metres / C * fs;
      for (let k = 0; k < n; k++) {
        const a = -TAU * (k <= n / 2 ? k : k - n) * delay / n, c = Math.cos(a), s = Math.sin(a);
        re[k] += amp * (tr[k] * c - ti[k] * s);
        im[k] += amp * (tr[k] * s + ti[k] * c);
      }
    }
    fft(re, im, true);
    return Float32Array.from(re, (v) => v + noise());
  };
}

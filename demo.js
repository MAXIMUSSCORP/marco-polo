// Simulated mic signals for ?demo. They go through the same dsp.js as a real mic, and nothing is played.
import { C, RANGE_PERIOD, dualSignal, fft, makeChirp } from './dsp.js';

const TAU = 2 * Math.PI;
// Scripted distances in metres. The hand holds off until the room has been learned.
// A hand that keeps moving hides the steady echoes behind it, as it would live, so doppler and all wave it in bursts:
// `all` has a chest that always breathes and a hand that waves for 6 s of every 60.
const wave = (t) => 0.6 + 0.2 * (1 - Math.cos(TAU * 0.4 * t));
const burst = (every, length) => (t) => (t >= 4 && (t - 4) % every < length ? wave((t - 4) % every) : null);
const MOTION = {
  doppler: burst(24, 8),
  breathing: (t) => 0.5 + 0.004 * Math.sin(TAU * 0.25 * t),
  range: (t) => (t < 4 ? null : 0.6 - 0.3 * Math.cos(TAU * 0.1 * (t - 4))),
  all: burst(60, 6),
};
const CHEST = MOTION.breathing;
const noise = () => 0.002 * (Math.random() - 0.5);

// Direct sound, two still objects, then the hand: [amplitude, metres of extra path out and back]
const paths = (hand) => [[0.3, 0], [0.02, 0.45], [0.01, 1.3], ...(hand ? [[0.006, hand]] : [])];

// One chirp period of the echoes of `tx`, by delaying its spectrum.
function echoes(tr, ti, n, list) {
  const re = new Float64Array(n), im = new Float64Array(n);
  for (const [amp, metres, fs] of list) {
    const delay = 500 + 2 * metres / C * fs;
    for (let k = 0; k < n; k++) {
      const a = -TAU * (k <= n / 2 ? k : k - n) * delay / n, c = Math.cos(a), s = Math.sin(a);
      re[k] += amp * (tr[k] * c - ti[k] * s);
      im[k] += amp * (tr[k] * s + ti[k] * c);
    }
  }
  fft(re, im, true);
  return re;
}

// Returns a function that gives the next block of samples.
// range: the full-band chirp. doppler and all: the tone plus the narrower chirp, as the page sends them (fc is the tone dualSignal chose).
// breathing: the tone alone.
export function simulate(mode, fs, fc, chirps = true) {
  let n0 = 0;
  const dual = chirps && (mode === 'doppler' || mode === 'all') ? dualSignal(fc, fs) : null;
  const tx = mode === 'range' ? makeChirp(fs) : dual?.tx;
  if (!tx) {
    return () => Float32Array.from({ length: 1024 }, () => {
      const t = n0++ / fs, w = TAU * ((fc * t) % 1);
      return 0.5 * Math.cos(w + 0.7) + 0.005 * Math.cos(w - TAU * fc * 2 * (MOTION[mode === 'all' ? 'doppler' : mode](t) ?? 0.6) / C) + noise();
    });
  }
  const n = RANGE_PERIOD, tr = Float64Array.from(tx), ti = new Float64Array(n);
  fft(tr, ti);
  const handAt = mode === 'range' ? MOTION.range : mode === 'all' ? MOTION.all : MOTION.doppler;
  return () => {
    const list = paths(handAt(n0 / fs)).map(([a, m]) => [a, m, fs]);
    const re = echoes(tr, ti, n, list);
    const first = n0;
    n0 += n;
    return Float32Array.from(re, (v, k) => {
      if (!dual) return v + noise();
      const t = (first + k) / fs, w = TAU * ((fc * t) % 1), h = handAt(t);
      const chest = mode === 'all' ? 0.005 * Math.cos(w - TAU * fc * 2 * CHEST(t) / C) : 0;
      const wavingHand = h ? 0.005 * Math.cos(w - TAU * fc * 2 * h / C) : 0;
      return v + 0.5 * Math.cos(w + 0.7) + chest + wavingHand + noise();
    });
  };
}

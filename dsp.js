export const C = 343;
export const RANGE_PERIOD = 2048;
const TAU = 2 * Math.PI;
const db = (ratio) => 10 * Math.log10(ratio);

function median(values) {
  const s = Float64Array.from(values).sort();
  return s.length ? s[s.length >> 1] : 0;
}

export function fft(re, im, inverse = false) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len *= 2) {
    const a = (inverse ? TAU : -TAU) / len;
    for (let k = 0; k < len / 2; k++) {
      const wr = Math.cos(a * k), wi = Math.sin(a * k);
      for (let i = k; i < n; i += len) {
        const j = i + len / 2;
        const tr = re[j] * wr - im[j] * wi, ti = re[j] * wi + im[j] * wr;
        re[j] = re[i] - tr; im[j] = im[i] - ti;
        re[i] += tr; im[i] += ti;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

const filters = new Map();
// sharp: for the tone sent together with chirps. Decimating folds everything the filter lets through back into the
// baseband, and a chirp 0.5 kHz away is hundreds of times louder than an echo, so the stopband must be far deeper
// (Blackman-Harris, about 90 dB, instead of Hamming's 53) and start by 500 Hz. The price is a flat part to 250 Hz, not 350.
function lowpass(fs, decim, sharp = false) {
  const key = `${fs}:${decim}:${sharp}`;
  if (!filters.has(key)) {
    const n = (sharp ? 32 : 16) * decim, h = new Float64Array(n), cutoff = sharp ? 375 : 450;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const t = i - (n - 1) / 2, x = TAU * cutoff * t / fs, u = TAU * i / (n - 1);
      const window = sharp ? 0.35875 - 0.48829 * Math.cos(u) + 0.14128 * Math.cos(2 * u) - 0.01168 * Math.cos(3 * u) : 0.54 - 0.46 * Math.cos(u);
      h[i] = (x ? Math.sin(x) / x : 1) * window;
      sum += h[i];
    }
    for (let i = 0; i < n; i++) h[i] /= sum;
    filters.set(key, h);
  }
  return filters.get(key);
}

// Complex baseband at about 1 kHz. n0 is the absolute index of x[0], so that
// streaming callers keep phase: drop `consumed` samples, add it to n0, repeat.
export function demodulate(x, fs, fc, n0 = 0, sharp = false) {
  const decim = Math.round(fs / 1000), h = lowpass(fs, decim, sharp);
  const count = x.length < h.length ? 0 : Math.floor((x.length - h.length) / decim) + 1;
  const re = new Float64Array(count), im = new Float64Array(count);
  const consumed = count * decim;
  const used = count ? consumed - decim + h.length : 0;
  const mr = new Float64Array(used), mi = new Float64Array(used);
  const step = fc / fs;
  for (let n = 0; n < used; n++) {
    const a = -TAU * (((n0 + n) * step) % 1);
    mr[n] = x[n] * Math.cos(a);
    mi[n] = x[n] * Math.sin(a);
  }
  for (let k = 0; k < count; k++) {
    let r = 0, i = 0;
    for (let t = 0, n = k * decim; t < h.length; t++, n++) {
      r += h[t] * mr[n];
      i += h[t] * mi[n];
    }
    re[k] = r;
    im[k] = i;
  }
  return { re, im, rate: fs / decim, consumed };
}

export function unwrap(phase) {
  const out = Float64Array.from(phase);
  for (let i = 1; i < out.length; i++) {
    out[i] -= TAU * Math.round((out[i] - out[i - 1]) / TAU);
  }
  return out;
}

export const DOPPLER = {
  guardHz: 12,      // leakage and still objects live here, so |v| under about 0.11 m/s is invisible
  maxHz: 350,       // flat part of the low-pass
  marginDb: 15,     // over the median of this frame
  calibMarginDb: 6, // over the still-room maximum of the same bin
  minCarrierDb: 30,
};

// re/im: a power-of-two frame of baseband. calib: per-bin still-room power, same indexing as `power`.
export function dopplerFrame(re, im, rate, fc, calib = null, maxHz = DOPPLER.maxHz) {
  const n = re.length;
  const win = Float64Array.from(re, (_, i) => 0.5 - 0.5 * Math.cos(TAU * i / n));
  let wsum = 0, mr = 0, mi = 0;
  for (let i = 0; i < n; i++) { wsum += win[i]; mr += win[i] * re[i]; mi += win[i] * im[i]; }
  const carrier = mr * mr + mi * mi;
  mr /= wsum; mi /= wsum;
  const xr = Float64Array.from(re, (v, i) => (v - mr) * win[i]);
  const xi = Float64Array.from(im, (v, i) => (v - mi) * win[i]);
  fft(xr, xi);
  const power = Float64Array.from(xr, (v, i) => v * v + xi[i] * xi[i]);

  const band = [];
  for (let k = 0; k < n; k++) {
    const f = (k < n / 2 ? k : k - n) * rate / n;
    if (Math.abs(f) > DOPPLER.guardHz && Math.abs(f) <= maxHz) band.push([k, f]);
  }
  const floor = median(band.map(([k]) => power[k])) + 1e-30;
  const carrierDb = db(carrier / floor);
  const hits = [];
  if (carrierDb >= DOPPLER.minCarrierDb) {
    for (const [k, f] of band) {
      const threshold = Math.max(
        floor * 10 ** (DOPPLER.marginDb / 10),
        calib ? calib[k] * 10 ** (DOPPLER.calibMarginDb / 10) : 0,
      );
      // positive Doppler shift = path getting shorter = moving toward the laptop
      if (power[k] > threshold) hits.push({ velocity: f * C / (2 * fc), excessDb: db(power[k] / threshold) });
    }
  }
  return { power, hits, carrierDb };
}

// Channel a against channel b, same-length baseband from the same carrier. Phase is arg(a . conj(b)), wrapped
// to (-pi, pi]: positive means a leads. The mean is the still sound (direct tone, still walls); what is left
// is the moving echo. coherence near 1 means one source dominates, so the echo phase means something.
// With mics several cm apart the phase wraps (half a wavelength at 19 kHz is 9 mm), so it is not a bearing yet.
export function interChannel(aRe, aIm, bRe, bIm) {
  const n = Math.min(aRe.length, aIm.length, bRe.length, bIm.length);
  if (n < 2) return null;
  let ar = 0, ai = 0, br = 0, bi = 0;
  for (let i = 0; i < n; i++) { ar += aRe[i]; ai += aIm[i]; br += bRe[i]; bi += bIm[i]; }
  ar /= n; ai /= n; br /= n; bi /= n;
  let pa = 0, pb = 0, cr = 0, ci = 0;
  for (let i = 0; i < n; i++) {
    const xr = aRe[i] - ar, xi = aIm[i] - ai, yr = bRe[i] - br, yi = bIm[i] - bi;
    pa += xr * xr + xi * xi; pb += yr * yr + yi * yi;
    cr += xr * yr + xi * yi; ci += xi * yr - xr * yi;
  }
  const tiny = 1e-30;
  return {
    levelDb: db((pa + tiny) / (pb + tiny)),
    phase: Math.atan2(ci, cr),
    coherence: (cr * cr + ci * ci) / (pa * pb + tiny),
    carrierLevelDb: db(((ar * ar + ai * ai) + tiny) / ((br * br + bi * bi) + tiny)),
    carrierPhase: Math.atan2(ai * br - ar * bi, ar * br + ai * bi),
  };
}

// Algebraic (Kasa) circle fit, in coordinates centred on the mean.
function fitCircle(u, v) {
  let suu = 0, svv = 0, suv = 0, a = 0, b = 0;
  for (let i = 0; i < u.length; i++) {
    const uu = u[i] * u[i], vv = v[i] * v[i];
    suu += uu; svv += vv; suv += u[i] * v[i];
    a += u[i] * (uu + vv); b += v[i] * (uu + vv);
  }
  const det = suu * svv - suv * suv;
  if (det <= 1e-9 * suu * svv) return null;
  const cu = (a * svv - b * suv) / (2 * det), cv = (b * suu - a * suv) / (2 * det);
  const r = Math.sqrt(cu * cu + cv * cv + (suu + svv) / u.length);
  let sq = 0;
  for (let i = 0; i < u.length; i++) sq += (Math.hypot(u[i] - cu, v[i] - cv) - r) ** 2;
  return { cu, cv, r, ringy: Math.sqrt(sq / u.length) / r }; // ringy: 0 for points exactly on the circle
}

// Minus a running mean of 6 s, which takes the 0.05 to 0.12 Hz wander down by a third or more and leaves 0.2 Hz and up. A longer mean
// lets the wander's skirt (a lump near 0.15 Hz in the second trace) spill into 0.2 to 0.3 Hz and swamp a deep breath's peak.
function highpass(x, rate) {
  const h = Math.round(3 * rate), out = new Float64Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const k = Math.min(h, i, x.length - 1 - i);
    let s = 0;
    for (let j = i - k; j <= i + k; j++) s += x[j];
    out[i] = x[i] - s / (2 * k + 1);
  }
  return out;
}

export const BREATH = {
  minSeconds: 25,
  minHz: 0.2,       // 12 per minute; slower is indistinguishable from the wander that fills 0.03 to 0.15 Hz
  maxHz: 0.6,
  ringy: 0.25,          // an arc can stand alone only if its points lie this close to a circle
  minTurn: 3,           // under half a turn the axis reading is already proportional to phase
  maxTurn: 6 * Math.PI, // most the echo's phase can swing in one window and still be a breath, not noise going round
  searchHz: 3,      // a louder peak anywhere up to here that is not breathing vetoes the figure
  halfHz: 0.08,     // each half of the window must put its peak this close to the whole window's
  bandHz: 1,        // the peak must hold half the power below this
  sideHz: [0.005, 0.02, 0.05, 0.1], // a real line is a local maximum at these distances; the end of a slope is not
};

// re/im: slow baseband (about 20 Hz). bpm is null unless a clear periodic motion stands above the noise.
export function breathing(re, im, rate) {
  const no = (reason) => ({ bpm: null, wave: null, reason });
  const n = re.length, seconds = n / rate;
  if (seconds < BREATH.minSeconds) return no('collecting');

  let mx = 0, my = 0;
  for (let i = 0; i < n; i++) { mx += re[i] / n; my += im[i] / n; }
  const u = Float64Array.from(re, (x) => x - mx), v = Float64Array.from(im, (y) => y - my);
  let suu = 0, svv = 0, suv = 0;
  for (let i = 0; i < n; i++) { suu += u[i] * u[i]; svv += v[i] * v[i]; suv += u[i] * v[i]; }
  const rms = Math.sqrt((suu + svv) / n);

  // Second differences cancel slow motion, leaving the noise (|.|^2 of white noise is 6 sigma^2, median ln2 of mean).
  const d2 = [];
  for (let i = 1; i < n - 1; i++) {
    d2.push((u[i + 1] - 2 * u[i] + u[i - 1]) ** 2 + (v[i + 1] - 2 * v[i] + v[i - 1]) ** 2);
  }
  const sigma = Math.sqrt(median(d2) / (6 * Math.LN2));
  if (!(rms > 4 * sigma)) return no('no motion above the noise');
  if (rms > 0.5 * Math.hypot(mx, my)) return no('signal unstable or too much movement');

  // The axis comes from the movement without the slow wander, which is often larger and not the breathing.
  const uh = highpass(u, rate), vh = highpass(v, rate);
  let hh = 0, kk = 0, hk = 0;
  for (let i = 0; i < n; i++) { hh += uh[i] * uh[i]; kk += vh[i] * vh[i]; hk += uh[i] * vh[i]; }
  const axis = 0.5 * Math.atan2(2 * hk, hh - kk);
  let wave = Float64Array.from(uh, (x, i) => x * Math.cos(axis) + vh[i] * Math.sin(axis));
  const span = Math.max(...wave) - Math.min(...wave);
  const fit = fitCircle(u, v);
  // A curved arc locates the circle's centre, and the angle round it is proportional to phase even when a deep breath
  // makes the echo go round. A blob of noise also fits a circle, but it spins round it many times; a breath turns the
  // echo two or three times at most.
  let arc = null;
  if (fit && fit.r < span) {
    const turns = unwrap(Array.from(u, (x, i) => Math.atan2(v[i] - fit.cv, x - fit.cu)));
    const swing = Math.max(...turns) - Math.min(...turns);
    if (swing > BREATH.minTurn && swing < BREATH.maxTurn) arc = highpass(turns, rate);
  }
  // The echo can move along an axis so that only the second harmonic of the breathing shows, or so far that one axis is
  // useless. So the arc and the other axis are tried too, but wander curves into both, so neither is trusted alone unless
  // the points really lie on a circle. Where they disagree with the strongest axis there is no figure.
  const across = Float64Array.from(uh, (x, i) => -x * Math.sin(axis) + vh[i] * Math.cos(axis));
  const f0 = rhythm([wave], rate);
  const g = arc && rhythm([arc], rate);
  let f = f0, shown = wave;
  if (f0 === null) {
    if (g === null || g === undefined || fit.ringy > BREATH.ringy) return no('no steady breathing rhythm');
    f = g; shown = arc;
  } else {
    for (const [series, h] of [[arc, g], [across, rhythm([across], rate)]]) {
      if (h === null || h === undefined) continue;
      if (Math.abs(2 * h - f0) <= 4 / 60) { f = h; shown = series; } else if (series === arc && Math.abs(h - f0) > 2 / 60) return no('no steady breathing rhythm');
    }
  }
  const mean = shown.reduce((s, x) => s + x, 0) / n;
  return { bpm: 60 * f, wave: Float64Array.from(shown, (x) => x - mean), reason: '' };
}

// Frequency in Hz of the one steady rhythm in the series (all axes summed), or null.
function rhythm(series, rate) {
  const n = series[0].length, seconds = n / rate;
  // Slow wander (posture, carrier drift) fills 0.03 to 0.15 Hz and in the measured trace is as strong as the breathing,
  // so the search starts above it. The side checks below still see it, and refuse a peak that is only its slope.
  const power = (f, from = 0, len = n) => {
    let sum = 0;
    for (const w of series) {
      const m = w.slice(from, from + len).reduce((s, x) => s + x, 0) / len;
      let r = 0, q = 0;
      for (let i = 0; i < len; i++) {
        const x = (w[from + i] - m) * (0.5 - 0.5 * Math.cos(TAU * i / len));
        r += x * Math.cos(TAU * f * (from + i) / rate);
        q += x * Math.sin(TAU * f * (from + i) / rate);
      }
      sum += r * r + q * q;
    }
    return sum;
  };
  const df = 0.005, spec = [];
  for (let f = BREATH.minHz; f <= BREATH.searchHz + 1e-9; f += df) spec.push({ f, p: power(f) });
  const peak = spec.reduce((a, b) => (b.p > a.p ? b : a));
  if (peak.f > BREATH.maxHz) return null;
  let near = 0, total = 0;
  for (const s of spec) {
    if (s.f <= BREATH.bandHz) total += s.p;
    if (Math.abs(s.f - peak.f) <= 2 / seconds) near += s.p;
  }
  if (near < 0.5 * total) return null;
  if (BREATH.sideHz.some((d) => power(peak.f - d) > peak.p || power(peak.f + d) > peak.p)) return null;
  // A steady rhythm shows at the same rate in both halves; a random bump in the wander does not repeat.
  const half = n >> 1;
  for (const from of [0, n - half]) {
    let best = 0, at = 0;
    for (let f = BREATH.minHz; f <= BREATH.maxHz + 1e-9; f += 0.01) {
      const p = power(f, from, half);
      if (p > best) { best = p; at = f; }
    }
    if (Math.abs(at - peak.f) > BREATH.halfHz) return null;
  }
  return peak.f;
}

export function makeChirp(fs, { period = RANGE_PERIOD, duration = 0.01, f0 = 18000, f1 = 20500 } = {}) {
  const out = new Float32Array(period), n = Math.round(duration * fs), edge = n / 4; // shorter fades tick audibly
  for (let i = 0; i < n; i++) {
    const t = i / fs;
    const d = Math.min(i, n - 1 - i);
    const taper = d < edge ? 0.5 - 0.5 * Math.cos(Math.PI * d / edge) : 1;
    out[i] = taper * Math.sin(TAU * (f0 * t + (f1 - f0) * t * t / (2 * duration)));
  }
  return out;
}

export const DUAL = {
  guardHz: 500,   // nothing of the chirp closer than this to the tone
  f0: 17800,
  maxF1: 19400,
  minBandHz: 500, // under this the range resolution is not worth sending
  duration: 0.04, // nearly the whole 42.7 ms period: a slower sweep leaves less of the chirp's skirt near the tone
  dopplerMaxHz: 250, // flat part of the sharp low-pass: 2.1 m/s at 20 kHz
};

// The steady tone plus a chirp band below it, sent together. The tone is moved to the nearest whole number of cycles
// per chirp period, so that it leaks nothing into the matched filter (a tone that does not fit the period would
// rotate from period to period and look like a moving echo). Null if the tone is too low to leave a band.
export function dualSignal(fc, fs, period = RANGE_PERIOD) {
  const bin = fs / period, tone = Math.round(fc / bin) * bin;
  const f1 = Math.min(DUAL.maxF1, tone - DUAL.guardHz), bandwidth = f1 - DUAL.f0;
  if (bandwidth < DUAL.minBandHz) return null;
  return { tone, f0: DUAL.f0, f1, bandwidth, carrier: (DUAL.f0 + f1) / 2, tx: makeChirp(fs, { period, f0: DUAL.f0, f1, duration: DUAL.duration }) };
}

// Circular, complex (analytic) correlation of one period with the transmitted loop.
// `late` (samples, may be fractional) is taken back out of the result.
// `skip`: spectrum bins to blank in x first (the steady tone, when one is sent along; it fits the period, so it sits in one bin).
export function matchedFilter(x, tx, late = 0, skip = []) {
  const n = tx.length;
  const re = Float64Array.from(x), im = new Float64Array(n);
  const tr = Float64Array.from(tx), ti = new Float64Array(n);
  fft(re, im);
  fft(tr, ti);
  for (const k of skip) for (const j of [k - 1, k, k + 1, n - k - 1, n - k, n - k + 1]) re[j] = im[j] = 0;
  for (let k = 0; k < n; k++) {
    const gain = k === 0 || k === n / 2 ? 1 : k < n / 2 ? 2 : 0;
    const r = re[k] * tr[k] + im[k] * ti[k], i = im[k] * tr[k] - re[k] * ti[k];
    const c = Math.cos(TAU * k * late / n), sn = Math.sin(TAU * k * late / n);
    re[k] = gain * (r * c - i * sn);
    im[k] = gain * (r * sn + i * c);
  }
  fft(re, im, true);
  return { re, im };
}

export const RANGE = {
  min: 0.15, max: 3,    // metres; a lag of 3 m is 840 of the 2048 samples, well inside the period
  lockRatio: 10,        // direct peak over the median of the profile; noise alone reaches about 3
  calibFrames: 30,
  alpha: 0.02,          // background EMA; a held-still hand fades with a time constant of about 2 s
  carrier: 19250,       // middle of the chirp; its phase at the direct peak shows the clocks sliding apart
  marginTimes: 5,       // amplitude over the median residual
  calibTimes: 2,        // amplitude over the still-room maximum at the same lag
};

export const ROOM = {
  minDb: 6,           // steady echo amplitude over the noise of one period (median residual); tune live
  directDb: -90,      // and at least this far under the direct sound; -90 changes nothing. Raise it (say -45) if arcs sit just past the blind zone in open space
  max: 3,             // metres
  count: 8,           // tracks, candidates included
  agree: 0.35,        // the 2 s background may differ from the slow one by this share of it at a peak: the room that is there now is the room that was averaged
  slowAlpha: 0.004,   // the profile the peaks are picked from is averaged over about 10 s (the moving-echo background keeps its 2 s)
  cell: 3,            // range bins a peak may differ from its track and still support it
  mergeM: 0.25,       // a peak this near a stronger one is its replica or sidelobe, not another wall
  confirmSeconds: 4,  // a track is reported after it has held this long
  dropSeconds: 6,     // and dropped after this long without support
  gapSeconds: 1,      // a candidate that goes this long without support is forgotten
  holdRatio: 0.7,     // share of its life a candidate must have been supported to be confirmed
  smooth: 0.01,       // per period; the reported range moves slowly (time constant about 4 s)
  sidelobeDb: -30,    // closer than where the direct sound's own sidelobes fall below this, a steady echo cannot be told from them
};

// The chirp's own autocorrelation (magnitude, 1 at lag 0) and the lag after which it stays under ROOM.sidelobeDb.
// Depends only on the chirp.
const shapes = new WeakMap();
function shape(tx) {
  if (!shapes.has(tx)) {
    const m = matchedFilter(tx, tx), acf = Float64Array.from(m.re, (v, i) => Math.hypot(v, m.im[i]) / Math.hypot(m.re[0], m.im[0]));
    let last = 0;
    for (let i = 1; i < tx.length / 2; i++) if (acf[i] > 10 ** (ROOM.sidelobeDb / 20)) last = i;
    shapes.set(tx, { acf, guard: last });
  }
  return shapes.get(tx);
}

// The direct sound is hundreds of times stronger than any echo and its chirp sidelobes reach far beyond the guard,
// so the learned background has the direct sound's own pattern taken out first: the best complex gain of the chirp's
// autocorrelation, at the best sub-sample delay (5 trial delays, then a parabola through the residuals).
const trials = [-0.5, -0.25, 0, 0.25, 0.5], templates = new WeakMap();
function withoutDirect(re, im, tx) {
  const n = tx.length, W = 300;
  if (!templates.has(tx)) templates.set(tx, trials.map((d) => matchedFilter(tx, tx, -d)));
  const fit = (t) => {
    let a = 0, b = 0, tt = 0, xx = 0;
    for (let j = -W; j <= W; j++) {
      const i = (j + n) % n;
      a += re[i] * t.re[i] + im[i] * t.im[i];
      b += im[i] * t.re[i] - re[i] * t.im[i];
      tt += t.re[i] ** 2 + t.im[i] ** 2;
      xx += re[i] ** 2 + im[i] ** 2;
    }
    return { a: a / tt, b: b / tt, left: xx - (a * a + b * b) / tt };
  };
  const left = templates.get(tx).map((t) => fit(t).left);
  const m = left.indexOf(Math.min(...left));
  let d = trials[m];
  if (m > 0 && m < trials.length - 1) {
    const den = left[m - 1] - 2 * left[m] + left[m + 1];
    if (den > 0) d += 0.25 * (left[m - 1] - left[m + 1]) / (2 * den);
  }
  const t = matchedFilter(tx, tx, -d), { a, b } = fit(t);
  return {
    re: Float64Array.from(re, (v, i) => v - (a * t.re[i] - b * t.im[i])),
    im: Float64Array.from(im, (v, i) => v - (a * t.im[i] + b * t.re[i])),
  };
}

// Steady echoes as tracks, one period at a time. A peak within ROOM.cell bins of a track supports it; the track's range and
// strength then move slowly, so the reported value does not wander. A peak within ROOM.mergeM of a stronger one is that one's
// replica or sidelobe (a table, a second bounce) and is dropped. A new track is only a candidate: confirmed after
// ROOM.confirmSeconds of being supported, and then kept until it has gone ROOM.dropSeconds without support.
function trackStep(old, nextId, peaks, now, per, close, acf) {
  const weight = (x) => x.amp * (x.confirmed ? 1.5 : 1);
  const tracks = old.map((t) => ({ ...t, hit: false }));
  for (const p of peaks) {
    const t = tracks.filter((q) => Math.abs(q.lag - p.lag) <= ROOM.cell).sort((a, b) => Math.abs(a.lag - p.lag) - Math.abs(b.lag - p.lag))[0];
    p.track = t;
    p.w = t ? weight(t) : p.amp;
  }
  peaks.sort((a, b) => b.w - a.w);
  // a dropped peak's own sidelobes are replicas too, so every stronger peak is checked, kept or not
  const kept = [];
  peaks.forEach((p, i) => {
    if (peaks.slice(0, i).every((q) => Math.abs(q.lag - p.lag) > close && p.amp > 1.5 * q.amp * acf[Math.abs(q.lag - p.lag)])) kept.push(p);
  });
  for (const p of kept) {
    const t = p.track;
    if (t && !t.hit) {
      t.hit = true; t.miss = 0; t.seen++;
      t.lag += ROOM.smooth * (p.lag - t.lag);
      t.amp += 2 * ROOM.smooth * (p.amp - t.amp);
      t.exc += 2 * ROOM.smooth * (p.excessDb - t.exc);
    } else if (!t) {
      tracks.push({ id: nextId++, lag: p.lag, amp: p.amp, exc: p.excessDb, born: now, seen: 1, miss: 0, confirmed: false, hit: true });
    }
  }
  const live = [];
  for (const t of tracks) {
    if (!t.hit) t.miss++;
    const age = now - t.born + 1;
    if (!t.confirmed && age >= ROOM.confirmSeconds * per && t.seen >= ROOM.holdRatio * age) t.confirmed = true;
    if (t.miss <= (t.confirmed ? ROOM.dropSeconds : ROOM.gapSeconds) * per) live.push(t);
  }
  // two tracks within the merge distance are one: the stronger stays and takes the older life
  const out = [];
  for (const t of live.sort((a, b) => weight(b) - weight(a))) {
    const big = out.find((q) => Math.abs(q.lag - t.lag) <= close);
    if (!big) out.push(t);
    else { big.born = Math.min(big.born, t.born); big.confirmed ||= t.confirmed; }
  }
  // Limit: at most ROOM.count tracks; a full list keeps the strongest, confirmed first
  out.sort((a, b) => b.confirmed - a.confirmed || b.amp - a.amp);
  return { tracks: out.slice(0, ROOM.count), trackId: nextId };
}

const unlocked = () => ({ lag0: null, candidate: -9, stable: 0, off: 0, n: 0, late: 0, tracks: [], trackId: 0 });

// One chirp period of mic samples in, detections out. The direct speaker-to-mic peak is the time zero,
// so no output or input latency is ever assumed. `directPathM` is the speaker-to-mic distance.
// `dual` is what dualSignal returned when a tone is sent with the chirps (its `carrier` replaces the default one,
// and its `tone` is blanked out of the matched filter). Besides `hits` (moving echoes) it returns `room`, the steady echoes
// `{ range, excessDb }` (strongest first, excessDb over the noise of one period), `blindM` (when live) and `profile`, this period's
// matched-filter output with the direct sound at index 0 (null until locked).
export function rangeStep(state, segment, tx, fs, directPathM = 0, { carrier = RANGE.carrier, tone = null } = {}) {
  state = state ?? unlocked();
  const n = tx.length;
  const mf = matchedFilter(segment, tx, state.late, tone ? [Math.round(tone * n / fs)] : []);
  const mag = Float64Array.from(mf.re, (v, i) => Math.hypot(v, mf.im[i]));
  let peak = 0;
  for (let i = 1; i < n; i++) if (mag[i] > mag[peak]) peak = i;
  const apart = (a, b) => Math.min(Math.abs(a - b), n - Math.abs(a - b));
  const none = (next, status) => ({ state: next, hits: [], room: [], profile: null, status });

  const heard = mag[peak] > RANGE.lockRatio * median(mag);
  if (state.lag0 !== null && (!heard || apart(peak, state.lag0) > 2)) {
    const off = state.off + 1;
    return none(off >= 3 ? unlocked() : { ...state, off }, heard ? 'locking' : 'no-signal');
  }
  if (!heard) return none(unlocked(), 'no-signal');

  const rotate = (a, by) => Float64Array.from(a, (_, i) => a[(i + by) % n]);
  if (state.lag0 === null) {
    const stable = apart(peak, state.candidate) <= 1 ? state.stable + 1 : 1;
    if (stable < 5) return none({ ...state, candidate: peak, stable }, 'locking');
    return none({
      lag0: peak, off: 0, n: 0, late: 0, tracks: [], trackId: 0,
      bgRe: rotate(mf.re, peak), bgIm: rotate(mf.im, peak), calib: new Float64Array(n),
      slowRe: rotate(mf.re, peak), slowIm: rotate(mf.im, peak),
    }, 'calibrating');
  }

  // lag0 stays fixed while locked: moving it by one sample would turn the carrier phase and fake an echo.
  const cr = rotate(mf.re, state.lag0), ci = rotate(mf.im, state.lag0);
  // Speaker and mic run on clocks a few ppm apart, so the whole period creeps. The direct sound's phase
  // gives the creep far below one sample; take it out of this period and remember it for the next.
  const dphi = Math.atan2(ci[0] * state.bgRe[0] - cr[0] * state.bgIm[0], cr[0] * state.bgRe[0] + ci[0] * state.bgIm[0]);
  const step = -dphi * fs / (TAU * carrier);
  for (let i = 0; i < n; i++) {
    const a = TAU * carrier * step / fs, c = Math.cos(a), sn = Math.sin(a), r = cr[i];
    cr[i] = r * c - ci[i] * sn;
    ci[i] = r * sn + ci[i] * c;
  }
  const res = Float64Array.from(cr, (v, i) => Math.hypot(v - state.bgRe[i], ci[i] - state.bgIm[i]));
  const calibrating = state.n < RANGE.calibFrames;
  const alpha = calibrating ? 0.2 : RANGE.alpha;
  // the slow profile is a plain mean until it has seen about 10 s, then a running one: a lump left by something that moved
  // while the room was being learned is diluted instead of standing as a steady echo
  const slowAlpha = Math.max(ROOM.slowAlpha, 1 / (state.n + 2));
  const next = {
    ...state, off: 0, n: state.n + 1, late: state.late + step,
    bgRe: state.bgRe.map((v, i) => v + alpha * (cr[i] - v)),
    bgIm: state.bgIm.map((v, i) => v + alpha * (ci[i] - v)),
    slowRe: state.slowRe.map((v, i) => v + slowAlpha * (cr[i] - v)),
    slowIm: state.slowIm.map((v, i) => v + slowAlpha * (ci[i] - v)),
    calib: calibrating && state.n >= 10 ? state.calib.map((v, i) => Math.max(v, res[i])) : state.calib,
  };
  const profile = { re: cr, im: ci };
  if (calibrating) return { ...none(next, 'calibrating'), profile };

  const metres = (lag) => (lag * C / fs + directPathM) / 2;
  const noise = median(res) + 1e-30, floor = RANGE.marginTimes * noise;
  const limit = (i) => Math.max(floor, RANGE.calibTimes * state.calib[i]);
  const found = [];
  for (let i = 1; i < n / 2; i++) {
    const m = metres(i);
    if (m < RANGE.min || m > RANGE.max) continue;
    const threshold = limit(i);
    if (res[i] > threshold && res[i] >= res[i - 1] && res[i] >= res[i + 1]) {
      found.push({ lag: i, range: m, amp: res[i], excessDb: 2 * db(res[i] / threshold) });
    }
  }
  found.sort((a, b) => b.amp - a.amp);
  const hits = [], { acf: sidelobe } = shape(tx);
  for (const f of found) {
    // within 24 samples is one echo; 15 dB under the strongest is as likely the hand's own fading trail in the background as an object;
    // and one a stronger hit's own chirp sidelobe (3.5 dB to spare) could make is not another
    if (f.amp > found[0].amp * 0.18 && hits.every((h) => Math.abs(h.lag - f.lag) >= 24 && f.amp > 2 * h.amp * sidelobe[Math.abs(h.lag - f.lag)])) hits.push(f);
  }

  // Steady echoes are the peaks of the slow background (about 10 s), followed as tracks. A peak counts only while the 2 s
  // background still agrees with the slow one at that lag (a wall that has gone, or a hand being absorbed, shows as a difference),
  // and never while something is moving there.
  const clean = withoutDirect(next.slowRe, next.slowIm, tx);
  const bg = Float64Array.from(clean.re, (v, i) => Math.hypot(v, clean.im[i]));
  const { acf, guard: g } = shape(tx), need = Math.max(noise * 10 ** (ROOM.minDb / 20), Math.hypot(next.bgRe[0], next.bgIm[0]) * 10 ** (ROOM.directDb / 20)), peaks = [];
  for (let i = Math.max(2, g + 1); i < n / 2 - 1; i++) {
    const m = metres(i);
    if (m < RANGE.min) continue;
    if (m > ROOM.max) break;
    if (bg[i] < need || bg[i] < bg[i - 1] || bg[i] < bg[i + 1]) continue;
    if ([-3, -2, -1, 0, 1, 2, 3].some((d) => res[i + d] > limit(i + d))) continue;
    if (Math.hypot(next.bgRe[i] - next.slowRe[i], next.bgIm[i] - next.slowIm[i]) > ROOM.agree * bg[i]) continue;
    peaks.push({ lag: i, amp: bg[i], excessDb: 2 * db(bg[i] / noise) });
  }
  const per = fs / n, close = Math.ceil(ROOM.mergeM * 2 / C * fs);
  Object.assign(next, trackStep(state.tracks, state.trackId, peaks, state.n, per, close, acf));
  const room = next.tracks.filter((t) => t.confirmed).sort((a, b) => b.amp - a.amp).slice(0, ROOM.count)
    .map((t) => ({ id: t.id, range: metres(t.lag), excessDb: t.exc, heldS: (state.n - t.born) / per }));
  // blindM: nearer than this the direct sound's own sidelobes hide a steady echo, so none is looked for
  return { state: next, hits, room, profile, status: 'live', blindM: metres(g) };
}

// Power of one frequency, Hann windowed so that speech and hum do not leak in.
export function tonePower(x, fs, f, start = 0, length = x.length) {
  const k = 2 * Math.cos(TAU * f / fs);
  let s1 = 0, s2 = 0;
  for (let i = 0; i < length; i++) {
    const s = x[start + i] * (0.5 - 0.5 * Math.cos(TAU * i / length)) + k * s1 - s2;
    s2 = s1;
    s1 = s;
  }
  return (s1 * s1 + s2 * s2 - k * s1 * s2) / (length * length);
}

export const MIN_SNR_DB = 40; // measured about 80 dB on the dev laptop; echoes sit far below the direct tone

export const MAX_CARRIER_HZ = 20000; // above this, speakers and mics are too uneven to trust an automatic pick

// rec starts with `quiet` samples of silence, followed by each tone in turn at an unknown latency.
export function pickCarrier(rec, fs, freqs, quiet, maxHz = MAX_CARRIER_HZ) {
  const win = Math.round(fs / 10);
  const starts = [];
  for (let s = 0; s + win <= rec.length; s += win) {
    // all-zero blocks mean the mic was not delivering yet, not that the room was silent
    if (rec.subarray(s, s + win).some((v) => v !== 0)) starts.push(s);
  }
  const before = starts.filter((s) => s + win <= quiet);
  const all = freqs.map((freq) => {
    if (before.length < 3) return { freq, snrDb: 0 };
    const noise = median(before.map((s) => tonePower(rec, fs, freq, s, win)));
    // third largest window: the tone must last 0.3 s, a click must not count
    const top = starts.map((s) => tonePower(rec, fs, freq, s, win)).sort((a, b) => b - a)[2];
    return { freq, snrDb: db((top + 1e-30) / (noise + 1e-30)) };
  });
  const usable = all.filter((a) => a.freq <= maxHz);
  const best = usable.reduce((a, b) => (b.snrDb > a.snrDb ? b : a));
  // higher is harder to hear: take the highest tone that is nearly as strong as the best and still passes
  const pick = usable.filter((a) => a.snrDb >= Math.max(MIN_SNR_DB, best.snrDb - 10))
    .reduce((a, b) => (b.freq > a.freq ? b : a), best);
  return { freq: pick.freq, snrDb: pick.snrDb, ok: pick.snrDb >= MIN_SNR_DB, all };
}

import {
  C, RANGE, ROOM, RANGE_PERIOD, DOPPLER, DUAL, BREATH, MIN_SNR_DB, demodulate, dopplerFrame, breathing,
  makeChirp, dualSignal, rangeStep, tonePower, pickCarrier, interChannel,
} from './dsp.js';
import { simulate } from './demo.js';

const LEVEL = 0.2;
const SWEEP = [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000, 21500];
// Limit: speaker-to-mic distance not measured, so ranges read short by up to half of it; set after the tape check.
const DIRECT_PATH_M = 0;
const STAGE_M = 1.5; // what the screen draws until the redesign

// The simulated signal runs only when the address asks for it, never as a stand-in for a mic that failed.
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has('demo');
// ?f=19000 forces the tone on hardware where the sweep picks badly. It still has to pass the self-test.
const asked = Number(PARAMS.get('f'));
const FORCED = asked >= 18000 && asked <= 20500 ? asked : null;
const TONES = FORCED ? [FORCED] : SWEEP;
const IDLE_TEXT = DEMO
  ? 'This page shows a simulated signal. Press Start: the mic is not used and nothing is played.'
  : 'Press Start. The laptop plays a high tone through its speakers and listens with its mic. Audio stays on this computer.';

const $ = (id) => document.getElementById(id);
const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const say = (text) => setText('status', text);
// ?mode=doppler+room or ?mode=all starts in a mode that has no button yet; touching the buttons ends that.
const askedMode = (PARAMS.get('mode') ?? '').replace(' ', '+'); // a + in an address reads as a space
let urlMode = ['doppler+room', 'all'].includes(askedMode) ? askedMode : null;
const mode = () => urlMode ?? document.querySelector('input[name=mode]:checked').value;
// until the screen has a face for the two-signal modes they are drawn as Doppler
const looks = (name) => (name === 'doppler+room' || name === 'all' ? 'doppler' : name);
// Seconds of silence, shown as a big number, between pressing Record and the recording. ?delay=0 to 60 changes it.
const delayParam = PARAMS.get('delay');
const DELAY = delayParam === null || delayParam === '' || !Number.isFinite(Number(delayParam)) ? 5 : Math.min(60, Math.max(0, Math.round(Number(delayParam))));

let session = null;
let view = 'idle'; // idle, testing, running, failed

function show(next, text = IDLE_TEXT) {
  view = next;
  document.body.dataset.view = next;
  const busy = next === 'testing' || next === 'running';
  const hadFocus = [$('start'), $('stop')].includes(document.activeElement);
  $('start').hidden = busy;
  $('stop').hidden = !busy;
  if (hadFocus) $(busy ? 'stop' : 'start').focus();
  setText('panel-text', text);
  $('panel-warn').hidden = next !== 'idle' || DEMO;
  $('panel').querySelector('h1').classList.toggle('quiet', next === 'testing' || next === 'failed');
  $('progress').hidden = true;
  $('readout').hidden = next !== 'running';
  $('note').hidden = next !== 'running';
  if (!busy) $('diag').textContent = '';
}

function stop(message = '') {
  const s = session;
  session = null;
  clearScene();
  say(message);
  show('idle');
  if (!s) return;
  clearInterval(s.timer);
  if (!s.ctx) return;
  const now = s.ctx.currentTime;
  s.out.gain.setValueAtTime(1, now);
  s.out.gain.linearRampToValueAtTime(0, now + 0.05);
  s.stream?.getTracks().forEach((t) => t.stop());
  setTimeout(() => s.ctx.close(), 100);
}

// Nothing that looks like a detection may stay next to a "cannot hear" message.
function fail(message) {
  stop(message);
  show('failed', message);
}

function play(s, node, at, seconds) {
  const gain = s.ctx.createGain();
  node.connect(gain).connect(s.out);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(LEVEL, at + 0.02);
  if (seconds) {
    gain.gain.setValueAtTime(LEVEL, at + seconds - 0.02);
    gain.gain.linearRampToValueAtTime(0, at + seconds);
  }
  node.start(at);
  if (seconds) node.stop(at + seconds);
  return gain;
}

function silence(s) {
  const now = s.ctx?.currentTime;
  for (const { node, gain } of s.sounds ?? []) {
    gain.gain.cancelScheduledValues(now);
    gain.gain.setValueAtTime(gain.gain.value, now);
    gain.gain.linearRampToValueAtTime(0, now + 0.05);
    node.stop(now + 0.06);
  }
  s.sounds = null;
}

function record(s, length) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The mic is not delivering audio.')), length / s.ctx.sampleRate * 1000 + 5000);
    s.rec = { data: new Float32Array(length), at: 0, done: (data) => { clearTimeout(timer); resolve(data); } };
  });
}

async function start() {
  stop();
  if (DEMO) {
    session = { demo: true, fs: 48000, fc: 19000, passed: 'Simulated signal: no mic and no sound.' };
    show('running');
    startMode(session);
    return;
  }
  show('testing', 'Waiting for the mic.');
  const s = session = { ctx: new AudioContext({ sampleRate: 48000 }) };
  s.out = s.ctx.createGain();
  s.out.connect(s.ctx.destination);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
    });
    if (session !== s) return stream.getTracks().forEach((t) => t.stop());
    s.stream = stream;
    const fs = s.fs = s.ctx.sampleRate;
    // the context is always 48000; a slow mic (a Bluetooth headset, say) is only visible on its track
    const micRate = stream.getAudioTracks()[0].getSettings().sampleRate;
    if (micRate < 44100) {
      return fail(`The mic records at ${micRate} Hz, so it cannot hear tones above ${micRate / 2} Hz. `
        + 'Pick another mic or set this one to 48000 Hz, then press Start again.');
    }
    await s.ctx.audioWorklet.addModule('worklet.js');
    await s.ctx.resume();
    if (session !== s) return;
    const mic = new AudioWorkletNode(s.ctx, 'mic', { numberOfOutputs: 0 });
    mic.port.onmessage = (e) => { if (session === s) onChunk(s, e.data); };
    s.ctx.createMediaStreamSource(stream).connect(mic);
    s.mic = mic;

    const settings = stream.getAudioTracks()[0].getSettings();
    s.track = { ...settings };
    const forced = ['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter((k) => settings[k]);
    s.warning = forced.length ? ` The browser kept ${forced.join(', ')} on, which can remove the tone.` : '';

    show('testing', 'Self-test: stay quiet for a few seconds.');
    $('progress').hidden = false;
    say(`Self-test: stay quiet for a few seconds.${s.warning}`);
    await record(s, Math.round(0.3 * fs));
    if (session !== s) return;
    const recording = record(s, Math.round((1 + TONES.length * 0.5 + 0.8) * fs));
    $('progress').style.animationDuration = `${0.3 + 1 + TONES.length * 0.5 + 0.8}s`;
    TONES.forEach((f, i) => {
      const osc = new OscillatorNode(s.ctx, { frequency: f });
      play(s, osc, s.ctx.currentTime + 1.2 + i * 0.5, 0.4);
    });
    const data = await recording;
    if (session !== s) return;
    const result = pickCarrier(data, fs, TONES, fs, FORCED ?? undefined);
    const snr = Math.round(result.snrDb);
    if (!result.ok) {
      return fail(`The mic can't hear the tone (${snr} dB over the noise, ${MIN_SNR_DB} needed). `
        + `Turn off audio enhancements and raise the volume, then press Start again.${s.warning}`);
    }
    s.fc = s.pick = result.freq;
    s.passed = `Self-test passed: ${(s.fc / 1000).toFixed(1)} kHz, ${snr} dB over the noise, ${fs} Hz audio.${s.warning}`;
    show('running');
    startMode(s);
  } catch (err) {
    if (session === s) fail(`Could not start: ${err.message}`);
  }
}

function startMode(s) {
  silence(s);
  clearScene();
  clearInterval(s.timer);
  const fs = s.fs;
  s.pick ??= s.fc;
  let name = mode();
  // the simulated signal has no two-signal version
  if (s.demo && (name === 'doppler+room' || name === 'all')) name = 'doppler';
  s.mode = name;
  s.trace = null; // a trace belongs to one mode and one carrier
  // the tone and the chirps together: the tone moves to a whole number of cycles per chirp period, the chirps sit below it
  s.dual = name === 'doppler+room' || name === 'all' ? dualSignal(s.pick, fs) : null;
  s.fc = s.dual?.tone ?? s.pick;
  s.tone = name !== 'range';
  s.breath = name === 'breathing' || name === 'all';
  s.doppler = s.tone && name !== 'breathing';
  s.room = []; s.rdeaf = 0;
  s.rangeStatus = null;
  s.deaf = 0;
  // ignore the first second: the new sound has not reached the mic yet
  s.skip = fs;
  s.raw = new Float32Array(0);
  s.n0 = 0;
  s.re = []; s.im = [];
  s.calib = null; s.frames = 0;
  s.slow = { re: [], im: [], r: 0, i: 0, n: 0, fresh: 0 };
  s.segment = new Float32Array(RANGE_PERIOD);
  s.fill = 0;
  s.range = null;
  s.tx = name === 'range' ? makeChirp(fs) : s.dual?.tx ?? null;
  const noRoom = (name === 'all' || name === 'doppler+room') && !s.dual;
  say(`${s.passed} Keep still for a moment.${noRoom ? ' The tone is too low to leave room for chirps, so there is no room profile.' : ''}`);

  if (s.demo) {
    const next = simulate(name, fs, s.fc), t0 = performance.now();
    let sent = 0;
    s.timer = setInterval(() => {
      const want = (performance.now() - t0) / 1000 * fs;
      sent = Math.max(sent, want - fs); // after a stall, skip rather than replay
      while (session === s && sent < want) {
        const chunk = next();
        sent += chunk.length;
        onChunk(s, [chunk]);
      }
    }, 20);
    return;
  }

  const nodes = [];
  if (s.tx) {
    const buffer = s.ctx.createBuffer(1, s.tx.length, fs);
    buffer.copyToChannel(s.tx, 0);
    nodes.push(new AudioBufferSourceNode(s.ctx, { buffer, loop: true }));
  }
  if (s.tone) nodes.push(new OscillatorNode(s.ctx, { frequency: s.fc }));
  s.sounds = nodes.map((node) => ({ node, gain: play(s, node, s.ctx.currentTime) }));
}

function diagnose(s, channels) {
  const fs = s.fs;
  s.stereo ??= channels.map(() => []);
  if (s.stereo.length !== channels.length) s.stereo = channels.map(() => []);
  channels.forEach((c, i) => s.stereo[i].push(...c));
  if (s.stereo[0].length < fs / 2) return;
  const [a, b] = s.stereo;
  let text = `Mic channels: ${channels.length}.`;
  if (b) {
    if (a.every((v, i) => v === b[i])) text += ' Both are identical, so there is no left and right.';
    else if (s.mode !== 'range') {
      const diff = 10 * Math.log10((tonePower(a, fs, s.fc) + 1e-30) / (tonePower(b, fs, s.fc) + 1e-30));
      text += ` First minus second at the tone: ${diff.toFixed(1)} dB.`;
    }
  }
  $('diag').textContent = text;
  s.stereo = channels.map(() => []);
}

function onChunk(s, channels) {
  const x = channels[0];
  if (s.rec) {
    const { data, at, done } = s.rec;
    data.set(x.subarray(0, data.length - at), at);
    s.rec.at += x.length;
    if (s.rec.at >= data.length) { s.rec = null; done(data); }
    return;
  }
  if (!s.mode) return;
  if (!s.demo) diagnose(s, channels);
  if (s.skip > 0) { s.skip -= x.length; return; }
  if (s.tone) onTone(s, x, channels[1]);
  if (s.tx) onRange(s, x);
}

function onTone(s, x, y) {
  const pos = s.n0 + s.raw.length, n0 = s.n0;
  const raw = new Float32Array(s.raw.length + x.length);
  raw.set(s.raw);
  raw.set(x, s.raw.length);
  const bb = demodulate(raw, s.fs, s.fc, s.n0, !!s.dual);
  s.raw = raw.slice(bb.consumed);
  s.n0 += bb.consumed;
  s.re.push(...bb.re);
  s.im.push(...bb.im);
  if (s.trace?.state === 'recording') traceChunk(s, bb, n0, pos, y);
  if (s.breath) {
    const slow = s.slow;
    for (let i = 0; i < bb.re.length; i++) {
      slow.r += bb.re[i] / 50;
      slow.i += bb.im[i] / 50;
      if (++slow.n === 50) {
        slow.re.push(slow.r);
        slow.im.push(slow.i);
        slow.r = slow.i = slow.n = 0;
        slow.fresh++;
      }
    }
  }
  while (session === s && s.re.length >= 256) {
    onFrame(s, dopplerFrame(s.re.slice(0, 256), s.im.slice(0, 256), bb.rate, s.fc, s.calib && s.frames >= 64 ? s.calib : null, s.dual ? DUAL.dopplerMaxHz : DOPPLER.maxHz), bb.rate);
    s.re.splice(0, 32);
    s.im.splice(0, 32);
  }
}

function onFrame(s, frame, rate) {
  traceFrame(s, frame);
  s.deaf = frame.carrierDb < DOPPLER.minCarrierDb ? s.deaf + 1 : 0;
  if (s.deaf) {
    // a frame is 32 ms, so 60 frames is about 2 s of silence on the tone
    if (s.deaf > 60) fail("The mic can't hear the tone any more. Raise the volume, then press Start again.");
    return;
  }
  if (s.doppler) {
    // the first frames after the settle time measure the still room, bin by bin
    if (s.frames++ < 64) {
      s.calib = s.calib ? s.calib.map((v, i) => Math.max(v, frame.power[i])) : frame.power;
      if (s.frames === 64) say(`${s.passed} Ready: wave or push your hand.`);
      return;
    }
    if (frame.hits.length) spawnDoppler(frame.hits);
    if (!s.breath) return;
  }
  const slow = s.slow;
  if (slow.fresh < 20) return;
  slow.fresh = 0;
  const extra = slow.re.length - 600;
  if (extra > 0) { slow.re.splice(0, extra); slow.im.splice(0, extra); }
  const result = breathing(slow.re, slow.im, rate / 50);
  if (s.trace?.state === 'recording') {
    s.trace.breaths.push({ t: traceTime(s.trace), bpm: result.bpm, reason: result.reason, seconds: slow.re.length / (rate / 50) });
  }
  if (result.bpm === null) {
    strand = null;
    say(result.reason === 'collecting'
      ? `${s.passed} Collecting: ${Math.floor(slow.re.length / (rate / 50))} of ${BREATH.minSeconds} seconds. Sit still.`
      : `${s.passed} No breathing figure: ${result.reason}.`);
    return;
  }
  strand = { wave: result.wave, top: Math.max(...result.wave.map(Math.abs)), bpm: result.bpm };
  say(`${s.passed} Breathing figure ready.`);
}

function onRange(s, x) {
  for (let i = 0; i < x.length;) {
    const take = Math.min(x.length - i, RANGE_PERIOD - s.fill);
    s.segment.set(x.subarray(i, i + take), s.fill);
    s.fill += take;
    i += take;
    if (s.fill < RANGE_PERIOD) return;
    s.fill = 0;
    const r = rangeStep(s.range, s.segment, s.tx, s.fs, DIRECT_PATH_M, s.dual ?? undefined);
    s.range = r.state;
    if (s.trace?.state === 'recording' && s.trace.kind === 'range') traceRange(s, r);
    if (s.dual) {
      // the tone carries on whatever the chirps do: no failure, no say(), no clearing of the Doppler dots
      s.rangeStatus = r.status;
      s.rdeaf = r.status === 'no-signal' ? s.rdeaf + 1 : 0;
      s.room = r.status === 'live' ? r.room : [];
      document.body.dataset.room = JSON.stringify(s.room.map((e) => [Math.round(e.range * 100) / 100, Math.round(e.excessDb)]));
      if (s.rdeaf > 47) s.room = null; // null: the chirp is not heard, as against [] for a room with no steady echo
      continue;
    }
    if (r.status !== s.rangeStatus) {
      s.rangeStatus = r.status;
      if (r.status !== 'live') clearScene();
      say(`${s.passed} ${{
        'no-signal': "Range: the mic can't pick out the chirp. Raise the volume.",
        locking: 'Range: finding the direct sound from the speakers.',
        calibrating: 'Range: keep still, learning the room.',
        live: 'Range: ready. Move your hand.',
      }[r.status]}`);
    }
    // one bad period is a clap; two seconds of them is a chirp nobody can hear
    s.deaf = r.status === 'no-signal' ? s.deaf + 1 : 0;
    if (s.deaf > 47) {
      fail("The mic can't pick out the chirp. Raise the volume, then press Start again.");
      return;
    }
    // the stage still ends at 1.5 m; the gate reaches further, so what lies beyond is not drawn
    const near = r.hits.filter((h) => h.range <= STAGE_M);
    if (near.length) spawnRange(near);
  }
}

// ---- Diagnostic trace: both mic channels as complex baseband, recorded on request, saved only on a click. ----

const TRACE_SECONDS = 30;
const traceTime = (t) => t.ch[0].re.length / t.rate;

// Pressing Record starts a silent count (DELAY seconds, big on screen) so I can step away, then the recording.
function startTrace(s) {
  const t = s.trace = { state: 'countdown', endsAt: performance.now() + DELAY * 1000 };
  const go = () => { if (s.trace === t && session === s) beginTrace(s); };
  if (DELAY) setTimeout(go, DELAY * 1000); else go();
}

function beginTrace(s) {
  if (s.mode === 'range') {
    s.trace = {
      state: 'recording', kind: 'range', began: new Date().toISOString(), live: 'Recording.',
      t: [], status: [], mag: [], phase: [], background: [], room: [],
    };
    return;
  }
  const decim = Math.round(s.fs / 1000);
  // first baseband sample that exists for both channels; channel 1 starts on a multiple of decim like channel 0
  const start = Math.ceil((s.n0 + s.raw.length) / decim) * decim;
  s.trace = {
    state: 'recording', began: new Date().toISOString(), decim, start, n1: start, raw1: new Float32Array(0), rate: s.fs / decim,
    ch: [{ re: [], im: [] }, { re: [], im: [] }], frames: [], breaths: [], levels: [], live: 'Recording.', liveAt: 0, mono: false,
  };
}

// bb: this chunk's channel 0 baseband, whose first sample sits at absolute sample n0 (chunk starts at pos); y: channel 1 samples.
function traceChunk(s, bb, n0, pos, y) {
  const t = s.trace;
  for (let k = 0; k < bb.re.length; k++) {
    if (n0 + k * t.decim >= t.start) { t.ch[0].re.push(bb.re[k]); t.ch[0].im.push(bb.im[k]); }
  }
  if (y) {
    const from = Math.min(y.length, Math.max(0, t.start - pos));
    const raw = new Float32Array(t.raw1.length + y.length - from);
    raw.set(t.raw1);
    raw.set(y.subarray(from), t.raw1.length);
    const b = demodulate(raw, s.fs, s.fc, t.n1);
    t.raw1 = raw.slice(b.consumed);
    t.n1 += b.consumed;
    for (let k = 0; k < b.re.length; k++) { t.ch[1].re.push(b.re[k]); t.ch[1].im.push(b.im[k]); }
  } else t.mono = true;

  const n = Math.min(t.ch[0].re.length, t.mono ? Infinity : t.ch[1].re.length);
  const now = performance.now();
  if (t.mono) t.live = 'Recording: the mic gives one channel only, so there is no left and right.';
  else if (n >= 64 && now - t.liveAt > 250) {
    t.liveAt = now;
    const w = Math.min(n, 256), tail = (c, k) => t.ch[c][k].slice(n - w, n);
    const r = interChannel(tail(0, 're'), tail(0, 'im'), tail(1, 're'), tail(1, 'im'));
    t.levels.push({ t: n / t.rate, ...r });
    t.live = `Recording ${Math.floor(n / t.rate)} of ${TRACE_SECONDS} s. ch0 vs ch1, echo: ${r.levelDb.toFixed(1)} dB, `
      + `${Math.round(r.phase * 180 / Math.PI)} deg (coherence ${r.coherence.toFixed(2)}). Carrier: `
      + `${r.carrierLevelDb.toFixed(1)} dB, ${Math.round(r.carrierPhase * 180 / Math.PI)} deg.`;
  }
  if (n >= TRACE_SECONDS * t.rate) {
    t.state = 'done';
    t.ch.forEach((c) => { if (c.re.length > n) c.re.length = c.im.length = n; });
  }
}

// Range recording: each chirp period's matched-filter output over the range bins, direct sound at bin 0, the clock-creep
// correction already applied (so a still reflector keeps its phase); the learned background once a second; the room list every period.
const rangeBins = (s) => Math.ceil(2 * (ROOM.max + 0.3) / C * s.fs);

function traceRange(s, r) {
  const t = s.trace, bins = rangeBins(s), time = t.t.length * RANGE_PERIOD / s.fs;
  const polar = (re, im) => [Array.from(re.subarray(0, bins), (v, i) => Math.hypot(v, im[i])), Array.from(re.subarray(0, bins), (v, i) => Math.atan2(im[i], v))];
  t.t.push(time);
  t.status.push(r.status);
  const [mag, phase] = r.profile ? polar(r.profile.re, r.profile.im) : [null, null];
  t.mag.push(mag);
  t.phase.push(phase);
  t.room.push(r.status === 'live' ? r.room : null);
  if (r.state.bgRe && t.t.length % Math.round(s.fs / RANGE_PERIOD) === 1) {
    const [m, p] = polar(r.state.bgRe, r.state.bgIm);
    t.background.push({ t: time, mag: m, phase: p });
  }
  t.live = `Recording ${Math.floor(time)} of ${TRACE_SECONDS} s. Chirp ${r.status}.`;
  if (time >= TRACE_SECONDS) t.state = 'done';
}

function traceFrame(s, frame) {
  const t = s.trace;
  if (t?.state !== 'recording') return;
  const top = frame.hits.reduce((a, b) => (!a || b.excessDb > a.excessDb ? b : a), null);
  t.frames.push({
    t: traceTime(t), carrierDb: frame.carrierDb, hits: frame.hits.length,
    velocity: top?.velocity ?? null, dopplerHz: top ? top.velocity * 2 * s.fc / C : null, excessDb: top?.excessDb ?? null,
    calibrated: s.mode === 'doppler' ? s.frames >= 64 : null,
  });
}

function download(s, body, digits) {
  const text = JSON.stringify(body, (k, v) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toPrecision(digits)) : v));
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
  a.download = `sonar-trace-${s.mode}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function saveTrace(s) {
  const t = s.trace;
  if (t?.state !== 'done') return;
  if (t.kind === 'range') {
    return download(s, {
      format: 'sonar-trace-range-1', mode: 'range', startedAt: t.began, sampleRate: s.fs,
      chirp: { f0: 18000, f1: 20500, period: RANGE_PERIOD }, periodSeconds: RANGE_PERIOD / s.fs,
      bins: t.mag.find((m) => m)?.length ?? 0, binMetres: C / s.fs / 2, directPathM: DIRECT_PATH_M,
      selfTest: s.passed, track: s.track, userAgent: navigator.userAgent,
      note: 'Bin i is i samples after the direct speaker-to-mic sound, so range = i * binMetres + directPathM / 2. mag and phase (radians) '
        + 'hold one chirp period each, null while the page is still finding the direct sound. status is the page\'s own state for that period. '
        + 'background is the learned still room once a second; room is the steady echoes {range, excessDb} the page reported, null before it is live.',
      t: t.t, status: t.status, mag: t.mag, phase: t.phase, background: t.background, room: t.room,
    }, 4);
  }
  const channels = t.mono ? [t.ch[0]] : t.ch;
  const body = {
    format: 'sonar-trace-1', mode: s.mode, startedAt: t.began, carrierHz: s.fc, sampleRate: s.fs, basebandRate: t.rate,
    selfTest: s.passed, track: s.track, userAgent: navigator.userAgent,
    note: 'channels[i] is mic channel i, complex baseband (re, im) at carrierHz. levels[].phase = arg(ch0 . conj(ch1)) of the moving echo.',
    channels, frames: t.frames, breathing: t.breaths, levels: t.levels,
  };
  download(s, body, 5);
}

function syncTrace(s) {
  const t = s?.trace;
  const on = view === 'running' && !DEMO && !!s && ['doppler', 'breathing', 'range'].includes(s.mode);
  $('trace').hidden = !on;
  const counting = on && t?.state === 'countdown';
  $('count').hidden = !counting;
  if (counting) setText('count', String(Math.max(1, Math.ceil((t.endsAt - performance.now()) / 1000))));
  if (!on) return;
  $('rec').hidden = t?.state === 'recording' || counting;
  $('rec').textContent = t ? 'Record again' : `Record ${TRACE_SECONDS} s`;
  $('save').hidden = t?.state !== 'done';
  setText('rec-line', !t ? '' : counting ? 'Recording starts when the count ends.' : t.state === 'done' ? 'Recorded. Save the trace to a file.' : t.live);
}

// ---- The screen. A dot exists only because dsp.js returned a hit; the breathing strand only because it returned a wave. ----

const POOL = 1200;
const TAU = 2 * Math.PI;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let dots = [];
let last = null; // newest strongest hit, for the readout
let strand = null;

function clearScene() {
  dots = [];
  last = strand = null;
}

const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(TAU * Math.random());
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const degrees = (d) => d * Math.PI / 180;
const twinkle = () => ({ period: 1.3 + 1.8 * Math.random(), phase: TAU * Math.random() });

function spawn(dot) {
  if (dots.length >= POOL) return;
  dots.push({
    born: performance.now(),
    size: 1.4 + 0.9 * Math.random() ** 2,
    velocity: 0, fadeIn: 180, hold: 400 + 800 * Math.random(), fadeOut: 900,
    ...twinkle(), ...dot,
  });
}

const strength = (excessDb) => clamp(0.25 + excessDb / 30, 0.35, 1);

// The distance is measured; the sideways angle is decoration, kept centred so it never suggests a bearing.
function spawnRange(hits) {
  last = { t: performance.now(), range: hits[0].range };
  for (const h of hits.slice(0, 3)) {
    for (let j = clamp(Math.round(h.excessDb), 2, 24); j > 0; j--) {
      spawn({
        r: clamp(h.range + 0.06 * gauss(), RANGE.min, STAGE_M),
        angle: clamp(degrees(14) * gauss(), -degrees(35), degrees(35)),
        alpha: strength(h.excessDb),
      });
    }
  }
}

// Only the speed is measured; where a dot starts is decoration.
function spawnDoppler(hits) {
  const top = hits.reduce((a, b) => (b.excessDb > a.excessDb ? b : a));
  last = { t: performance.now(), velocity: top.velocity };
  for (const h of hits) {
    for (let j = h.excessDb > 10 ? 2 : 1; j > 0; j--) {
      spawn({
        r: 0.2 + 1.2 * Math.random(),
        angle: degrees(18) * gauss(),
        alpha: Math.max(0.5, strength(h.excessDb)),
        velocity: h.velocity,
        size: 2.5,
        fadeIn: 120, hold: 300, fadeOut: 300,
      });
    }
  }
}

// Fixed per sample, so the strand does not boil on each redraw.
const STRAND = Array.from({ length: 600 }, () => [0, 1, 2, 3].map((j) => ({ dy: j ? 11 * gauss() : 0, ...twinkle() })));

const g = $('cloud').getContext('2d');

function paint(x, y, size, alpha) {
  g.fillStyle = '#fff';
  g.globalAlpha = Math.min(1, alpha);
  g.beginPath();
  g.arc(x, y, size, 0, TAU);
  g.fill();
}

const shimmer = (d, now) => (calm.matches ? 1 : 1 + 0.4 * Math.sin(TAU * now / 1000 / d.period + d.phase));

function drawStage(name, o, scale, width) {
  g.lineWidth = 1.5;
  g.strokeStyle = g.fillStyle = '#fff';
  g.globalAlpha = 0.25;
  // on a narrow screen the outer arcs end inside the margin instead of running off it
  const arcs = [0.5, 1, 1.5].map((metres) => {
    const r = metres * scale;
    const half = Math.min(Math.asin(r ? Math.min(1, (width / 2 - 24) / r) : 0), fanHalf(width));
    return { metres, r, half, dx: r * Math.sin(half) };
  });
  for (const { r, half } of arcs) {
    g.beginPath();
    g.arc(o.x, o.y, r, 1.5 * Math.PI - half, 1.5 * Math.PI + half);
    g.stroke();
  }
  g.globalAlpha = 1;
  g.font = '13px ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace';
  g.fillStyle = '#a6a6a6';
  if (name === 'range' && view === 'running') {
    g.textAlign = 'right';
    for (const { metres, r, dx } of arcs) {
      // above the arc's end; below it where the arc was cut short, so the line does not cross the text
      g.fillText(`${metres} m`, o.x + dx, o.y - Math.sqrt(r * r - dx * dx) + (dx < r ? 14 : -4));
    }
  }
  g.fillRect(o.x - 14, o.y, 28, 1);
  g.textAlign = 'center';
  g.fillText('laptop', o.x, o.y + 18);
  paint(o.x, o.y, 3, 1);
}

const REACH = 1.45; // metres
// a narrow screen gets a 110 degree fan
const fanHalf = (width) => degrees(width < 480 ? 55 : 90);

function drawDots(now, o, scale, width) {
  const still = calm.matches;
  dots = dots.filter((d) => now - d.born < (still ? 150 + d.hold + 150 : d.fadeIn + d.hold + d.fadeOut));
  for (const d of dots) {
    const age = now - d.born, fadeIn = still ? 150 : d.fadeIn, fadeOut = still ? 150 : d.fadeOut;
    const out = clamp((age - fadeIn - d.hold) / fadeOut, 0, 1);
    const alpha = d.alpha * Math.min(1, age / fadeIn) * (1 - out) ** 2 * shimmer(d, now);
    // Doppler dots travel along their ray at the measured speed: toward the laptop when approaching
    const travelled = d.r - (still ? 0 : d.velocity * age / 1000);
    // receding dots stop short of the readout
    const r = d.velocity ? Math.min(travelled, REACH) : travelled;
    if (r < 0 || alpha <= 0) continue;
    // inside the fan and the screen edges; only the decorative angle gives way, never the distance
    const limit = Math.min(fanHalf(width), Math.asin(Math.min(1, (width / 2 - 8) / (scale * r))));
    const angle = clamp(d.angle, -limit, limit);
    const sin = Math.sin(angle), cos = Math.cos(angle);
    const x = o.x + scale * r * sin, y = o.y - scale * r * cos;
    paint(x, y, d.size, alpha);
    if (d.velocity && !still) {
      const back = scale * (Math.min(r + d.velocity * 0.09, REACH) - r);
      g.globalAlpha = Math.min(1, alpha) * 0.25;
      g.strokeStyle = '#fff';
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + back * sin, y - back * cos);
      g.stroke();
    }
  }
}

function drawStrand(now, width, top, height) {
  if (!strand) return;
  const mid = top + height / 2, amp = 0.18 * height, n = strand.wave.length;
  strand.wave.forEach((v, i) => {
    const x = 24 + i / 600 * (width - 48), y = mid - 0.9 * v / strand.top * amp;
    const fresh = clamp((i - 0.9 * n) / (0.1 * n), 0, 1);
    STRAND[i].forEach((d, j) => {
      const alpha = j ? 0.55 : 0.9 + 0.1 * fresh;
      paint(x, y + d.dy, 1.4, alpha * shimmer(d, now));
    });
  });
}

function readout(label, value = '\u2014', unit = '') {
  setText('r-label', label);
  setText('r-value', value);
  setText('r-unit', unit);
}

function updateReadout(s, now) {
  const m = looks(s.mode);
  if (m === 'range') {
    if (last && now - last.t < 500) readout('Range', `\u2248 ${(Math.round(last.range * 20) / 20).toFixed(2)}`, 'm');
    else readout(s.rangeStatus === 'live' ? 'No echo' : 'Range');
  } else if (m === 'doppler') {
    if (s.frames < 64) readout('Learning the room');
    else if (last && now - last.t < 300) readout(last.velocity > 0 ? 'Toward' : 'Away', Math.abs(last.velocity).toFixed(1), 'm/s');
    else readout('Still');
  } else {
    readout('Breaths per minute', strand ? strand.bpm.toFixed(0) : undefined);
  }
}

function note(name) {
  return {
    range: 'Only distance is measured. The sideways spread of the dots is decoration: this sonar cannot tell direction or shape.',
    doppler: 'Only speed, toward or away, is measured. Where the dots sit is decoration. Slower than about '
      + `${(DOPPLER.guardHz * C / (2 * (session?.fc ?? 19000))).toFixed(1)} m/s does not show.`,
    breathing: 'Chest movement over the last 30 seconds, not to scale. The scatter round the line is decoration.',
  }[name];
}

function draw(now) {
  requestAnimationFrame(draw);
  const c = $('cloud'), width = c.clientWidth, height = c.clientHeight, ratio = Math.min(devicePixelRatio, 2);
  if (c.width !== Math.round(width * ratio) || c.height !== Math.round(height * ratio)) {
    c.width = Math.round(width * ratio);
    c.height = Math.round(height * ratio);
  }
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.globalCompositeOperation = 'source-over';
  g.globalAlpha = 1;
  g.fillStyle = '#000';
  g.fillRect(0, 0, width, height);
  g.globalCompositeOperation = 'lighter';

  const narrow = width <= 600, top = narrow ? 150 : 160;
  // a phone needs room below the laptop for the note and status only while running
  const bottom = !narrow ? 96 : view === 'running' ? 176 : 104;
  const o = { x: width / 2, y: height - bottom };
  const scale = Math.max(0, Math.min((height - bottom - top) / 1.5, (width / 2 - 16) / 0.7));
  const name = looks(mode());
  if (name !== 'breathing') drawStage(name, o, scale, width);
  syncTrace(session);
  if (view !== 'running') return;
  drawDots(now, o, scale, width);
  drawStrand(now, width, top, height - top - bottom);
  updateReadout(session, now);
  setText('note', note(name));
}

$('tag').hidden = !DEMO;
$('start').addEventListener('click', start);
$('stop').addEventListener('click', () => stop('Stopped.'));
$('rec').addEventListener('click', () => { if (session?.mode && !DEMO) startTrace(session); });
$('save').addEventListener('click', () => saveTrace(session));
for (const radio of document.querySelectorAll('input[name=mode]')) {
  radio.addEventListener('change', () => {
    urlMode = null;
    if (session?.mode) startMode(session);
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session) fail('Stopped because the page was hidden. Press Start again.');
});
show('idle');
requestAnimationFrame(draw);

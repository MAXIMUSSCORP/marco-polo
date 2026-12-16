import {
  C, RANGE, ROOM, RANGE_PERIOD, DOPPLER, DUAL, BREATH, MIN_SNR_DB, demodulate, dopplerFrame, breathing,
  makeChirp, dualSignal, rangeStep, tonePower, pickCarrier, interChannel,
} from './dsp.js';
import { simulate } from './demo.js';
import {
  ARC_POOL, STAGE_M, allLayout, dopplerDotAt, dopplerDotFade, dopplerStart, arcAlpha, arcDots, arcFade, arcFlicker, fanLimit,
  ARC_FLOOR, DOT_MIN, STRIP_MAX_MS, LABEL_PITCH, labelAlpha, labelDots, labelFade, layoutLabels,
  noEchoLabel, reconcileArcs, wallEcho, roomLine, roundTo, spacingFactor, stageLayout, stripX,
  scanMinS, scanStart, scanStep, scanText, selfTestSeconds,
} from './view.js';

const LEVEL = 0.2;
// With the tone, the chirp is quieter: tone-minus-chirp products land in the audible range, so the less of it the better. Raise it if the echoes get too weak.
const CHIRP_GAIN = 0.12;
// Range plays the chirp alone, so nothing sums with it and 0.32 peak cannot clip. Louder raises the weak echoes, but the chirp may tick audibly; lower it if it does.
const RANGE_GAIN = 0.32;
const SWEEP = [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000, 21500];
// Limit: speaker-to-mic distance not measured, so ranges read short by up to half of it; set after the tape check.
const DIRECT_PATH_M = 0;

// The simulated signal runs only when the address asks for it, never as a stand-in for a mic that failed.
const PARAMS = new URLSearchParams(location.search);
const DEMO = PARAMS.has('demo');
// ?f=19000 forces the tone on hardware where the sweep picks badly. It still has to pass the self-test.
const asked = Number(PARAMS.get('f'));
const FORCED = asked >= 18000 && asked <= 20500 ? asked : null;
const TONES = FORCED ? [FORCED] : SWEEP;
// ?chirp=0: Doppler and All send the tone alone, to compare their reach with the tone and chirps together.
const CHIRPS = PARAMS.get('chirp') !== '0';
const IDLE_TEXT = DEMO
  ? 'This page shows a simulated signal. Press Start: the mic is not used and nothing is played.'
  : 'Press Start. The laptop plays a high tone through its speakers and listens with its mic. Audio stays on this computer.';

const $ = (id) => document.getElementById(id);
const setText = (id, text) => { if ($(id).textContent !== text) $(id).textContent = text; };
const say = (text) => setText('status', text);
const mode = () => document.querySelector('input[name=mode]:checked').value;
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
  $('panel').querySelector('h1').classList.toggle('quiet', next === 'testing' || next === 'failed');
  $('progress').hidden = true;
  $('readout').hidden = next !== 'running';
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

function play(s, node, at, seconds, level = LEVEL) {
  const gain = s.ctx.createGain();
  node.connect(gain).connect(s.out);
  gain.gain.setValueAtTime(0, at);
  gain.gain.linearRampToValueAtTime(level, at + 0.02);
  if (seconds) {
    gain.gain.setValueAtTime(level, at + seconds - 0.02);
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
    $('progress').style.animationDuration = `${selfTestSeconds(TONES.length)}s`;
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
  const name = mode();
  s.mode = name;
  s.trace = null; // a trace belongs to one mode and one carrier
  // Doppler and All send the tone and chirps together: the tone moves to a whole number of cycles per chirp period, the chirps sit below it
  const both = name === 'doppler' || name === 'all';
  s.dual = both && CHIRPS ? dualSignal(s.pick, fs) : null;
  s.fc = s.dual?.tone ?? s.pick;
  // The chirps weaken the tone's echoes on the dev laptop, so Doppler chirps only for a room scan (the demo has no room to scan).
  // All keeps its chirps for the whole run: its weaker tone echoes are accepted.
  s.chirping = !!s.dual;
  s.scanning = name === 'doppler' && !!s.dual && !s.demo;
  s.scan = { state: scanStart(), periods: 0, elapsed: 0 };
  s.scanned = null;
  s.allWall = null;
  s.settle = 0;
  s.tone = name !== 'range';
  s.breath = name === 'breathing' || name === 'all';
  s.doppler = s.tone && name !== 'breathing';
  s.room = []; s.rdeaf = 0;
  s.rangeStatus = null; s.lastStatus = null;
  s.deaf = 0; s.toneLost = false;
  s.breathText = `Collecting: 0 of ${BREATH.minSeconds} seconds. Sit still.`;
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
  s.chirp = both && !s.dual ? (CHIRPS ? 'none' : 'off') : 'ok';
  if (s.scanning) say(`${s.passed} ${scanText(0)}`);
  else say(`${s.passed} Keep still for a moment.${s.chirp === 'none' ? ' The tone is too low to leave room for chirps, so there is no room profile.' : s.chirp === 'off' ? ' Chirps are switched off (?chirp=0), so there is no room profile.' : ''}`);

  if (s.demo) {
    const next = simulate(name, fs, s.fc, CHIRPS), t0 = performance.now();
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
  s.sounds = nodes.map((node) => ({ node, gain: play(s, node, s.ctx.currentTime, 0, node instanceof AudioBufferSourceNode ? (s.dual ? CHIRP_GAIN : RANGE_GAIN) : LEVEL) }));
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
  if (s.tx && session === s) onRange(s, x);
}

function onTone(s, x, y) {
  const pos = s.n0 + s.raw.length, n0 = s.n0;
  const raw = new Float32Array(s.raw.length + x.length);
  raw.set(s.raw);
  raw.set(x, s.raw.length);
  const bb = demodulate(raw, s.fs, s.fc, s.n0, s.chirping);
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
    onFrame(s, dopplerFrame(s.re.slice(0, 256), s.im.slice(0, 256), bb.rate, s.fc, s.calib && s.frames >= 64 ? s.calib : null, s.chirping ? DUAL.dopplerMaxHz : DOPPLER.maxHz), bb.rate);
    s.re.splice(0, 32);
    s.im.splice(0, 32);
  }
}

function onFrame(s, frame, rate) {
  traceFrame(s, frame);
  s.deaf = frame.carrierDb < DOPPLER.minCarrierDb ? s.deaf + 1 : 0;
  s.toneLost = s.deaf > 60;
  if (s.deaf) {
    // a frame is 32 ms, so 60 frames is about 2 s of silence on the tone
    if (!s.toneLost) return;
    // in All the chirps may still be heard: the Doppler and breathing panels say so and empty, the range panel carries on
    if (s.mode === 'all' && s.tx && s.rdeaf <= 47) { vdots = []; strand = lastVel = null; } else fail("The mic can't hear the tone any more. Raise the volume, then press Start again.");
    return;
  }
  // the room must be still and the chirps weaken the tone: nothing of Doppler or breathing until the scan is over
  if (s.scanning) return;
  if (s.doppler) {
    if (s.settle > 0) { s.settle--; return; }
    // the first frames after the settle time measure the still room, bin by bin
    if (s.frames++ < 64) {
      s.calib = s.calib ? s.calib.map((v, i) => Math.max(v, frame.power[i])) : frame.power;
      if (s.frames === 64) say(`${s.passed} Ready: wave or push your hand.`);
      return;
    }
    if (frame.hits.length) spawnDoppler(frame.hits, s.mode === 'all');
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
    s.breathText = result.reason === 'collecting'
      ? `Collecting: ${Math.floor(slow.re.length / (rate / 50))} of ${BREATH.minSeconds} seconds. Sit still.`
      : `No breathing figure: ${result.reason}.`;
  } else {
    strand = { wave: result.wave, top: Math.max(...result.wave.map(Math.abs)), bpm: result.bpm };
    s.breathText = '';
  }
  // in All the breathing panel carries this; the status line keeps the Doppler one
  if (s.mode === 'breathing') say(`${s.passed} ${s.breathText || 'Breathing figure ready.'}`);
}

// One chirp period heard. When the scan is over: chirps fade out, the tone plays on at the same frequency, Doppler learns the still room
// again on the tone alone (its calibration from the scan holds chirp leakage), and the wall is kept as the scan found it.
function tickScan(s) {
  const elapsed = ++s.scan.periods * RANGE_PERIOD / s.fs;
  s.scan.state = scanStep(s.scan.state, elapsed, wallEcho(s.room), scanMinS(TONES.length));
  s.scan.elapsed = elapsed;
  if (s.scan.state.phase === 'scanning') return say(`${s.passed} ${scanText(elapsed)}`);
  const { wall } = s.scan.state;
  s.scanning = s.chirping = false;
  const chirp = s.sounds?.find((x) => x.node instanceof AudioBufferSourceNode);
  if (chirp) {
    const now = s.ctx.currentTime;
    chirp.gain.gain.cancelScheduledValues(now);
    chirp.gain.gain.setValueAtTime(chirp.gain.gain.value, now);
    chirp.gain.gain.linearRampToValueAtTime(0, now + 0.1);
    chirp.node.stop(now + 0.12);
    s.sounds = s.sounds.filter((x) => x !== chirp);
  }
  s.tx = null;
  s.range = null;
  if (s.trace?.state === 'recording') s.trace.scanEndedAtS = traceTime(s.trace);
  s.scanned = { found: !!wall, range: wall?.range ?? null, excessDb: wall?.excessDb ?? null, at: elapsed, rooms: s.room };
  // chirp not heard at all (room null) stays null, so the screen keeps saying so
  s.room = wall ? [wall] : s.room === null ? null : [];
  s.re = []; s.im = [];
  s.calib = null; s.frames = 0; s.settle = 16; s.deaf = 0;
  s.slow = { re: [], im: [], r: 0, i: 0, n: 0, fresh: 0 };
  s.breathText = `Collecting: 0 of ${BREATH.minSeconds} seconds. Sit still.`;
  dots = []; vdots = []; lastRange = lastVel = strand = null;
  syncArcs(s);
  say(`${s.passed} Scan done: ${wall ? `wall at ${roundTo(wall.range, 0.1).toFixed(1)} m` : 'no wall found'}. Keep still while the room is learned.`);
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
    if (s.trace?.state === 'recording') traceRange(s, r);
    s.rangeStatus = r.status;
    s.room = r.status === 'live' ? r.room : [];
    if (s.dual) {
      // the tone carries on whatever the chirps do: no failure, no say(), no clearing of the Doppler dots
      s.rdeaf = r.status === 'no-signal' ? s.rdeaf + 1 : 0;
      if (s.rdeaf > 47) {
        // null: the chirp is not heard, as against [] for a room with no steady echo
        s.room = null;
        arcs = [];
        if (s.mode === 'all') {
          dots = [];
          lastRange = null;
          if (s.toneLost) fail("The mic can't hear the tone or the chirp any more. Raise the volume, then press Start again.");
        }
        if (!session) return;
      }
      syncArcs(s);
      if (s.mode === 'all' && s.rdeaf <= 47 && r.hits.length) spawnRange(r.hits);
      if (s.scanning) tickScan(s);
      if (!s.tx) return; // the scan ended: no more chirps
      continue;
    }
    if (r.status !== s.lastStatus) {
      s.lastStatus = r.status;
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
    syncArcs(s);
    // every hit the pipeline reports is drawn: it reaches RANGE.max, which is the stage
    if (r.hits.length) spawnRange(r.hits);
  }
}

// ---- Diagnostic trace: both mic channels as complex baseband, recorded on request, saved only on a click. ----

const TRACE_SECONDS = 30;
const traceTime = (t) => t.ch[0].re.length / t.rate;

// Pressing Record starts a silent count (DELAY seconds, big on screen) so the user can step away, then the recording.
function startTrace(s) {
  const t = s.trace = { state: 'countdown', endsAt: performance.now() + DELAY * 1000 };
  const go = () => { if (s.trace === t && session === s) beginTrace(s); };
  if (DELAY) setTimeout(go, DELAY * 1000); else go();
}

const rangeTrace = () => ({ t: [], status: [], mag: [], phase: [], background: [], room: [], tracks: [] });

function beginTrace(s) {
  if (s.mode === 'range') {
    s.trace = { state: 'recording', kind: 'range', began: new Date().toISOString(), live: 'Recording.', ...rangeTrace() };
    return;
  }
  const decim = Math.round(s.fs / 1000);
  // first baseband sample that exists for both channels; channel 1 starts on a multiple of decim like channel 0
  const start = Math.ceil((s.n0 + s.raw.length) / decim) * decim;
  s.trace = {
    state: 'recording', began: new Date().toISOString(), decim, start, n1: start, raw1: new Float32Array(0), rate: s.fs / decim,
    ch: [{ re: [], im: [] }, { re: [], im: [] }], frames: [], breaths: [], levels: [], live: 'Recording.', liveAt: 0, mono: false,
    // Doppler and All also send chirps: their range data is kept alongside the tone, as a Range recording keeps it
    range: s.tx ? rangeTrace() : null,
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
    const b = demodulate(raw, s.fs, s.fc, t.n1, s.chirping);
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
    // All has little room beside its panels: the channel figures are in the file, the screen only counts
    t.live = s.mode === 'all' ? `Recording ${Math.floor(n / t.rate)} of ${TRACE_SECONDS} s.` : `Recording ${Math.floor(n / t.rate)} of ${TRACE_SECONDS} s. ch0 vs ch1, echo: ${r.levelDb.toFixed(1)} dB, `
      + `${Math.round(r.phase * 180 / Math.PI)} deg (coherence ${r.coherence.toFixed(2)}). Carrier: `
      + `${r.carrierLevelDb.toFixed(1)} dB, ${Math.round(r.carrierPhase * 180 / Math.PI)} deg.`;
  }
  if (n >= TRACE_SECONDS * t.rate) {
    t.state = 'done';
    t.ch.forEach((c) => { if (c.re.length > n) c.re.length = c.im.length = n; });
  }
}

// Range recording: each chirp period's matched-filter output over the range bins, direct sound at bin 0, the clock-creep
// correction already applied (so a still reflector keeps its phase); the learned background once a second; the room list every period,
// and every track (candidates too) so that a wall that will not hold can be seen coming and going.
const rangeBins = (s) => Math.ceil(2 * (ROOM.max + 0.3) / C * s.fs);

function traceRange(s, r) {
  const t = s.trace, d = t.kind === 'range' ? t : t.range;
  if (!d) return;
  const bins = rangeBins(s), time = d.t.length * RANGE_PERIOD / s.fs;
  const polar = (re, im) => [Array.from(re.subarray(0, bins), (v, i) => Math.hypot(v, im[i])), Array.from(re.subarray(0, bins), (v, i) => Math.atan2(im[i], v))];
  d.t.push(time);
  d.status.push(r.status);
  const [mag, phase] = r.profile ? polar(r.profile.re, r.profile.im) : [null, null];
  d.mag.push(mag);
  d.phase.push(phase);
  d.room.push(r.status === 'live' ? r.room : null);
  d.tracks.push(r.state.tracks?.map((k) => [k.id, k.lag, k.amp, k.confirmed ? 1 : 0]) ?? []);
  if (r.state.bgRe && d.t.length % Math.round(s.fs / RANGE_PERIOD) === 1) {
    const [m, p] = polar(r.state.bgRe, r.state.bgIm);
    d.background.push({ t: time, mag: m, phase: p });
  }
  if (t.kind === 'range') {
    t.live = `Recording ${Math.floor(time)} of ${TRACE_SECONDS} s. Chirp ${r.status}.`;
    if (time >= TRACE_SECONDS) t.state = 'done';
  }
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

// The same range fields in the Range file and, under `range`, in the Doppler and All files.
function rangeBody(s, d) {
  const chirp = s.dual ? { f0: s.dual.f0, f1: s.dual.f1, period: RANGE_PERIOD, toneHz: s.dual.tone } : { f0: 18000, f1: 20500, period: RANGE_PERIOD };
  return {
    chirp, periodSeconds: RANGE_PERIOD / s.fs, bins: d.mag.find((m) => m)?.length ?? 0, binMetres: C / s.fs / 2, directPathM: DIRECT_PATH_M,
    note: 'Bin i is i samples after the direct speaker-to-mic sound, so range = i * binMetres + directPathM / 2. mag and phase (radians) '
      + 'hold one chirp period each, null while the page is still finding the direct sound. status is the page\'s own state for that period. '
      + 'background is the learned still room once a second; room is the steady echoes {id, range, excessDb, heldS} the page reported, null before it is live; '
      + 'tracks lists every track each period as [id, bin, amplitude, confirmed], candidates included.',
    t: d.t, status: d.status, mag: d.mag, phase: d.phase, background: d.background, room: d.room, tracks: d.tracks,
  };
}

function saveTrace(s) {
  const t = s.trace;
  if (t?.state !== 'done') return;
  if (t.kind === 'range') {
    return download(s, {
      format: 'sonar-trace-range-2', mode: 'range', startedAt: t.began, sampleRate: s.fs,
      selfTest: s.passed, track: s.track, userAgent: navigator.userAgent, ...rangeBody(s, t),
    }, 4);
  }
  const channels = t.mono ? [t.ch[0]] : t.ch;
  const body = {
    format: 'sonar-trace-2', mode: s.mode, startedAt: t.began, carrierHz: s.fc, sampleRate: s.fs, basebandRate: t.rate,
    selfTest: s.passed, track: s.track, userAgent: navigator.userAgent,
    note: 'channels[i] is mic channel i, complex baseband (re, im) at carrierHz. levels[].phase = arg(ch0 . conj(ch1)) of the moving echo. '
      + 'range, when present, is the chirp pipeline recorded over the same seconds, as in a Range file.',
    channels, frames: t.frames, breathing: t.breaths, levels: t.levels,
    range: t.range ? rangeBody(s, t.range) : null,
    // Doppler chirps only for the room scan: null in All, with ?chirp=0 or when the tone leaves no room for chirps. endedAtTraceS is null
    // when the scan ended before the recording began, and the range block then holds nothing after the scan.
    scan: s.dual && s.mode === 'doppler' ? {
      durationS: s.scanned ? s.scan.elapsed : null,
      wall: s.scanned?.found ? { rangeM: s.scanned.range, excessDb: s.scanned.excessDb, measuredAtS: s.scanned.at, live: false } : null,
      endedAtTraceS: t.scanEndedAtS ?? null,
    } : null,
  };
  download(s, body, 5);
}

function syncTrace(s) {
  const t = s?.trace;
  const on = view === 'running' && !DEMO && !!s && ['doppler', 'breathing', 'range', 'all'].includes(s.mode);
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

// ---- The screen. A dot exists only because dsp.js returned a hit; an arc only because it listed a steady echo; the breathing strand only because it returned a wave. ----

const POOL = 1200;
const TAU = 2 * Math.PI;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let dots = [];    // the moving cloud, and Doppler's dots on the stage
let vdots = [];   // Doppler's dots on the strip (All)
let arcs = [];    // room arcs
let lastRange = null; // newest strongest hit of each kind, for the readouts
let lastVel = null;
let strand = null;

function clearScene() {
  dots = [];
  vdots = [];
  arcs = [];
  lastRange = lastVel = strand = null;
  document.body.dataset.room = '[]';
  document.body.dataset.wall = '';
}

const gauss = () => Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(TAU * Math.random());
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const degrees = (d) => d * Math.PI / 180;
const twinkle = () => ({ period: 1.3 + 1.8 * Math.random(), phase: TAU * Math.random() });
const MONO = 'ui-monospace, "Cascadia Mono", Consolas, Menlo, monospace';

function spawn(dot) {
  if (dots.length >= POOL) return;
  dots.push({
    born: performance.now(),
    size: DOT_MIN + 0.5 * Math.random() ** 2,
    velocity: 0, fadeIn: 180, hold: 400 + 800 * Math.random(), fadeOut: 900,
    ...twinkle(), ...dot,
  });
}

const strength = (excessDb) => clamp(0.25 + excessDb / 30, 0.35, 1);

// The distance is measured; the sideways angle is decoration, kept centred so it never suggests a bearing.
function spawnRange(hits) {
  lastRange = { t: performance.now(), range: hits[0].range };
  for (const h of hits.slice(0, 3)) {
    for (let j = clamp(Math.round(h.excessDb), 2, 24); j > 0; j--) {
      spawn({
        r: clamp(h.range + 0.06 * gauss(), RANGE.min, RANGE.max),
        angle: clamp(degrees(14) * gauss(), -degrees(35), degrees(35)),
        alpha: strength(h.excessDb),
      });
    }
  }
}

// Only the speed is measured. On the stage where a dot starts is decoration; on the strip its place is the speed.
function spawnDoppler(hits, strip) {
  const top = hits.reduce((a, b) => (b.excessDb > a.excessDb ? b : a));
  lastVel = { t: performance.now(), velocity: top.velocity };
  for (const h of hits) {
    for (let j = h.excessDb > 10 ? 2 : 1; j > 0; j--) {
      const dot = { born: performance.now(), alpha: Math.max(0.5, strength(h.excessDb)), velocity: h.velocity, size: 2.5, fadeIn: 120 };
      if (strip) {
        if (vdots.length < POOL) vdots.push({ ...dot, dy: gauss(), hold: 600, fadeOut: 900 });
      } else {
        spawn({ ...dot, r: dopplerStart(Math.random), angle: degrees(18) * gauss(), hold: 300, fadeOut: 300 });
      }
    }
  }
}

// The room list changes with the page's own steady-echo list; positions are fixed for an arc's life.
function stageNow(name = mode()) {
  const c = $('cloud');
  return name === 'all' ? allLayout(c.clientWidth, c.clientHeight).hero : stageLayout(c.clientWidth, c.clientHeight, view === 'running');
}

function syncArcs(s) {
  const echoes = s.room ?? [];
  // All locks its wall once shown, as Doppler does after its scan: later track changes are ignored until the run ends.
  if (s.mode === 'all' && !s.allWall) { const w = wallEcho(echoes); if (w) s.allWall = { ...w }; }
  const wall = s.mode === 'all' ? s.allWall : wallEcho(echoes), drawn = wall ? [wall] : [];
  document.body.dataset.room = JSON.stringify(echoes.map((e) => [Math.round(e.range * 100) / 100, Math.round(e.excessDb)]));
  document.body.dataset.wall = wall ? JSON.stringify([Math.round(wall.range * 100) / 100, Math.round(wall.excessDb)]) : '';
  if (s.mode === 'breathing') return;
  const lay = stageNow(s.mode), factor = spacingFactor(drawn, lay), now = performance.now();
  arcs = reconcileArcs(arcs, drawn, now, (e) => arcDots(e, lay, Math.random, gauss, factor)
    .slice(0, Math.max(0, ARC_POOL - arcs.reduce((t, a) => t + a.dots.length, 0))));
  syncLabels(now);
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
const place = (r, ang, lay) => ({ x: lay.o.x + lay.S * r * Math.sin(ang), y: lay.o.y - lay.S * r * Math.cos(ang) });

// The ruler is a scale for distance straight ahead, not a detection: it shows before Start and on failure too.
function drawStage(lay) {
  const { o, S, left } = lay;
  g.globalAlpha = 1;
  g.font = `13px ${MONO}`;
  g.textAlign = 'left';
  g.fillStyle = 'rgba(255,255,255,.25)';
  for (let d = 0.5; d <= STAGE_M + 1e-9; d += 0.5) g.fillRect(left, Math.round(o.y - S * d), 8, 1);
  g.fillStyle = '#a6a6a6';
  for (let d = 1; d <= STAGE_M; d++) g.fillText(`${d} m`, left + 12, o.y - S * d + 4);
  g.fillRect(o.x - 14, o.y, 28, 1);
  g.textAlign = 'center';
  g.fillText(lay.w < 640 ? 'device' : 'laptop', o.x, o.y + 18);
  paint(o.x, o.y, 3, 1);
}

function drawArcs(now, lay) {
  const still = calm.matches;
  arcs = arcs.filter((a) => a.gone === null || now - a.gone <= 900);
  for (const a of arcs) {
    const fade = arcFade(a, now, still);
    if (fade <= 0) continue;
    const peak = arcAlpha(a.excessDb);
    for (const d of a.dots) {
      const r = Math.max(0, a.range + d.dr), p = place(r, d.u * fanLimit(lay, r), lay);
      paint(p.x, p.y, DOT_MIN, (still ? peak : Math.max(ARC_FLOOR, peak * arcFlicker(d, now / 1000))) * fade);
    }
  }
  drawLabels(now, lay, still);
}

// The word WALL in dots above the middle of the wall's arc; it fades out with the arc.
function drawLabels(now, lay, still) {
  const shown = [];
  for (const a of arcs) {
    a.labels = (a.labels ?? []).filter((l) => l.gone === null || now - l.gone <= 900);
    if (a.gone !== null) for (const l of a.labels) l.gone ??= now;
    for (const l of a.labels) if (l.gone === null || now - l.gone <= 900) shown.push({ key: l, text: l.text, range: a.range, arc: a });
  }
  const boxes = layoutLabels(shown.filter((x) => now >= x.key.born), lay), live = [];
  for (const b of boxes) {
    const l = b.key, x0 = b.x + DOT_MIN, y0 = b.y + DOT_MIN;
    for (const d of l.dots) {
      const fade = labelFade(l, d, now, still);
      if (fade > 0) paint(x0 + d.col * LABEL_PITCH, y0 + d.row * LABEL_PITCH, DOT_MIN, labelAlpha(d, now, fade, still));
    }
    if (l.gone === null) live.push([l.text, Math.round(b.x), Math.round(b.y), Math.round(b.w), Math.round(b.h)]);
  }
  // for the browser checks: the words on screen and where
  document.body.dataset.labels = JSON.stringify(live);
}

// Called with each new echo list: the wall's arc, and only it, carries the word WALL, forming with the arc.
function syncLabels(now) {
  for (const a of arcs) {
    a.labels ??= [];
    if (a.gone === null && !a.labels.some((l) => l.gone === null)) a.labels.push({ text: 'WALL', dots: labelDots('WALL', Math.random), born: now + (arcs.some((x) => x.gone !== null) ? 900 : 0), gone: null }); // a word never forms while the old wall's word is still fading
  }
}

function drawDots(now, lay) {
  const still = calm.matches;
  dots = dots.filter((d) => now - d.born < (still ? 150 + d.hold + 150 : d.fadeIn + d.hold + d.fadeOut));
  for (const d of dots) {
    const age = now - d.born, fadeIn = still ? 150 : d.fadeIn, fadeOut = still ? 150 : d.fadeOut;
    const out = clamp((age - fadeIn - d.hold) / fadeOut, 0, 1);
    const alpha = d.alpha * Math.min(1, age / fadeIn) * (1 - out) ** 2 * shimmer(d, now);
    // Doppler dots travel along their ray at the measured speed: toward the laptop when approaching
    const r = dopplerDotAt(d.r, d.velocity, age / 1000, still);
    // they leave through the stage's far edge; no distance on the stage is where they stop
    const fade = d.velocity ? dopplerDotFade(r) : 1;
    if (r < 0 || alpha <= 0 || fade <= 0) continue;
    // inside the fan and the screen edges; only the decorative angle gives way, never the distance
    const limit = fanLimit(lay, r);
    const angle = clamp(d.angle, -limit, limit);
    const sin = Math.sin(angle), cos = Math.cos(angle);
    const { x, y } = place(r, angle, lay);
    paint(x, y, d.size, alpha * fade);
    if (d.velocity && !still) {
      const back = lay.S * d.velocity * 0.09;
      g.globalAlpha = Math.min(1, alpha * fade) * 0.25;
      g.strokeStyle = '#fff';
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(x, y);
      g.lineTo(x + back * sin, y - back * cos);
      g.stroke();
    }
  }
}

// All: speed on a horizontal axis, away to the left. Nothing is drawn between the two guard ticks: slower does not show.
function drawStrip(now, strip, drawH, s) {
  const mid = strip.y + drawH / 2, perHz = C / (2 * s.fc);
  const vmax = Math.min((s.chirping ? DUAL.dopplerMaxHz : DOPPLER.maxHz) * perHz, STRIP_MAX_MS), guard = DOPPLER.guardHz * perHz;
  const zero = strip.x + strip.w / 2, gx = stripX(guard, vmax, strip) - zero;
  g.globalAlpha = 1;
  g.fillStyle = '#888';
  g.fillRect(strip.x + 8, mid - 1, zero - gx - strip.x - 8, 2);
  g.fillRect(zero + gx, mid - 1, strip.x + strip.w - 8 - zero - gx, 2);
  g.fillRect(zero - gx - 1, mid - 5, 2, 11);
  g.fillRect(zero + gx - 1, mid - 5, 2, 11);
  g.font = `13px ${MONO}`;
  g.fillStyle = '#a6a6a6';
  g.textAlign = 'left';
  g.fillText('AWAY', strip.x, strip.y + drawH - 2);
  g.textAlign = 'right';
  g.fillText('TOWARD', strip.x + strip.w, strip.y + drawH - 2);
  const still = calm.matches;
  vdots = vdots.filter((d) => now - d.born < (still ? 150 + d.hold + 150 : d.fadeIn + d.hold + d.fadeOut));
  for (const d of vdots) {
    const age = now - d.born, fadeIn = still ? 150 : d.fadeIn, fadeOut = still ? 150 : d.fadeOut;
    const out = clamp((age - fadeIn - d.hold) / fadeOut, 0, 1);
    paint(stripX(d.velocity, vmax, strip), clamp(mid + d.dy * drawH / 6, strip.y + 4, strip.y + drawH - 20), d.size, d.alpha * Math.min(1, age / fadeIn) * (1 - out) ** 2);
  }
}

// `compact` is the All panel: every third sample, two companions, a smaller swing.
function drawStrand(now, x0, width, top, height, compact = false) {
  if (!strand) return;
  const mid = top + height / 2, amp = (compact ? 0.4 : 0.18) * height, n = strand.wave.length;
  strand.wave.forEach((v, i) => {
    if (compact && i % 3) return;
    const x = x0 + i / 600 * width, y = mid - 0.9 * v / strand.top * amp;
    const fresh = clamp((i - 0.9 * n) / (0.1 * n), 0, 1);
    STRAND[i].forEach((d, j) => {
      if (compact && j > 2) return;
      const alpha = j ? 0.55 : 0.9 + 0.1 * fresh;
      paint(x, y + (compact ? d.dy * 6 / 11 : d.dy), DOT_MIN, alpha * shimmer(d, now));
    });
  });
}

// ---- Words and numbers beside the drawing ----

// label, value, unit of one panel: r- for the main readout, d- for Doppler and b- for breathing (All)
function head(p, label, value = '—', unit = '') {
  setText(`${p}-label`, label);
  setText(`${p}-value`, value);
  setText(`${p}-unit`, unit);
}

const rangeHead = (s, now, step) => {
  if (lastRange && now - lastRange.t < 500) head('r', 'Range', `≈ ${roundTo(lastRange.range, step).toFixed(step >= 0.1 ? 1 : 2)}`, 'm');
  else if (s.scanning || s.scanned) head('r', 'Range');
  else head('r', s.rangeStatus === 'live' && s.rdeaf < 48 ? noEchoLabel(s.room) : 'Range');
};
const dopplerHead = (p, s, now) => {
  if (s.toneLost) head(p, 'Doppler');
  else if (s.scanning) head(p, 'Scanning the room');
  else if (s.frames < 64) head(p, 'Learning the room');
  else if (lastVel && now - lastVel.t < 300) head(p, lastVel.velocity > 0 ? 'Toward' : 'Away', Math.abs(lastVel.velocity).toFixed(1), 'm/s');
  else head(p, 'Still');
};
const breathHead = (p, s) => head(p, 'Breaths per minute', strand && !s.toneLost ? strand.bpm.toFixed(0) : undefined);

function updateReadouts(s, now, name) {
  const room = (step) => setText('room', roomLine({ room: s.room, status: s.rangeStatus, chirp: s.chirp !== 'ok' ? s.chirp : s.room === null ? 'lost' : 'ok', step, scanned: !!s.scanned }));
  if (name === 'range') { rangeHead(s, now, 0.05); room(0.05); }
  else if (name === 'doppler') { dopplerHead('r', s, now); room(0.1); }
  else if (name === 'breathing') breathHead('r', s);
  else {
    rangeHead(s, now, 0.1);
    room(0.1);
    setText('r-state', s.scanning ? scanText(s.scan.elapsed ?? 0)
      : s.scanned ? (s.scanned.found ? 'Wall measured in the scan. Range is not live.' : 'No wall found in the scan. Range is not live.')
      : s.chirp === 'none' ? 'No chirps: the tone is too low to leave room for them.'
      : s.chirp === 'off' ? 'No chirps: switched off by ?chirp=0.'
      : s.room === null ? "The mic can't pick out the chirp. Raise the volume."
        : s.rangeStatus !== 'live' ? 'Keep still, learning the room.' : '');
    dopplerHead('d', s, now);
    setText('d-state', s.toneLost ? "The mic can't hear the tone." : '');
    breathHead('b', s);
    setText('b-state', s.toneLost ? "The mic can't hear the tone." : s.breathText);
  }
}

// In All the three panels sit where the layout code puts them; everywhere else the stylesheet does.
let placed = '';
function placeDom(all) {
  const key = all ? `${innerWidth}x${innerHeight}x${all.hero.o.y}` : '';
  if (key === placed) return;
  placed = key;
  const at = (id, r, extra = {}) => {
    const el = $(id);
    el.style.cssText = r ? `left:${r.x}px;top:${r.y}px;width:${r.w}px;` + Object.entries(extra).map(([k, v]) => `${k}:${v}`).join(';') : '';
  };
  at('p-range', all?.range);
  at('p-doppler', all?.doppler);
  at('p-breathing', all?.breathing);
  for (const [id, panel] of [['d-state', all?.doppler], ['b-state', all?.breathing]]) {
    $(id).style.top = panel ? `${panel.state.y - panel.y}px` : '';
  }
  at('status', all?.status && { x: all.status.x, y: 0, w: all.status.w }, { top: 'auto', bottom: '16px', 'max-width': 'none' });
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

  const name = mode(), running = view === 'running', s = session;
  document.body.dataset.mode = name;
  const all = name === 'all' ? allLayout(width, height) : null;
  const wide = width > 600;
  if (name === 'breathing') {
    // the single breathing screen has no arcs, the strand across the stage
    const top = wide ? 160 : 150, bottom = wide ? 96 : running ? 176 : 104;
    if (running) drawStrand(now, 24, width - 48, top, height - top - bottom);
  } else {
    const lay = all ? all.hero : stageLayout(width, height, running);
    drawStage(lay);
    if (running) {
      if (all?.hairline) {
        g.fillStyle = 'rgba(255,255,255,.15)';
        g.fillRect(all.hairline.x, all.hairline.y0, 1, all.hairline.y1 - all.hairline.y0);
      }
      drawArcs(now, lay);
      drawDots(now, lay);
      if (all) {
        drawStrip(now, all.doppler.strip, wide ? all.doppler.strip.h : 44, s);
        drawStrand(now, all.breathing.strand.x + 8, all.breathing.strand.w - 16, all.breathing.strand.y, all.breathing.strand.h, true);
      }
    }
  }
  syncTrace(session);
  // what is alive on the screen (cloud, strip, arcs), for the browser checks: a dim arc and a dot look alike in pixels
  document.body.dataset.pools = [dots.length, vdots.length, arcs.filter((a) => a.gone === null).length].join(' ');
  // sections that exist only in All, and the room line that exists only where there is a stage
  $('p-doppler').hidden = $('p-breathing').hidden = !(running && all);
  $('room').hidden = !running || name === 'breathing';
  if (!running || name === 'breathing') document.body.dataset.labels = '[]';
  $('r-state').hidden = !(running && all);
  placeDom(all);
  if (!running) return;
  updateReadouts(s, now, name);
}

$('tag').hidden = !DEMO;
$('start').addEventListener('click', start);
$('stop').addEventListener('click', () => stop('Stopped.'));
$('rec').addEventListener('click', () => { if (session?.mode && !DEMO) startTrace(session); });
$('save').addEventListener('click', () => saveTrace(session));
for (const radio of document.querySelectorAll('input[name=mode]')) {
  radio.addEventListener('change', () => {
    if (session?.mode) startMode(session);
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session) fail('Stopped because the page was hidden. Press Start again.');
});
show('idle');
requestAnimationFrame(draw);

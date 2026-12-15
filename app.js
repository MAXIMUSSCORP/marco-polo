import {
  C, RANGE, RANGE_PERIOD, DOPPLER, MIN_SNR_DB, demodulate, dopplerFrame, breathing,
  makeChirp, rangeStep, tonePower, pickCarrier,
} from './dsp.js';

const LEVEL = 0.2;
const SWEEP = [17500, 18000, 18500, 19000, 19500, 20000, 20500, 21000, 21500];
// Limit: speaker-to-mic distance not measured, so ranges read short by up to half of it; set after the tape check.
const DIRECT_PATH_M = 0;

const $ = (id) => document.getElementById(id);
const say = (text) => { $('status').textContent = text; };
const mode = () => document.querySelector('input[name=mode]:checked').value;
const canvas = (name) => $(name).querySelector('canvas');

let session = null;

function stop(message) {
  const s = session;
  session = null;
  if (message) say(message);
  if (!s) return;
  const now = s.ctx.currentTime;
  s.out.gain.setValueAtTime(1, now);
  s.out.gain.linearRampToValueAtTime(0, now + 0.05);
  s.stream?.getTracks().forEach((t) => t.stop());
  setTimeout(() => s.ctx.close(), 100);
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
  if (!s.sound) return;
  const { node, gain } = s.sound, now = s.ctx.currentTime;
  gain.gain.cancelScheduledValues(now);
  gain.gain.setValueAtTime(gain.gain.value, now);
  gain.gain.linearRampToValueAtTime(0, now + 0.05);
  node.stop(now + 0.06);
  s.sound = null;
}

function record(s, length) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The mic is not delivering audio.')), length / s.ctx.sampleRate * 1000 + 5000);
    s.rec = { data: new Float32Array(length), at: 0, done: (data) => { clearTimeout(timer); resolve(data); } };
  });
}

async function start() {
  stop();
  const s = session = { ctx: new AudioContext({ sampleRate: 48000 }) };
  s.out = s.ctx.createGain();
  s.out.connect(s.ctx.destination);
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
    });
    if (session !== s) return stream.getTracks().forEach((t) => t.stop());
    s.stream = stream;
    const fs = s.ctx.sampleRate;
    // the context is always 48000; a slow mic (a Bluetooth headset, say) is only visible on its track
    const micRate = stream.getAudioTracks()[0].getSettings().sampleRate;
    if (micRate < 44100) {
      return stop(`The mic records at ${micRate} Hz, so it cannot hear tones above ${micRate / 2} Hz. `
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
    const forced = ['echoCancellation', 'noiseSuppression', 'autoGainControl'].filter((k) => settings[k]);
    s.warning = forced.length ? ` The browser kept ${forced.join(', ')} on, which can remove the tone.` : '';

    say(`Self-test: stay quiet for a few seconds.${s.warning}`);
    await record(s, Math.round(0.3 * fs));
    if (session !== s) return;
    const recording = record(s, Math.round((1 + SWEEP.length * 0.5 + 0.8) * fs));
    SWEEP.forEach((f, i) => {
      const osc = new OscillatorNode(s.ctx, { frequency: f });
      play(s, osc, s.ctx.currentTime + 1.2 + i * 0.5, 0.4);
    });
    const data = await recording;
    if (session !== s) return;
    const result = pickCarrier(data, fs, SWEEP, fs);
    const snr = Math.round(result.snrDb);
    if (!result.ok) {
      return stop(`The mic can't hear the tone (${snr} dB over the noise, ${MIN_SNR_DB} needed). `
        + `Turn off audio enhancements and raise the volume, then press Start again.${s.warning}`);
    }
    s.fc = result.freq;
    s.passed = `Self-test passed: ${(s.fc / 1000).toFixed(1)} kHz, ${snr} dB over the noise, ${fs} Hz audio.${s.warning}`;
    startMode(s);
  } catch (err) {
    if (session === s) stop(`Could not start: ${err.message}`);
  }
}

function startMode(s) {
  silence(s);
  const fs = s.ctx.sampleRate, name = mode();
  s.mode = name;
  s.rangeStatus = null;
  s.lost = false;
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
  const c = canvas(name), g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);

  let node;
  if (name === 'range') {
    s.tx = makeChirp(fs);
    const buffer = s.ctx.createBuffer(1, s.tx.length, fs);
    buffer.copyToChannel(s.tx, 0);
    node = new AudioBufferSourceNode(s.ctx, { buffer, loop: true });
  } else {
    node = new OscillatorNode(s.ctx, { frequency: s.fc });
  }
  s.sound = { node, gain: play(s, node, s.ctx.currentTime) };
  say(`${s.passed} Keep still for a moment.`);
}

function diagnose(s, channels) {
  const fs = s.ctx.sampleRate;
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
  diagnose(s, channels);
  if (s.skip > 0) { s.skip -= x.length; return; }
  if (s.mode === 'range') onRange(s, x);
  else onTone(s, x);
}

function scroll(c, step) {
  const g = c.getContext('2d');
  g.drawImage(c, -step, 0);
  g.clearRect(c.width - step, 0, step, c.height);
  return g;
}

function dot(g, x, y, excessDb) {
  g.fillStyle = `rgba(255,255,255,${Math.min(1, 0.25 + excessDb / 30)})`;
  g.fillRect(x, y - 1.5, 3, 3);
}

function onTone(s, x) {
  const raw = new Float32Array(s.raw.length + x.length);
  raw.set(s.raw);
  raw.set(x, s.raw.length);
  const bb = demodulate(raw, s.ctx.sampleRate, s.fc, s.n0);
  s.raw = raw.slice(bb.consumed);
  s.n0 += bb.consumed;
  s.re.push(...bb.re);
  s.im.push(...bb.im);
  if (s.mode === 'breathing') {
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
  while (s.re.length >= 256) {
    onFrame(s, dopplerFrame(s.re.slice(0, 256), s.im.slice(0, 256), bb.rate, s.fc, s.calib && s.frames >= 64 ? s.calib : null), bb.rate);
    s.re.splice(0, 32);
    s.im.splice(0, 32);
  }
}

function onFrame(s, frame, rate) {
  if (frame.carrierDb < DOPPLER.minCarrierDb) {
    s.slow = { re: [], im: [], r: 0, i: 0, n: 0, fresh: 0 };
    say("The mic can't hear the tone any more. Raise the volume, then press Start again.");
    s.lost = true;
    if (s.mode === 'doppler') scroll(canvas('doppler'), 3);
    else canvas('breathing').getContext('2d').clearRect(0, 0, 900, 400);
    return;
  }
  if (s.lost) { s.lost = false; say(s.passed); }
  if (s.mode === 'doppler') {
    // the first frames after the settle time measure the still room, bin by bin
    if (s.frames++ < 64) {
      s.calib = s.calib ? s.calib.map((v, i) => Math.max(v, frame.power[i])) : frame.power;
      if (s.frames === 64) say(`${s.passed} Ready: wave or push your hand.`);
      return;
    }
    const c = canvas('doppler'), g = scroll(c, 3);
    const vmax = DOPPLER.maxHz * C / (2 * s.fc);
    g.fillStyle = '#444';
    g.fillRect(c.width - 3, c.height / 2, 3, 1);
    for (const h of frame.hits) dot(g, c.width - 3, c.height / 2 * (1 - h.velocity / vmax), h.excessDb);
    $('doppler-caption').textContent = `Velocity over time, top ${vmax.toFixed(1)} m/s toward the laptop, `
      + `bottom ${vmax.toFixed(1)} m/s away. Slower than about ${(DOPPLER.guardHz * C / (2 * s.fc)).toFixed(2)} m/s does not show.`;
    return;
  }
  const slow = s.slow;
  if (slow.fresh < 20) return;
  slow.fresh = 0;
  const extra = slow.re.length - 600;
  if (extra > 0) { slow.re.splice(0, extra); slow.im.splice(0, extra); }
  drawBreathing(s, breathing(slow.re, slow.im, rate / 50), slow.re.length / (rate / 50));
}

function drawBreathing(s, result, seconds) {
  const c = canvas('breathing'), g = c.getContext('2d');
  g.clearRect(0, 0, c.width, c.height);
  if (result.bpm === null) {
    say(result.reason === 'collecting'
      ? `${s.passed} Collecting: ${Math.floor(seconds)} of 20 seconds. Sit still.`
      : `${s.passed} No breathing figure: ${result.reason}.`);
    return;
  }
  say(`${s.passed} ${result.bpm.toFixed(0)} breaths per minute.`);
  const top = Math.max(...result.wave.map(Math.abs));
  result.wave.forEach((v, i) => dot(g, i / 600 * c.width, c.height / 2 * (1 - 0.9 * v / top), 30));
}

function onRange(s, x) {
  for (let i = 0; i < x.length;) {
    const take = Math.min(x.length - i, RANGE_PERIOD - s.fill);
    s.segment.set(x.subarray(i, i + take), s.fill);
    s.fill += take;
    i += take;
    if (s.fill < RANGE_PERIOD) return;
    s.fill = 0;
    const r = rangeStep(s.range, s.segment, s.tx, s.ctx.sampleRate, DIRECT_PATH_M);
    s.range = r.state;
    if (r.status !== s.rangeStatus) {
      s.rangeStatus = r.status;
      say(`${s.passed} ${{
        'no-signal': "Range: the mic can't pick out the chirp. Raise the volume.",
        locking: 'Range: finding the direct sound from the speakers.',
        calibrating: 'Range: keep still, learning the room.',
        live: `Range: ready, ${RANGE.min} to ${RANGE.max} m. Move your hand.`,
      }[r.status]}`);
    }
    const c = canvas('range'), g = scroll(c, 3);
    for (const h of r.hits) dot(g, c.width - 3, c.height * (1 - h.range / RANGE.max), h.excessDb);
  }
}

$('start').addEventListener('click', start);
for (const radio of document.querySelectorAll('input[name=mode]')) {
  radio.addEventListener('change', () => {
    for (const name of ['doppler', 'breathing', 'range']) $(name).hidden = name !== mode();
    if (session?.mode) {
      startMode(session);
    }
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden && session) stop('Stopped because the page was hidden. Press Start again.');
});

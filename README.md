# laptop sonar

I was bored and hacked this together. It uses your laptop's own speakers and mic as a sonar: a near ultrasound tone and chirps go out, the mic listens to what comes back, and it draws what moves. No camera. The audio stays on your machine and nothing is sent anywhere.

## Run it

    python -m http.server 8765 --bind 127.0.0.1

Open http://127.0.0.1:8765/ in Chrome, press Start, allow the mic. Add `?demo` to the address for a screen with a simulated signal, no mic or sound needed. It is labelled SIMULATED SIGNAL on screen.

## Files

* dsp.js: all the signal maths
* dsp.test.js and the other *.test.js: checks on simulated echoes, run with `node --test`
* demo.js: the simulated signal for ?demo
* view.js: screen geometry and wording
* worklet.js: hands raw mic samples to the page
* app.js: audio, start up check, the four tabs, drawing
* index.html: the one screen

## The tabs

* Range: works at about arm's length.
* Doppler: works best of the four. Shows how fast things move toward or away from you.
* Breathing: flaky. Sometimes it finds a chest, sometimes it doesn't.
* All: shows everything at once. The WALL label is a guess from distance and steadiness.

## Warnings

* Do not run it near dogs, cats or other pets. The tone is above human hearing but animals can hear it and it may bother or hurt them.
* Keep the volume low.
* Do not run it near babies or sensitive people.
* Test with headphones off.
* It makes your speakers play a tone, so don't leave it running.
* I only tested it on one laptop (Windows, Chrome). Your results will vary.
* It is a hobby hack, not a safety or medical device. The breathing numbers are not medical.

// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// What Meetings (meetings.js) records from: the microphone and, when asked, the sound of a
// shared tab or screen, mixed through Web Audio; the level of each while it records; and
// the room left in this site's storage. The behaviour and the words are those of `inga
// serve`'s Meetings page (crates/inga-server/webui/js/meetings.js and waveform.js), whose
// files are parts of one classic script assembled by a build: this page has no build step
// and loads modules, so the two cannot share a file.

import { To16k } from "./resample.js";

// The gains of the two sources, as the server's page has them. Not measured yet
// (2026-12-23): a real call in Chrome and Edge would set them (group B of
// docs/todo/real-world-checks.md).
const GAIN = { mic: 1, call: 1 };

// Bytes of a second of the recording as it is kept: 16 kHz, 16-bit, mono.
const BYTES_PER_SECOND = 32000;
// Room left free for the transcript, its minutes and the last piece of a recording: a
// recording stops before it. A chosen margin, not a measured one (2026-12-23): an hour's
// transcript is under 100 KiB; the last piece, up to 30 seconds, is 0.9 MiB.
export const SPACE_KEPT = 4 << 20;

// The rate of what is recorded: Whisper's.
export const RATE = 16000;

// The microphone, its echo and its noise taken out by the browser.
export function openMicrophone(md = navigator.mediaDevices) {
  return md.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
}

// A recorder on `ctx`: what is connected to `node` comes to `take` as 16 kHz samples (a
// copy), `size` frames of the context at a time, one change of rate for the whole recording
// (its end() at close: the last samples). Its output is silent. {node, close()}.
export function createRecorder(ctx, size, take) {
  const node = ctx.createScriptProcessor(size, 1, 1), mute = ctx.createGain(), down = new To16k(ctx.sampleRate);
  mute.gain.value = 0;
  node.connect(mute);
  mute.connect(ctx.destination);
  node.onaudioprocess = (e) => take(new Float32Array(down.push(e.inputBuffer.getChannelData(0))));
  return {
    node,
    close() {
      node.onaudioprocess = null;
      take(new Float32Array(down.end()));
      node.disconnect();
      mute.disconnect();
    },
  };
}

// Whether this browser shares a tab's sound: Chrome and Edge (109 and later) know the
// `suppressLocalAudioPlayback` constraint; Firefox and Safari share a screen without
// sound, and a phone's browser shares nothing.
export function canShareSound(md = globalThis.navigator?.mediaDevices) {
  if (!md?.getDisplayMedia) return false;
  try {
    return !!md.getSupportedConstraints?.().suppressLocalAudioPlayback;
  } catch {
    return false;
  }
}

// The shared tab's or screen's sound: {stream}, or {why: [i18n key, ...arguments]}. The
// picture, which browsers require, stops at once.
export async function shareSound(md = navigator.mediaDevices) {
  let shared;
  try {
    shared = await md.getDisplayMedia({ video: true, audio: { suppressLocalAudioPlayback: false }, systemAudio: "include",
      preferCurrentTab: false, selfBrowserSurface: "exclude", surfaceSwitching: "include" });
  } catch (e) {
    return { why: e?.name === "NotAllowedError" ? ["mt.call.cancel"] : ["mt.call.failed", e?.message ?? e] };
  }
  for (const tr of shared.getVideoTracks()) tr.stop();
  const audio = shared.getAudioTracks();
  return audio.length ? { stream: new MediaStream(audio) } : { why: ["mt.call.noaudio"] };
}

// Free bytes in this site's storage, or null when the browser does not say.
export async function spaceLeft(storage = globalThis.navigator?.storage) {
  try {
    const e = await storage?.estimate?.();
    return e?.quota ? Math.max(0, e.quota - (e.usage || 0)) : null;
  } catch {
    return null;
  }
}

// The whole minutes of recording that `free` bytes hold.
export function minutesOf(free) {
  return Math.floor(Math.max(0, free - SPACE_KEPT) / (60 * BYTES_PER_SECOND));
}

// Whether `free` bytes have no room for one more window of `secs` seconds.
export function noRoom(free, secs) {
  return free != null && free < SPACE_KEPT + secs * BYTES_PER_SECOND;
}

// A level (a root mean square, 0 to 1) from which a source is heard, as the server's page.
const HEARD = 0.01;
// What a source's line says: `peak` the loudest level so far, `rms` the level now.
export function levelKey(peak, rms, secs, call) {
  if (peak >= HEARD) return rms >= HEARD ? "mt.lvl.heard" : "mt.lvl.quiet";
  return (call ? "mt.lvl.call." : "mt.lvl.mic.") + (secs > 2 ? "silent" : "wait");
}

// A source (`which`: "mic" or "call") joined to the recorder `into` of `ctx` through its
// gain, with its level drawn in `box`. `ended` is called once when the browser ends it (the
// sharing stopped from the browser's bar, the microphone unplugged). {close()}: its tracks
// stopped, its level removed.
export function openSource({ ctx, into, stream, which, box, t, ended }) {
  const src = ctx.createMediaStreamSource(stream), gain = ctx.createGain(), an = ctx.createAnalyser();
  gain.gain.value = GAIN[which];
  an.fftSize = 1024;
  src.connect(gain);
  gain.connect(into);
  src.connect(an);

  const call = which === "call";
  const el = document.createElement("div");
  el.className = "mt-level";
  el.dataset.source = which;
  el.setAttribute("role", "group");
  const name = document.createElement("b");
  const canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  const line = document.createElement("p");
  line.className = "meta";
  line.setAttribute("role", "status");
  el.append(name, canvas, line);
  box.append(el);

  const samples = new Float32Array(an.fftSize), levels = [], t0 = performance.now();
  let peak = 0, said = "";
  const step = () => {
    an.getFloatTimeDomainData(samples);
    let sum = 0;
    for (const v of samples) sum += v * v;
    const rms = Math.sqrt(sum / samples.length);
    peak = Math.max(peak, rms);
    // Written only when it changes (a live region is read out each time), the page's
    // language included.
    const key = levelKey(peak, rms, (performance.now() - t0) / 1000, call), text = t(key);
    if (text !== said) {
      said = text;
      line.textContent = text;
      line.classList.toggle("err", key.endsWith(".silent"));
      name.textContent = t(call ? "mt.lvl.call" : "mt.lvl.mic");
      el.setAttribute("aria-label", name.textContent);
    }
    levels.push(rms);
    draw(canvas, levels);
  };
  step();
  const timer = setInterval(step, 50);
  const onEnded = () => ended(which);
  for (const tr of stream.getAudioTracks()) tr.addEventListener("ended", onEnded);

  return {
    close() {
      clearInterval(timer);
      for (const node of [src, gain, an]) node.disconnect();
      for (const tr of stream.getTracks()) {
        tr.removeEventListener("ended", onEnded);
        tr.stop();
      }
      el.remove();
    },
  };
}

// The last levels as bars, the newest on the right.
export function draw(canvas, levels) {
  const dpr = window.devicePixelRatio || 1, w = Math.round(canvas.clientWidth * dpr), h = Math.round(canvas.clientHeight * dpr);
  const bar = Math.max(2, Math.round(3 * dpr)), gap = Math.max(1, Math.round(dpr)), n = Math.floor(w / (bar + gap));
  // A view hidden has no width: the last few seconds are kept for when it shows.
  levels.splice(0, Math.max(0, levels.length - (n || 200)));
  if (!w || !h) return;
  if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
  const g = canvas.getContext("2d"), css = getComputedStyle(canvas);
  g.clearRect(0, 0, w, h);
  g.fillStyle = css.getPropertyValue("--line");
  g.fillRect(0, Math.floor(h / 2), w, Math.max(1, Math.round(dpr)));
  g.fillStyle = css.getPropertyValue("--accent");
  levels.forEach((l, i) => {
    // On a square-root scale: speech's quiet parts still show.
    const half = Math.max(dpr, Math.min(1, Math.sqrt(l * 4)) * (h / 2));
    g.fillRect(w - (levels.length - i) * (bar + gap), h / 2 - half, bar, 2 * half);
  });
}

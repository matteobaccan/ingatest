// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// Reading an answer aloud with Inga's own Piper voice, in the browser, with no server: the
// worker (worker.js) runs crates/inga-wasm's PiperVoice (Piper's VITS engine and Inga's
// Italian text-to-phoneme converter, on the same SIMD128 kernels as the models) and keeps
// the voice's two files in OPFS (voices/), downloaded once on the user's click after the
// size is said. This module is the page's side: the voice's name and size, the question
// before the download, the text an answer is read from, and the playback. The spoken
// conversation (talk.js) reads with the same pieces, a sentence at a time.

export const VOICE = {
  // The file's name in OPFS, the readable name the page shows, its size (the .onnx and its
  // JSON, 64 MiB: the download says the exact figure as it goes), its licence.
  name: "piper-giorgio",
  label: "Giorgio",
  bytes: 64 * 1048576,
  url: "https://huggingface.co/kirys79/piper_italiano/resolve/main/Giorgio/giorgio-epoch=5028-step=1098436",
  // The languages it reads (ISO 639-1).
  langs: ["it"],
};

// The voices, and the one that reads `lang` aloud, or null: the one place that chooses.
const VOICES = [VOICE];
export const voiceFor = (lang) => VOICES.find((v) => v.langs.includes(lang)) ?? null;

// The text of an answer to read: its markdown without the marks that are not words (code
// blocks are skipped, links keep their text, emphasis marks go).
export function speakable(md) {
  return String(md ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[*_~>|]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

// The sentences of a text that arrives in pieces, each given to `say` as it ends, ready to
// be read (speakable); code blocks are left out. A sentence longer than LONG characters is
// cut at its last comma, so the first sound does not wait for its end. {push(text), end()}.
const LONG = 200;
export function createSentences(say) {
  let buf = "", code = false;
  const give = (raw) => {
    const words = speakable(raw);
    if (/[\p{L}\p{N}]/u.test(words)) say(words); // marks alone have no sound
  };
  const cut = (n) => {
    give(buf.slice(0, n));
    buf = buf.slice(n);
  };
  function push(text) {
    buf += text;
    for (;;) {
      const fence = buf.indexOf("```");
      if (code) {
        if (fence < 0) return void (buf = buf.slice(-2));
        buf = buf.slice(fence + 3);
        code = false;
        continue;
      }
      const part = fence < 0 ? buf : buf.slice(0, fence);
      // Past the number of a list's item, whose dot ends nothing.
      const from = /^\s*\d+\.[ \t]/.exec(part)?.[0].length ?? 0;
      const m = /[.!?…。！？]+["'”’»)\]]*\s|\n/.exec(part.slice(from));
      if (m) cut(from + m.index + m[0].length);
      else if (fence >= 0) {
        cut(fence);
        buf = buf.slice(3);
        code = true;
      } else if (part.length > LONG && part.lastIndexOf(", ") > 0) cut(part.lastIndexOf(", ") + 2);
      else return;
    }
  }
  function end() {
    if (!code) give(buf);
    buf = "";
    code = false;
  }
  return { push, end };
}

// Plays the speech `m` (the worker's: samples, rate) on `ctx` from `at` seconds; `ended` is
// called at its end, not when it is stopped. {stop()}: stops it, returns the second it was at.
export function playSpeech(ctx, m, ended, at = 0) {
  const buf = ctx.createBuffer(1, m.samples.length, m.rate);
  buf.copyToChannel(m.samples, 0);
  const source = ctx.createBufferSource(), t0 = ctx.currentTime;
  source.buffer = buf;
  source.connect(ctx.destination);
  source.onended = () => ended();
  source.start(0, at);
  return {
    stop() {
      source.onended = null;
      try {
        source.stop();
      } catch {}
      source.disconnect();
      return Math.min(buf.duration, at + ctx.currentTime - t0);
    },
  };
}

// `send(message)` posts to the worker; `ui` has t, ask, status and the two callbacks of the
// page: `busy(text)` while something runs, `idle()` when it ends.
export function createReader({ send, ui }) {
  let stored = null; // whether the voice is in OPFS: null until the worker says
  let playing = null; // {button, ctx, sound}
  let pending = null; // {id, button, resolve, reject}
  let nextId = 0;
  let known = null; // resolves when the worker has said whether the voice is stored

  const label = (b, key) => {
    b.title = ui.t(key, VOICE.label);
    b.setAttribute("aria-label", b.title);
    b.dataset.state = key;
  };

  function stop() {
    if (!playing) return;
    const p = playing;
    playing = null;
    p.sound.stop();
    p.ctx.close().catch(() => {});
    label(p.button, "voice.read");
  }

  function play(button, m) {
    const ctx = new AudioContext({ sampleRate: m.rate });
    playing = { button, ctx, sound: playSpeech(ctx, m, stop) };
    label(button, "voice.stop");
    ui.status(ui.t("voice.speaking", VOICE.label, ui.num(m.audio, 1), ui.num(m.secs, 1)));
  }

  // The worker's word on the voice: `voice` (stored or not) and `speech` (samples). An
  // error while a speech or a download is pending ends it (worker's "error" message).
  function onMessage(m) {
    if (m.type === "voice") {
      stored = m.stored;
      known?.();
      known = null;
      if (m.stored) pending?.download?.(true);
      return true;
    }
    if (m.type === "speech" && pending?.id === m.id) {
      const p = pending;
      pending = null;
      ui.idle();
      play(p.button, m);
      return true;
    }
    if (m.type === "error" && pending) {
      const p = pending;
      pending = null;
      p.download?.(false);
      if (p.button) label(p.button, "voice.read");
      ui.idle();
      return false; // the page shows the error itself
    }
    return false;
  }

  // Whether the voice is stored on this device.
  async function isStored() {
    if (stored == null) await new Promise((resolve) => ((known = resolve), send({ type: "voice-state", name: VOICE.name })));
    return stored;
  }
  // Its download, once agreed to; false when it failed (the page shows the error).
  async function fetchVoice(button = null) {
    const done = new Promise((resolve) => (pending = { button, download: resolve }));
    send({ type: "voice-download", name: VOICE.name, onnx: VOICE.url + ".onnx", json: VOICE.url + ".json" });
    const ok = await done;
    if (pending?.download) pending = null;
    return ok;
  }

  // The button of an answer: reads `text` aloud, or stops the reading.
  async function read(button, text) {
    if (playing) {
      const same = playing.button === button;
      stop();
      if (same) return;
    }
    if (pending) return;
    const words = speakable(text);
    if (!words) return;
    // Never downloads unasked: the size is said first, then the click decides.
    if (!(await isStored())) {
      const said = ui.size1(VOICE.bytes);
      const ok = await ui.ask({
        title: ui.t("voice.get.t", VOICE.label),
        message: ui.t("voice.get", VOICE.label, said),
        ok: ui.t("voice.get.ok", said),
        cancel: ui.t("ask.cancel"),
      });
      if (!ok) return;
      ui.busy(ui.t("voice.downloading", VOICE.label));
      if (!(await fetchVoice(button))) return;
    }
    const id = ++nextId;
    pending = { id, button };
    label(button, "voice.working");
    ui.busy(ui.t("voice.working", VOICE.label));
    send({ type: "voice-speak", id, name: VOICE.name, label: VOICE.label, text: words, speed: 1, seed: 1 });
  }

  return { read, stop, onMessage, isStored, fetchVoice, label };
}

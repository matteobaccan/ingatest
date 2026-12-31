// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// The rules of a spoken conversation (talk.js) that need no browser: when the person starts
// and ends speaking, what is noise, what is the page's own voice, how the models share the
// memory. The rules of a turn are those of `inga serve`'s voice mode
// (crates/inga-server/webui/js/voice.js), whose file is a part of one classic script.
// Design: docs/superpowers/specs/2026-12-25-browser-voice-chat-design.md.

import { RATE } from "./capture.js";

// Speech starts after `startMs` above the threshold, a dip taking away half of its length (two
// syllables have one between them), and ends after `endMs` below it, where less than `againMs`
// of sound (a click, a breath) is not speech again; `preMs` before its start are kept; at most
// `maxMs`, Whisper's window. The threshold is `ratio` times the room's level, at least `min`
// (an RMS level); `over` times that, and at least `over` times `minOver`, while the page
// speaks, for the echo the browser leaves. Less than `voicedMs` of voice is noise. The room's
// level is what a tenth of the last `roomMs` stays under (speech has gaps).
// A phone's gain goes up when the voice stops and its noise suppression opens and closes on
// it, so the room is silent and loud by turns: a turn also needs `above` times what most
// (`most`) of the last `roomMs` outside a turn stayed under, and it is over below `voice`
// times the turn's own voice. The numbers are choices held by the synthetic sounds of
// crates/inga-wasm/tests/talk.mjs (2026-12-31), not measured on recordings: group E of
// docs/todo/real-world-checks.md.
export const VAD = { startMs: 250, endMs: 800, againMs: 96, preMs: 300, maxMs: 30000, min: 0.004, ratio: 3, over: 2, minOver: 0.01, voicedMs: 500, roomMs: 3000,
  above: 1.5, most: 0.8, voice: 0.3,
  // What is kept outside a turn, for one closed by hand; a sound over `faintMin` and under the
  // threshold for `faintMs` is said, at most every `faintAgainMs`.
  keepMs: 10000, faintMin: 0.0015, faintMs: 600, faintAgainMs: 10000 };
const FRAME = 512; // 32 ms at 16 kHz

export const join = (parts) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};

// The level that the share `q` of `l` stays under; 0 for none.
const share = (l, q) => (l.length ? [...l].sort((a, b) => a - b)[Math.min(l.length - 1, Math.floor(l.length * q))] : 0);

// The detector. `push(samples, speaking)` takes 16 kHz samples as they come (`speaking`: the
// page is talking) and returns what happened, in order: {type: "start"}, {type: "noise"},
// {type: "faint"} (a sound too low for a turn), {type: "end", samples, silence, by}
// (`silence`: the milliseconds waited after the last word; `by`: "silence", or "limit" at
// `maxMs`). `finish()`: the person says the turn is over: its end (`by`: "hand"), whatever
// the levels, or null when nothing was heard. `noise()`: the last turn had no words: if it
// ran to `maxMs` without a pause, its level is the room's. `level()`: the last frame's, 0 to 1 on a scale where the threshold is
// a quarter. `stats()`: levels and counts, for the diagnosis.
export function createTurns() {
  const ms = (FRAME * 1000) / RATE;
  const most = Math.round(VAD.roomMs / ms), pre = Math.ceil(VAD.preMs / ms), kept = Math.floor(VAD.keepMs / ms);
  const counts = { opened: 0, silence: 0, limit: 0, hand: 0, noise: 0 };
  let rest = new Float32Array(0), room = [], idle = [], level = 0, now = 0, peak = 0, start = 0, end = 0, faintAt = -Infinity, clock = 0;
  let before, run, rec, voiced, silent, again, voice, faint, last = [];
  clear();

  // Nothing being heard: `before` holds the last frames, `run` the levels since a possible
  // start; in a turn, `voice` holds the levels of its loud frames.
  function clear() {
    [before, run, rec, voiced, silent, again, voice, faint] = [[], [], null, 0, 0, 0, [], 0];
  }
  const learn = (levels) => (idle = [...idle, ...levels].slice(-most));

  function close(by, out) {
    const e = voiced < VAD.voicedMs && by !== "hand" ? { type: "noise" } : { type: "end", samples: join(rec), silence: silent, by };
    counts[e.type === "noise" ? "noise" : by]++;
    // Only what never paused may be the room's: a voice misheard once must be heard again.
    last = by === "limit" ? voice : [];
    clear();
    out.push(e);
  }

  function frame(x, speaking, out) {
    let sum = 0;
    for (const v of x) sum += v * v;
    const rms = (now = Math.sqrt(sum / x.length));
    peak = Math.max(peak, rms);
    clock += ms;
    room.push(rms);
    if (room.length > most) room.shift();
    // Until the window is full, the room is taken as quiet: the first word is not its level.
    const quiet = room.length < most ? 0 : share(room, 0.1);
    const least = Math.max(speaking ? VAD.minOver : VAD.min, quiet * VAD.ratio) * (speaking ? VAD.over : 1);
    // Half a second of the room at least, to say what most of it is.
    start = Math.max(least, idle.length * ms < 500 ? 0 : VAD.above * share(idle, VAD.most));
    end = Math.max(start, VAD.voice * share(voice, 0.5));
    level = Math.min(1, rms / (4 * (rec ? end : start)));
    if (!rec) return waiting(x, rms, speaking, out);
    rec.push(x);
    if (rms > end) {
      voice.push(rms);
      voiced += ms;
      again += ms;
    } else again = 0;
    silent = again >= VAD.againMs ? 0 : silent + ms;
    if (silent >= VAD.endMs) {
      // What came after the last word is the room.
      if (!speaking) learn(room.slice(-Math.ceil(silent / ms)));
      close("silence", out);
    } else if (rec.length * ms >= VAD.maxMs) close("limit", out);
  }
  function waiting(x, rms, speaking, out) {
    before.push(x);
    if (before.length > kept) before.shift();
    const loud = rms > start;
    if (loud || voiced) run.push(rms);
    else if (!speaking) learn([rms]);
    voiced = loud ? voiced + ms : Math.max(0, voiced - ms / 2);
    if (voiced >= VAD.startMs) {
      const from = before.slice(-(run.length + pre)), levels = run.filter((v) => v > start);
      clear();
      [rec, voice, voiced] = [from, levels, levels.length * ms];
      counts.opened++;
      return out.push({ type: "start" });
    }
    if (!voiced && run.length) {
      if (!speaking) learn(run);
      run = [];
    }
    faint = !loud && rms > Math.max(VAD.faintMin, share(room, 0.1) * VAD.ratio, share(idle, 0.5) * VAD.above) ? faint + ms : Math.max(0, faint - ms / 4);
    if (faint >= VAD.faintMs && !speaking && clock - faintAt >= VAD.faintAgainMs) {
      [faint, faintAt] = [0, clock];
      out.push({ type: "faint" });
    }
  }

  return {
    push(samples, speaking = false) {
      const out = [], all = join([rest, samples]);
      let at = 0;
      for (; at + FRAME <= all.length; at += FRAME) frame(all.slice(at, at + FRAME), speaking, out);
      rest = all.slice(at);
      return out;
    },
    finish() {
      // Some sound at least: a microphone shut gives zeros.
      if (!rec && !before.some((x) => x.some((v) => Math.abs(v) > 1e-3))) return null;
      const out = [];
      rec ??= before;
      close("hand", out);
      return out[0];
    },
    noise() {
      learn(last);
    },
    // What was being heard is dropped; the room's level stays.
    reset() {
      clear();
      [rest, level] = [new Float32Array(0), 0];
    },
    level: () => level,
    stats: () => ({ floor: room.length ? share(room, 0.1) : 0, level: now, peak, start, end, ...counts }),
  };
}

// How much the voice slows the answer: the time between two words while a sentence's sound is
// being made, against the others'. `piece(now, making)` for each word; `slower()`: the speed
// lost, 0 to 1, or null with fewer than 5 of either.
export function createPace() {
  const time = [0, 0], n = [0, 0];
  let last = null;
  return {
    piece(now, making) {
      // A gap the voice worked in only a part of tells nothing.
      if (last && last.making === making) (time[+making] += now - last.now), n[+making]++;
      last = { now, making };
    },
    slower() {
      if (n[0] < 5 || n[1] < 5) return null;
      return Math.max(0, 1 - time[0] / n[0] / (time[1] / n[1]));
    },
  };
}

// What Whisper writes on noise or silence: a short turn that says only this is noise.
const HABITS = [/^(grazie|grazie a tutti|grazie per la visione|thank you|thanks|thank you for watching|thanks for watching|you|merci|danke|gracias|obrigad[oa])[.!]*$/i,
  /^(sottotitoli|subtitles|sous-titr|untertitel|subt[ií]tulos|legendas)\b/i, /amara\.org/i];

// Whether the text `heard` ({text, no_speech}) of `secs` seconds is noise. `byHand`: the
// person closed the turn, so any word is theirs.
export function isNoise(heard, secs, byHand = false) {
  const text = heard.text.trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return true;
  return !byHand && (heard.no_speech >= 0.6 || (secs < 3 && HABITS.some((r) => r.test(text))));
}

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Whether `text`, heard while the page read `said`, is the page's own voice: three words or
// more, most of them (two in three) among those just read. A choice, not measured.
export function isEcho(text, said) {
  const heard = words(text), read = new Set(words(said));
  return heard.length >= 3 && heard.filter((w) => read.has(w)).length * 3 >= heard.length * 2;
}

// Whether `text` starts with `question` (its first twelve words): the fault "the answer
// repeats the question", told in the reports without either text.
export function repeats(question, text) {
  const q = words(question).slice(0, 12);
  return q.length > 0 && q.every((w, i) => w === words(text)[i]);
}
// Whether the question is anywhere in `text` (a reasoning that quotes it).
export function quotes(question, text) {
  const q = words(question).slice(0, 12);
  return q.length > 0 && ` ${words(text).join(" ")} `.includes(` ${q.join(" ")} `);
}

// The language of a turn of `secs` seconds: a short one is too little to tell, so it takes
// `before`, the last one's; "" lets Whisper detect it.
export const askLanguage = (chosen, before, secs) => chosen || (secs < 2 ? before : "") || "";
// The language kept of what was heard: a doubtful one does not replace the last.
export const keepLanguage = (heard, before) => (before && heard.language_prob < 0.5 ? before : heard.language);

// Whether Whisper and the voice take turns in memory, or stay together (false): in turns on
// a phone, where the browser reports 4 GB or less, or under a memory limit below 1 GiB. The
// limits are choices, not measured (2026-12-25).
export const inTurns = ({ phone, deviceMemory, budget }) => !!phone || (deviceMemory ?? 8) <= 4 || (budget ?? Infinity) < 2 ** 30;

export const isTiny = (m) => m.label === "Tiny";

// The Whisper models offered for a conversation, the default first, and the one chosen at the
// start: the person's own choice (`saved`), else one already stored (`chosen`, that of
// Meetings, before the largest), else the default. None is called recommended: Small
// understands best and takes four times as long as Base (the design's §10, 2026-12-25); Tiny
// is offered as the smaller one, and the page says how much it misses (`isTiny`): 49 % of
// the words wrong on 100 Italian voices, Base 29 %, natively. A phone's speed and memory
// with Base, and threads, not measured: group E of docs/todo/real-world-checks.md.
// `models`: from the smallest to the largest, {name}; `stored`: the names stored.
export function whispers({ models, phone, turns, stored, chosen, saved }) {
  const [tiny, base, small] = models;
  const offer = phone || turns ? [base, tiny] : [base, small];
  for (const m of models) if (stored.includes(m.name) && !offer.includes(m)) offer.push(m);
  const find = (name) => offer.find((m) => m.name === name);
  const have = [chosen, ...models.map((m) => m.name).reverse()].filter((n) => stored.includes(n));
  return { offer, pick: find(saved) ?? find(have[0]) ?? offer[0] };
}

// The last answer's words as Whisper's prompt (names come out better, but it can repeat
// them) and a beam for turns under BEAM_SECONDS: both off, not measured (2026-12-25, group E
// of docs/todo/real-world-checks.md). The page's address turns them on for a measure:
// `?talk_prompt=1`, `?talk_beam=3`; and `?talk_margin=2`: Whisper reads the turn and two
// seconds more, not its 30 (`debug.whisper_margin` of `inga`).
const BEAM_SECONDS = 10;
export function hearing(search, answer, secs) {
  const q = new URLSearchParams(search), beam = Math.min(8, Number.parseInt(q.get("talk_beam"), 10) || 1);
  const margin = Number.parseInt(q.get("talk_margin"), 10);
  return { ...(margin >= 0 ? { margin } : {}), prompt: q.get("talk_prompt") === "1" ? answer.slice(-200) : "", beam: secs < BEAM_SECONDS ? Math.max(1, beam) : 1 };
}

// What the model is told for an answer that is read aloud: the language, few plain sentences.
export function spokenPrompt(lang) {
  if (lang === "it") return "La persona ti sta parlando in italiano e la risposta le viene letta ad alta voce. Rispondi in italiano, in poche frasi semplici, senza elenchi, tabelle o simboli.";
  return `The person is speaking ${languageName(lang, "en")} to you and hears the answer. Answer in ${languageName(lang, "en")}, in a few plain sentences, without lists, tables or symbols.`;
}

// "Italian", "italiano": the language `code` in the page's language, or the code.
export function languageName(code, page) {
  try {
    return new Intl.DisplayNames([page], { type: "language" }).of(code) || code;
  } catch {
    return code;
  }
}

// The same as an entry of a menu: with a capital letter, which Italian and French names lack.
export function languageEntry(code, page) {
  const name = languageName(code, page);
  return name === code ? code : name.charAt(0).toLocaleUpperCase(page) + name.slice(1);
}

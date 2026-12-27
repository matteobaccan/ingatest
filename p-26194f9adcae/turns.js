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

// Speech starts after `startMs` above the threshold and ends after `endMs` below it; `preMs`
// before its start are kept; at most `maxMs`, Whisper's window. The threshold is `ratio`
// times the room's level, at least `min` (an RMS level); `over` times that while the page
// speaks, for the echo the browser leaves. Less than `voicedMs` of voice is noise. The room's
// level is what a tenth of the last `roomMs` stays under (speech has gaps). The voice mode's numbers and `roomMs` are not
// measured on recordings (2026-12-25): group E of docs/todo/real-world-checks.md.
export const VAD = { startMs: 250, endMs: 800, preMs: 300, maxMs: 30000, min: 0.01, ratio: 3, over: 2, voicedMs: 500, roomMs: 3000 };
const FRAME = 512; // 32 ms at 16 kHz

export const join = (parts) => {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) out.set(p, at), (at += p.length);
  return out;
};

// The detector. `push(samples, speaking)` takes 16 kHz samples as they come (`speaking`: the
// page is talking) and returns what happened, in order: {type: "start"}, {type: "noise"},
// {type: "end", samples, silence} (`silence`: the milliseconds waited after the last word).
// `level()`: the last frame's, 0 to 1 on a scale where the threshold is a quarter.
export function createTurns() {
  let rest = new Float32Array(0), room = [], pre = [], rec = null, voiced = 0, silent = 0, level = 0;
  const ms = (FRAME * 1000) / RATE;
  const most = Math.round(VAD.roomMs / ms), before = Math.ceil((VAD.preMs + VAD.startMs) / ms);

  function frame(x, speaking, out) {
    let sum = 0;
    for (const v of x) sum += v * v;
    const rms = Math.sqrt(sum / x.length);
    room.push(rms);
    if (room.length > most) room.shift();
    // Until the window is full, the room is taken as quiet: the first word is not its level.
    const quiet = room.length < most ? 0 : [...room].sort((a, b) => a - b)[most / 10 | 0];
    const thr = Math.max(VAD.min, quiet * VAD.ratio) * (speaking ? VAD.over : 1);
    level = Math.min(1, rms / (4 * thr));
    const loud = rms > thr;
    if (!rec) {
      pre.push(x);
      if (pre.length > before) pre.shift();
      voiced = loud ? voiced + ms : 0;
      if (voiced >= VAD.startMs) {
        [rec, pre, silent] = [pre, [], 0];
        out.push({ type: "start" });
      }
      return;
    }
    rec.push(x);
    silent = loud ? 0 : silent + ms;
    if (loud) voiced += ms;
    if (silent < VAD.endMs && rec.length * ms < VAD.maxMs) return;
    out.push(voiced < VAD.voicedMs ? { type: "noise" } : { type: "end", samples: join(rec), silence: silent });
    rec = null;
    voiced = 0;
  }

  return {
    push(samples, speaking = false) {
      const out = [], all = join([rest, samples]);
      let at = 0;
      for (; at + FRAME <= all.length; at += FRAME) frame(all.slice(at, at + FRAME), speaking, out);
      rest = all.slice(at);
      return out;
    },
    // What was being heard is dropped; the room's level stays.
    reset() {
      [rest, pre, rec, voiced, silent, level] = [new Float32Array(0), [], null, 0, 0, 0];
    },
    level: () => level,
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

// Whether the text `heard` ({text, no_speech}) of `secs` seconds is noise.
export function isNoise(heard, secs) {
  const text = heard.text.trim();
  return !/[\p{L}\p{N}]/u.test(text) || heard.no_speech >= 0.6 || (secs < 3 && HABITS.some((r) => r.test(text)));
}

const words = (s) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// Whether `text`, heard while the page read `said`, is the page's own voice: three words or
// more, most of them (two in three) among those just read. A choice, not measured.
export function isEcho(text, said) {
  const heard = words(text), read = new Set(words(said));
  return heard.length >= 3 && heard.filter((w) => read.has(w)).length * 3 >= heard.length * 2;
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

// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// The diagnosis of a spoken conversation (talk.js), for the person to copy into a report: the
// microphone, the levels and thresholds, the turns, the milliseconds of each step, the last
// error. Never a word spoken nor a text of the chat: what is quoted in an error is taken out.
// In English, as the page's report (report.js).

const TURNS = 6; // the last turns listed
const n4 = (v) => Number(v ?? 0).toFixed(4);

// An error's text without what it quotes.
export const unquoted = (text) => String(text).replace(/"[^"]*"|`[^`]*`|“[^”]*”|«[^»]*»|'[^']{12,}'/g, "[...]").replace(/\s+/g, " ").slice(0, 300);

export function createDiagnosis() {
  let d = null;
  const now = () => performance.now();
  return {
    // A conversation starts; `turns`: its detector, read until its end.
    begin(turns) {
      d = { turns, stats: null, mic: ["Microphone: not opened"], blocks: 0, first: 0, last: 0, model: "", list: [], error: "none", ended: false };
    },
    end(error) {
      if (!d || d.ended) return;
      d.stats = d.turns.stats();
      d.turns = null;
      d.ended = true;
      if (error) d.error = unquoted(error);
    },
    microphone(ctx, stream) {
      const s = stream.getAudioTracks()[0]?.getSettings?.() ?? {}, yes = (v) => (v == null ? "not told" : v ? "on" : "off");
      d.mic = [`Sample rate: asked 16000 Hz for Whisper, the page's sound ${ctx.sampleRate} Hz, the microphone ${s.sampleRate ? s.sampleRate + " Hz" : "not told"}`,
        `Microphone: echo cancellation ${yes(s.echoCancellation)}, noise suppression ${yes(s.noiseSuppression)}, automatic gain ${yes(s.autoGainControl)}`];
    },
    // A block of samples came.
    block() {
      d.first ||= now();
      d.last = now();
      d.blocks++;
    },
    loaded(m) {
      d.model = `Whisper: ${m.name}, read in ${Math.round(1000 * m.secs)} ms`;
    },
    turn(secs, by) {
      d.list.push({ secs, by, steps: [], result: "being written" });
      if (d.list.length > TURNS) d.list.shift();
    },
    step(name, ms) {
      d?.list.at(-1)?.steps.push(`${name} ${Math.round(ms)} ms`);
    },
    result(text) {
      if (d.list.length) d.list.at(-1).result = text;
    },
    error(text) {
      if (d) d.error = unquoted(text);
    },
    lines() {
      if (!d) return ["No spoken conversation since the page was opened."];
      const s = d.stats ?? d.turns.stats(), secs = (d.last - d.first) / 1000;
      const how = { silence: "silence", limit: "the longest length", hand: "hand" };
      return [
        ...d.mic,
        `Sound received: ${d.blocks} blocks in ${secs.toFixed(1)} s${d.blocks ? `, the last ${Math.round(now() - d.last)} ms ago` : ""}`,
        `Noise floor ${n4(s.floor)}; level now ${n4(s.level)}, highest ${n4(s.peak)}; thresholds: start ${n4(s.start)}, end ${n4(s.end)}`,
        `Turns: ${s.opened} opened; ${s.silence} closed by silence, ${s.limit} by the longest length, ${s.hand} closed by hand, ${s.noise} too short`,
        d.model || "Whisper: not read",
        ...d.list.map((x, i) => `Turn -${d.list.length - i}: ${x.secs.toFixed(1)} s, closed by ${how[x.by]}: ${[...x.steps, x.result].join(", ")}`),
        `Last error: ${d.error}`,
      ];
    },
  };
}

// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// Meetings in the browser page (P1 and P2 of the item planned by the maintainer on
// 2026-12-04, docs/todo/0.52.0.md; P3, docs/todo/0.54.0.md): the microphone and, when asked,
// the call's sound (capture.js) recorded here, cut into windows of 30
// seconds at 16 kHz, each kept in OPFS and transcribed by Whisper in the worker
// (worker.js, crates/inga-wasm's WhisperModel: the server's transcription) while the
// recording goes on; or a recording chosen, decoded by the browser and cut the same way.
// Then the minutes, by the chat model loaded, in parts of ten minutes joined at the end
// (MeetingMinutes: the server's prompts), shown as minutes, a mind map and the transcript,
// each copied as Markdown. The Whisper model is chosen by its size: Base by default, Tiny
// on a phone, Small offered; its size is said before it is downloaded. The windows are
// written by a worker of their own (worker.js as "inga-keeper"), at once whatever the other
// is doing: a page closed, or a worker ended, leaves the audio, and what was not
// transcribed is transcribed later from it.

import { canShareSound, shareSound, openSource, spaceLeft, minutesOf, noRoom } from "./capture.js";
import { To16k } from "./resample.js";

// The Whisper models offered: whisper.cpp's Q5_1 files, their size in bytes as Hugging
// Face lists them, and what they suit. Q5_1, not F16: Base in F16 (142 MiB) beside a chat
// model ran the page out of memory in Chrome (the maintainer, 2026-12-05); Q5_1 is about
// 40 % of it (Base 57 MiB) and reads the same.
export const MODELS = [
  { name: "ggml-tiny-q5_1.bin", label: "Tiny", bytes: 32152673, key: "mt.m.tiny" },
  { name: "ggml-base-q5_1.bin", label: "Base", bytes: 59707625, key: "mt.m.base" },
  { name: "ggml-small-q5_1.bin", label: "Small", bytes: 190085487, key: "mt.m.small" },
];
const URL_BASE = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/";
// The window transcribed at a time: Whisper's own 30 seconds.
export const WINDOW_SECONDS = 30;
const RATE = 16000;
// The built-in templates of the minutes (inga_engine::meetings, Template::names).
const TEMPLATES = ["minutes", "decisions", "one-on-one", "lesson", "interview", "summary"];
// The languages offered first (the page's two, then the most spoken): any code Whisper
// knows is accepted.
const LANGS = ["it", "en", "fr", "de", "es", "pt", "zh", "ja", "ru", "hi"];

// The model a device gets by default: Tiny on a phone (a coarse pointer and a narrow
// screen, or the browser says so), Base elsewhere.
export function defaultModel(nav = globalThis.navigator, mm = globalThis.matchMedia) {
  const mobile = !!nav?.userAgentData?.mobile || (!!mm?.("(pointer: coarse)")?.matches && !!mm?.("(max-width: 820px)")?.matches);
  return MODELS[mobile ? 0 : 1].name;
}

// `all` given to `give` in windows of 30 seconds, what is left too at the end unless under a
// quarter of a second; returns what stays. `give` may move a window's buffer to the worker,
// which empties it here: its length is read before.
export function cutWindows(all, end, give) {
  const n = WINDOW_SECONDS * RATE;
  while (all.length >= n || (end && all.length > RATE / 4)) {
    const w = all.slice(0, Math.min(n, all.length)), len = w.length;
    give(w);
    all = all.subarray(len);
  }
  return all;
}

// The language `code` as an entry of a menu, by its name in the page's language `page`, with a
// capital letter, which Italian and French names lack; a code the browser has no name for stays.
export function languageEntry(code, page) {
  const lang = page || "en";
  try {
    const name = new Intl.DisplayNames([lang], { type: "language" }).of(code) ?? code;
    return name === code ? code : name.charAt(0).toLocaleUpperCase(lang) + name.slice(1);
  } catch {
    return code;
  }
}

// 1:05, 1:02:03: a time of the meeting.
export function clock(s) {
  s = Math.max(0, Math.floor(Number(s) || 0));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// A mind map's Markdown (`# root`, `## branch`, `- leaf`) as nested lists.
export function mapTree(md, doc = document) {
  const root = doc.createElement("ul");
  let top = null, branch = null;
  const item = (parent, text, strong) => {
    const li = doc.createElement("li");
    const b = doc.createElement(strong ? "b" : "span");
    b.textContent = text;
    li.append(b);
    parent.append(li);
    return li;
  };
  for (const line of String(md ?? "").split("\n")) {
    let m;
    if ((m = /^# (.*)$/.exec(line))) top = item(root, m[1], true);
    else if ((m = /^## (.*)$/.exec(line))) {
      let ul = top?.querySelector(":scope > ul");
      if (top && !ul) top.append((ul = doc.createElement("ul")));
      branch = item(ul ?? root, m[1], true);
    } else if ((m = /^- (.*)$/.exec(line)) && branch) {
      let ul = branch.querySelector(":scope > ul");
      if (!ul) branch.append((ul = doc.createElement("ul")));
      item(ul, m[1], false);
    }
  }
  return root;
}

// Why "Make the minutes" cannot be pressed now, as [i18n key, ...arguments], or null when
// it can: no transcript yet, a recording under way, windows still to transcribe, the
// minutes being written. `pending`: the windows being transcribed (none of those left: the
// person is told to transcribe them).
export function whyNotMinutes(meeting, recording, writing, pending) {
  if (writing) return ["mt.why.writing"];
  if (recording) return ["mt.why.rec"];
  const left = meeting ? meeting.windows - meeting.done : 0;
  if (left > 0) return [(pending === 0 ? "mt.why.again" : "mt.why.left") + (left === 1 ? ".one" : ""), left];
  if (!meeting?.segments.length) return [meeting?.failed ? "mt.why.failed" : "mt.why.none"];
  return null;
}

// A meeting of the library (the worker's item: {id, indexes, meeting}) as the page works on
// it: `heard`, the windows transcribed; `bad`, those that failed; every other window kept is
// still to transcribe. A meeting closed before its record was written has its windows only.
export function reopened(it) {
  const m = it.meeting ?? {}, kept = it.indexes ?? [];
  const segments = Array.isArray(m.segments) ? m.segments : [];
  // A record from before `heard`: its windows were transcribed in order, `done` of them; if
  // some failed, those with no words are taken as not transcribed.
  const heard = Array.isArray(m.heard) ? [...m.heard]
    : Array.from({ length: m.done ?? 0 }, (_, i) => i).filter((i) => !m.failed || segments.some((s) => Math.floor(s.start / WINDOW_SECONDS) === i));
  const bad = (m.bad ?? []).filter((i) => !heard.includes(i));
  const day = /^meeting-(\d{4})(\d\d)(\d\d)/.exec(it.id);
  return {
    title: "", language: null, date: day ? day.slice(1).join("-") : "", ...m, id: it.id, segments, heard, bad,
    windows: new Set([...kept, ...heard, ...bad]).size, done: heard.length + bad.length, failed: bad.length,
  };
}

// The windows of `kept` that `meeting` has no words of and no transcription under way for.
export function leftOf(meeting, kept, pending = new Set()) {
  return [...kept].filter((i) => !meeting.heard.includes(i) && !pending.has(i)).sort((a, b) => a - b);
}

const CALL_KEY = "inga.mt.call", CONSENT_KEY = "inga.mt.consent";
const flag = (key) => {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
};
const setFlag = (key, on) => {
  try {
    localStorage.setItem(key, on ? "1" : "0");
  } catch {}
};

// `send(message)` posts to the worker, `keep(message)` to the keeper; `ui`: t, tn, size1, num,
// ask, markdown, chatReady() (a chat model is loaded), status(text, bad).
export function createMeetings({ send, keep, ui }) {
  const $ = (id) => document.getElementById(id);
  const { t, tn } = ui;
  let stored = {}; // Whisper model name -> stored
  let meeting = null; // {id, date, segments, windows, heard, bad, done, failed, language, title}
  // The meeting's windows stored, those the browser refused to store, those the worker has.
  let kept = new Set(), refused = new Set(), pending = new Set();
  let starting = false; // Record pressed, the questions and the browser's prompts under way
  let keeperSaid = null; // a chosen recording's window waits for the keeper's answer
  let library = []; // the last list of the meetings kept
  let unsaved = false; // the record refused for lack of space: tried again after a Delete
  let said = null; // [i18n key, ...arguments], bad: the line about the sources and the space
  let rec = null; // the recording under way
  let minutesId = 0, minutes = null, tab = "min", writing = false;
  let nextWindow = 0;

  const model = () => $("mt-model").value;
  const info = (name) => MODELS.find((m) => m.name === name);
  const say = (id, text, bad) => {
    $(id).textContent = text;
    $(id).classList.toggle("err", !!bad);
  };
  const stamp = () => {
    const d = new Date(), p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  };
  const today = () => new Date().toISOString().slice(0, 10);

  function fill() {
    const was = $("mt-model").value || defaultModel();
    $("mt-model").replaceChildren(...MODELS.map((m) => new Option(t("mt.m", m.label, ui.size1(m.bytes)), m.name)));
    $("mt-model").value = was;
    const lang = (sel, auto) => {
      const v = sel.value;
      sel.replaceChildren(new Option(t(auto), ""), ...LANGS.map((c) => new Option(languageEntry(c, document.documentElement.lang), c)));
      sel.value = v;
    };
    lang($("mt-lang"), "mt.lang.auto");
    lang($("mt-min-lang"), "mt.min.lang.auto");
    const tv = $("mt-tmpl").value || "minutes";
    $("mt-tmpl").replaceChildren(...TEMPLATES.map((n) => new Option(t("mt.t." + n), n)));
    $("mt-tmpl").value = tv;
    drawModel();
    drawRec();
    drawCall();
    drawSaid();
    drawSpace();
    if (meeting) progress();
  }

  // ---- What is recorded: the choice of the call's sound, the notices, the space ----
  function drawCall() {
    const can = canShareSound();
    $("mt-call-row").hidden = !can;
    $("mt-call").checked = can && flag(CALL_KEY);
    $("mt-call").disabled = !!rec;
    $("mt-call-note").textContent = t(can ? "mt.call.how" : "mt.call.no");
    $("mt-consent").hidden = flag(CONSENT_KEY);
  }
  function drawRec() {
    $("mt-rec").setAttribute("aria-pressed", String(!!rec));
    $("mt-rec").querySelector("span").textContent = t(rec ? "mt.stop" : "mt.rec");
    $("mt-pick").disabled = !!rec;
    $("mt-levels").hidden = !rec;
  }
  function tell(what, bad) {
    said = what && { what, bad };
    drawSaid();
  }
  const drawSaid = () => say("mt-said", said ? t(...said.what) : "", said?.bad);
  // The room left, in minutes; while recording, the recording stopped before it ends.
  async function drawSpace() {
    const free = await spaceLeft();
    const m = free == null ? 0 : minutesOf(free);
    say("mt-space", free == null ? "" : m >= 120 ? t("mt.space.h", ui.num(m), ui.num(Math.floor(m / 60))) : tn("mt.space", m), free != null && m < 10);
    if (rec && noRoom(free, WINDOW_SECONDS)) {
      const at = clock(rec.samples / RATE);
      stop();
      tell(["mt.space.full", at], true);
    }
  }

  function drawModel() {
    const m = info(model());
    const have = stored[m.name];
    const tiny = MODELS[0].name, phone = defaultModel() === tiny;
    const state = have == null ? "" : have ? t("mt.model.here", m.label) : t("mt.model.get", m.label, ui.size1(m.bytes)) + (phone && m.name !== tiny ? " " + t("mt.model.phone") : "");
    say("mt-model-note", (t(m.key) + " " + state).trim());
    $("mt-get").hidden = have !== false;
    $("mt-get").querySelector("span").textContent = t("mt.model.dl", ui.size1(m.bytes));
    const why = whyNotMinutes(meeting, !!rec, writing, pending.size);
    $("mt-make").disabled = !!why;
    $("mt-make").title = why ? t(...why) : "";
    say("mt-make-why", why ? t(...why) : "");
    const left = meeting && !rec && !pending.size ? leftOf(meeting, kept).length : 0;
    $("mt-again").hidden = !left;
    $("mt-again").querySelector("span").textContent = t("mt.again", left);
  }

  // ---- The transcript ----
  function newMeeting(title) {
    meeting = { id: "meeting-" + stamp(), date: today(), title, segments: [], windows: 0, heard: [], bad: [], done: 0, failed: 0, language: null, model: model() };
    kept = new Set();
    refused = new Set();
    pending = new Set();
    unsaved = false;
    tell(null);
    minutes = null;
    $("mt-out").hidden = true;
    $("mt-live").replaceChildren();
    nextWindow = 0;
  }
  function drawLive() {
    const box = $("mt-live");
    box.replaceChildren(...meeting.segments.map((s) => {
      const p = document.createElement("p");
      const at = document.createElement("span");
      at.className = "mt-at";
      at.textContent = clock(s.start);
      p.append(at, s.text);
      return p;
    }));
    box.scrollTop = box.scrollHeight;
  }
  function textSoFar() {
    return meeting.segments.map((s) => s.text).join(" ").slice(-200);
  }
  // A window to the keeper, which stores it, and to the worker, which transcribes it.
  function sendWindow(samples, offset) {
    const index = nextWindow++, copy = samples.slice();
    meeting.windows++;
    pending.add(index);
    keep({ type: "meet-window", id: index, meeting: meeting.id, index, samples: copy, offset, name: "" }, [copy.buffer]);
    send({ type: "meet-window", id: index, meeting: meeting.id, index, samples, offset, name: model(), language: $("mt-lang").value, prompt: textSoFar(), kept: true }, [samples.buffer]);
    save();
    progress();
  }
  // The windows left (the page was closed, the worker ended, or they failed) transcribed
  // from what is stored.
  async function again() {
    const m = meeting;
    if (!m || rec || starting || pending.size) return;
    if (!(await ensureModel()) || meeting !== m || rec) return;
    for (const index of leftOf(m, kept)) {
      const offset = index * WINDOW_SECONDS;
      const before = m.segments.filter((s) => s.start < offset).map((s) => s.text).join(" ").slice(-200);
      pending.add(index);
      send({ type: "meet-again", id: index, meeting: m.id, index, offset, name: model(), language: $("mt-lang").value, prompt: before });
    }
    m.bad = m.bad.filter((i) => !pending.has(i));
    m.error = undefined;
    count();
    // The button goes: the keyboard's place moves to the recording's line.
    const focused = document.activeElement === $("mt-again");
    progress();
    if (focused) $("mt-rec-note").focus();
  }
  // The counts of the meeting's record, from its lists.
  function count() {
    meeting.done = meeting.heard.length + meeting.bad.length;
    meeting.failed = meeting.bad.length;
  }
  function failed(index, why) {
    pending.delete(index);
    if (!meeting.heard.includes(index) && !meeting.bad.includes(index)) meeting.bad.push(index);
    meeting.error = why;
    count();
  }
  // The worker was ended with windows to transcribe (a chat model loaded, a memory
  // refused): those stored are left for "Transcribe what is left".
  function workerStarted() {
    waitStored?.(false);
    waitStored = null;
    dropPending();
  }
  function dropPending() {
    if (!meeting || !pending.size) return;
    for (const i of [...pending]) if (refused.has(i)) failed(i, t("mt.space.lost"));
    pending.clear();
    progress();
    drawList(library);
  }
  function progress() {
    if (!meeting) return;
    const left = meeting.windows - meeting.done;
    const words = meeting.segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
    const ok = meeting.done - (meeting.failed ?? 0);
    let line = rec ? t(ok === 1 ? "mt.rec.on.one" : "mt.rec.on", clock(rec.samples / RATE), ok, left)
      : left ? tn(pending.size ? "mt.rec.wait" : "mt.rec.left", left) : tn("mt.rec.done", ok, tn("mt.words", words));
    if (meeting.failed) line += " " + tn("mt.rec.failed", meeting.failed) + (meeting.error ? " " + meeting.error : "");
    say("mt-rec-note", line, !!meeting.failed);
    drawModel();
  }
  // The meeting's record written to OPFS, one write at a time (a write asked meanwhile
  // follows the one under way, with what the meeting has then).
  let saving = false, saveAgain = false;
  function save() {
    if (!meeting) return;
    if (saving) {
      saveAgain = true;
      return;
    }
    saving = true;
    keep({ type: "meet-save", meeting: meeting.id, data: { ...meeting, minutes: minutes && { markdown: minutes.markdown, mind_map: minutes.mind_map, minutes: minutes.minutes } } });
  }

  // Whisper must be stored before a recording is transcribed: asked, with its size.
  async function ensureModel() {
    const m = info(model());
    if (stored[m.name]) return true;
    const ok = await ui.ask({ title: t("mt.get.t", m.label), message: t("mt.get", m.label, ui.size1(m.bytes)), ok: t("mt.model.dl", ui.size1(m.bytes)), cancel: t("ask.cancel") });
    if (!ok) return false;
    say("mt-model-note", t("mt.model.downloading", m.label));
    const before = waitStored;
    const done = new Promise((resolve) => (waitStored = (ok) => (before?.(ok), resolve(ok))));
    send({ type: "meet-download", name: m.name, url: URL_BASE + m.name });
    return (await done) !== false;
  }
  let waitStored = null;

  // ---- Recording ----
  async function record() {
    if (rec) return stop();
    if (starting) return;
    starting = true;
    try {
      await start();
    } finally {
      starting = false;
    }
  }
  async function start() {
    tell(null);
    if (!navigator.mediaDevices?.getUserMedia) return tell(["mt.insecure"], true);
    if (!(await ensureModel())) return;
    if (noRoom(await spaceLeft(), WINDOW_SECONDS)) return tell(["mt.space.none"], true);
    const wanted = $("mt-call").checked && canShareSound();
    // Browsers share a tab only in a click's own few seconds: after a download, one more.
    if (wanted && navigator.userActivation?.isActive === false) {
      if (!(await ui.ask({ title: t("mt.ready.t"), message: t("mt.ready"), ok: t("mt.rec"), cancel: t("ask.cancel") }))) return;
    }
    // The call first, then the microphone: one of the two is enough, the other said.
    let what = null;
    const call = wanted ? await shareSound() : null;
    if (call?.why) what = call.why;
    let mic = null, noMic = "";
    try {
      mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      noMic = e?.message || String(e);
    }
    // Ended while the browser asked for the other.
    const live = (stream) => stream?.getAudioTracks().some((tr) => tr.readyState === "live");
    const streams = { call: live(call?.stream) ? call.stream : null, mic: live(mic) ? mic : null };
    if (call?.stream && !streams.call) what = ["mt.call.ended"];
    if (!streams.mic) {
      if (!streams.call) return tell(["mt.nomic", noMic || t("mt.mic.ended")], true);
      what = ["mt.nomic.call", noMic || t("mt.mic.ended")];
    }
    newMeeting("");
    const ctx = new AudioContext();
    if (ctx.state === "suspended") ctx.resume().catch(() => {});
    const proc = ctx.createScriptProcessor(4096, 1, 1), mute = ctx.createGain();
    mute.gain.value = 0;
    proc.connect(mute);
    mute.connect(ctx.destination);
    const r = { ctx, proc, mute, sources: {}, down: new To16k(ctx.sampleRate), buf: [], have: 0, samples: 0, sent: 0, tick: 0 };
    rec = r;
    drawRec();
    for (const which of ["mic", "call"]) {
      if (streams[which]) r.sources[which] = openSource({ ctx, into: proc, stream: streams[which], which, box: $("mt-levels"), t, ended: (w) => ended(r, w) });
    }
    proc.onaudioprocess = (e) => {
      gather(r, r.down.push(e.inputBuffer.getChannelData(0)));
      if (r.have >= WINDOW_SECONDS * RATE) flush(r, false);
    };
    r.tick = setInterval(progress, 1000);
    drawCall();
    drawList(library);
    if (what) tell(what, true);
    else if (streams.call) tell(["mt.rec.on.call"]);
    progress();
  }
  // A source ended by the browser: the recording goes on with the other, or stops with what
  // it has when there is none.
  function ended(r, which) {
    if (rec !== r || !r.sources[which]) return;
    r.sources[which].close();
    delete r.sources[which];
    const alone = !Object.keys(r.sources).length;
    if (alone) stop();
    tell([(which === "call" ? "mt.call.ended" : "mt.mic.gone") + (alone ? ".stop" : "")], true);
  }
  function gather(r, x) {
    r.buf.push(new Float32Array(x));
    r.have += x.length;
    r.samples += x.length;
  }
  // The samples gathered sent as windows of 30 seconds (the rest too at the end).
  function flush(r, end) {
    const joined = new Float32Array(r.have);
    let at = 0;
    for (const b of r.buf) joined.set(b, at), (at += b.length);
    const all = cutWindows(joined, end, (w) => {
      const len = w.length;
      sendWindow(w, r.sent / RATE);
      r.sent += len;
    });
    r.buf = all.length ? [new Float32Array(all)] : [];
    r.have = all.length;
  }
  function stop() {
    const r = rec;
    if (!r) return;
    rec = null;
    r.proc.onaudioprocess = null;
    clearInterval(r.tick);
    for (const source of Object.values(r.sources)) source.close();
    r.proc.disconnect();
    r.mute.disconnect();
    r.ctx.close();
    gather(r, r.down.end());
    flush(r, true);
    // What the recording's start said ("Recording ...") is over.
    if (said && !said.bad) tell(null);
    drawRec();
    drawCall();
    drawList(library);
    progress();
  }
  // A recording chosen: decoded by the browser, mixed to mono at 16 kHz, cut into windows.
  async function take(file) {
    if (!file || rec || starting) return;
    starting = true;
    try {
      await cut(file);
    } finally {
      starting = false;
    }
  }
  async function cut(file) {
    if (!(await ensureModel())) return;
    let audio;
    try {
      const bytes = await file.arrayBuffer();
      const ctx = new OfflineAudioContext(1, 1, RATE);
      audio = await ctx.decodeAudioData(bytes);
    } catch (e) {
      return say("mt-rec-note", t("mt.bad", file.name, e?.message ?? e), true);
    }
    const off = new OfflineAudioContext(1, Math.max(1, Math.ceil(audio.duration * RATE)), RATE);
    const src = off.createBufferSource();
    src.buffer = audio;
    src.connect(off.destination);
    src.start();
    const x = (await off.startRendering()).getChannelData(0);
    newMeeting(file.name.replace(/\.[^.]+$/, ""));
    for (let at = 0; at < x.length; at += WINDOW_SECONDS * RATE) {
      // One at a time to the keeper, so the copies it stores do not pile up in memory (a
      // keeper that does not answer is not waited for).
      const stored = new Promise((resolve) => ((keeperSaid = resolve), setTimeout(resolve, 5000)));
      sendWindow(x.slice(at, at + WINDOW_SECONDS * RATE), at / RATE);
      await stored;
    }
  }

  // ---- The minutes ----
  function transcript() {
    return { language: meeting.language, segments: meeting.segments.map(({ start, end, text }) => ({ start, end, text })) };
  }
  function make() {
    if (!meeting?.segments.length) return;
    minutesId++;
    writing = true;
    drawModel();
    say("mt-min-note", t("mt.min.start"));
    send({ type: "meet-minutes", id: minutesId, transcript: transcript(), template: $("mt-tmpl").value, language: $("mt-min-lang").value, date: meeting.date });
  }
  function showTab(which) {
    tab = which;
    for (const [k, pane] of [["min", "mt-minutes"], ["map", "mt-map"], ["txt", "mt-text"]]) {
      $(pane).hidden = k !== which;
      $("mt-tab-" + k).setAttribute("aria-selected", String(k === which));
    }
  }
  // The minutes, or with `alone` the transcript with none (too little said for them).
  function drawMinutes(alone) {
    $("mt-out").hidden = !minutes && !alone;
    if (!minutes && !alone) return;
    $("mt-tab-min").hidden = $("mt-tab-map").hidden = !minutes;
    if (minutes) {
      ui.markdown($("mt-minutes"), minutes.markdown);
      const tree = mapTree(minutes.mind_map);
      $("mt-map").replaceChildren(...tree.children);
    }
    const box = $("mt-text");
    box.replaceChildren(...meeting.segments.map((s) => {
      const p = document.createElement("p");
      const at = document.createElement("span");
      at.className = "mt-at";
      at.textContent = clock(s.start);
      p.append(at, s.text);
      return p;
    }));
    showTab(minutes ? tab : "txt");
  }
  function transcriptMd() {
    return meeting.segments.map((s) => `[${clock(s.start)}] ${s.text}`).join("\n") + "\n";
  }
  async function copy() {
    if (!minutes && tab !== "txt") return;
    const text = tab === "map" ? minutes.mind_map : tab === "txt" ? transcriptMd() : minutes.markdown;
    try {
      await navigator.clipboard.writeText(text);
      say("mt-min-note", t("mt.copied"));
    } catch (e) {
      say("mt-min-note", t("mt.copy.no", e?.message ?? e), true);
    }
  }

  // ---- The library ----
  function drawList(list) {
    library = list;
    const ul = $("mt-list");
    if (!list.length) {
      const li = document.createElement("li");
      li.className = "meta";
      li.textContent = t("mt.lib.none");
      return ul.replaceChildren(li);
    }
    ul.replaceChildren(...list.map((it) => {
      const li = document.createElement("li");
      const m = it.meeting;
      const name = document.createElement("span");
      name.className = "grow";
      name.textContent = (m?.title || m?.date || reopened(it).date || it.id) + " · " + tn("mt.lib.item", it.windows, ui.size1(it.bytes)) + (m?.minutes ? " · " + t("mt.lib.min") : "");
      const mine = meeting?.id === it.id;
      const left = leftOf(reopened(it), it.indexes ?? []).length;
      if (left && !(mine && (rec || pending.size))) name.textContent += " · " + t("mt.lib.left", left);
      const open = document.createElement("button");
      open.className = "ghost";
      open.type = "button";
      open.textContent = t("mt.lib.open");
      open.disabled = !!rec || (!m?.segments && !it.indexes?.length);
      open.onclick = () => {
        if (rec || starting) return;
        // The one shown already, with its windows under way: as it is.
        if (!mine) {
          meeting = reopened(it);
          kept = new Set(it.indexes);
          refused = new Set();
          pending = new Set();
          unsaved = false;
          minutes = m?.minutes ?? null;
          tell(null);
        }
        drawLive();
        drawMinutes();
        progress();
      };
      const del = document.createElement("button");
      del.className = "ghost";
      del.type = "button";
      del.title = t("mt.lib.del");
      del.setAttribute("aria-label", t("mt.lib.del"));
      del.disabled = !!rec && mine;
      del.innerHTML = '<svg class="ic"><use href="#i-trash"/></svg>';
      del.onclick = async () => {
        const ok = await ui.ask({ title: t("mt.lib.del"), message: t("mt.lib.delask", m?.title || it.id), ok: t("mt.lib.del"), cancel: t("ask.cancel"), danger: true });
        if (!ok || (rec && meeting?.id === it.id)) return;
        if (meeting?.id === it.id) {
          // The one shown: gone from the page too, so nothing writes it again.
          meeting = minutes = null;
          pending.clear();
          $("mt-live").replaceChildren();
          $("mt-out").hidden = true;
          say("mt-rec-note", "");
          tell(null);
          drawModel();
        }
        keep({ type: "meet-delete", meeting: it.id });
      };
      li.append(name, open, del);
      return li;
    }));
  }

  // The worker's words about meetings; false for the others.
  function onMessage(m) {
    switch (m.type) {
      case "meet-model":
        stored[m.name] = m.stored;
        if (m.stored && waitStored) {
          waitStored(true);
          waitStored = null;
        }
        drawModel();
        return true;
      case "meet-loaded":
        say("mt-model-note", t("mt.model.loaded", m.about, m.secs.toFixed(1)));
        return true;
      case "meet-text": {
        if (!meeting || m.meeting !== meeting.id) return true;
        // Already transcribed (asked twice around a worker's end).
        if (meeting.heard.includes(m.index)) return true;
        pending.delete(m.index);
        meeting.heard.push(m.index);
        meeting.bad = meeting.bad.filter((i) => i !== m.index);
        count();
        meeting.language ??= m.language;
        meeting.segments.push(...m.segments);
        meeting.segments.sort((a, b) => a.start - b.start);
        drawLive();
        progress();
        save();
        return true;
      }
      case "meet-fail": {
        // A window not transcribed (the model did not load, or ran out of memory): counted
        // as done so nothing waits for it, said with its reason; its audio stays kept.
        if (!meeting || m.meeting !== meeting.id) return true;
        const why = m.memory ? t("mt.err.memory", info(m.memory.name)?.label ?? m.memory.name, ui.size1(m.memory.bytes)) : m.message;
        failed(m.index, why);
        progress();
        save();
        return true;
      }
      case "meet-kept":
        keeperSaid?.();
        if (!meeting || m.meeting !== meeting.id) return true;
        kept.add(m.index);
        drawModel();
        drawSpace();
        return true;
      case "meet-unkept": {
        if (m.index == null) saving = saveAgain = false;
        else keeperSaid?.();
        if (!meeting || m.meeting !== meeting.id) return true;
        // The first refusal is the one said: what follows it is a consequence.
        const first = !refused.size && !unsaved;
        if (m.index == null) unsaved = true;
        else refused.add(m.index);
        // The browser refused the space (its estimate can say more than it gives): the
        // recording stops here; the windows not stored are still transcribed.
        const at = rec && clock(rec.samples / RATE);
        if (rec && m.noSpace) stop();
        if (first) {
          const until = clock((m.index ?? 0) * WINDOW_SECONDS);
          tell(m.index == null ? ["mt.space.record", m.message] : !m.noSpace ? ["mt.keep.no", until, m.message] : at ? ["mt.space.refused", at, until] : ["mt.space.file", until], true);
        }
        drawSpace();
        return true;
      }
      case "meet-saved":
        saving = false;
        if (saveAgain) {
          saveAgain = false;
          save();
        } else keep({ type: "meet-list" });
        return true;
      case "meet-list":
        drawList(m.meetings);
        drawSpace();
        if (unsaved) {
          unsaved = false;
          save();
        }
        return true;
      case "meet-plan":
        say("mt-min-note", t(m.plan.parts > 1 ? "mt.min.parts" : "mt.min.one", m.plan.parts, m.plan.language.name));
        return true;
      case "meet-progress":
        if (m.id !== minutesId) return true;
        say("mt-min-note", m.answered < m.steps - (m.steps > 1 ? 1 : 0) ? t("mt.min.part", m.answered + 1, m.steps > 1 ? m.steps - 1 : 1) : t("mt.min.join"));
        return true;
      case "meet-short":
        if (m.id !== minutesId) return true;
        writing = false;
        minutes = null;
        say("mt-min-note", t("mt.min.short", m.plan.too_short.words, m.plan.too_short.fewest));
        drawMinutes(true);
        save();
        drawModel();
        return true;
      case "meet-minutes":
        if (m.id !== minutesId) return true;
        writing = false;
        minutes = { markdown: m.markdown, mind_map: m.mind_map, minutes: m.minutes, text: m.text };
        say("mt-min-note", tn("mt.min.done", m.plan.parts));
        drawMinutes();
        drawModel();
        save();
        return true;
      case "progress":
        if (m.what !== "whisper") return false;
        say("mt-model-note", t("mt.model.progress", ui.size1(m.done), ui.size1(m.total || 0)));
        return true;
      case "error":
        // The module stopped: what it had to transcribe is left, its audio kept.
        if (m.panic) dropPending();
        // An error while a model downloads or minutes are written: said here too.
        if (waitStored) {
          waitStored(false);
          waitStored = null;
          say("mt-model-note", m.message, true);
        }
        if (writing) {
          writing = false;
          const none = !m.panic && !ui.chatReady();
          say("mt-min-note", none ? t("mt.min.nomodel") : m.message, true);
          drawModel();
          if (none) return true;
        }
        return false;
    }
    return false;
  }

  $("mt-model").onchange = () => {
    drawModel();
    if (stored[model()] == null) send({ type: "meet-state", name: model() });
  };
  $("mt-get").onclick = () => ensureModel();
  $("mt-rec").onclick = () => record();
  $("mt-again").onclick = () => again();
  $("mt-call").onchange = () => setFlag(CALL_KEY, $("mt-call").checked);
  $("mt-consent-ok").onclick = () => {
    setFlag(CONSENT_KEY, true);
    $("mt-consent").hidden = true;
    $("mt-rec").focus();
  };
  $("mt-pick").onclick = () => $("mt-file").click();
  $("mt-file").onchange = () => {
    const f = $("mt-file").files[0];
    $("mt-file").value = "";
    take(f);
  };
  $("mt-make").onclick = make;
  $("mt-copy").onclick = copy;
  for (const k of ["min", "map", "txt"]) $("mt-tab-" + k).onclick = () => showTab(k);

  // The view opened: the models' state and the library asked again.
  function open() {
    fill();
    for (const m of MODELS) send({ type: "meet-state", name: m.name });
    keep({ type: "meet-list" });
  }
  // Whether a recording or its transcription is under way (the worker must stay).
  const active = () => !!rec || pending.size > 0;
  return { open, onMessage, fill, workerStarted, active, state: () => ({ meeting, minutes, stored }) };
}

// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// Meetings in the browser page (P1 and P2 of the item planned by the maintainer on
// 2026-12-04, docs/todo/0.52.0.md): the microphone recorded here, cut into windows of 30
// seconds at 16 kHz, each kept in OPFS and transcribed by Whisper in the worker
// (worker.js, crates/inga-wasm's WhisperModel: the server's transcription) while the
// recording goes on; or a recording chosen, decoded by the browser and cut the same way.
// Then the minutes, by the chat model loaded, in parts of ten minutes joined at the end
// (MeetingMinutes: the server's prompts), shown as minutes, a mind map and the transcript,
// each copied as Markdown. The Whisper model is chosen by its size: Base by default, Tiny
// on a phone, Small offered; its size is said before it is downloaded.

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
  return mobile ? "ggml-tiny-q5_1.bin" : "ggml-base-q5_1.bin";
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

// Samples at `from` Hz as 16 kHz (linear interpolation; `state` carries the position and
// the last sample from one call to the next, so a stream is cut anywhere).
export function resample(x, from, state = { t: 0, prev: 0 }) {
  const step = from / RATE;
  const out = new Float32Array(Math.ceil((x.length - state.t) / step) + 1);
  let n = 0, t = state.t;
  while (Math.floor(t) + 1 < x.length) {
    const j = Math.floor(t), f = t - j;
    out[n++] = (j < 0 ? state.prev : x[j]) * (1 - f) + x[j + 1] * f;
    t += step;
  }
  state.t = t - x.length;
  state.prev = x.length ? x[x.length - 1] : state.prev;
  return out.subarray(0, n);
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
// minutes being written.
export function whyNotMinutes(meeting, recording, writing) {
  if (writing) return ["mt.why.writing"];
  if (recording) return ["mt.why.rec"];
  const left = meeting ? meeting.windows - meeting.done : 0;
  if (left > 0) return ["mt.why.left", left];
  if (!meeting?.segments.length) return [meeting?.failed ? "mt.why.failed" : "mt.why.none"];
  return null;
}

// `send(message)` posts to the worker; `ui`: t, size1, ask, markdown, chatReady() (a
// chat model is loaded), status(text, bad).
export function createMeetings({ send, ui }) {
  const $ = (id) => document.getElementById(id);
  const t = ui.t;
  let stored = {}; // Whisper model name -> stored
  let meeting = null; // {id, date, segments, windows, done, language, title}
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
      sel.replaceChildren(new Option(t(auto), ""), ...LANGS.map((c) => new Option(c, c)));
      sel.value = v;
    };
    lang($("mt-lang"), "mt.lang.auto");
    lang($("mt-min-lang"), "mt.min.lang.auto");
    const tv = $("mt-tmpl").value || "minutes";
    $("mt-tmpl").replaceChildren(...TEMPLATES.map((n) => new Option(t("mt.t." + n), n)));
    $("mt-tmpl").value = tv;
    drawModel();
  }

  function drawModel() {
    const m = info(model());
    const have = stored[m.name];
    const phone = defaultModel() === "ggml-tiny.bin";
    const state = have == null ? "" : have ? t("mt.model.here", m.label) : t("mt.model.get", m.label, ui.size1(m.bytes)) + (phone && m.name !== "ggml-tiny.bin" ? " " + t("mt.model.phone") : "");
    say("mt-model-note", (t(m.key) + " " + state).trim());
    $("mt-get").hidden = have !== false;
    $("mt-get").querySelector("span").textContent = t("mt.model.dl", ui.size1(m.bytes));
    const why = whyNotMinutes(meeting, !!rec, writing);
    $("mt-make").disabled = !!why;
    $("mt-make").title = why ? t(...why) : "";
    say("mt-make-why", why ? t(...why) : "");
  }

  // ---- The transcript ----
  function newMeeting(title) {
    meeting = { id: "meeting-" + stamp(), date: today(), title, segments: [], windows: 0, done: 0, failed: 0, language: null, model: model() };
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
  // A window sent to the worker: kept, then transcribed.
  function sendWindow(samples, offset) {
    meeting.windows++;
    send({ type: "meet-window", id: nextWindow, meeting: meeting.id, index: nextWindow++, samples, offset, name: model(), language: $("mt-lang").value, prompt: textSoFar() }, [samples.buffer]);
    progress();
  }
  function progress() {
    if (!meeting) return;
    const left = meeting.windows - meeting.done;
    const words = meeting.segments.reduce((n, s) => n + s.text.split(/\s+/).filter(Boolean).length, 0);
    const ok = meeting.done - (meeting.failed ?? 0);
    let line = rec ? t("mt.rec.on", clock(rec.samples / RATE), ok, left) : left ? t("mt.rec.wait", left) : t("mt.rec.done", ok, words);
    if (meeting.failed) line += " " + t("mt.rec.failed", meeting.failed) + (meeting.error ? " " + meeting.error : "");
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
    send({ type: "meet-save", meeting: meeting.id, data: { ...meeting, minutes: minutes && { markdown: minutes.markdown, mind_map: minutes.mind_map, minutes: minutes.minutes } } });
  }

  // Whisper must be stored before a recording is transcribed: asked, with its size.
  async function ensureModel() {
    const m = info(model());
    if (stored[m.name]) return true;
    const ok = await ui.ask({ title: t("mt.get.t", m.label), message: t("mt.get", m.label, ui.size1(m.bytes)), ok: t("mt.model.dl", ui.size1(m.bytes)), cancel: t("ask.cancel") });
    if (!ok) return false;
    say("mt-model-note", t("mt.model.downloading", m.label));
    const done = new Promise((resolve) => (waitStored = resolve));
    send({ type: "meet-download", name: m.name, url: URL_BASE + m.name });
    return (await done) !== false;
  }
  let waitStored = null;

  // ---- Recording ----
  async function record() {
    if (rec) return stop();
    if (!navigator.mediaDevices?.getUserMedia) return say("mt-rec-note", t("mt.insecure"), true);
    if (!(await ensureModel())) return;
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      return say("mt-rec-note", t("mt.nomic", e?.message ?? e), true);
    }
    newMeeting("");
    const ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream), proc = ctx.createScriptProcessor(4096, 1, 1), mute = ctx.createGain();
    mute.gain.value = 0;
    src.connect(proc);
    proc.connect(mute);
    mute.connect(ctx.destination);
    const r = { stream, ctx, src, proc, mute, state: { t: 0, prev: 0 }, buf: [], have: 0, samples: 0, sent: 0, tick: 0 };
    proc.onaudioprocess = (e) => {
      const x = resample(e.inputBuffer.getChannelData(0), ctx.sampleRate, r.state);
      r.buf.push(new Float32Array(x));
      r.have += x.length;
      r.samples += x.length;
      if (r.have >= WINDOW_SECONDS * RATE) flush(r, false);
    };
    r.tick = setInterval(progress, 1000);
    rec = r;
    $("mt-rec").setAttribute("aria-pressed", "true");
    $("mt-rec").querySelector("span").textContent = t("mt.stop");
    progress();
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
    try { r.src.disconnect(); r.proc.disconnect(); r.mute.disconnect(); } catch {}
    r.stream.getTracks().forEach((tr) => tr.stop());
    r.ctx.close();
    flush(r, true);
    $("mt-rec").setAttribute("aria-pressed", "false");
    $("mt-rec").querySelector("span").textContent = t("mt.rec");
    progress();
  }
  // A recording chosen: decoded by the browser, mixed to mono at 16 kHz, cut into windows.
  async function take(file) {
    if (!file || rec) return;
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
    for (let at = 0; at < x.length; at += WINDOW_SECONDS * RATE) sendWindow(x.slice(at, at + WINDOW_SECONDS * RATE), at / RATE);
  }

  // ---- The minutes ----
  function transcript() {
    return { language: meeting.language, segments: meeting.segments.map(({ start, end, text }) => ({ start, end, text })) };
  }
  function make() {
    if (!meeting?.segments.length) return;
    if (!ui.chatReady()) return say("mt-min-note", t("mt.min.nomodel"), true);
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
  function drawMinutes() {
    $("mt-out").hidden = !minutes;
    if (!minutes) return;
    ui.markdown($("mt-minutes"), minutes.markdown);
    const tree = mapTree(minutes.mind_map);
    $("mt-map").replaceChildren(...tree.children);
    const box = $("mt-text");
    box.replaceChildren(...meeting.segments.map((s) => {
      const p = document.createElement("p");
      const at = document.createElement("span");
      at.className = "mt-at";
      at.textContent = clock(s.start);
      p.append(at, s.text);
      return p;
    }));
    showTab(tab);
  }
  function transcriptMd() {
    return meeting.segments.map((s) => `[${clock(s.start)}] ${s.text}`).join("\n") + "\n";
  }
  async function copy() {
    if (!minutes) return;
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
      name.textContent = (m?.title || m?.date || it.id) + " · " + t("mt.lib.item", it.windows, ui.size1(it.bytes)) + (m?.minutes ? " · " + t("mt.lib.min") : "");
      const open = document.createElement("button");
      open.className = "ghost";
      open.type = "button";
      open.textContent = t("mt.lib.open");
      open.disabled = !m?.segments;
      open.onclick = () => {
        meeting = { ...m, windows: m.windows ?? 0, done: m.done ?? m.windows ?? 0, failed: m.failed ?? 0 };
        minutes = m.minutes ?? null;
        drawLive();
        drawMinutes();
        progress();
      };
      const del = document.createElement("button");
      del.className = "ghost";
      del.type = "button";
      del.title = t("mt.lib.del");
      del.setAttribute("aria-label", t("mt.lib.del"));
      del.innerHTML = '<svg class="ic"><use href="#i-trash"/></svg>';
      del.onclick = async () => {
        const ok = await ui.ask({ title: t("mt.lib.del"), message: t("mt.lib.delask", m?.title || it.id), ok: t("mt.lib.del"), cancel: t("ask.cancel"), danger: true });
        if (ok) send({ type: "meet-delete", meeting: it.id });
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
        meeting.done++;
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
        meeting.done++;
        meeting.failed = (meeting.failed ?? 0) + 1;
        meeting.error = m.memory ? t("mt.err.memory", info(m.memory.name)?.label ?? m.memory.name, ui.size1(m.memory.bytes)) : m.message;
        progress();
        save();
        return true;
      }
      case "meet-saved":
        saving = false;
        if (saveAgain) {
          saveAgain = false;
          save();
        } else send({ type: "meet-list" });
        return true;
      case "meet-list":
        drawList(m.meetings);
        return true;
      case "meet-plan":
        say("mt-min-note", t(m.plan.parts > 1 ? "mt.min.parts" : "mt.min.one", m.plan.parts, m.plan.language.name));
        return true;
      case "meet-progress":
        if (m.id !== minutesId) return true;
        say("mt-min-note", m.answered < m.steps - (m.steps > 1 ? 1 : 0) ? t("mt.min.part", m.answered + 1, m.steps > 1 ? m.steps - 1 : 1) : t("mt.min.join"));
        return true;
      case "meet-minutes":
        if (m.id !== minutesId) return true;
        writing = false;
        minutes = { markdown: m.markdown, mind_map: m.mind_map, minutes: m.minutes, text: m.text };
        say("mt-min-note", t("mt.min.done", m.plan.parts));
        drawMinutes();
        drawModel();
        save();
        return true;
      case "progress":
        if (m.what !== "whisper") return false;
        say("mt-model-note", t("mt.model.progress", ui.size1(m.done), ui.size1(m.total || 0)));
        return true;
      case "error":
        saving = saveAgain = false;
        // An error while a model downloads or minutes are written: said here too.
        if (waitStored) {
          waitStored(false);
          waitStored = null;
          say("mt-model-note", m.message, true);
        }
        if (writing) {
          writing = false;
          say("mt-min-note", m.message, true);
          drawModel();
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
    send({ type: "meet-list" });
  }
  return { open, onMessage, fill, state: () => ({ meeting, minutes, stored }) };
}

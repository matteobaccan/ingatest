// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// The demo page: picks a model (a suggested one, a link, a file of this device), keeps
// downloads in OPFS, runs Inga in a Web Worker (worker.js) and streams its answers with
// their speed. Every path is relative: the folder can be served as static files from
// anywhere (HTTPS needed for OPFS and workers off localhost).

import { markdown } from "./md.js";
import { createPicker, iconEl, fitOf, gpuFit, smallerPick, variantUrl, fileOf } from "./picker.js";
import { infoSections, infoText, renderInfo } from "./info.js";
import * as chats from "./chats.js";
import { t, tn, setLang, num, size, size1, perS } from "./i18n.js";
import { ask as askBox, setupAsk } from "./ask.js";
import { fmt, createRate, downloadLine, estimate, lastSpeed, saveSpeed } from "./eta.js";
import { gauge, gaugeTitle, promptLimit, detail, AUTO_FLOOR } from "./ctx.js";
import { PRESET_FIELDS, catalogEntry, presetOf, presetValues, handFromSaved, describePreset } from "./preset.js";
import { createReader } from "./voice.js";
import { createMeetings, defaultModel } from "./meetings.js";
import { createTalk } from "./talk.js";
import { reportFacts } from "./report.js";
import { spokenPrompt, repeats, quotes } from "./turns.js";
import { gpuPace, paceText, adapterKey, adapterName, adapterFields, lossOf, noteLoss, tryGpuAgain, readLosses, writeLosses, browserText } from "./gpupace.js";

// The test models: a fixed list, so runs on different devices compare (the maintainer's
// matrix of models x CPU / GPU, with the Standard test). Sizes are approximate.
const HF = "https://huggingface.co/";
const SUGGESTED = [
  { label: "SmolLM2-135M-Instruct, Q8_0", size: "about 0.14 GiB", licence: "Apache-2.0",
    url: HF + "bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q8_0.gguf" },
  { label: "Qwen3-0.6B, Q4_K_M (the draft model for Qwen3-4B)", size: "about 0.4 GiB", licence: "Apache-2.0",
    url: HF + "unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf" },
  { label: "Llama-3.2-1B-Instruct, Q4_K_M", size: "about 0.8 GiB", licence: "Llama 3.2 Community License",
    url: HF + "bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf" },
  { label: "Qwen3-4B, Q4_K_M", size: "about 2.3 GiB", licence: "Apache-2.0",
    url: HF + "unsloth/Qwen3-4B-GGUF/resolve/main/Qwen3-4B-Q4_K_M.gguf" },
  // Check the link: this repository path could not be verified from where the list was
  // written (no access to huggingface.co); a 404 shows as the download's HTTP error.
  { label: "Gemma 4 E4B, IQ2_M", size: "about 3.1 GiB", licence: "Gemma Terms of Use",
    url: HF + "unsloth/gemma-4-E4B-it-GGUF/resolve/main/gemma-4-E4B-it-UD-IQ2_M.gguf" },
];

const $ = (id) => document.getElementById(id);
const fileName = (url) => decodeURIComponent(new URL(url).pathname.split("/").pop() || "model.gguf");

let worker = null;
let source = null; // what the loaded model came from: {name} (OPFS) or {file}
let busy = false;
let messages = []; // the current conversation's messages ({role, content, ...}: chats.js)
let chat = null; // the current conversation (chats.js), null until its first message
let answer = null; // the element of the answer streaming
let answerBox = null; // its message (the bubble with the speed line)
let answerSeed = null; // the seed it draws with
let answerText = ""; // its raw text (what goes back to the model), rendered as Markdown
let answerPieces = 0; // the pieces it received (about its tokens), for a GPU lost
let renderTimer = null; // a render of the answer pending (at most one every RENDER_MS)
const RENDER_MS = 100;
let thinking = null; // the <details> of its reasoning, once a thinking model reasons
let used = false; // this worker has loaded a model: its WebAssembly memory never shrinks
let stopFlag = null;
let keepChat = false; // the model loads again after a stop: the chat stays
let lostGpu = null; // {name, label, adapter, cpu}: the model a GPU lost (gpuLost), until a load
let gpuUsed = ""; // the GPU memory limit of the load, as the load line says it
let gpuLabel = ""; // the same with why (Auto's rule, or the Settings'), for the Info panel
let limitUsed = ""; // the memory limit the model being loaded was given, as the load line says it
let deviceUsed = { device: "cpu", label: "" }; // the device chosen for it (chooseDevice)
let onGpu = false; // the loaded model runs on the GPU (WebGPU)
let echo = null; // whether the last answer, or its reasoning, has the question ({answer, reasoning}), for the reports
let lastStats = null; // the last answer's statistics ("done"), for the report
let modelName = ""; // the loaded model's name, on its answers
let pageReady = false; // the page's script has run to its end (the picker made)
let loadedInfo = null; // the last "loaded" message: info, memory, gpu, note
// Whether the loaded model can think (its chat template's marks, `info.thinks`; a module
// that does not say counts as yes): Think shows, and `thinking` is sent, only then.
const thinks = () => loadedInfo?.info?.thinks !== false;
// The options without `thinking` for a model that cannot think.
const thinkOpts = (opts) => {
  if (thinks()) return opts;
  const { thinking: _, ...rest } = opts;
  return rest;
};
// Shows the Think switch for a model that can think, hides it otherwise.
const drawThink = () => { $("think").closest("label").hidden = !thinks(); };
// The published page (GitHub Pages, docs/wasm.md; `?published` elsewhere): Device defaults
// to the GPU where the browser has WebGPU, off iOS (report.js reads the page's state).
const PUBLISHED = location.hostname.endsWith(".github.io") || new URLSearchParams(location.search).has("published");

function status(text, err = false) {
  $("status").textContent = text;
  $("status").className = err ? "err" : "";
  $("status").removeAttribute("aria-expanded");
  $("status").removeAttribute("tabindex");
  $("status").removeAttribute("role");
}

// A load's summary on a phone-sized line: what loaded and where, then the one piece of
// advice that matters; the rest (memory, limits, storage, context, draft) is in the same
// element, shown when the line is clicked or tapped (and in the load log). A text of a
// thousand characters wrapped to thirty lines took the chat's and the composer's room.
function statusLoaded(summary, advice, details) {
  const el = $("status");
  el.className = "loaded";
  el.textContent = summary;
  if (advice) el.append(Object.assign(document.createElement("span"), { className: "advice", textContent: " " + advice }));
  if (details) {
    el.append(Object.assign(document.createElement("span"), { className: "more", textContent: " " + details }));
    el.setAttribute("aria-expanded", "false");
    el.setAttribute("role", "button");
    el.tabIndex = 0;
  }
  loadLog([summary, advice, details].filter(Boolean).join(" "));
}
// A note after the status line, kept visible: a load's summary keeps its parts.
function statusAppend(text) {
  const el = $("status");
  if (!el.classList.contains("loaded")) return status(el.textContent + " " + text, el.className === "err");
  el.append(Object.assign(document.createElement("span"), { className: "note", textContent: " " + text }));
}

function toggleStatus() {
  const el = $("status");
  if (!el.classList.contains("loaded") || !el.querySelector(".more")) return;
  const open = el.classList.toggle("open");
  el.setAttribute("aria-expanded", String(open));
}
$("status").addEventListener("click", toggleStatus);
$("status").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  toggleStatus();
});

function progress(done, total, text = "") {
  const p = $("progress");
  p.hidden = !total;
  p.title = text;
  if (total) {
    p.max = total;
    p.value = done;
  }
}

// The download running (fromUrl): its smoothed rate (eta.js), on this session's bytes.
let dlRate = null;

function setBusy(b) {
  busy = b;
  // Inga's mark animates while the page works (a load, an answer), as inga serve's.
  $("brand-mark").classList.toggle("busy", b);
  for (const id of ["url-go", "file"]) $(id).disabled = b;
  document.querySelectorAll("button[data-act]").forEach((x) => (x.disabled = b));
  const loaded = !!source;
  // No model any more (given back, lost, deleted): its lock goes.
  if (!loaded && !b && modelLock) dropModelLock();
  $("send").disabled = b || !loaded || talk.active();
  $("stdtest").disabled = b || !loaded;
  $("prompt").disabled = !loaded || talk.active();
  $("talk").disabled = !talk.active() && (b || !loaded);
  $("reset").disabled = b;
  // The current conversation's entry stays on while the page works: it is the way back to
  // the chat from another view (New chat shows the chat then, without starting one).
  for (const x of document.querySelectorAll("#convs button")) x.disabled = b && !(x.classList.contains("open") && x.closest("li")?.getAttribute("aria-current") === "true");
  $("gpubench").disabled = b || !loaded || !onGpu;
  sendHint();
  // An empty chat says whether a model is there (a load, a model deleted).
  const empty = $("chat").querySelector(".empty");
  if (pageReady && empty && empty.dataset.loaded !== String(loaded)) renderChat();
  $("gpuprofile").disabled = b || !loaded || !onGpu;
  // Free again: the context gauge counts what the model would now read.
  if (!b) countSoon(0);
  else drawGauge();
}

// ---- The context gauge: the ring next to Send (ctx.js) ----

let ctxUsed = 0; // the tokens of the conversation as the model reads it, the draft included
let countId = 0; // the last count asked of the worker (older answers are ignored)
let countTimer = null;
let trimmedNote = ""; // the oldest messages left out of the answer running, said
let ctxParts = null; // the parts of the last count made with the panel open (ctx.js's breakdown); null: not counted
const COUNT_MS = 400; // the pause in typing before the draft is counted

// The context the loaded model has (its n_ctx), else the Settings' context (Auto: the
// least Auto gives).
function ctxSize() {
  return loadedInfo?.info?.ctx || ctx() || AUTO_FLOOR;
}

// The Settings' Max tokens: what the answer may take, 1024 by default (256 before:
// testers kept hitting it). The room it keeps is at most half of the context (ctx.js's
// answerRoom), so a default above the context's room never crowds the question out.
// Left at its default (never changed by hand), it is at least THINK_MAX for a model that
// thinks with Think on: its reasoning alone often takes more than 1024 tokens.
const MAX_DEFAULT = 1024;
const THINK_MAX = 2048;
let thinkHand = false; // Think changed by hand: kept over any model's default
let maxHand = false; // Max tokens changed by hand (the Settings, or "Raise to …")
function maxTokens() {
  const v = Number($("max").value) || MAX_DEFAULT;
  return !maxHand && thinks() && $("think").checked ? Math.max(v, THINK_MAX) : v;
}

function drawGauge() {
  const size = ctxSize();
  const g = gauge(ctxUsed, size);
  const el = $("ctx-gauge");
  el.hidden = !source || !g.show;
  $("ctx-ring").setAttribute("stroke-dasharray", g.pct.toFixed(1) + " 100");
  $("ctx-pct").textContent = g.shown + "%";
  el.title = gaugeTitle(t, ctxUsed, size) + (autoLine ? "\n" + autoLine : "") + (ctxLine ? "\n" + ctxLine : "");
  el.setAttribute("aria-label", el.title);
  el.classList.toggle("warn", g.level === "warn");
  el.classList.toggle("full", g.level === "full");
  if (el.hidden) closeDetail();
  else if (!$("ctx-pop").hidden) drawDetail();
}

// The ring's panel, as inga serve's web UI's: the tokens used of the context, what fills
// it (the system prompt, the past messages sent, the draft) and the room kept for the
// answer, the messages the next question would leave out, and the context's size and
// where it comes from. Its parts are counted when it opens and with each count while it
// is open (`countSoon`); closed, the gauge counts only the total.
function drawDetail() {
  const pop = $("ctx-pop");
  const size = ctxSize();
  const d = detail(ctxUsed, size, ctxParts, maxTokens());
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  pop.textContent = "";
  const head = el("b", null, t("ctx.title") + " · " + t("ctx.of", d.used, d.size));
  head.id = "ctx-pop-h";
  pop.append(head, el("div", "note", t("ctx.used", d.shown, d.free)));
  const list = el("div", "parts");
  // Not counted yet (the worker busy with an answer, or the count on its way).
  if (ctxParts === null && ctxUsed) list.append(el("div", "note", t("ctx.counting")));
  for (const r of d.rows) {
    const bar = el("span", "bar " + r.key);
    bar.style.width = (r.n ? Math.max(1, r.w) : 0) + "%";
    const track = el("span", "track");
    track.append(bar);
    const row = el("div", "part " + r.key);
    row.dataset.part = r.key;
    row.append(el("span", "lbl", t("ctx.part." + r.key)), track, el("span", "num", String(r.n)));
    list.append(row);
  }
  pop.append(list);
  if (d.dropped) pop.append(el("div", "note warn", t(d.dropped === 1 ? "ctx.drop.one" : "ctx.drop", d.dropped)));
  pop.append(el("div", "note small", t("ctx.size", size, t(loadedInfo?.info?.ctx ? "ctx.src.model" : "ctx.src.set"))));
  if (autoLine) pop.append(el("div", "note small", autoLine));
  if (ctxLine) pop.append(el("div", "note small warn", ctxLine));
  const want = Number($("ctx").value);
  if (loadedInfo?.ctx_asked && want && want !== loadedInfo.ctx_asked) pop.append(el("div", "note small", t("ctx.pending", want)));
}

function openDetail() {
  $("ctx-pop").hidden = false;
  $("ctx-gauge").setAttribute("aria-expanded", "true");
  drawDetail();
  // The parts: counted now.
  countSoon(0);
}

function closeDetail(focus = false) {
  if ($("ctx-pop").hidden) return;
  $("ctx-pop").hidden = true;
  $("ctx-gauge").setAttribute("aria-expanded", "false");
  if (focus) $("ctx-gauge").focus();
}

// Counts, after `ms`, the tokens of what the model would read now: the system prompt,
// the messages "Past messages sent" keeps and the draft being written. Not while the
// worker is busy (it counts after the answer).
function countSoon(ms = COUNT_MS) {
  clearTimeout(countTimer);
  countTimer = setTimeout(() => {
    countTimer = null;
    if (!source || !worker || busy) return drawGauge();
    const draft = $("prompt").value.trim();
    const sent = wire(draft ? messages.concat({ role: "user", content: draft }) : messages);
    if (!sent.length) {
      ctxUsed = 0;
      ctxParts = { total: 0, system: 0, past: 0, draft: 0, kept: 0, dropped: 0 };
      return drawGauge();
    }
    // The panel open: its parts too, and what the next question would leave out.
    const open = !$("ctx-pop").hidden;
    worker.postMessage({ type: "count", id: ++countId, messages: sent, opts: thinkOpts({ thinking: $("think").checked }),
      detail: open, draft: !!draft, fit: open ? promptLimit(ctxSize(), maxTokens()) : undefined });
  }, ms);
}

// Renders the answer streaming from its raw text: now, or (`soon`) within RENDER_MS,
// so a fast stream does not rebuild it at every piece.
function renderAnswer(soon) {
  if (soon) {
    renderTimer ??= setTimeout(() => {
      renderTimer = null;
      if (answer) {
        const box = $("chat");
        const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
        markdown(answer, answerText);
        if (atEnd) box.scrollTop = box.scrollHeight;
      }
    }, RENDER_MS);
    return;
  }
  clearTimeout(renderTimer);
  renderTimer = null;
  if (answer) {
    const box = $("chat");
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 60;
    markdown(answer, answerText);
    // The text as the model wrote it, for the browser tests (the rendering drops marks).
    answer.dataset.raw = answerText;
    if (atEnd) box.scrollTop = box.scrollHeight;
  }
}

// The answer is over (done, stopped, failed): its last render, and no element left.
function endAnswer() {
  reloadLater();
  clearTimeout(quietTimer);
  quietTimer = null;
  quietShown = false;
  renderAnswer(false);
  answer = null;
  thinking = null;
}

function startWorker() {
  worker = new Worker("worker.js", { type: "module" });
  used = false;
  meetings.workerStarted();
  worker.onmessage = ({ data: m }) => onMessage(m);
  worker.onerror = (e) => {
    e.preventDefault?.();
    workerLost(`The worker failed: ${e.message || "an error with no message"}`);
  };
  worker.onmessageerror = () => workerLost("The worker sent a message the page could not read");
}

// ---- The watchdog of loads: a worker the browser stopped answers nothing more ----

// While a model loads, the worker reports at least every few MiB read; with no message
// for WATCHDOG_MS the browser most likely stopped it (Safari on iOS ends a worker that
// passes the tab's memory without an error event), and the page would wait forever.
// `?watchdog_ms=N` in the page's address shortens it (the browser tests).
const WATCHDOG_MS = Number(new URLSearchParams(location.search).get("watchdog_ms")) || 45000;
let watchdog = null;
let loading = false; // a load is in progress (a load message sent, no answer yet)

function armWatchdog() {
  clearTimeout(watchdog);
  watchdog = loading ? setTimeout(() => workerLost(null), WATCHDOG_MS) : null;
}

// The answers' watch: the watchdog covers loads only, so a worker the browser ends
// during an answer (Safari on iOS does it without an error event) left the page
// waiting with no word. With no message from the worker for QUIET_MS while an answer
// runs, the page says so (and logs it); it does not end the worker, as a long prompt
// on a phone's CPU may take that long before its first token.
const QUIET_MS = Number(new URLSearchParams(location.search).get("quiet_ms")) || 60000;
let quietTimer = null;
let quietShown = false;
function armQuiet() {
  clearTimeout(quietTimer);
  // A word after the warning: the worker is alive, the answer goes on.
  if (quietShown) {
    quietShown = false;
    status(t("st.answering"));
  }
  quietTimer = setTimeout(() => {
    if (!answer) return;
    const msg = t("st.quiet", QUIET_MS / 1000);
    loadLog(msg);
    // A warning, not an error: the answer may still come.
    status(msg);
    quietShown = true;
  }, QUIET_MS);
}

function startLoading() {
  talk.end(["talk.loading"]);
  loading = true;
  armWatchdog();
}

function stopLoading() {
  loading = false;
  armWatchdog();
}

// The worker is gone or stuck: say so, start a fresh one, and let the user try again.
// `why`: an error the worker raised; null for the watchdog's silence.
function workerLost(why) {
  const wasLoading = loading;
  stopLoading();
  if (!wasLoading && !why) return;
  status(why ? `${why}. A new worker was started: load the model again.`
    : `The browser stopped the model's worker (probably memory: no word from it for ${WATCHDOG_MS / 1000} s); ` +
      'try Device CPU or a lower limit ("Memory for the model"), then load again.', true);
  progress(0, 0);
  stdRunning = false;
  talk.end(["talk.lost"], true);
  if (answer) {
    endAnswer();
    messages.pop();
  }
  source = null;
  worker.terminate();
  startWorker();
  $("stop").disabled = true;
  setBusy(false);
}

// The load log: each step the worker reports, with its time, shown under the status
// line (a load that stops says where; Copy it into a report). The Settings' "Load log"
// keeps every step, only the start, the end and the errors, or nothing.
let logT0 = null;
const LOG_SUMMARY = /^(load asked|Loaded in|ready to chat|page error|No word|the page received|GPU lost)/;
function loadLog(text, reset = false) {
  const level = $("loglevel")?.value ?? "all";
  if (level === "off" || (level === "summary" && !LOG_SUMMARY.test(text) && !/error|fail|refus|stopp/i.test(text))) return;
  let el = document.getElementById("load-log");
  if (!el) {
    el = document.createElement("pre");
    el.id = "load-log";
    el.style.cssText = "white-space:pre-wrap;font-size:0.75rem;margin:4px 0;max-height:12em;overflow:auto;color:var(--muted)";
    $("status").after(el);
  }
  if (reset) {
    el.textContent = "";
    logT0 = null;
  }
  const now = performance.now();
  logT0 ??= now;
  el.textContent += `${((now - logT0) / 1000).toFixed(1).padStart(6)} s  ${text}\n`;
  el.scrollTop = el.scrollHeight;
}

function onMessage(m) {
  try {
    handleMessage(m);
  } catch (e) {
    // An error of the page itself (not the worker's): said, never swallowed.
    loadLog(`page error on "${m?.type}": ${e?.message ?? e}`);
    status(`The page failed on the worker's "${m?.type}" message: ${e?.message ?? e}`, true);
    try { setBusy(false); } catch {}
  }
}

// Reading an answer aloud (voice.js): the voice runs in the worker, the page plays it.
const reader = createReader({
  send: (m) => worker.postMessage(m),
  ui: { t, num, size1, ask: (o) => askBox(o), status: (x) => status(x), busy: (x) => status(x), idle: () => {} },
});

// Meetings (meetings.js): Whisper and the recordings in the worker, the page's view.
const meetings = createMeetings({
  send: (m, transfer) => worker.postMessage(m, transfer ?? []),
  keep: (m, transfer) => keeper().postMessage(m, transfer ?? []),
  ui: { t, tn, size1, num, ask: (o) => askBox(o), markdown, chatReady: () => !!loadedInfo && !released },
});

// The spoken conversation (talk.js): it asks as the person's typing does, and is told of
// the answer's pieces and end.
const talk = createTalk({
  reader,
  whisper: meetings.whisper,
  chat: {
    why: () => (!source ? ["talk.nomodel"] : busy ? ["talk.busy"] : meetings.active() ? ["talk.meeting"] : null),
    // Think off: the first word comes sooner (said in the bar).
    ask: (text, lang) => ask(text, { ...sendOpts(), thinking: false }, lang),
    busy: () => busy,
    stop: () => answer && stopAnswer(),
    // The first sound, when it comes after the answer's end.
    measure: (times) => {
      const m = messages.at(-1);
      if (answer || !m?.talk) return;
      m.talk = { ...times };
      speedLine(answerBox, m);
      persistChat();
    },
  },
  ui: { t, size1, ask: (o) => askBox(o), page: () => document.documentElement.lang, phone: () => isIOS() || defaultModel() !== "ggml-base-q5_1.bin",
    budget: () => memoryLimit().budget, changed: talkChanged, facts: () => reportFacts(), search: () => location.search },
});

// The conversation starts or ends: Think shows off while it lasts, then as it was; the
// composer's Stop gives its place to the bar's Interrupt.
let thinkWas = null;
function talkChanged() {
  const on = talk.active(), el = $("think");
  if (on) thinkWas ??= el.checked;
  el.checked = on ? false : (thinkWas ?? el.checked);
  if (!on) thinkWas = null;
  el.disabled = on;
  $("stop").hidden = on;
  setBusy(busy);
}

// The worker that stores the meetings (worker.js's keeper), started when they are first
// opened: apart from the model's, which computes for long and is ended with its model.
let keeperWorker = null;
function keeper() {
  if (keeperWorker) return keeperWorker;
  keeperWorker = new Worker("worker.js", { type: "module", name: "inga-keeper" });
  keeperWorker.onmessage = ({ data: m }) => {
    if (m.type === "error") status(t("mt.keeper", m.message), true);
    else meetings.onMessage(m);
  };
  keeperWorker.onerror = (e) => {
    e.preventDefault?.();
    status(t("mt.keeper", e.message || "an error with no message"), true);
  };
  return keeperWorker;
}

function handleMessage(m) {
  if (m.type === "progress" && talk.active() && (m.what === "whisper" || m.what === "voice")) return talk.progress(t("mt.model.progress", size1(m.done), size1(m.total || 0)));
  if (reader.onMessage(m)) return;
  if (meetings.onMessage(m)) return;
  // Any word from the worker during a load or an answer: it is alive.
  if (loading) armWatchdog();
  if (answer) armQuiet();
  switch (m.type) {
    case "step":
      if (m.text.startsWith("load asked")) loadLog(m.text, true);
      else loadLog(m.text);
      break;
    case "ready":
      // A worker started again to load a model: its progress follows.
      // An error shown (a worker lost) stays until the next action.
      if (!busy && !released && $("status").className !== "err") status(t("st.pick"));
      worker.postMessage({ type: "list" });
      break;
    case "progress": {
      if (m.what === "download" || m.what === "voice") {
        // Downloaded of the whole file, the speed and the time left (eta.js).
        dlRate ??= createRate();
        dlRate.update(m.done - (m.start ?? 0), performance.now() / 1000);
        const line = downloadLine({ done: m.done, total: m.total, rate: dlRate.rate }, t);
        status(m.what === "download" ? withKept(line) : line);
        progress(m.done, m.total, line);
        break;
      }
      const what = t({ download: "st.p.download", copy: "st.p.copy", disktest: "st.p.disktest" }[m.what] ?? "st.p.load");
      status(`${what}: ${size(m.done)}${m.total ? t("st.of", size(m.total)) : ""}`);
      progress(m.done, m.total);
      break;
    }
    case "models":
      showStored(m.models);
      showStorage();
      break;
    case "gpuprobe":
      // The GPU memory the worker measured (gpuprobe.js), kept for this adapter.
      if (m.result?.usable && gpuMeasured.key) {
        gpuMeasured.bytes = m.result.usable;
        try {
          localStorage.setItem("inga.gpumem." + gpuMeasured.key, JSON.stringify({ bytes: m.result.usable, measured: m.result.measured, why: m.result.why, at: Date.now() }));
        } catch {}
        showGpuMeasured();
      }
      if (lastLoad) Object.assign(lastLoad, { gpuProbe: false, gpuMeasured: gpuMeasured.bytes });
      loadLog(`GPU memory probe: ${Math.round(m.result.usable / MB)} MiB usable (${m.result.why}; ${Math.round(m.result.ms)} ms)`);
      break;
    case "retry":
      // The GPU refused the model while loading it: a fresh worker (an empty memory)
      // loads it on the CPU, the reason kept for the load line.
      if (lastLoad) {
        worker.terminate();
        startWorker();
        used = true;
        status(t("st.retry.cpu"));
        startLoading();
        worker.postMessage({ ...lastLoad, device: "cpu", auto: false, note: m.note });
      }
      break;
    case "loaded": {
      loadLog("the page received the model: showing it");
      stopLoading();
      progress(0, 0);
      loadedInfo = m;
      drawThink();
      ctxUsed = 0;
      ctxParts = null;
      const i = m.info;
      onGpu = i.device === "webgpu";
      modelName = i.name || source?.name || source?.file?.name || "model";
      modelMark = (source?.name && markOf[source.name]) || null;
      if (source?.name) rememberFile(modelName, source.name);
      holdModel(source?.name ?? null);
      reloadLater();
      showMark();
      $("model-name").textContent = modelName;
      $("model-chip").title = `${source?.name ?? source?.file?.name ?? ""}: ${i.architecture}, ${i.layers} layers; click for another model`;
      const cpu = `${i.isa} kernels on ${i.threads} thread${i.threads === 1 ? "" : "s"}`;
      let where = cpu;
      if (onGpu) {
        const g = i.gpu.name || "WebGPU";
        where = i.gpu_layers >= i.layers
          ? `all ${i.layers} layers${i.gpu_head ? " and the output layer" : ""} on the GPU (${g})`
          : `${i.gpu_layers} of ${i.layers} layers on the GPU (${g}), the others on the CPU (${cpu})`;
      }
      // Why the GPU runs fewer layers, or none: the model, the GPU memory, the limit.
      const why = [m.note, onGpu || deviceUsed.device === "gpu" ? i.gpu_note : "", accountingNote(i)].filter(Boolean).join(". ");
      // Auto chose the GPU, the worker the CPU (a model that needs storage).
      if (m.note?.startsWith("On the CPU")) deviceUsed.label = deviceUsed.label.replace("device GPU (Auto", "device CPU, not the GPU (Auto");
      ctxLine = ctxNote(m);
      slowLine = slowNote(i);
      autoLine = autoText(m.ctx_auto);
      showAuto();
      // Under one limit for WebAssembly memory and the GPU, with storage needed, the
      // advice is Device CPU: raising GPU memory would only take more from the CPU.
      const advice = deviceUsed.gpuReset && !onGpu ? t("lost.cpu.loaded", deviceUsed.name) : oneLimitSlow(i) ? t("slow.devcpu") : slowLine;
      statusLoaded(`Loaded in ${m.secs.toFixed(1)} s: ${i.architecture}, ${i.layers} layers, ${fmt(i.bytes)} of weights, ` +
        `context ${i.ctx}, ${where};`, advice,
        `WebAssembly memory ${fmt(m.memory)}${gpuBytes(m.gpu)}; ` +
        `${limitUsed}; ${deviceUsed.label}.` + (variantLine(source?.name) ? " " + variantLine(source?.name) + "." : "") + (why ? ` ${why}.` : "") + streamNote(i) + draftNote(i) + (reloadWhy ? " " + t("reloaded", ...reloadWhy) : "") +
        (autoLine ? " " + autoLine + "." : "") + (ctxLine ? " " + ctxLine : ""));
      reloadWhy = null;
      $("wmem-hint").textContent = "";
      presetAfterLoad(i);
      echo = null;
      if (i.chat_template === false) statusAppend(t("chat.notemplate"));
      // A model loaded: a new conversation (the earlier ones stay in the side bar).
      if (!keepChat) newChat();
      keepChat = false;
      setBusy(false);
      showView("chat");
      $("prompt").focus();
      loadLog("ready to chat");
      // "Raise the context and regenerate": the answer again, with the new context.
      if (afterLoad) {
        const f = afterLoad;
        afterLoad = null;
        f();
      }
      break;
    }
    case "piece":
      if (!answer) break;
      answerPieces++;
      liveSpeed();
      if (m.reasoning) think(m.text);
      else {
        // Blank lines before the answer (after </think>, or before <think>) are dropped.
        const text = answerText ? m.text : m.text.trimStart();
        if (!text) break;
        // The answer starts: the reasoning folds away.
        if (thinking?.open && !answerText) thinking.open = false;
        answerText += text;
        talk.piece(text);
        renderAnswer(true);
      }
      break;
    case "count":
      // A module without countChat: the gauge keeps the last answer's tokens.
      if (m.id === countId && m.tokens != null) ctxUsed = m.tokens;
      // No parts: not asked (the panel closed), or not countable (false: a module without countChat).
      if (m.id === countId) ctxParts = m.parts ?? (m.tokens == null ? false : null);
      drawGauge();
      break;
    case "warmed":
      loadLog(m.skipped ? `warm-up skipped: ${m.skipped}` : `warm-up: ${m.tokens} of the ${m.total} tokens before the question processed ahead in ${Math.round(m.ms)} ms${m.stopped ? ", stopped by a question" : ""}`);
      break;
    case "trimmed":
      trimmedNote = t(m.dropped === 1 ? "ctx.trimmed.one" : "ctx.trimmed", m.dropped);
      status(t("st.answering") + " " + trimmedNote);
      break;
    case "done": {
      const s = m.stats;
      // What the conversation now takes: the prompt and the answer (counted exactly next).
      ctxUsed = s.prompt_tokens + s.gen_tokens;
      ctxParts = null;
      lastStats = { ...s, memory: m.memory, gpu: m.gpu };
      // Only the answer goes back to the model, as in inga serve's web UI; the reasoning
      // and the speeds are kept for the page.
      const reasoning = thinking?.lastChild?.textContent || undefined;
      // How it ended (`max_tokens`: the limit) and the limit, for the note under it.
      const said = { role: "assistant", content: answerText, reasoning, model: modelName, ...(modelMark ? { mark: modelMark } : {}), at: Date.now(), seed: answerSeed,
        stop: s.stop, max: askedOpts?.max_tokens, ctx: ctxSize(), think: askedOpts?.thinking !== false && thinks(),
        stats: { prompt_tps: s.prompt_tps, gen_tps: s.gen_tps, prompt_tokens: s.prompt_tokens, gen_tokens: s.gen_tokens, ttft_ms: s.ttft_ms } };
      const times = talk.times();
      if (times) said.talk = times;
      const asked = messages.at(-1)?.content ?? "";
      echo = { answer: repeats(asked, answerText), reasoning: quotes(asked, reasoning ?? "") };
      messages.push(said);
      speedLine(answerBox, said);
      if (loadedInfo?.info?.chat_template === false) {
        answer.after(Object.assign(document.createElement("p"), { className: "meta notemplate", textContent: t("chat.notemplate") }));
      }
      if (!stdRunning) limitNote(answerBox, said, true);
      endAnswer();
      persistChat();
      $("stop").disabled = true;
      // In the page's language, its numbers too (i18n.js num).
      const r = s.reasoning_tokens ? t("st.thinking", num(s.reasoning_tokens)) : "";
      const stopKey = "st.stop." + s.stop;
      const stop = t(stopKey) === stopKey ? s.stop : t(stopKey);
      $("stats").textContent = (s.ttft_ms != null ? t("speed.first", num(Math.round(s.ttft_ms))) + " · " : "") + t("st.prompt", num(s.prompt_tokens - s.cached_tokens), num(s.prompt_tps, 1), num(s.cached_tokens)) +
        " · " + t("st.answer", num(s.gen_tokens), num(s.gen_tps, 1), r) +
        ` · ${stop} · ` + t("st.memory", size(m.memory) + (m.gpu ? t("st.gpu", size(m.gpu.weight_bytes), size(m.gpu.other_bytes)) : "")) +
        readNote(s) + draftStats(s) + (s.gpu_sampled ? " · " + t("st.sampled", num(s.gpu_sampled)) : "") + " · " + t("st.seed", answerSeed) +
        (slowLine ? ` · ${slowLine}` : "");
      status(trimmedNote ? t("st.ready") + " " + trimmedNote : t("st.ready"));
      trimmedNote = "";
      if (stdRunning) {
        stdRunning = false;
        const line = standardLine(s, m);
        $("std-line").textContent = line;
        $("std-out").hidden = false;
        keepResult(line);
        status(t("st.ready.std"));
      }
      setBusy(false);
      talk.done();
      talk.free();
      break;
    }
    case "gpuprofile":
      showKernels(m);
      $("stop").disabled = true;
      status(t("st.ready.kernels"));
      newChat();
      setBusy(false);
      break;
    case "gpubench":
      showBench(m);
      if (m.done) {
        $("stop").disabled = true;
        status(t("st.ready.bench"));
        newChat();
        setBusy(false);
      }
      break;
    case "disktest":
      progress(0, 0);
      $("disktest-out").textContent = `Read ${perS(m.read_bps)}, write ${perS(m.write_bps)} (${fmt(m.bytes)}, read back right after writing).`;
      status(t("st.ready"));
      setBusy(false);
      break;
    case "gpulost":
      gpuLost(m);
      break;
    case "error":
      afterLoad = null;
      stopLoading();
      progress(0, 0);
      stdRunning = false;
      status(m.message, true);
      if (answer || m.panic) talk.end(["talk.error", m.message], true);
      // The module stopped (a Rust panic): the model is gone, load it again.
      if (m.panic) {
        source = null;
        used = true;
      }
      if (answer) {
        endAnswer();
        messages.pop();
      }
      $("stop").disabled = true;
      setBusy(false);
      if (m.noSpace) offerMemory(m.noSpace);
      break;
  }
}

// Adds reasoning to the answer streaming: in a "Thinking" <details> above it, open
// while the model reasons.
function think(text) {
  if (!thinking) {
    thinking = document.createElement("details");
    thinking.className = "think";
    thinking.open = true;
    const s = document.createElement("summary");
    s.textContent = "Thinking";
    const body = document.createElement("div");
    body.className = "body";
    thinking.append(s, body);
    answer.before(thinking);
  }
  const body = thinking.lastChild;
  // The blank line after <think> is dropped.
  body.textContent += body.textContent ? text : text.trimStart();
}

// The GPU benchmark's table: a row per kernel choice, as each ends.
function showBench(m) {
  const out = $("bench");
  out.textContent = "";
  const p = document.createElement("p");
  p.textContent = "GPU benchmark: the same prompt and greedy tokens per row (fewer if the model ends its answer), after a warm-up run " +
    `that compiles the row's kernels; shader-f16 ${m.shader_f16 ? "yes" : "no"}; subgroups ${m.subgroups}; ` +
    `timestamp-query ${m.timestamp_query ? "yes" : "no"}; the page's choice for this GPU: ${m.tuning}` +
    (m.done ? "." : " (running…)");
  const t = document.createElement("table");
  const head = t.insertRow();
  for (const h of ["Kernels", "Prompt tok/s", "Answer tok/s", "Tokens", "Waits", "Drawn on GPU", "Same text"]) {
    const th = document.createElement("th");
    th.textContent = h;
    head.append(th);
  }
  for (const r of m.rows) {
    const row = t.insertRow();
    const cells = r.skipped ? [r.label, r.skipped, "", "", "", "", ""]
      : [r.label, r.prompt_tps.toFixed(1), r.gen_tps.toFixed(1), `${r.prompt_tokens} + ${r.gen_tokens}`, String(r.waits), String(r.gpu_sampled),
        r.same ? "yes" : "differs"];
    for (const c of cells) row.insertCell().textContent = c;
    row.title = r.spec;
  }
  out.append(p, t);
}

// The kernel times' table: per decode step, each kernel's calls, time, share and, for
// the products, the weights' bytes read per second.
function showKernels(m) {
  const out = $("kernels");
  out.textContent = "";
  const n = Math.max(m.tokens, 1);
  const total = m.rows.reduce((a, r) => a + r.ms, 0);
  const p = document.createElement("p");
  const how = m.mode === "timestamps"
    ? "timestamp-query, each dispatch in a compute pass of its own (browsers may round timestamps, Chrome to 100 µs " +
      "unless its WebGPU developer features are on: the sums over many dispatches stay right on average)"
    : `no timestamp-query: each dispatch submitted alone and awaited, less the ${m.overhead_ms.toFixed(2)} ms round trip of an empty submission (coarse)`;
  p.textContent = `Kernel times: ${m.tokens} decode steps of the benchmark's prompt, kernels ${m.tuning}; subgroups ${m.subgroups}; ` +
    `timed by ${how}. Kernels ${(total / n).toFixed(2)} ms per token in all; the profiled steps took ${(m.wall_ms / n).toFixed(1)} ms ` +
    "each (timing slows them: the GPU benchmark's answer tok/s is the real speed).";
  const t = document.createElement("table");
  const head = t.insertRow();
  for (const h of ["Kernel", "Build", "Calls per token", "ms per token", "Share", "GiB/s"]) {
    const th = document.createElement("th");
    th.textContent = h;
    head.append(th);
  }
  for (const r of m.rows) {
    const row = t.insertRow();
    const gbs = r.bytes && r.ms > 0 ? gibs(r.bytes / (r.ms / 1e3)) : "";
    for (const c of [r.label, r.kernel, (r.calls / n).toFixed(1), (r.ms / n).toFixed(3), total > 0 ? `${((100 * r.ms) / total).toFixed(1)} %` : "", gbs]) {
      row.insertCell().textContent = c;
    }
  }
  const bytes = m.rows.reduce((a, r) => a + r.bytes, 0);
  const mv = m.rows.filter((r) => r.bytes).reduce((a, r) => a + r.ms, 0);
  const sum = t.insertRow();
  for (const c of ["All kernels", "", (m.rows.reduce((a, r) => a + r.calls, 0) / n).toFixed(1), (total / n).toFixed(3), "100 %",
    mv > 0 ? `${gibs(bytes / (mv / 1e3))} (products)` : ""]) sum.insertCell().textContent = c;
  out.append(p, t);
}

// Bytes per second as GiB/s, the number only, with three significant digits (a software
// GPU reads far under 0.1).
function gibs(bps) {
  const v = bps / 2 ** 30;
  return v >= 100 ? v.toFixed(0) : v.toPrecision(3);
}

function gpuProfile() {
  if (busy || !onGpu) return;
  setBusy(true);
  $("stop").disabled = false;
  $("kernels").textContent = "";
  status(t("st.kernels"));
  const n = Number(new URLSearchParams(location.search).get("bench_tokens")) || 16;
  worker.postMessage({ type: "gpuprofile", tokens: n });
}

function gpuBench() {
  if (busy || !onGpu) return;
  setBusy(true);
  $("stop").disabled = false;
  $("bench").textContent = "";
  status(t("st.bench"));
  // `?bench_tokens=N` in the page's address: N tokens instead of 32; `?bench_rows=0,3`:
  // only those of the benchmark's configurations (the browser tests, on a software GPU,
  // run it in parts).
  const q = new URLSearchParams(location.search);
  const n = Number(q.get("bench_tokens")) || 32;
  const rows = q.get("bench_rows")?.split(",").map(Number).filter(Number.isInteger) || undefined;
  worker.postMessage({ type: "gpubench", tokens: n, rows });
}

// How the memory limit was applied with layers on the GPU: one limit for WebAssembly
// memory and the GPU's bytes, or the limit for WebAssembly memory alone (the test of
// whether iOS counts a tab's GPU buffers with its memory); and the warning when that
// one limit makes the CPU read layers from storage.
// One limit for WebAssembly memory and the GPU's bytes, and a model that needs storage:
// probably slower than Device CPU (accountingNote's warning).
const oneLimitSlow = (i) => i.gpu_accounting === "one" && !!(i.streamed_layers || i.output_parts);

function accountingNote(i) {
  if (!i.gpu_accounting) return "";
  const gpu = fmt(i.gpu_planned);
  const how = $("gacct").value === "auto" ? (isIOS() ? ", Auto on iOS" : ", Auto off iOS") : "";
  let t = i.gpu_accounting === "separate"
    ? `GPU memory accounting: apart${how} (the limit covers WebAssembly memory only, ${fmt(i.memory_planned)} planned; the GPU's ${gpu} only its own budget)`
    : `GPU memory accounting: one limit${how} (the GPU's ${gpu} counted with WebAssembly memory, ${fmt(i.memory_planned)} planned in all)`;
  if (oneLimitSlow(i)) {
    t += `. Warning: slower than Device CPU, probably: this model needs storage, and the GPU's share of the one limit leaves the CPU ` +
      `${fmt(i.resident_weights)} of weights and ${fmt(i.stream_read_per_token)} read from storage per token ` +
      `(Qwen3-4B on an iPhone 16 Pro: 0.9 tok/s this way, 2.3 on Device CPU)`;
  }
  return t;
}

// The GPU's share of memory: the weights uploaded and the other buffers (KV cache,
// activations).
function gpuBytes(g) {
  return g ? `, GPU ${fmt(g.weight_bytes)} of weights + ${fmt(g.other_bytes)}` : "";
}

// The Device setting: the GPU only where the browser has WebGPU.
function setupDevice() {
  const opt = $("device").querySelector("option[value=gpu]");
  if (!navigator.gpu) {
    opt.disabled = true;
    // A short label (the Device description says why); setLang keeps it.
    opt.dataset.i18n = "opt.gpu.na";
    opt.textContent = t("opt.gpu.na");
    opt.title = "This browser has no WebGPU (navigator.gpu)";
    if ($("device").value === "gpu") $("device").value = "cpu";
  }
}

// Adapters on which the GPU was measured faster than the CPU with the same model, for
// Device "Auto" ({adapter: a pattern of the adapter's name}). None yet: on the iPhone 16
// Pro (adapter "apple") Qwen3 0.6B answered at 16.3 tok/s on the GPU and about 25 on the
// CPU, and Llama 3.2 1B Q4_K_M's prompt ran at 8.8 tok/s on the GPU against 24.3.
// `?gpu_faster` in the page's address takes every adapter for one (the browser tests).
const GPU_FASTER = new URLSearchParams(location.search).has("gpu_faster") ? [{ adapter: /./ }] : [];
// `?gpu_pace=mobile` or `?gpu_pace=desktop` in the page's address forces the pacing of a
// mobile-class GPU on or off (gpupace.js; the browser tests, a tester's check).
const PACE_FORCE = new URLSearchParams(location.search).get("gpu_pace");
// This browser's localStorage, or null where reading it throws.
function store() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// The device a load uses, and what the load line says of it: the Device setting, with
// Auto resolved (the GPU when the browser has a WebGPU adapter and it was measured
// faster there, else the CPU) and the GPU dropped where the browser has none. `auto`:
// Auto chose the GPU, so the worker keeps a model that needs storage on the CPU (with
// one limit for both, the GPU's share leaves the CPU fewer weights: on an iPhone 16 Pro,
// Qwen3-4B Q4_K_M answered at 0.9 tok/s with 14 layers on the GPU against 2.3 on the CPU
// alone); with Device GPU it warns instead.
//
// After a GPU reset the user may reload on the CPU or the GPU (`force`); an adapter reset
// twice in this browser loads on the CPU unless forced (gpupace.js). On a mobile-class
// device the GPU's load is paced (`pace`: Gpu.tune's switches).
async function chooseDevice(force = null) {
  const asked = force ?? $("device").value;
  if (asked === "cpu") return { device: "cpu", label: force ? "device CPU (Reload on the CPU, after the GPU was reset)" : "device CPU (Device setting)" };
  if (!navigator.gpu) return { device: "cpu", label: `device CPU: no WebGPU in this browser (Device ${asked === "gpu" ? "GPU" : "Auto"})` };
  let adapter = null;
  try {
    adapter = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
  } catch {}
  if (!adapter) return { device: "cpu", label: "device CPU: WebGPU offers no adapter here" };
  await probeAdapter();
  // Each value once: WebKit gives "apple" as the vendor, the architecture, the device and
  // the description alike.
  const name = adapterName(adapter.info);
  const pace = gpuPace(navigator, adapter.info, PACE_FORCE);
  const paced = pace.spec ? `; paced for a mobile GPU, ${pace.why}: ${paceText(pace.spec)}` : "";
  const base = { adapter: adapterFields(adapter.info), key: adapterKey(adapter.info), name, pace: pace.spec };
  if (!force && lossOf(readLosses(store()), base.key).cpu) {
    return { ...base, device: "cpu", gpuReset: true, label: `device CPU: the GPU (${name}) was reset twice in this browser (Try the GPU again, in Settings, uses it again)` };
  }
  if (asked === "gpu") return { ...base, device: "gpu", label: `device GPU (${force ? "Reload on the GPU" : "Device setting"}, adapter ${name}${paced})` };
  if (GPU_FASTER.some((f) => f.adapter.test(name))) return { ...base, device: "gpu", auto: true, label: `device GPU (Auto: measured faster than the CPU on ${name}${paced})` };
  return { ...base, device: "cpu", label: `device CPU (Auto: the GPU, ${name}, has not been measured faster than the CPU here; choose GPU in the Settings to try it)` };
}

// What the browser's WebGPU adapter is and its limits, for the "GPU info" button.
async function gpuInfo() {
  const out = $("gpu-line");
  if (!navigator.gpu) {
    out.textContent = "No WebGPU in this browser (navigator.gpu is missing).";
    return;
  }
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (!a) {
      out.textContent = "WebGPU is there but offers no adapter.";
      return;
    }
    const i = a.info || {};
    // Each value once: WebKit gives "apple" as the vendor, the architecture, the device and
  // the description alike.
  const name = [...new Set([i.vendor, i.architecture, i.device, i.description].filter(Boolean))].join(" ") || "unnamed adapter";
    const l = a.limits;
    // The subgroups' widths: GPUAdapterInfo's (Chrome 134 on), else the older limits'.
    const lo = i.subgroupMinSize ?? l.minSubgroupSize;
    const hi = i.subgroupMaxSize ?? l.maxSubgroupSize;
    const sg = !a.features.has("subgroups") ? "no" : lo && hi ? (lo === hi ? `yes, ${lo} wide` : `yes, ${lo} to ${hi} wide`) : "yes (widths not told)";
    out.textContent = `${name}: maxBufferSize ${fmt(l.maxBufferSize)}, maxStorageBufferBindingSize ` +
      `${fmt(l.maxStorageBufferBindingSize)}, maxComputeWorkgroupStorageSize ${l.maxComputeWorkgroupStorageSize} B, ` +
      `maxStorageBuffersPerShaderStage ${l.maxStorageBuffersPerShaderStage}; shader-f16 ${a.features.has("shader-f16") ? "yes" : "no"}; ` +
      `subgroups ${sg}; timestamp-query ${a.features.has("timestamp-query") ? "yes" : "no"}.`;
  } catch (e) {
    out.textContent = "WebGPU: " + (e.message || e);
  }
}

// The test models' fold: closed by default, its state kept in this browser.
const TESTS_OPEN_KEY = "inga.testsOpen";
try {
  $("tests-fold").open = localStorage.getItem(TESTS_OPEN_KEY) === "1";
} catch {}
$("tests-fold").addEventListener("toggle", () => {
  try {
    localStorage.setItem(TESTS_OPEN_KEY, $("tests-fold").open ? "1" : "0");
  } catch {}
});

function showSuggested() {
  $("tests-count").textContent = `(${SUGGESTED.length})`;
  const ul = $("suggested");
  ul.textContent = "";
  for (const s of SUGGESTED) {
    const li = document.createElement("li");
    const d = document.createElement("div");
    d.innerHTML = `<div></div><div class="meta"></div>`;
    const file = fileName(s.url);
    const stored = storedSize[file] != null;
    d.firstChild.textContent = s.label + (stored ? " · stored ✓" : "");
    d.lastChild.textContent = `${file} · ${s.size} · ${s.licence}`;
    const b = document.createElement("button");
    b.textContent = "Get";
    b.dataset.act = "1";
    b.onclick = () => fromUrl(s.url, null, s.size);
    // Where the page cannot download (a preview frame), the file is saved by the
    // browser from this link, then picked with option 2.
    const a = document.createElement("a");
    a.href = s.url;
    a.target = "_blank";
    a.rel = "noopener";
    a.textContent = "Save file";
    const row = document.createElement("div");
    row.className = "row";
    row.append(b, a);
    li.append(d, row);
    ul.append(li);
  }
}

// A stored file's deletion, asked in the page's box.
function askDeleteFile(name, bytes) {
  return askBox({ title: t("file.del.t"), message: t("file.del.ask", "{0}", bytes != null ? fmt(bytes) : "?"), strong: name, ok: t("ask.delete"), cancel: t("ask.cancel"), danger: true });
}

// Every file this site stores (the worker lists OPFS recursively): the models, then
// anything else (an interrupted disk test, files of older pages), each with a Delete, so
// no space is used by something the page does not show.
function showStored(models) {
  const ul = $("stored");
  ul.textContent = "";
  for (const k of Object.keys(storedSize)) delete storedSize[k];
  for (const m of models) if (m.model && m.complete !== false && !m.error) storedSize[m.name] = m.size;
  sendHint();
  noModelStatus();
  showDraftChoices();
  showSuggested();
  picker.render();
  if (!models.length) {
    ul.innerHTML = `<li class="meta">None yet.</li>`;
    return;
  }
  for (const m of models) {
    const li = document.createElement("li");
    const d = document.createElement("div");
    d.innerHTML = `<div></div><div class="meta"></div>`;
    d.firstChild.textContent = m.name;
    let meta;
    if (m.error) meta = `cannot be read: ${m.error}`;
    else if (!m.model) meta = `${fmt(m.size)} · not a model of this page`;
    else if (m.complete === null) meta = `${fmt(m.size)} · complete or not: unknown (no download record)`;
    else meta = m.complete ? fmt(m.size) : `incomplete: ${fmt(m.size)}${m.total ? " of " + fmt(m.total) : ""}`;
    d.lastChild.textContent = meta;
    const row = document.createElement("div");
    row.className = "row";
    if (m.model && !m.error) {
      const load = document.createElement("button");
      load.dataset.act = "1";
      if (m.complete !== false) {
        load.textContent = "Load";
        load.onclick = () => loadStored(m.name);
      } else {
        load.textContent = "Resume";
        load.disabled = !m.url;
        load.onclick = () => fromUrl(m.url);
      }
      row.append(load);
    }
    const del = document.createElement("button");
    del.className = "ghost";
    del.dataset.act = "1";
    del.textContent = "Delete";
    del.onclick = async () => {
      if (await askDeleteFile(m.name ?? m.path, m.size)) worker.postMessage({ type: "delete", path: m.path });
    };
    row.append(del);
    li.append(d, row);
    ul.append(li);
  }
  setBusy(busy);
}

// What the page last tried to store (a link or a file), for "Load without storing".
let lastStore = null;
// A write was refused for lack of space this visit: the window is treated as private.
let noSpaceSeen = false;

// Whether this looks like a private window, where the browser keeps nothing and its
// estimate is optimistic: the conversations' IndexedDB refused (chats.js), a refused
// write this visit, or storage that is neither persistent nor more than 2 GiB. A guess:
// Chrome's incognito window reports a large quota (seen: 10 GiB) and refuses the writes.
let storageGuess = false;
const looksPrivate = () => !chats.persistent || noSpaceSeen || storageGuess;

async function showStorage() {
  if (!navigator.storage?.estimate) return;
  const e = await navigator.storage.estimate();
  const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
  storageGuess = !persisted && !!e.quota && e.quota < 2 * 1024 ** 3;
  const priv = looksPrivate();
  $("private-note").hidden = !priv;
  $("private-note").textContent = priv ? t("nospace.private") : "";
  $("storage").textContent = (priv ? t("nospace.estimate", fmt(e.usage || 0), fmt(e.quota || 0)) : `This site uses ${fmt(e.usage || 0)} of ${fmt(e.quota || 0)} available`) +
    ` · ${persisted ? "kept by the browser (persistent)" : "may be cleared by the browser when space runs low"}` +
    ` · ${navigator.deviceMemory ? "device memory about " + navigator.deviceMemory + " GiB" : ""}`;
}

// Whether a model of `bytes` fits in memory for this visit: the file is held whole and
// copied into WebAssembly memory (about twice its size at the peak, 4 GiB at most), against
// half the device memory the browser tells (rounded, 8 GiB at most), or 1 GiB when it says nothing.
function fitsInMemory(bytes) {
  const have = navigator.deviceMemory ? navigator.deviceMemory * 1024 ** 3 / 2 : 2 * 1024 ** 3;
  return bytes != null && bytes * 2 <= have && bytes < 3 * 1024 ** 3;
}

// The browser refused the space to store a model: the plain message (what, why, what to do)
// in the status line, and "Load without storing" beside it when the model fits in memory.
function offerMemory(ns) {
  noSpaceSeen = true;
  showStorage();
  const bytes = ns.size || lastStore?.file?.size || null;
  const name = ns.name || lastStore?.name || lastStore?.file?.name || "";
  const el = $("status");
  status(t("nospace.msg", name, bytes ? size(bytes) : "?"), true);
  if (!lastStore || !fitsInMemory(bytes)) return;
  const store = lastStore;
  const go = Object.assign(document.createElement("button"), { textContent: t("nospace.mem"), id: "nospace-mem" });
  go.onclick = () => loadInMemory(store);
  el.append(" ", go, Object.assign(document.createElement("span"), { className: "note", textContent: " " + t("nospace.mem.note") }));
}

// Loads what could not be stored, for this visit only: a picked file goes through the
// memory path of loadFile; a link is downloaded into memory and loaded as a picked file.
async function loadInMemory(store) {
  if (store.file) return loadFile(store.file, true);
  setBusy(true);
  // Said at once, in place of the refusal (the first bytes may take a while to come).
  status(t("nospace.fetching", store.name, size(0), "?"));
  try {
    const resp = await fetch(store.url);
    if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${store.url}`);
    const total = Number(resp.headers.get("Content-Length")) || 0;
    const parts = [];
    let done = 0;
    let shown = 0;
    const reader = resp.body.getReader();
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      parts.push(value);
      done += value.byteLength;
      if (performance.now() - shown > 250) {
        shown = performance.now();
        status(t("nospace.fetching", store.name, size(done), total ? size(total) : "?"));
        progress(done, total);
      }
    }
    progress(0, 0);
    await loadFile(new File(parts, store.name), true);
  } catch (e) {
    progress(0, 0);
    status(String(e?.message ?? e), true);
    setBusy(false);
  }
}

// Asks the browser to keep the stored models. The page's own question (askDownload) has
// already said yes to the download: this one only decides whether the browser keeps the
// file or may delete it when it needs room (Firefox asks the user; Chrome decides alone),
// so a refusal does not stop it, it is said. True when the models are kept.
async function persist() {
  if (!navigator.storage?.persist) return false;
  if (await navigator.storage.persisted()) return true;
  const kept = await navigator.storage.persist();
  keptNote = kept ? "" : t("dl.notkept");
  return kept;
}

// Said beside the download's line when the browser did not promise to keep the files.
let keptNote = "";
function withKept(line) {
  return keptNote ? `${line} · ${keptNote}` : line;
}

// The page's own question before a download, the same on every browser: the file is
// fetched only on its yes (ingatest#1: a "no" to the browser's storage prompt was taken
// as a no to the download, and the download went on). `sizeText`: the file's size when
// the page knows it.
function askDownload(name, sizeText) {
  return askBox({
    title: t("dl.ask.t"),
    message: sizeText ? t("dl.ask.size", "{0}", sizeText) : t("dl.ask", "{0}"),
    strong: name,
    ok: t("dl.ask.ok"),
    cancel: t("ask.cancel"),
  });
}

// The Settings' context window: a number set, or 0 for Auto (the field left empty:
// the model's training context, lowered only when its KV cache does not fit; ctx.js's
// autoContext, run by the worker on the model's header).
function ctx() {
  return Math.max(0, Math.round(Number($("ctx").value) || 0));
}

// `from`: the catalog's model and variant the link is of, for a clearer message when
// the file is not there (the catalog is checked by tools/wasm-catalog.py, but a
// repository may move after).
async function fromUrl(url, from = null, sizeText = null) {
  try {
    url = new URL(url, location.href).href;
  } catch {
    status(t("st.nolink"), true);
    return;
  }
  const name = fileName(url);
  if (!sizeText && from?.variant?.size) sizeText = fmt(from.variant.size);
  if (!(await askDownload(name, sizeText))) return;
  // A catalog model's family (its mark); a link's has none.
  setMark(name, from ? familyOf(from.model) : null);
  setBusy(true);
  await persist();
  status(withKept(t("st.downloading", name)));
  source = null;
  const done = new Promise((resolve) => {
    const prev = worker.onmessage;
    worker.onmessage = ({ data: m }) => {
      onMessage(m);
      if (m.type === "models" || m.type === "error") {
        worker.onmessage = prev;
        resolve(m.type === "models");
      }
    };
  });
  dlRate = null;
  lastStore = { url, name };
  worker.postMessage({ type: "download", url, name });
  const ok = await done;
  // The speed measured, for the picker's estimate of the next download.
  if (ok && dlRate?.rate) saveSpeed(dlRate.rate);
  dlRate = null;
  if (ok) loadStored(name);
  else if (from && /HTTP (404|401|403)/.test($("status").textContent)) {
    status(`${$("status").textContent}. This is the model catalog's ${from.model.name}, ${from.variant.quant}: the file is not ` +
      `(or no longer) where the catalog says${from.variant.approx ? " (the catalog has not been checked against Hugging Face yet)" : ""}. ` +
      "Pick another variant or model, or paste a link to the file (option 1).", true);
  }
}

// WebAssembly memory only grows: a model loaded after another would keep the first
// one's peak (878.9 MiB after Llama 3.2 1B, against 643.8 MiB for Qwen3 0.6B alone on
// an iPhone). A worker that has loaded a model is ended and a new one started, as Stop
// does, so each model starts from a fresh memory.
function freshWorker() {
  if (!used) return;
  worker.terminate();
  startWorker();
}

let lastLoad = null; // the last load of a stored model, for a retry on the CPU

// `force`: "cpu" or "gpu", a reload after the GPU was reset (gpuLost), whatever the
// Device setting says.
async function loadStored(name, force = null) {
  lostGpu = null;
  source = { name };
  // What the variants are judged on, for the load line (variantLine).
  deviceEnv().then((e) => (lastEnv = e), () => {});
  setBusy(true);
  status(t("st.loading", name));
  // The context the catalog gives this model, unless set by hand (preset.js).
  await presetBeforeLoad(name);
  snapLoad();
  freshWorker();
  used = true;
  const { budget, label } = memoryLimit();
  limitUsed = label;
  deviceUsed = await chooseDevice(force);
  if (deviceUsed.device === "gpu") await gpuMemoryMeasured();
  const gpuBudget = gpuLimit(budget);
  const separate = gpuSeparate();
  gpuUsed = `${Math.round(gpuBudget.bytes / MB)} MiB`;
  gpuLabel = deviceUsed.device === "cpu" ? "" : gpuBudget.label;
  // Not measured yet: the worker measures it before the weights go up, and the load
  // uses it (Auto only; a value in MiB wins).
  const gpuProbe = deviceUsed.device === "gpu" && gpuMeasured.probe;
  if (deviceUsed.device === "gpu") limitUsed += `, GPU memory ${gpuBudget.label}`;
  // A draft model drafts on the CPU only: on the GPU the model answers without it.
  const draft = deviceUsed.device === "gpu" ? null : draftFor(name);
  if (deviceUsed.device === "gpu" && draftFor(name)) deviceUsed.label += "; no draft model on the GPU yet (Draft model ignored)";
  lastLoad = { type: "load", name, ctx: ctx(), kv: $("kv").value, budget, draft, device: deviceUsed.device, gpuBudget: gpuBudget.bytes, gpuSeparate: separate, auto: !!deviceUsed.auto, gpuProbe, gpuMeasured: gpuMeasured.bytes, pace: deviceUsed.device === "gpu" ? deviceUsed.pace ?? "" : "" };
  startLoading();
  worker.postMessage(lastLoad);
}

async function loadFile(file, memoryOnly = false) {
  // Larger than the memory limit, or for the GPU: copied into OPFS first, whence Inga
  // reads it at offsets (what does not fit is read while it runs; the GPU's layers go
  // from there to its buffers). A smaller file for the CPU loads from memory, whole.
  const { budget } = memoryLimit();
  // `memoryOnly` ("Load without storing"): the storage refused it, so it stays in memory.
  const gpu = !memoryOnly && (await chooseDevice()).device === "gpu";
  // A draft model runs beside a stored model only: the file is stored first.
  const drafting = !memoryOnly && !!draftFor(file.name);
  if (!memoryOnly && (drafting || gpu || (budget != null && file.size > budget)) && navigator.storage?.getDirectory) {
    importFile(file);
    return;
  }
  source = { file };
  snapLoad();
  setBusy(true);
  status(t("st.loading", file.name));
  freshWorker();
  used = true;
  deviceUsed = { device: "cpu", label: gpu ? "device CPU: the GPU reads a model from this site's storage, which this browser lacks" : (await chooseDevice()).label };
  limitUsed = memoryOnly ? "everything in memory, not stored (the browser refused the storage)" : budget == null ? "everything in memory (All in memory)" : "everything in memory (a file of this device smaller than the limit)";
  lastLoad = null;
  startLoading();
  worker.postMessage({ type: "load", file, ctx: ctx(), kv: $("kv").value, device: "cpu" });
}

// The options of a question: Max tokens, the sampler's Settings, Think.
function sendOpts() {
  const opts = { max_tokens: maxTokens(), temperature: Number($("temp").value), thinking: $("think").checked };
  // The sampler's Settings: each one sent when it is a number (empty: Inga's default).
  for (const [id, key] of [["topp", "top_p"], ["topk", "top_k"], ["minp", "min_p"], ["rep", "repeat_penalty"], ["pres", "presence_penalty"], ["freq", "frequency_penalty"]]) {
    const v = $(id).value.trim();
    if (v !== "" && Number.isFinite(Number(v))) opts[key] = Number(v);
  }
  // The seed: the Settings' (reproducible answers), or a fresh one per answer, so asking
  // again (Regenerate too) draws again; the answer keeps it (its line, the export).
  const seed = $("seed").value.trim();
  opts.seed = /^\d+$/.test(seed) ? Number(seed) : randomSeed();
  return opts;
}

// A random seed for an answer: 32 bits.
function randomSeed() {
  return crypto.getRandomValues(new Uint32Array(1))[0];
}

function send() {
  const text = $("prompt").value.trim();
  if (!text || busy || !source) return;
  $("prompt").value = "";
  ask(text, sendOpts());
}

// The last answer asked again: its exchange taken off the conversation, the question
// sent with the Settings' options and `over` (a larger Max tokens, Think off).
function regenerate(over = {}) {
  if (busy || !source || messages.at(-1)?.role !== "assistant" || messages.at(-2)?.role !== "user") return;
  messages.pop();
  const q = messages.pop();
  renderChat();
  ask(q.content, { ...sendOpts(), ...over });
}

// What the model is sent: the system prompt (Settings), then the conversation's last
// messages ("Past messages sent", 0 for all), as {role, content}. `spoken`: what a spoken
// question adds to the system prompt (turns.js).
function wire(list, spoken = "") {
  const past = Math.max(0, Math.round(Number($("past").value) || 0));
  // The last question always goes, and the cut never starts on an answer.
  let msgs = past ? list.slice(-past) : list;
  while (msgs.length > 1 && msgs[0].role !== "user") msgs = msgs.slice(1);
  const out = msgs.map((m) => ({ role: m.role, content: m.content }));
  const sys = [$("sys-on").checked ? $("sys").value.trim() : "", spoken].filter(Boolean).join("\n\n");
  if (sys) out.unshift({ role: "system", content: sys });
  return out;
}

// The answer's speed while it streams, under it: tokens (the worker's pieces, one per
// token) per second since the first, and why it is slow (layers on the CPU, layers read
// from storage) when it is; redrawn at most twice a second, by the pieces themselves
// (no timer). The final line (speedLine) replaces it.
let live = null; // {n, t0, shown}
let liveRate = null; // the last live speed (the Info panel's)
function liveSpeed() {
  const el = answerBox?.querySelector(".speed");
  if (!live || !el) return;
  const now = performance.now();
  live.n++;
  if (live.t0 == null) {
    live.t0 = now;
    return;
  }
  if (now - live.shown < 500 || now - live.t0 < 300) return;
  live.shown = now;
  liveRate = (live.n - 1) / ((now - live.t0) / 1000);
  el.textContent = t("st.live", num(liveRate, 1)) + (slowLine ? " · " + slowLine : "");
}

// Sends `text` as the user's next message with `opts`; `lang`: it was said in that language
// and its answer is read aloud.
let askedOpts = null; // the options of the answer running (its Max tokens, Think)
let yielding = false; // the answer running leaves its worker between tokens
function ask(text, opts, lang = null) {
  askedOpts = opts;
  yielding = false;
  // The ways out of an earlier answer's limit go: they act on the last answer only.
  for (const r of document.querySelectorAll("#chat .limit .row")) r.remove();
  const mine = { role: "user", content: text, at: Date.now() };
  messages.push(mine);
  startChat(text);
  // The settings of this question, kept with the conversation (its backup carries them).
  if (!stdRunning) {
    chat.settings = { params: { ...opts }, system: $("sys-on").checked ? $("sys").value.trim() : "" };
  }
  // Saved at once: a new chat has its title, its count and its place at the top of the
  // list while its first answer streams.
  persistChat();
  $("chat").querySelector(".empty")?.remove();
  $("chat").append(userBubble(mine));
  answerBox = botBubble(null);
  answer = answerBox.querySelector(".a");
  answerText = "";
  answerPieces = 0;
  live = { n: 0, t0: null, shown: 0 };
  $("chat").append(answerBox);
  answerBox.scrollIntoView({ block: "end" });
  setBusy(true);
  $("stop").disabled = false;
  status(t("st.answering"));
  stopFlag = self.crossOriginIsolated ? new Int32Array(new SharedArrayBuffer(4)) : null;
  // The Standard test sends its prompt alone, whatever the Settings.
  const sent = stdRunning ? messages.map((m) => ({ role: m.role, content: m.content })) : wire(messages, lang ? spokenPrompt(lang) : "");
  yielding = !!lang && !stopFlag && !onGpu;
  // A conversation longer than the context loses its oldest messages (the worker cuts
  // them, ctx.js), the answer's room kept.
  trimmedNote = "";
  const fit = stdRunning ? undefined : promptLimit(ctxSize(), opts.max_tokens);
  // The seed the answer draws with (the module's default, 0x5EED, without one: the
  // Standard test's).
  answerSeed = opts.seed ?? 0x5eed;
  worker.postMessage({ type: "chat", messages: sent, opts: thinkOpts(opts), stop: stopFlag?.buffer, fit, ...(yielding ? { yield: true } : {}) });
  armQuiet();
}

// ---- The standard test: a fixed run on the loaded model, comparable across devices ----

const STD_PROMPT = "Ciao, presentati in tre frasi.";
const STD_OPTS = { max_tokens: 64, temperature: 0, thinking: false };
const STD_KEY = "inga.standard-tests";
let stdRunning = false;

function standardTest() {
  if (busy || !source) return;
  // A new conversation: the worker's too. The Settings' system prompt and past
  // messages do not apply (`stdRunning`).
  newChat();
  $("stats").textContent = "";
  worker.postMessage({ type: "reset" });
  stdRunning = true;
  ask(STD_PROMPT, STD_OPTS);
}

// The result line of a standard test from the answer's statistics `s` and the "done"
// message `m`.
function standardLine(s, m) {
  const i = loadedInfo?.info ?? {};
  const mib = (b) => (b / (1 << 20)).toFixed(1) + " MiB";
  const gpu = i.device === "webgpu" ? `GPU (${i.gpu?.name || "WebGPU"})` : "CPU";
  const parts = [
    new Date().toISOString(),
    `device ${gpu}${deviceUsed.label ? "" : ""}`,
    `model ${source?.name ?? source?.file?.name ?? "?"}`,
    limitUsed,
    `GPU layers ${i.gpu_layers ?? 0}/${i.layers ?? "?"}${i.gpu_head ? "+output" : ""}`,
    `streamed ${i.streamed_layers ?? 0}${i.output_parts ? ` + output in ${i.output_parts} parts` : ""}`,
    s.ttft_ms != null ? `ttft ${Math.round(s.ttft_ms)} ms` : "",
    `prompt ${s.prompt_tokens - s.cached_tokens} tok at ${s.prompt_tps.toFixed(2)} tok/s`,
    `answer ${s.gen_tokens} tok at ${s.gen_tps.toFixed(2)} tok/s`,
    `wasm ${mib(m.memory)}`,
    m.gpu ? `GPU ${mib(m.gpu.weight_bytes)} weights + ${mib(m.gpu.other_bytes)}` : "GPU -",
    `read/token ${s.read_per_token ? mib(s.read_per_token) : "0"}`,
  ];
  if (i.gpu_accounting) parts.push(`accounting ${i.gpu_accounting}`);
  // Why the GPU was asked and the CPU ran it: the worker's note, else the plan's.
  const fallback = loadedInfo?.note || (i.device !== "webgpu" && deviceUsed.device === "gpu" ? i.gpu_note : "");
  if (fallback) parts.push(`fallback: ${shortNote(fallback)}`);
  if (s.gpu_sampled) parts.push(`${s.gpu_sampled} drawn on GPU`);
  if (s.draft_tokens) parts.push(`draft ${s.draft_accepted}/${s.draft_tokens} accepted, ${s.accepted_per_check.toFixed(2)} per check`);
  return parts.filter(Boolean).join(" | ");
}

// A load note in a few words for the Standard test's line: without its leading
// "On the CPU", at most 160 characters.
function shortNote(note) {
  const s = String(note).replace(/^On the CPU( \(Auto\))?: /, "").replace(/\s+/g, " ").trim();
  return s.length > 160 ? s.slice(0, 157) + "..." : s;
}

function storedResults() {
  try {
    const v = JSON.parse(localStorage.getItem(STD_KEY) || "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function showResults() {
  const all = storedResults();
  $("std-count").textContent = String(all.length);
  $("std-list").textContent = all.join("\n");
}

function keepResult(line) {
  const all = storedResults();
  all.push(line);
  try {
    localStorage.setItem(STD_KEY, JSON.stringify(all));
  } catch {}
  showResults();
}

// Copies `text`, or selects `el`'s text where the clipboard is refused.
async function copyText(text, el) {
  try {
    await navigator.clipboard.writeText(text);
    status(t("copied"));
  } catch {
    const r = document.createRange();
    r.selectNodeContents(el);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    status(t("st.selected"));
  }
}

// Tells the worker to stop the answer; false where it cannot be told.
function stopAnswer() {
  // On the GPU the worker waits for the GPU between tokens: it reads the message then; so
  // does the answer to a spoken question.
  if (onGpu || yielding) worker.postMessage({ type: "stop" });
  else if (stopFlag) Atomics.store(stopFlag, 0, 1);
  else return false;
  return true;
}
function stop() {
  if (stopAnswer()) return;
  // Without cross-origin isolation the worker cannot be told while it computes: it is
  // ended, and the model loaded again (from OPFS or the same file).
  worker.terminate();
  if (answer) messages.push({ role: "assistant", content: answerText, model: modelName, ...(modelMark ? { mark: modelMark } : {}), at: Date.now() });
  endAnswer();
  persistChat();
  $("stop").disabled = true;
  keepChat = true;
  startWorker();
  // Messages to a worker wait until it has started.
  if (source?.file) loadFile(source.file);
  else if (source) loadStored(source.name);
  status(t("st.stopped"));
}

// ---- Memory for the model: what does not fit is read from OPFS while it runs ----

const MB = 1 << 20;
// Auto's limits, for everything the model keeps in memory: the weights held, the read
// buffers, the KV cache for the context and the activations (Inga plans them all, and
// refuses a model that cannot fit rather than letting the browser end the tab).
// iOS: measured on an iPhone 16 Pro (8 GB): with Qwen3-4B Q4_K_M, Safari kept the tab
// at 1.75 GiB of WebAssembly memory and ended it at a limit of 2000 MiB (about 2.2 GiB);
// Auto stays at 1600 MiB, under that ceiling with a margin for the browser's own
// allocations; a phone with less memory may need less ("Limit in MiB"). Elsewhere a
// starting point.
const AUTO_IOS = 1600 * MB; // below the 1.75 GiB measured, for a margin
// Elsewhere (a desktop) close to what a 32-bit WebAssembly module addresses: 4 GiB, less
// the browser's own; above it a model's resident part cannot grow, so a larger model
// always reads from storage (WebAssembly Memory64, in Chrome, not yet in Safari, would
// lift it).
const AUTO_OTHER = 3584 * MB;
const storedSize = {};

// A heuristic: iPhone, iPad, and the iPad that says it is a Mac (it has a touch screen).
function isIOS() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

// The memory limit the Settings ask for: `budget` in bytes (null: everything in
// memory), and `label`, what the load line says of it.
function memoryLimit() {
  const how = $("wmem").value;
  if (how === "all") return { budget: null, label: "everything in memory (All in memory)" };
  if (how === "mb") {
    const mb = Math.max(1, Math.round(Number($("wmem-mb").value) || 0));
    return { budget: mb * MB, label: `limit ${mb} MiB (Limit in MiB)` };
  }
  const b = isIOS() ? AUTO_IOS : AUTO_OTHER;
  return { budget: b, label: `limit ${b / MB} MiB (Auto${isIOS() ? " on iOS" : ""})` };
}

// What the GPU may hold of the model (its layers' weights and KV cache, its buffers),
// within `budget`, the memory limit (bytes, null: none), which counts the GPU's bytes
// too: Auto is 1024 MiB on iOS (Llama 3.2 1B, about 0.9 GiB on the GPU, is the largest
// model measured to load on an iPhone 16 Pro's GPU page), the memory limit elsewhere.
// Elsewhere, with the GPU's bytes apart from the memory limit (gpuSeparate), it follows
// the adapter (autoGpu): WebGPU tells no GPU's memory, so 3 GiB, which a 4 GB card
// holds, unless the adapter says more (an Apple GPU shares the Mac's memory; a large
// maxBufferSize, a large navigator.deviceMemory). 3 GiB on a 128 GB Mac left a 7B Q4
// model (4.1 GiB) a third of its layers on the CPU: 4 tok/s.
const AUTO_GPU_OTHER = 3072 * MB;
const AUTO_GPU_IOS = 1024 * MB;
const GIB = 1024 * MB;
const AUTO_GPU_MAX = 16 * GIB;
let adapterFacts = null; // the adapter's vendor and limits, once asked (probeAdapter)

// The WebGPU adapter's facts that Auto's GPU memory follows, asked once.
async function probeAdapter() {
  if (adapterFacts || !navigator.gpu) return adapterFacts;
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    if (a) {
      const i = a.info || {};
      adapterFacts = {
        vendor: i.vendor || "", architecture: i.architecture || "",
        maxBufferSize: Number(a.limits?.maxBufferSize) || 0,
        maxStorageBufferBindingSize: Number(a.limits?.maxStorageBufferBindingSize) || 0,
      };
    }
  } catch {}
  return adapterFacts;
}

// Auto's GPU memory off iOS, with the GPU's bytes apart: {bytes, why}. An Apple GPU
// (unified memory: the Mac's memory is the GPU's) gets 3/4 of navigator.deviceMemory
// (Chrome tells at most 8 GB, so 6 GB at least: a 7B Q4 model and its KV cache fit), or
// the adapter's maxBufferSize when larger; another adapter whose maxBufferSize and
// navigator.deviceMemory are large (4 GiB, 8 GB) gets 4 GiB; 16 GiB at most.
function autoGpu(f = adapterFacts) {
  const dm = Number(navigator.deviceMemory) || 0;
  const buf = f?.maxBufferSize || 0;
  const gib = (b) => `${Math.round(b / GIB * 10) / 10} GiB`;
  if (f && /apple/i.test(f.vendor)) {
    const fromMem = Math.max(dm, 8) * 0.75 * GIB;
    const bytes = Math.min(AUTO_GPU_MAX, Math.max(fromMem, buf > 4 * GIB ? buf : 0));
    const src = bytes > fromMem
      ? `the adapter's maxBufferSize ${gib(buf)}`
      : `3/4 of navigator.deviceMemory ${dm ? dm + " GiB" : "unknown, taken as 8 GiB"}${dm === 8 ? " (Chrome tells at most 8)" : ""}`;
    return { bytes, why: `an Apple GPU, which shares the Mac's memory: ${src}` };
  }
  if (buf >= 4 * GIB && dm >= 8) {
    return { bytes: 4 * GIB, why: `the adapter's maxBufferSize ${gib(buf)} and navigator.deviceMemory ${dm} GiB` };
  }
  return { bytes: AUTO_GPU_OTHER, why: "a guess, WebGPU does not tell the GPU's memory" };
}

function gpuLimit(budget) {
  if ($("gmem").value === "mb") {
    const mb = Math.max(1, Math.round(Number($("gmem-mb").value) || 0));
    return { bytes: mb * MB, label: `${mb} MiB (Limit in MiB)` };
  }
  if (isIOS()) return { bytes: AUTO_GPU_IOS, label: `${AUTO_GPU_IOS / MB} MiB (Auto on iOS)` };
  if (gpuSeparate()) {
    const a = autoGpu();
    return { bytes: a.bytes, label: `${Math.round(a.bytes / MB)} MiB (Auto: ${a.why}; set it in MiB)` };
  }
  const b = budget ?? 4096 * MB;
  return { bytes: b, label: `${Math.round(b / MB)} MiB (Auto: the memory limit)` };
}

// The Settings' line under GPU memory: what Auto gives here, and why.
async function gmemHint() {
  const el = $("gmem-hint");
  if (!el) return;
  if (navigator.gpu) await probeAdapter();
  el.textContent = $("gmem").value === "auto" && navigator.gpu ? t("gmem.auto", gpuLimit(memoryLimit().budget).label) : "";
}

// The GPU memory measured on this browser's adapter (web/gpuprobe.js: buffers added until
// reading them all slows to a third, as a card that pages to system memory does), kept
// per adapter: `bytes` (null: not measured yet), `key`, and whether the next GPU load
// should measure it (`probe`: GPU memory Auto, a desktop GPU not measured yet). It is
// shown, and the load line says how much of a model's GPU buffers lie past it; it does
// not move layers to the CPU: with the GPU, the CPU's share runs on one thread, slower
// than the card reading the rest over PCIe (a Quadro P1000 in Chrome, Llama 3.2 3B Q8_0:
// 5.1 tok/s with every layer on the card, 3.5 GB of 1.4 GB measured; 1.0 tok/s with 11
// of its 28 layers there and the rest on the CPU).
const gpuMeasured = { bytes: null, key: null, probe: false };
async function gpuMemoryMeasured() {
  gpuMeasured.probe = false;
  if (!navigator.gpu || isIOS() || $("gmem").value !== "auto") return;
  try {
    const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
    const i = a?.info ?? {};
    // Not on a software adapter, nor on Apple's (unified memory: the system's).
    if (!a || a.isFallbackAdapter || i.isFallbackAdapter || /apple|swiftshader|llvmpipe|lavapipe|basic render/i.test([i.vendor, i.architecture, i.description].join(" "))) return;
    gpuMeasured.key = [i.vendor, i.architecture, i.device, i.description, a.limits.maxBufferSize].map((x) => x ?? "").join("|");
    let kept = null;
    try {
      kept = JSON.parse(localStorage.getItem("inga.gpumem." + gpuMeasured.key) || "null");
    } catch {}
    gpuMeasured.bytes = kept?.bytes ?? null;
    gpuMeasured.probe = !kept;
    showGpuMeasured();
  } catch {}
}
function showGpuMeasured() {
  const o = $("gmem").querySelector('option[value="auto"]');
  if (o) o.textContent = gpuMeasured.bytes ? `Auto (measured: ${Math.round(gpuMeasured.bytes / MB)} MiB)` : "Auto";
}

// Whether the GPU's bytes are planned apart from "Memory for the model" (which then
// bounds WebAssembly memory only): the accounting setting, Auto being one limit on iOS
// (whose tab limit may count GPU buffers: the guide's step 7 tests it) and apart
// elsewhere (a desktop's graphics memory is not the tab's).
function gpuSeparate() {
  const v = $("gacct").value;
  return v === "apart" || (v === "auto" && !isIOS());
}

function streamNote(i) {
  const parts = i.output_parts ?? 0;
  const rows = i.read_by_row ?? 0;
  if (!i.streamed_layers && !parts && !rows) return "";
  let t = "";
  if (i.streamed_layers || parts) {
    t += i.streamed_layers ? ` ${i.streamed_layers} of ${i.layers} layers read from this site's storage at every token` : " Read from this site's storage at every token:";
    if (parts) t += `${i.streamed_layers ? ", and" : ""} the output layer in ${parts} part${parts === 1 ? "" : "s"}`;
    t += ` (${fmt(i.stream_read_per_token)} per token);`;
  }
  if (rows) t += ` ${fmt(rows)} of embeddings read a row per token;`;
  return t + ` ${fmt(i.resident_weights)} of weights in memory, ${fmt(i.memory_planned)} planned with the KV cache and activations.`;
}

// The context loaded, said with its reason when it is less than asked: the memory
// limit (the worker's `ctx_cut`: the largest its KV cache fits), or the model's
// training context. "" when it is the one asked.
let ctxLine = "";
let slowLine = "";
let autoLine = ""; // the context and KV cache the load chose (autoText)

// The context and KV cache of a load (the worker's `ctx_auto`, ctx.js's autoContext):
// "Auto: 32768 (model, KV Q8_0 2.13 GiB)", "Auto: 12288 (memory; model 131072, KV F16
// 1.50 GiB)", or for a context set by hand "Context 4096 (set), KV F16 64.0 MiB"; with
// a KV type other than f16 asked on the GPU, that the GPU keeps f16. "" without one.
function autoText(a) {
  if (!a) return "";
  const kv = `KV ${a.kv.toUpperCase()} ${fmt(a.bytes)}`;
  let s = a.why === "set" ? t("ctx.auto.set", a.ctx, kv)
    : a.why === "memory" ? t("ctx.auto.mem", a.ctx, a.trained, kv) : t("ctx.auto.model", a.ctx, kv);
  if (a.gpuF16) s += t("kv.gpuf16", ($("kv").value || "").toUpperCase());
  return s;
}

// The Settings' context field and KV cache line: what Auto chose for the model loaded.
function showAuto() {
  $("ctx").placeholder = autoLine && !ctx() ? autoLine : t("ctx.auto");
  $("kv-hint").textContent = loadedInfo?.ctx_auto ? t("kv.loaded", loadedInfo.ctx_auto.kv.toUpperCase()) : "";
}
function ctxNote(m) {
  const got = m.info?.ctx;
  const asked = m.ctx_asked;
  if (!got || !asked || got >= asked) return "";
  const c = m.ctx_cut;
  let why;
  if (c?.device === "gpu") why = t("ctx.cut.gpu", fmt(c.gpuBudget ?? 0), fmt(c.budget ?? 0), got);
  else if (c) why = t("ctx.cut.mem", fmt(c.budget), got);
  else why = t("ctx.cut.train", got);
  return t("ctx.cut", got, asked, why);
}

// Why the model answers slower than it could, said plainly: layers on the CPU because
// the GPU's memory limit does not hold them, layers read from storage at every token.
function slowNote(i) {
  const out = [];
  const g = lastLoad?.device === "gpu" && i.device === "webgpu";
  if (g && i.gpu_layers < i.layers) out.push(t("slow.cpu", i.layers - i.gpu_layers, i.layers, gpuUsed));
  if (i.streamed_layers) {
    out.push(t("slow.stream", i.streamed_layers, i.layers, g ? t("slow.stream.gpu") : t("slow.stream.cpu", limitUsed.replace(/, GPU memory.*$/, ""))));
  }
  return out.join(" ");
}

function readNote(s) {
  if (!s.stream_read_bytes) return "";
  const secs = s.stream_read_secs;
  const per = s.read_per_token ? t("st.read.per", size(s.read_per_token)) : "";
  return " · " + t("st.read", size(s.stream_read_bytes), num(secs, 1), perS(s.stream_read_bytes / Math.max(secs, 1e-9)), per);
}

// ---- Draft model: a smaller stored model of the same vocabulary guesses tokens that
// the model checks several at a time, reading each streamed layer once per check ----

let draftWanted = ""; // the stored model chosen as draft ("": none), kept in the Settings

// The draft for a load of `name`: the one chosen, if it is stored and not the model.
function draftFor(name) {
  return draftWanted && draftWanted !== name && storedSize[draftWanted] != null ? draftWanted : null;
}

function showDraftChoices() {
  const sel = $("draft");
  sel.textContent = "";
  const none = document.createElement("option");
  none.value = "";
  none.dataset.i18n = "opt.none";
  none.textContent = t("opt.none");
  sel.append(none);
  for (const name of Object.keys(storedSize).sort()) {
    const o = document.createElement("option");
    o.value = name;
    // A short label (a long file name cut in the middle); the whole name in its tooltip.
    const base = name.replace(/\.gguf$/i, "");
    o.textContent = base.length > 24 ? `${base.slice(0, 12)}…${base.slice(-11)}` : base;
    o.title = `${name} (${fmt(storedSize[name])})`;
    sel.append(o);
  }
  sel.value = storedSize[draftWanted] != null ? draftWanted : "";
}

function draftNote(i) {
  const d = i.draft;
  if (!d) return draftWanted && source?.name === draftWanted ? " No draft: the model chosen as draft is the model itself." : "";
  return ` Draft model ${d.name}: ${d.layers} layers, ${fmt(d.memory_planned)} in memory (weights, KV cache, activations), ` +
    `${d.tokens} tokens guessed before each check.`;
}

function draftStats(s) {
  if (!s.draft_tokens && !s.draft_paused) return "";
  const paused = s.draft_paused ? t("st.draft.paused", num(s.draft_paused)) : "";
  return " · " + t("st.draft", num(s.draft_tokens), num(s.draft_accepted), num(s.accepted_per_check, 2), num(s.draft_checks), num(s.decode_passes), paused);
}

function importFile(file) {
  lastStore = { file, name: file.name };
  setBusy(true);
  status(t("st.copying", file.name));
  const prev = worker.onmessage;
  worker.onmessage = ({ data: m }) => {
    onMessage(m);
    if (m.type === "models" || m.type === "error") {
      worker.onmessage = prev;
      if (m.type === "models") loadStored(file.name);
    }
  };
  persist().then(() => {
    status(withKept(t("st.copying", file.name)));
    worker.postMessage({ type: "import", file });
  });
}

// ---- Settings, kept in this browser (localStorage, when it allows) ----

const SETTINGS = ["ctx", "kv", "max", "temp", "seed", "think", "wmem", "wmem-mb", "draft", "device", "gmem", "gmem-mb", "gacct",
  "topp", "topk", "minp", "rep", "pres", "freq", "sys-on", "sys", "past", "warm", "sendkey", "theme", "fontsize", "lang", "loglevel"];
// The settings that are a choice among options, and those options.
const CHOICES = { kv: ["auto", "f16", "q8_0", "q4_0"], wmem: ["auto", "all", "mb"], device: ["cpu", "auto", "gpu"], gmem: ["auto", "mb"], gacct: ["auto", "one", "apart"],
  sendkey: ["enter", "ctrl"], theme: ["auto", "light", "dark"], fontsize: ["small", "normal", "large", "xlarge"], lang: ["en", "it"],
  loglevel: ["all", "summary", "off"] };
const SETTINGS_KEY = "inga.settings";

function saveSettings() {
  const v = {};
  for (const id of SETTINGS) v[id] = $(id).type === "checkbox" ? $(id).checked : $(id).value;
  // Off only while a spoken conversation lasts.
  if (thinkWas != null) v.think = thinkWas;
  // The draft is kept by name even while its file is not listed.
  v.draft = draftWanted;
  // The preset fields changed by hand (preset.js).
  v.hand = [...hand];
  v.maxHand = maxHand;
  v.thinkHand = thinkHand;
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(v));
  } catch {}
}

// The defaults before Max tokens 1024 and the Auto context (migrated when not set by hand).
const OLD_MAX = "256";
const OLD_CTX = "2048";

function restoreSettings() {
  let v = null;
  try {
    v = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
  } catch {}
  if (!v || typeof v !== "object") {
    // A first visit to the published page: WebGPU when the browser has it (the GPU's own fallbacks
    // load on the CPU what it does not run); not on iOS, where the GPU was slower.
    if (PUBLISHED && navigator.gpu && !isIOS()) $("device").value = "gpu";
    return;
  }
  // A page saved before the presets: the fields not at their default were set by hand.
  // (Its context's default was 2048 then.)
  hand = Array.isArray(v.hand) ? new Set(v.hand.filter((id) => PRESET_FIELDS.includes(id))) : handFromSaved(v, { ...PRESET_BASE, ctx: OLD_CTX });
  // A page saved before: a Max tokens not at the default (1024, or 256 before) was set by hand.
  maxHand = typeof v.maxHand === "boolean" ? v.maxHand : v.max != null && ![$("max").defaultValue, OLD_MAX].includes(String(v.max));
  // Think off in a page saved before was a choice: it was on by default for every model.
  thinkHand = typeof v.thinkHand === "boolean" ? v.thinkHand : v.think === false;
  // The old defaults, never changed by hand, become the new ones: Max tokens 256 to
  // 1024, the context 2048 to Auto (a context 2048 a model's preset wrote is the
  // model's, and its preset writes it again at the next load).
  if (!maxHand && String(v.max) === OLD_MAX) v.max = $("max").defaultValue;
  if (!hand.has("ctx") && String(v.ctx) === OLD_CTX) v.ctx = "";
  for (const id of SETTINGS) {
    if (!(id in v)) continue;
    if (id === "draft") draftWanted = typeof v.draft === "string" ? v.draft : "";
    else if ($(id).type === "checkbox") $(id).checked = !!v[id];
    else if (!CHOICES[id] || CHOICES[id].includes(v[id])) $(id).value = String(v[id]);
  }
}

// ---- Per-model presets (preset.js): the sampling and context a model comes with ----

// The page's own defaults of the preset fields (its markup), before the saved settings.
const PRESET_BASE = Object.fromEntries(PRESET_FIELDS.map((id) => [id, $(id).value]));
// The preset fields changed by hand: the user's, kept over any model's preset.
let hand = new Set();
// The loaded model's preset, and its catalog entry's name.
let preset = null;
let presetModel = "";
let catalogData;

// The catalog (catalog.json), once; null when it cannot be read.
async function catalogOnce() {
  if (catalogData === undefined) {
    try {
      const r = await fetch("catalog.json", { cache: "no-cache" });
      catalogData = r.ok ? await r.json() : null;
    } catch {
      catalogData = null;
    }
  }
  return catalogData;
}

// Writes `values` (field id -> value) into the Settings.
function setFields(values) {
  for (const [id, v] of Object.entries(values)) $(id).value = String(v);
}

// Before a load of the stored file `name`: the context of its catalog entry (or the
// page's default), unless set by hand.
async function presetBeforeLoad(name) {
  if (hand.has("ctx")) return;
  const entry = catalogEntry(await catalogOnce(), name);
  setFields({ ctx: presetOf({}, entry).values.ctx ?? PRESET_BASE.ctx });
  saveSettings();
}

// A model loaded (its `info`): its preset into the Settings' fields not set by hand.
async function presetAfterLoad(info) {
  const name = source?.name ?? source?.file?.name ?? "";
  const entry = catalogEntry(await catalogOnce(), name);
  preset = presetOf(info.recommended_sampling ?? {}, entry);
  presetModel = entry?.name ?? info.name ?? name;
  setFields(presetValues(preset, PRESET_BASE, hand));
  // Think as the makers' default (catalog.json's `think`), on for a model that says nothing.
  if (!thinkHand && !talk.active()) {
    const on = entry?.think ?? true;
    if (!on && $("think").checked && thinks()) statusAppend(t("think.off", presetModel));
    $("think").checked = on;
  }
  saveSettings();
  presetLine();
}

// The Settings' line on the preset: whose values the answers use.
function presetLine() {
  const el = $("preset-line");
  if (!el) return;
  const mine = PRESET_FIELDS.filter((id) => hand.has(id));
  $("preset-reset").hidden = !mine.length;
  if (!preset) {
    el.textContent = mine.length ? t("preset.yours.none", mine.map(fieldName).join(", ")) : t("preset.none");
    return;
  }
  const what = describePreset(preset);
  const where = Object.values(preset.from).includes("catalog")
    ? t("preset.src.catalog", preset.source ?? "catalog.json")
    : t("preset.src.gguf");
  const model = what ? t("preset.model", presetModel, what, where) : t("preset.empty", presetModel);
  el.textContent = mine.length ? `${t("preset.yours", mine.map(fieldName).join(", "))} ${model}` : model;
}

// A field's label in the Settings.
function fieldName(id) {
  return document.querySelector(`label[for="${id}"]`)?.textContent ?? id;
}

// "Use the model's settings": the fields set by hand back to the model's preset (or
// the page's defaults without a model).
function presetReset() {
  const ctxBefore = $("ctx").value;
  for (const id of PRESET_FIELDS) hand.delete(id);
  setFields(presetValues(preset, PRESET_BASE, hand));
  saveSettings();
  presetLine();
  // A context changed: the model reloads when Settings is left.
  if (source && $("ctx").value !== ctxBefore) {
    loadTouched.add("ctx");
    $("wmem-hint").textContent = t("set.reloadnote");
  }
}

restoreSettings();
applyLook();
$("preset-reset").onclick = presetReset;
$("wmem-mb").hidden = $("wmem").value !== "mb";
$("gmem-mb").hidden = $("gmem").value !== "mb";
for (const id of SETTINGS) {
  $(id).addEventListener("change", () => {
    if (id === "draft") draftWanted = $("draft").value;
    if (id === "max") maxHand = true;
    if (id === "think") thinkHand = true;
    // A preset field changed by hand: the user's from now on.
    if (PRESET_FIELDS.includes(id)) {
      hand.add(id);
      presetLine();
    }
    saveSettings();
    if (id === "wmem") $("wmem-mb").hidden = $("wmem").value !== "mb";
    if (id === "gmem") $("gmem-mb").hidden = $("gmem").value !== "mb";
    if (["gmem", "gacct", "wmem", "wmem-mb", "lang"].includes(id)) gmemHint();
    if (["theme", "fontsize", "lang", "sendkey"].includes(id)) applyLook();
    // What the model reads, or the context it has: the gauge again.
    if (["sys-on", "sys", "past", "ctx", "lang"].includes(id)) countSoon(0);
    // The conversation's part before the question again, with the new system prompt.
    if (["sys-on", "sys", "warm"].includes(id)) warmSoon();
    // The answer's room in the ring's panel.
    else if (id === "max") drawGauge();
    // The context, the memory limits, the draft and the device are a load's: say so
    // while a model is loaded.
    if (LOAD_IDS.includes(id)) loadTouched.add(id);
    if (source && ["ctx", "kv", "wmem", "wmem-mb", "draft", "device", "gmem", "gmem-mb", "gacct"].includes(id)) {
      $(id.startsWith("device") || id.startsWith("g") ? "device-hint" : "wmem-hint").textContent = t("set.reloadnote");
    }
  });
}
// "Delete all stored data": asked in the page's box, then the worker removes the whole
// OPFS tree (closing the model it reads first).
$("wipe").onclick = async () => {
  if (!(await askBox({ title: t("wipe.t"), message: t("wipe.ask"), ok: t("wipe.ok"), cancel: t("ask.cancel"), danger: true }))) return;
  if (source?.name) source = null;
  setBusy(true);
  status(t("st.wiping"));
  // The conversations too (IndexedDB).
  chats.clear().catch(() => {}).then(() => {
    newChat();
    showConvs();
  });
  const prev = worker.onmessage;
  worker.onmessage = ({ data: m }) => {
    onMessage(m);
    if (m.type === "models" || m.type === "error") {
      worker.onmessage = prev;
      if (m.type === "models") status(t("st.wiped"));
      setBusy(false);
    }
  };
  worker.postMessage({ type: "wipe" });
};
$("disktest").onclick = () => {
  setBusy(true);
  $("disktest-out").textContent = "";
  status(t("st.disktest"));
  worker.postMessage({ type: "disktest" });
};

$("url-go").onclick = () => $("url").value && fromUrl($("url").value);
$("file").onchange = (e) => e.target.files[0] && loadFile(e.target.files[0]);
$("send").onclick = send;
$("gpu-info").onclick = gpuInfo;
$("gpubench").onclick = gpuBench;
$("gpuprofile").onclick = gpuProfile;
$("stdtest").onclick = standardTest;
$("std-copy").onclick = () => copyText($("std-line").textContent, $("std-line"));
$("std-copy-all").onclick = () => copyText(storedResults().join("\n"), $("std-list"));
$("std-clear").onclick = async () => {
  if (!storedResults().length) return;
  if (!(await askBox({ title: t("std.clear.t"), message: t("std.clear.ask", storedResults().length), ok: t("std.clear.ok"), cancel: t("ask.cancel"), danger: true }))) return;
  try {
    localStorage.removeItem(STD_KEY);
  } catch {}
  showResults();
};
showResults();
$("stop").onclick = stop;
$("reset").onclick = () => newChat();
// New chat, the views' first entry: a new conversation; while a model loads or an answer
// is written it only shows the chat (the earlier conversations: the list below it).
$("nav-chat").onclick = () => {
  if (!busy) newChat();
  showView("chat");
};
// The draft counts too, once the typing pauses.
$("prompt").addEventListener("input", () => countSoon());
$("think").addEventListener("change", () => countSoon(0));
// A click or a tap opens the ring's panel (a touch screen has no tooltip), a second one
// closes it, as do Escape and a tap outside it.
$("ctx-gauge").onclick = () => ($("ctx-pop").hidden ? openDetail() : closeDetail());
document.addEventListener("pointerdown", (e) => {
  if (!$("ctx-pop").hidden && !e.target.closest?.("#ctx-pop, #ctx-gauge")) closeDetail();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !$("ctx-pop").hidden) {
    e.preventDefault();
    closeDetail(true);
  }
});
// The send key of the Settings: Enter (Shift+Enter a new line), or Ctrl / ⌘ + Enter
// (Enter a new line). A composition (an IME) is never cut short.
$("prompt").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || e.isComposing) return;
  const ctrl = $("sendkey").value === "ctrl";
  if (ctrl ? e.ctrlKey || e.metaKey : !e.shiftKey && !e.ctrlKey && !e.metaKey) {
    e.preventDefault();
    send();
  }
});

// ---- Conversations (chats.js): the side bar's list, kept in this browser ----

// In the page's language (its dates as its numbers).
const when = (ms) => new Date(ms).toLocaleString(document.documentElement.lang === "it" ? "it-IT" : undefined, { dateStyle: "short", timeStyle: "short" });

function userBubble(m) {
  const row = document.createElement("div");
  row.className = "msg me";
  const u = document.createElement("div");
  u.className = "u";
  u.textContent = m.content;
  row.append(u);
  return row;
}

// An answer's message: Inga's mark, the model's name, its text (Markdown), its speeds.
// `m` null: the answer about to stream.
// Under an answer that ran out of Max tokens, or ended with no answer after its
// reasoning: what happened, and, on the last answer, the ways out (Max tokens doubled,
// Think off). The engine cannot continue an answer it stopped (no assistant prefill), so
// a cut answer is asked again with more room.
function limitNote(row, m, last) {
  const empty = !m.content?.trim();
  const cut = m.stop === "max_tokens";
  // The context filled before the answer ended: the question and the answer did not
  // fit together.
  const full = m.stop === "context_full";
  if (!cut && !full && !(empty && m.reasoning)) return;
  row.querySelector(".limit")?.remove();
  const a = row.querySelector(".a");
  const n = m.max ?? maxTokens();
  const box = document.createElement("div");
  box.className = "limit" + (empty ? " empty" : "");
  const p = document.createElement("p");
  const size = m.ctx ?? ctxSize();
  // A context lowered by the limits at the load: raising it would be lowered again, so
  // the note says why instead (the limits to raise).
  const capped = full && last && size === loadedInfo?.info?.ctx && ctxLine;
  p.textContent = full ? t("limit.ctx", size, m.stats?.prompt_tokens ?? "?", m.stats?.gen_tokens ?? "?") + " " + (capped ? ctxLine : t("limit.ctx.more"))
    : empty ? (cut ? t("limit.think", n) : t("limit.noanswer")) : t("limit.max", n);
  if (full) box.classList.add("ctxfull");
  box.append(p);
  if (empty) a.hidden = true;
  if (last) {
    const row2 = document.createElement("div");
    row2.className = "row";
    const btn = (id, label, fn, ghost) => {
      const b = document.createElement("button");
      b.type = "button";
      b.id = id;
      b.dataset.act = "1";
      b.disabled = busy;
      if (ghost) b.className = "ghost";
      b.textContent = label;
      b.onclick = fn;
      row2.append(b);
    };
    if (full && !capped) btn("limit-ctx", t("limit.ctx.raise", 2 * size), () => raiseContext(2 * size));
    // Raise: at least 1024, else double, at most the context of the model loaded.
    const to = Math.min(Math.max(MAX_DEFAULT, 2 * n), loadedInfo?.info?.ctx || Infinity);
    if (cut && to > n) btn("limit-raise", t("limit.raise", to), () => {
      $("max").value = String(to);
      maxHand = true;
      saveSettings();
      regenerate({ max_tokens: to });
    });
    if (empty && m.think !== false && thinks()) btn("limit-nothink", t("limit.nothink"), () => regenerate({ thinking: false }), cut);
    if (row2.firstChild) box.append(row2);
  }
  a.after(box);
}

// "Raise the context and regenerate": the Settings' context set (by hand), the model
// loaded again with it, the conversation kept, then the last answer asked again.
let afterLoad = null;
function raiseContext(n) {
  if (busy || !source) return;
  $("ctx").value = String(n);
  hand.add("ctx");
  loadTouched.add("ctx");
  saveSettings();
  presetLine();
  if (!changedLoad()) return;
  afterLoad = () => regenerate();
  reloadIfChanged();
}

function botBubble(m, last = false) {
  const row = document.createElement("div");
  row.className = "msg bot";
  const img = avatar(m ? m.mark : modelMark);
  const col = document.createElement("div");
  col.className = "col";
  const who = document.createElement("div");
  who.className = "who";
  who.textContent = m?.model || modelName || "Inga";
  const a = document.createElement("div");
  a.className = "a md";
  const speed = document.createElement("div");
  speed.className = "speed";
  col.append(who, a, speed);
  row.append(img, col);
  if (m) {
    const aloud = document.createElement("button");
    aloud.type = "button";
    aloud.className = "aloud";
    aloud.innerHTML = '<svg class="ic"><use href="#i-speaker"/></svg>';
    reader.label(aloud, "voice.read");
    aloud.onclick = () => reader.read(aloud, a.dataset.raw ?? m.content);
    speed.after(aloud);
    if (m.reasoning) {
      const d = document.createElement("details");
      d.className = "think";
      const s = document.createElement("summary");
      s.textContent = "Thinking";
      const body = document.createElement("div");
      body.className = "body";
      body.textContent = m.reasoning;
      d.append(s, body);
      a.before(d);
    }
    markdown(a, m.content);
    a.dataset.raw = m.content;
    speedLine(row, m);
    limitNote(row, m, last);
  }
  return row;
}

// ---- A load's settings: changed in Settings, the model reloads when Settings is left
// (after the answer running, if one is); the sampler's settings never reload it ----
const LOAD_IDS = ["device", "ctx", "kv", "wmem", "wmem-mb", "gmem", "gmem-mb", "gacct", "draft"];
let loadedWith = null; // the load settings of the model's load
// The load settings changed by hand since (a change event): the page's own changes (a
// model's preset) never reload.
const loadTouched = new Set();
let reloadPending = false;
let reloadWhy = null; // [model, where, setting] of a reload asked by a setting, for its status line
function snapLoad() {
  loadedWith = Object.fromEntries(LOAD_IDS.map((id) => [id, $(id).value]));
  loadTouched.clear();
}
// The first load setting that differs from the load's, or null. A limit in MiB counts
// only while its setting is "Limit in MiB".
function changedLoad() {
  if (!source || !loadedWith) return null;
  return LOAD_IDS.find((id) => {
    if (!loadTouched.has(id)) return false;
    if (id.endsWith("-mb") && $(id.slice(0, -3)).value !== "mb" && loadedWith[id.slice(0, -3)] !== "mb") return false;
    // The draft counts by the one the model would load with: none for the model itself
    // (the draft chosen may be the model loaded), or on the GPU.
    if (id === "draft") return source.name ? (lastLoad?.device === "gpu" ? false : draftFor(source.name) !== (lastLoad?.draft ?? null)) : !!draftFor(source.file?.name);
    return $(id).value !== loadedWith[id];
  }) ?? null;
}
function reloadIfChanged() {
  const id = changedLoad();
  if (!id) return;
  if (busy || answer) {
    reloadPending = true;
    return;
  }
  reloadPending = false;
  const dev = $("device").value;
  const where = dev === "cpu" ? t("reload.cpu") : dev === "gpu" ? t("reload.gpu") : "";
  const setting = document.querySelector(`label[for="${id.replace(/-mb$/, "")}"]`)?.textContent.trim() ?? id;
  reloadWhy = [modelName || source?.name || source?.file?.name || "", where, setting];
  const why = t("reload", ...reloadWhy);
  // The conversation stays: the same model, loaded again.
  keepChat = true;
  if (source.name) loadStored(source.name);
  else if (source.file) loadFile(source.file);
  else return;
  status(why);
}
// Once free again (an answer ended, a load done), a reload asked meanwhile.
function reloadLater() {
  if (reloadPending) setTimeout(() => !busy && !answer && reloadIfChanged(), 0);
}

// The avatar of an answer: its model's mark (`mark`: its catalog family's logo, else its
// icon, on a round tile), or Inga's logo for a model the catalog did not give.
function avatar(mark) {
  if (!mark?.logo && !mark?.icon) {
    const img = document.createElement("img");
    img.className = "avatar";
    img.src = "logo.svg";
    img.alt = "";
    return img;
  }
  const el = document.createElement(mark.logo ? "img" : "span");
  el.className = "avatar fam";
  el.dataset.family = mark.family ?? "";
  el.title = mark.label ?? "";
  if (mark.logo) {
    el.src = mark.logo;
    el.alt = "";
  } else {
    el.append(iconEl(mark.icon));
    el.setAttribute("aria-hidden", "true");
  }
  return el;
}

// ---- The model's mark: a file downloaded through the model catalog keeps its family
// (by file name, in this browser), so the answers it writes carry its logo or icon; a
// model loaded by link or from a file of this device has none (Inga's logo) ----
const MARKS_KEY = "inga.marks";
let markOf = {};
try {
  markOf = JSON.parse(localStorage.getItem(MARKS_KEY) || "{}") || {};
} catch {}
let modelMark = null; // the loaded model's: {family, label, icon, logo?}, or null
function setMark(file, fam) {
  if (fam) markOf[file] = { family: fam.id, label: fam.label, icon: fam.icon ?? "", ...(fam.logo ? { logo: fam.logo } : {}) };
  else delete markOf[file];
  try {
    localStorage.setItem(MARKS_KEY, JSON.stringify(markOf));
  } catch {}
}
const familyOf = (model) => picker.catalog?.families.find((f) => f.id === model?.family) ?? null;
// The model chip: the mark, or the package icon; Emma's chip in her colour.
function showMark() {
  const chip = $("model-chip");
  chip.dataset.family = modelMark?.family ?? "";
  const box = $("model-mark");
  box.textContent = "";
  if (modelMark?.logo) {
    const a = avatar(modelMark);
    a.className = "fam-logo";
    box.append(a);
  } else if (modelMark?.icon) box.append(iconEl(modelMark.icon));
  box.hidden = !box.firstChild;
  chip.querySelector("svg.ic").style.display = box.hidden ? "" : "none";
}

// The line under an answer: its prompt (prefill) and answer (decode) speeds and its time.
function speedLine(row, m) {
  const el = row?.querySelector(".speed");
  if (!el || !m) return;
  const s = m.stats;
  el.textContent = (s?.ttft_ms != null ? t("speed.first", num(Math.round(s.ttft_ms))) + ", " : "") + (s ? t("st.speed", num(s.prompt_tps, 1), num(s.gen_tps, 1)) : "") +
    (m.seed != null ? t("st.seed", m.seed) + ", " : "") + when(m.at ?? Date.now()) + talkLine(m.talk);
}

// A spoken question's times, from the end of the speech: its text, the first word, the
// first sound (an answer not read has none).
function talkLine(x) {
  if (!x) return "";
  const s = (v) => num(v / 1000, 1);
  return " · " + [["talk.m.text", x.text_ms], ["talk.m.word", x.word_ms], ["talk.m.sound", x.sound_ms]].filter(([, v]) => v != null).map(([k, v]) => t(k, s(v))).join(", ") +
    (x.slower == null ? "" : " · " + t("talk.m.slower", num(100 * x.slower)));
}

function showHeader() {
  $("conv-title").textContent = chat?.title ?? t("chat.new");
  const n = messages.length;
  $("conv-count").textContent = n === 1 ? t("conv.count.one") : t("conv.count", n);
  for (const id of ["conv-rename", "conv-export", "conv-download"]) $(id).disabled = !chat;
}

function renderChat() {
  const box = $("chat");
  box.textContent = "";
  if (!messages.length) {
    const e = document.createElement("div");
    e.className = "empty";
    e.dataset.loaded = String(!!source);
    e.innerHTML = `<img src="logo.svg" alt=""><p></p>`;
    e.lastChild.textContent = t(source ? "chat.empty" : "empty.nomodel");
    if (!source) e.append(emptyActions());
    box.append(e);
  }
  messages.forEach((m, i) => box.append(m.role === "user" ? userBubble(m) : botBubble(m, i === messages.length - 1)));
  box.scrollTop = box.scrollHeight;
  showHeader();
  if (pageReady) sendHint();
}

// No model loaded: the empty chat's calls to action. "Choose a model" opens the model
// picker (Models); "Try a small one" loads the catalog's smallest starter that fits this
// browser (picker.js, starterPick), shown once the catalog says there is one.
function emptyActions() {
  const row = document.createElement("div");
  row.className = "row empty-act";
  const choose = document.createElement("button");
  choose.id = "empty-choose";
  choose.type = "button";
  choose.dataset.act = "1";
  choose.innerHTML = `<svg class="ic"><use href="#i-package"/></svg><span></span>`;
  choose.lastChild.textContent = t("empty.choose");
  choose.disabled = busy;
  choose.onclick = () => {
    showView("models");
    picker.open();
  };
  const small = document.createElement("button");
  small.id = "empty-small";
  small.type = "button";
  small.className = "ghost";
  small.dataset.act = "1";
  small.hidden = true;
  small.disabled = busy;
  row.append(choose, small);
  picker.starter().then((p) => {
    if (!p || source) return;
    small.textContent = t("empty.small", `${p.model.name} ${p.variant.quant}`, size1(p.variant.size));
    small.title = t("empty.small.t");
    small.hidden = false;
    small.onclick = () => picker.load(p.model, p.variant);
  });
  return row;
}

// The hint under the composer: the send key, or, with no model, where to get one.
function sendHint() {
  // Before the page's script has run to its end, nothing to reload yet.
  const r = pageReady && !source && reopenTarget();
  $("send-hint").textContent = r ? t("hint.reopen", r.label) : !source ? t("hint.nomodel") : t($("sendkey").value === "ctrl" ? "hint.ctrl" : "hint.enter");
  if (pageReady) drawReopen();
}

// ---- No model, a chat open: Reload the model it was with ----

// The open chat is kept for this tab (sessionStorage: it survives a reload, F5, and a
// tab Chrome discarded in the background), and opened again when the page starts; its
// model is not loaded by itself (gigabytes the user did not ask for): the status bar and
// the composer offer "Reload <model>" when that model is stored in this browser, else
// "Choose a model".
const OPEN_KEY = "inga.open";
function keepOpen() {
  try {
    if (chat) sessionStorage.setItem(OPEN_KEY, chat.id);
    else sessionStorage.removeItem(OPEN_KEY);
  } catch {}
}

// The stored file of each model name loaded (the name the GGUF gives, as a chat keeps
// it), for the chats saved before they kept their file.
const FILES_KEY = "inga.modelFiles";
let fileByName = {};
try {
  fileByName = JSON.parse(localStorage.getItem(FILES_KEY) || "{}") || {};
} catch {}
function rememberFile(name, file) {
  if (!name || fileByName[name] === file) return;
  fileByName[name] = file;
  try {
    localStorage.setItem(FILES_KEY, JSON.stringify(fileByName));
  } catch {}
}

// What Reload would load: {file, label} when no model is loaded and the open chat's
// model is stored here; else null.
function reopenTarget() {
  if (source) return null;
  // The model a GPU lost, stored (a chat may have no message yet).
  if (lostGpu?.name && storedSize[lostGpu.name] != null && (!chat || (chat.file ?? lostGpu.name) === lostGpu.name)) {
    return { file: lostGpu.name, label: chat?.model || lostGpu.label };
  }
  if (!chat) return null;
  let file = chat.file;
  // A chat saved before it kept its file: by its model's name.
  if (file === undefined) file = storedSize[chat.model] != null ? chat.model : (fileByName[chat.model] ?? null);
  if (!file || storedSize[file] == null) return null;
  return { file, label: chat.model || file };
}

// No model, a chat open (the page started with one, or another opened): the status line
// says how to go on with it, in place of the "pick a model" it said, or of its own.
function noModelStatus() {
  if (source || busy || !/^(Ready: pick a model\.|Pronto: scegli un modello\.|Ready: press Reload |Pronto: premi Ricarica )/.test($("status").textContent)) return;
  const r = reopenTarget();
  status(r ? t("reopen.status", r.label) : t("st.pick"));
}

function reopen() {
  const r = reopenTarget();
  if (!r || busy) return;
  released = null;
  keepChat = true;
  loadStored(r.file);
}

// The buttons: in the status bar and above the composer, while no model is loaded and a
// chat with messages is open (an empty chat has its own call to action).
//
// After a GPU lost (lostGpu), two: "Reload on the CPU" (also in the status bar) and
// "Reload on the GPU", or "Try the GPU again" once the adapter defaults to the CPU (its
// note beside them).
function drawReopen() {
  const r = reopenTarget();
  const lost = !!(lostGpu && r);
  const show = !source && !busy && pageReady && (!!r || messages.length > 0 || lost);
  const label = r ? t("reopen", r.label) : t("empty.choose");
  for (const id of ["reopen-status", "reopen-go"]) {
    const b = $(id);
    b.lastChild.textContent = label;
    b.title = r ? t("reopen.t", r.label) : "";
    b.querySelector("use").setAttribute("href", r ? "#i-retry" : "#i-package");
  }
  if (lost) {
    $("reopen-status").lastChild.textContent = t("lost.cpu");
    $("reopen-status").title = t("lost.cpu.t", r.label);
    $("reopen-status").querySelector("use").setAttribute("href", "#i-cpu");
    $("reopen-go").lastChild.textContent = lostGpu.cpu ? t("lost.again") : t("lost.gpu");
    $("reopen-go").title = t("lost.gpu.t", r.label);
    $("reopen-go").querySelector("use").setAttribute("href", "#i-gpu");
    $("reopen-cpu").lastChild.textContent = t("lost.cpu");
    $("reopen-cpu").title = t("lost.cpu.t", r.label);
  }
  $("reopen-cpu").hidden = !(show && lost);
  // The CPU first: the way that works on a GPU that keeps resetting.
  if (lost) $("reopen-bar").prepend($("reopen-cpu"));
  $("reopen-status").hidden = !show;
  $("reopen-bar").hidden = !show;
  $("reopen-why").textContent = !show ? "" : lost ? (lostGpu.cpu ? t("lost.cpu.note", lostGpu.adapter) : t("lost.why", r.label))
    : r ? t("reopen.why", r.label) : t("reopen.choose.why");
}
$("reopen-cpu").onclick = () => reloadAfterLoss("cpu");
for (const id of ["reopen-status", "reopen-go"]) {
  $(id).onclick = () => {
    if (lostGpu && reopenTarget()) reloadAfterLoss(id === "reopen-status" ? "cpu" : "gpu");
    else if (reopenTarget()) reopen();
    else {
      showView("models");
      picker.open();
    }
  };
}

// A new conversation: nothing stored until its first message.
function newChat() {
  if (answer) return;
  chat = null;
  keepOpen();
  messages = [];
  $("stats").textContent = "";
  worker?.postMessage({ type: "reset" });
  renderChat();
  noModelStatus();
  showConvs();
  ctxUsed = 0;
  ctxParts = null;
  countSoon(0);
  warmSoon();
}

// ---- The warm-up (docs/superpowers/specs/2026-10-20-warm-prompt-design.md §2): with
// Settings' "Process ahead" on (off by default: not measured yet), a new or reopened
// conversation's system prompt and messages are processed while nothing runs, before
// the question is sent; the worker stops it at its next pass when anything else comes ----
let warmTimer = null;
function warmSoon(ms = 800) {
  clearTimeout(warmTimer);
  if (!$("warm").checked) return;
  warmTimer = setTimeout(warmNow, ms);
}
function warmNow() {
  warmTimer = null;
  if (!$("warm").checked || !source || !worker || busy || onGpu || stdRunning) return;
  // The model's turn would come first: nothing to process ahead.
  if (messages.length && messages.at(-1).role !== "assistant") return;
  const sent = wire(messages);
  if (!sent.length) return;
  worker.postMessage({ type: "warm", messages: sent, opts: thinkOpts({ thinking: $("think").checked }) });
}

// The first message of a new conversation creates it, titled after that message.
function startChat(text) {
  if (chat) return;
  const title = text.replace(/\s+/g, " ").trim();
  chat = { id: chats.newId(), title: title.length > 48 ? title.slice(0, 47) + "…" : title || t("chat.new"), created: Date.now(), updated: Date.now(), model: modelName,
    file: source?.name ?? null, messages };
  keepOpen();
}

async function persistChat() {
  if (!chat) return;
  chat.messages = messages;
  chat.updated = Date.now();
  chat.model = modelName || chat.model;
  // The stored model it was last with (null: a file of this device), for Reload.
  if (source) chat.file = source.name ?? null;
  showHeader();
  try {
    await chats.save(chat);
  } catch (e) {
    loadLog(`the conversation could not be saved: ${e?.message ?? e}`);
  }
  showConvs();
}

async function openChat(id) {
  // The conversation open: back to it as it is (from another view), nothing read again.
  if (id === chat?.id) {
    showView("chat");
    return;
  }
  if (busy) return;
  const c = (await chats.list()).find((x) => x.id === id);
  if (!c) return;
  chat = c;
  messages = c.messages;
  keepOpen();
  // The worker's conversation starts again from these messages at the next question.
  worker?.postMessage({ type: "reset" });
  $("stats").textContent = "";
  renderChat();
  noModelStatus();
  showConvs();
  showView("chat");
  countSoon(0);
  warmSoon();
}

async function showConvs() {
  const ul = $("convs");
  let all = [];
  try {
    all = await chats.list();
  } catch {}
  ul.textContent = "";
  if (!all.length) {
    const li = document.createElement("li");
    li.className = "meta";
    li.style.padding = "6px 10px";
    li.textContent = t("conv.none") + (chats.persistent ? "" : " (this browser keeps no conversations: private window?)");
    ul.append(li);
  }
  for (const c of all) {
    const li = document.createElement("li");
    li.dataset.id = c.id;
    li.setAttribute("aria-current", String(c.id === chat?.id));
    const open = document.createElement("button");
    open.className = "open";
    open.type = "button";
    open.innerHTML = `<span class="t"></span><span class="m"></span>`;
    open.firstChild.textContent = c.title;
    const n = c.messages.length;
    open.lastChild.textContent = `${n === 1 ? t("conv.count.one") : t("conv.count", n)} · ${when(c.updated)}`;
    open.onclick = () => openChat(c.id);
    const del = document.createElement("button");
    del.className = "icon del";
    del.type = "button";
    del.title = t("conv.delete");
    del.innerHTML = `<svg class="ic"><use href="#i-trash"/></svg>`;
    // Asked first, with its title, as the native web UI asks ("Delete this chat?").
    del.onclick = async () => {
      if (!(await askBox({ title: t("conv.delask.t"), message: t("conv.delask", "{0}"), strong: c.title, ok: t("ask.delete"), cancel: t("ask.cancel"), danger: true }))) return;
      await chats.remove(c.id).catch(() => {});
      if (chat?.id === c.id) newChat();
      else showConvs();
    };
    li.append(open, del);
    ul.append(li);
  }
  $("convs-export").disabled = $("convs-export-md").disabled = $("convs-clear").disabled = !all.length;
  markNewChat();
  setBusy(busy);
}

// Downloads `text` as a file named `name`.
function download(name, type, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const fileTitle = () => (chat?.title || "chat").replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 40) || "chat";

$("conv-rename").onclick = async () => {
  if (!chat) return;
  const title = await askBox({ title: t("conv.rename"), input: { value: chat.title, label: t("conv.renameask") }, ok: t("ask.rename"), cancel: t("ask.cancel") });
  if (title == null || !title.trim()) return;
  chat.title = title.trim().slice(0, 120);
  await persistChat();
};
$("conv-export").onclick = () => chat && download(`${fileTitle()}.md`, "text/markdown", chats.markdown(chat, `Inga in the browser ${pageVersion()}`));
$("conv-download").onclick = () => chat && download(`${fileTitle()}.json`, "application/json", JSON.stringify(chat, null, 1));

// Every conversation at once (the side bar's archive button): a backup in JSON (the
// native web UI's "Every chat" format, chats.js), the same in Markdown, an import that
// adds what is not here yet, and "Delete all", confirmed in the bar, export offered.
const stamp = () => new Date().toISOString().slice(0, 10);
$("convs-more").onclick = () => {
  const open = $("convs-actions").hidden;
  $("convs-actions").hidden = !open;
  $("convs-more").setAttribute("aria-expanded", String(open));
};
async function exportAll(md) {
  const all = await chats.list().catch(() => []);
  if (!all.length) return;
  if (md) download(`inga-chats-${stamp()}.md`, "text/markdown", chats.markdownAll(all, `Inga in the browser ${pageVersion()}`));
  else download(`inga-chats-${stamp()}.json`, "application/json", chats.backup(all));
  status(tn("convs.exported", all.length));
}
$("convs-export").onclick = () => exportAll(false);
$("convs-export-md").onclick = () => exportAll(true);
$("convs-import").onclick = () => $("convs-file").click();
$("convs-file").onchange = async () => {
  const f = $("convs-file").files[0];
  $("convs-file").value = "";
  if (!f) return;
  try {
    const got = chats.parseImport(JSON.parse(await f.text()));
    const { add, skipped, renamed } = chats.merge(await chats.list(), got);
    for (const c of add) await chats.save(c);
    status(tn("imp.done", add.length) + (skipped ? tn("imp.skipped", skipped) : "") + (renamed ? tn("imp.renamed", renamed) : "") + ".");
  } catch (e) {
    status(t("imp.error", e?.message ?? e), true);
  }
  showConvs();
};
// Delete all: asked in the page's box, which offers the export first.
$("convs-clear").onclick = async () => {
  const n = (await chats.list().catch(() => [])).length;
  if (!n) return;
  const yes = await askBox({
    title: t("convs.clear.t"), message: n === 1 ? t("convs.clearask.one") : t("convs.clearask", n),
    ok: t("convs.clear"), cancel: t("ask.cancel"), danger: true, secondary: { label: t("convs.exportfirst"), act: () => exportAll(false) },
  });
  if (!yes || busy) return;
  await chats.clear().catch(() => {});
  newChat();
  status(t("convs.cleared"));
};
// About: what Inga is, who makes it, the links (a dialog; Escape closes it too).
$("about-btn").onclick = () => $("about").showModal();
$("about-close").onclick = () => $("about").close();
// A click on the backdrop closes it too (the dialog has no padding of its own).
$("about").addEventListener("click", (e) => e.target === $("about") && $("about").close());
if (!document.fullscreenEnabled) $("fullscreen").hidden = true;
$("fullscreen").onclick = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen()).catch(() => {});

// ---- The views (Chat, Models, Settings, Tests and report: New chat, the next two, and
// Test at the side bar's foot) and the side bar's drawer ----

function showView(name) {
  // Leaving Settings: a load setting changed reloads the model.
  const leaving = !$("view-settings").hidden && name !== "settings";
  // The microphone is open only while its bar is on the screen.
  if (name !== "chat") talk.end(["talk.left"]);
  if (name === "meetings" && $("view-meetings").hidden) meetings.open();
  for (const v of ["chat", "models", "settings", "meetings", "diag"]) {
    $("view-" + v).hidden = v !== name;
    if (v === name) $("nav-" + v).setAttribute("aria-current", "page");
    else $("nav-" + v).removeAttribute("aria-current");
  }
  markNewChat();
  $("app").classList.remove("drawer");
  if (leaving) reloadIfChanged();
}
// New chat is marked only while the chat shows a new conversation: a stored one is
// marked in the list instead.
function markNewChat() {
  if ($("view-chat").hidden || chat) $("nav-chat").removeAttribute("aria-current");
  else $("nav-chat").setAttribute("aria-current", "page");
}
// The other views; New chat has its own (above).
for (const b of document.querySelectorAll("#side [data-view]:not(#nav-chat)")) b.onclick = () => showView(b.dataset.view);
$("menu").onclick = () => $("app").classList.toggle("drawer");
$("scrim").onclick = () => $("app").classList.remove("drawer");
$("model-chip").onclick = () => picker.open();
$("log-toggle").onclick = () => {
  const on = $("statusbar").classList.toggle("log");
  $("log-toggle").setAttribute("aria-expanded", String(on));
  $("log-toggle").title = on ? "Hide the load log" : "Show the load log";
};

// ---- The page's version: Inga's (Cargo.toml) and the build's commit and UTC date ----

// From the meta tags the Pages workflow writes ("0.31.0", "abc1234 2026-10-16"):
// "v0.31.0 · 16 Oct 2026 · abc1234", the date in the page's language ("16 ott 2026" in
// Italian); "dev" without them (a local page).
function pageVersion() {
  const meta = (n) => document.querySelector(`meta[name="${n}"]`)?.content?.trim() ?? "";
  const v = meta("inga-version");
  const m = /^([0-9a-f]{7,40})\s+(\d{4}-\d{2}-\d{2})/.exec(meta("inga-build"));
  if (!v || v === "dev" || !m) return "dev";
  const lang = $("lang")?.value === "it" ? "it-IT" : "en-GB";
  const date = new Intl.DateTimeFormat(lang, { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(new Date(m[2] + "T00:00:00Z"));
  return `v${v} · ${date} · ${m[1]}`;
}

function showVersion() {
  const v = pageVersion();
  $("page-version").textContent = v;
  $("about-version").textContent = v;
}

// ---- Appearance: theme, font size, language, the send key's hint ----

function applyLook() {
  const THEME_ICON = { auto: "i-theme-auto", light: "i-sun", dark: "i-moon" };
  const th = $("theme").value;
  if (th === "auto") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = th;
  $("theme-btn").innerHTML = `<svg class="ic"><use href="#${THEME_ICON[th]}"/></svg>`;
  $("theme-btn").title = `Theme: ${th}`;
  const fs = $("fontsize").value;
  if (fs === "normal") delete document.documentElement.dataset.fs;
  else document.documentElement.dataset.fs = fs;
  setLang($("lang").value);
  meetings.fill();
  talk.fill();
  showVersion();
  if (pageReady) showAuto();
  sendHint();
  if (!source) $("model-name").textContent = t("chat.nomodel");
  presetLine();
  showHeader();
  if (pageReady && !messages.length) renderChat();
}
$("theme-btn").onclick = () => {
  const order = ["auto", "light", "dark"];
  $("theme").value = order[(order.indexOf($("theme").value) + 1) % 3];
  saveSettings();
  applyLook();
};

// "Reset all settings": every setting back to its default (the page's own markup).
$("settings-reset").onclick = () => {
  try {
    localStorage.removeItem(SETTINGS_KEY);
  } catch {}
  location.reload();
};

// "Delete model files": every stored model and its download record; conversations,
// settings and other files stay.
$("wipe-models").onclick = async () => {
  const names = Object.keys(storedSize);
  if (!names.length) {
    status(t("st.nomodels"));
    return;
  }
  const what = names.length === 1 ? t("wipem.ask.one", "{0}") : t("wipem.ask", names.length);
  if (!(await askBox({ title: t("wipem.t"), message: what, strong: names[0], ok: t("ask.delete"), cancel: t("ask.cancel"), danger: true }))) return;
  if (source?.name && names.includes(source.name)) source = null;
  for (const name of names) worker.postMessage({ type: "delete", name });
  status(names.length === 1 ? t("st.deleted.one") : t("st.deleted", names.length));
  setBusy(false);
};

// What the report button (report.js) adds to its issue: the load and the last answer.
window.ingaState = () => ({
  model: source?.name ?? source?.file?.name ?? null,
  info: loadedInfo?.info ?? null,
  note: loadedInfo?.note ?? null,
  secs: loadedInfo?.secs ?? null,
  memory: loadedInfo?.memory ?? null,
  device: deviceUsed.label,
  limit: limitUsed,
  version: pageVersion(),
  stats: lastStats,
  think: thinkWas ?? $("think").checked,
  echo,
  // The Info panel's (info.js), the report's "Model info" too.
  ctx_auto: loadedInfo?.ctx_auto ?? null,
  ctxWhy: !loadedInfo ? "" : autoLine || ctxLine || (ctx() ? t("info.ctx.manual") : ""),
  ctxUsed,
  gpu: loadedInfo?.gpu ?? null,
  gpuLimit: gpuLabel,
  slow: slowLine,
  live: answer ? liveRate : null,
  preset: $("preset-line")?.textContent ?? "",
  env: lastEnv,
  variant: variantLine(source?.name),
});

// The model's Info panel (the ⓘ next to the model chip): info.js's sections, Copy.
async function openInfo() {
  try {
    lastEnv = await deviceEnv();
  } catch {}
  const sections = await infoSections(window.ingaState());
  renderInfo($("info-body"), sections);
  $("info-out").textContent = "";
  $("info").dataset.text = infoText(sections);
  if (!$("info").open) $("info").showModal();
}
$("info-btn").onclick = openInfo;
$("info-close").onclick = () => $("info").close();
$("info").addEventListener("click", (e) => e.target === $("info") && $("info").close());
$("info-copy").onclick = async () => {
  try {
    await navigator.clipboard.writeText($("info").dataset.text ?? "");
    $("info-out").textContent = t("info.copied");
  } catch {
    const r = document.createRange();
    r.selectNodeContents($("info-body"));
    getSelection().removeAllRanges();
    getSelection().addRange(r);
    $("info-out").textContent = t("st.selected");
  }
};

// ---- A hidden tab, and a GPU lost ----

// While the page is idle it runs nothing: no interval, no animation frame, the mark's
// loop only while busy, the timers one-shot (the context count, the render of an answer
// streaming, the watchdogs of a load or an answer). Hidden, it also stops the mark and
// the pending count; hidden for RELEASE_MS with a model on the GPU and nothing running,
// it ends the model's worker (its WebAssembly memory and its WebGPU device, several GB
// with a 7B model, go back to the system: a tab left for hours with them froze its
// Chrome window on a Mac) and loads the model again when the tab is shown.
// Only a model stored in this site's storage (OPFS) is given back: one loaded from the
// catalog or a link is stored first, so it is opened again by name. A file of this
// device loaded as it is (source.file) is never given back: it runs on the CPU (a file
// for the GPU is copied into OPFS first, and then has a name), and the page could not
// be sure to read it again once its worker ended (the user would have to pick it again).
// The browser tests shorten it: a script run before the page's own (Playwright's
// addInitScript) sets `window.__ingaReleaseMs`. Never read from the page's address, and
// whatever it holds, a whole number of milliseconds from 1 s to 1 h (10 min by default).
const RELEASE_MS = (() => {
  const n = Number.parseInt(String(globalThis.__ingaReleaseMs ?? ""), 10);
  return Number.isSafeInteger(n) ? Math.min(Math.max(n, 1000), 3600000) : 10 * 60000;
})();
let releaseTimer = null;
let released = null; // the model given back while hidden: {name}, stored in OPFS
document.addEventListener("visibilitychange", () => {
  const hidden = document.visibilityState === "hidden";
  document.documentElement.classList.toggle("tab-hidden", hidden);
  if (hidden) talk.end(["talk.hidden"]);
  clearTimeout(releaseTimer);
  releaseTimer = null;
  if (hidden) {
    clearTimeout(countTimer);
    countTimer = null;
    if (onGpu && source?.name && !busy && !answer) releaseTimer = setTimeout(() => releaseModel(), RELEASE_MS);
  } else if (released) {
    const r = released;
    released = null;
    // Busy meanwhile (the user pressed Reload, or loaded another model): nothing to do.
    if (busy || source) return;
    keepChat = true;
    loadStored(r.name);
    status(t("hidden.reload"));
  }
});

// ---- The same model in several tabs ----

// Each tab of the page loads its own copy of a model (its memory, its GPU buffers); the
// worker reads the stored file with a "read-only" handle (or no lock at all), so several
// tabs can run the same one. A tab holding a model takes a shared Web Lock named after
// it; a tab that loads a model another tab holds says so once in its status line.
let modelLock = null; // {name, release}: the lock of the model this tab holds
function holdModel(name) {
  if (modelLock?.name === name) return;
  dropModelLock();
  if (!name || !navigator.locks?.request) return;
  const key = "inga-model:" + name;
  let release;
  const held = new Promise((r) => (release = r));
  const mine = (modelLock = { name, release });
  navigator.locks.request(key, { mode: "shared" }, async () => {
    try {
      const q = await navigator.locks.query();
      if (modelLock === mine && q.held.filter((l) => l.name === key).length > 1 && $("status").className !== "err") {
        statusAppend(t("tabs.shared"));
      }
    } catch {}
    return held;
  }).catch(() => {});
}
function dropModelLock() {
  modelLock?.release();
  modelLock = null;
}

// The model chip with no model: "No model: pick one", no mark.
function noModelChip() {
  modelMark = null;
  showMark();
  $("model-name").textContent = t("chat.nomodel");
  $("model-chip").title = "";
}

function releaseModel() {
  releaseTimer = null;
  if (document.visibilityState !== "hidden" || busy || answer || !source?.name) return;
  // A meeting recorded or transcribed (a call's tab hides this one): the worker stays, and
  // the model is given back once that has ended.
  if (meetings.active()) {
    releaseTimer = setTimeout(() => releaseModel(), RELEASE_MS);
    return;
  }
  released = { name: source.name };
  worker.terminate();
  startWorker();
  source = null;
  loadedInfo = null;
  onGpu = false;
  noModelChip();
  setBusy(false);
  const min = Math.max(1, Math.round(RELEASE_MS / 60000));
  status(min === 1 ? t("hidden.released.one") : t("hidden.released", min));
  drawReopen();
}

// The WebGPU device was lost (the worker's `gpulost`: the GPU reset, the driver
// restarted, the system took its memory back): the model on it is gone. Said once,
// nothing retried: the user loads the model again, on the CPU or the GPU (the buttons of
// drawReopen). The reset is remembered for the adapter in this browser (gpupace.js):
// from the second, its loads go to the CPU, said with a way to try the GPU again. The
// message carries what a report needs (the adapter, the browser, the model, the
// backend and its pacing, where the answer was), as does the load log ("{}").
function gpuLost(m) {
  const dev = deviceUsed;
  const name = source?.name ?? null;
  const model = modelName || name || source?.file?.name || "?";
  const phase = m.phase ?? (loading ? "load" : answer ? (answerPieces ? "answer" : "prompt") : "idle");
  const tokens = m.gen_tokens ?? answerPieces;
  afterLoad = null;
  talk.end(["talk.lost"], true);
  stopLoading();
  progress(0, 0);
  stdRunning = false;
  if (answer) {
    endAnswer();
    messages.pop();
  }
  source = null;
  loadedInfo = null;
  onGpu = false;
  noModelChip();
  worker.terminate();
  startWorker();
  $("stop").disabled = true;
  let entry = null;
  if (dev?.key != null) {
    const r = noteLoss(readLosses(store()), dev.key);
    writeLosses(store(), r.rec);
    entry = r.entry;
  }
  const adapter = dev?.name ?? "?";
  const g = m.gpu;
  const pace = g?.prompt_chunk ? t("gpu.lost.paced", g.submit_limit, g.prompt_chunk) : t("gpu.lost.unpaced", g?.submit_limit ?? 2048);
  const where = phase === "load" ? t("gpu.lost.load") : phase === "prompt" ? t("gpu.lost.prompt", m.prompt_tokens ?? "?")
    : phase === "answer" ? t("gpu.lost.answer", tokens, m.prompt_tokens ?? "?") : t("gpu.lost.idle");
  const diag = t("gpu.lost.diag", adapter, browserText(navigator), model,
    `WebGPU (${pace}${g?.most_dispatches ? t("gpu.lost.most", g.most_dispatches, g.submits) : ""})`, where);
  lostGpu = { name, label: model, adapter, cpu: !!entry?.cpu };
  setBusy(false);
  status(t("gpu.lost", m.message || m.reason || "no reason given") + " " + (lostGpu.cpu ? t("gpu.lost.cpu", adapter) + " " : "") + diag, true);
  // The load log keeps it whole, in English, for a report.
  const a = dev?.adapter ?? {};
  loadLog(`GPU lost (${m.reason ?? "unknown"}: ${m.message || "no message"}): adapter vendor "${a.vendor ?? ""}", architecture "${a.architecture ?? ""}", ` +
    `device "${a.device ?? ""}", description "${a.description ?? ""}"; browser ${browserText(navigator)}; model ${model}; backend WebGPU, ` +
    `${paceText(lastLoad?.pace)}, ${g ? `${g.submits} submissions, at most ${g.most_dispatches} dispatches in one` : "submissions not known"}; ` +
    `step ${phase}, prompt ${m.prompt_tokens ?? "?"} tokens, answer ${tokens} tokens; resets of this adapter here: ${entry?.losses ?? "?"}` +
    `${entry?.cpu ? " (it now defaults to the CPU)" : ""}; user agent ${navigator.userAgent}`);
  drawReopen();
  if (entry?.now) drawGpuResetNote();
}

// The model to load again after a GPU lost, and the device: "cpu" or "gpu" ("gpu" from
// an adapter that defaults to the CPU lifts that first: Try the GPU again).
function reloadAfterLoss(device) {
  const r = reopenTarget();
  if (!r || busy) return;
  if (device === "gpu" && lostGpu?.cpu && deviceUsed?.key != null) {
    writeLosses(store(), tryGpuAgain(readLosses(store()), deviceUsed.key));
    drawGpuResetNote();
  }
  lostGpu = null;
  released = null;
  keepChat = true;
  loadStored(r.file, device);
}

// The Settings' note under Device, while this browser's adapter defaults to the CPU
// after its resets: what happened and "Try the GPU again" (the next load uses the GPU).
async function drawGpuResetNote() {
  const el = $("gpu-reset-note");
  let a = null;
  try {
    a = navigator.gpu ? await navigator.gpu.requestAdapter({ powerPreference: "high-performance" }) : null;
  } catch {}
  const key = a ? adapterKey(a.info) : null;
  const on = key != null && lossOf(readLosses(store()), key).cpu;
  el.hidden = !on;
  if (!on) return;
  el.firstElementChild.textContent = t("lost.cpu.note", adapterName(a.info)) + " ";
  el.lastElementChild.onclick = () => {
    writeLosses(store(), tryGpuAgain(readLosses(store()), key));
    if (lostGpu) lostGpu.cpu = false;
    el.hidden = true;
    $("device-hint").textContent = t("lost.tried");
    drawReopen();
  };
}

// ---- The model picker (picker.js): the catalog, and what fits this browser ----

// The GPU memory a probe measured (bytes), once it lands: `window.ingaGpuMemory(bytes)`
// (the hook for the VRAM probe of inga-webgpu); the picker judges against it from then on.
let gpuVram = null;
window.ingaGpuMemory = (bytes) => {
  gpuVram = Number(bytes) > 0 ? Number(bytes) : null;
  picker.refresh();
};

// What the picker judges each variant against: the memory limit of the Settings, the
// 4 GiB of a wasm32 module (the build does not use Memory64), navigator.deviceMemory,
// the storage left, and, when the Device setting may use the GPU, the adapter's limits
// and the "GPU memory" setting.
async function deviceEnv() {
  const { budget } = memoryLimit();
  const env = { memory: budget, wasmMax: 4096 * MB, deviceMemory: navigator.deviceMemory || null, gpu: null, free: null };
  try {
    const e = await navigator.storage?.estimate?.();
    // A file already stored (partly) is counted as free: its download resumes over it.
    if (e?.quota) env.free = Math.max(0, e.quota - (e.usage || 0));
  } catch {}
  if ($("device").value !== "cpu" && navigator.gpu) {
    try {
      const a = await navigator.gpu.requestAdapter({ powerPreference: "high-performance" });
      if (a) {
        const i = a.info || {};
        await probeAdapter();
        const g = gpuLimit(budget);
        // The GPU's memory measured (the VRAM probe, ingaGpuMemory) rules over Auto's
        // guess; a value set in the Settings stays the user's.
        const measured = gpuVram && $("gmem").value !== "mb" ? gpuVram : null;
        env.gpu = {
          name: [i.vendor, i.architecture, i.device, i.description].filter(Boolean).join(" ") || "unnamed adapter",
          budget: measured ?? g.bytes,
          measured: !!measured,
          guess: !measured && $("gmem").value !== "mb",
          separate: gpuSeparate(),
          maxBufferSize: a.limits.maxBufferSize,
          maxStorageBufferBindingSize: a.limits.maxStorageBufferBindingSize,
        };
      }
    } catch {}
  }
  return env;
}

// Before a catalog model that would not run on the GPU here (picker.js gpuFit; without
// a GPU, one that does not fit memory): a short question, with a smaller variant or
// model that does fit when the catalog has one (a 4 GB card: Qwen2.5 Coder 3B for the
// 7B). Resolves to true (load it anyway), false (cancelled) or {model, variant} (the
// suggestion). The inputs of the estimate are in the Info panel.
let lastEnv = null;

// The catalog variant of a stored file, and the model's others with their size and
// where they would run here ("Q8_0 · others: Q4_K_M 1.9 GB (fits the GPU)"): in the
// load line and the Info panel, so a smaller variant is not missed. "" for a file the
// catalog does not have.
function variantLine(file) {
  for (const m of picker?.catalog?.models ?? []) {
    const v = file && m.variants.find((x) => fileOf(x) === file);
    if (!v) continue;
    const others = m.variants.filter((x) => x !== v).map((x) => {
      const g = lastEnv && gpuFit(x.size, x.approx, lastEnv);
      const f = lastEnv && fitOf(x.size, x.approx, lastEnv);
      const where = g ? g.label : f ? { fits: t("fit.mem"), tight: t("fit.tight"), big: t("fit.big") }[f.mark] : "";
      return `${x.quant} ${size1(x.size)}${where ? ` (${where.charAt(0).toLowerCase() + where.slice(1)})` : ""}`;
    });
    return t("var.line", v.quant) + (others.length ? " · " + t("var.others", others.join(", ")) : "");
  }
  return "";
}
async function fitConfirm(model, variant) {
  let env;
  try {
    env = lastEnv = await deviceEnv();
  } catch {
    return true;
  }
  const g = gpuFit(variant.size, variant.approx, env);
  const f = fitOf(variant.size, variant.approx, env);
  if (g ? g.mark === "gpu" : f.mark === "fits") return true;
  const label = `${model.name} ${variant.quant}`;
  const s = smallerPick(picker.catalog, model, variant, env);
  const sLabel = s && `${s.model.name} ${s.variant.quant}`;
  let pick = false;
  const msg = (g?.mark === "big" || (!g && f.mark === "big") ? t("fit.ask.big", "{0}", (g ?? f).why) : t("fit.ask.part", "{0}", (g ?? f).why)) +
    (s ? " " + t("fit.ask.try", sLabel) : "");
  const ok = await askBox({
    title: t("fit.ask.t"), message: msg, strong: label, ok: t("fit.ask.anyway"), cancel: t("ask.cancel"),
    secondary: s ? { label: t("fit.ask.other", sLabel), act: () => { pick = true; $("ask-cancel").click(); } } : undefined,
  });
  return pick ? s : ok;
}

const picker = createPicker({
  dialog: $("picker"),
  url: "catalog.json",
  getEnv: deviceEnv,
  getStored: () => storedSize,
  // "~N min at your last measured speed", once a download measured one.
  speedHint: (bytes) => {
    const r = lastSpeed();
    return r ? t("dl.pick", estimate(bytes, r)) : "";
  },
  afterRender: () => setBusy(busy),
  onLoad: async (model, variant, url) => {
    const other = await fitConfirm(model, variant);
    if (other === false) return;
    if (typeof other === "object") [model, variant, url] = [other.model, other.variant, variantUrl(other.model, other.variant)];
    const name = url.split("/").pop().split("?")[0];
    const file = decodeURIComponent(name);
    if (storedSize[file] != null) {
      setMark(file, familyOf(model));
      loadStored(file);
    } else fromUrl(url, { model, variant });
  },
  onDelete: async (file) => {
    if (!(await askDeleteFile(file, storedSize[file]))) return;
    if (source?.name === file) source = null;
    worker.postMessage({ type: "delete", name: file });
  },
});
$("picker-open").onclick = () => picker.open();
setupAsk();
pageReady = true;

showSuggested();
setupDevice();
drawGpuResetNote();
gmemHint();
renderChat();
setBusy(false);
chats.open().then(async () => {
  await showConvs();
  // The chat open before a reload (F5) or a discard: opened again, its model not loaded.
  let id = null;
  try {
    id = sessionStorage.getItem(OPEN_KEY);
  } catch {}
  if (id && !chat && !busy && !source) await openChat(id);
});
if (!navigator.storage?.getDirectory) status(t("st.noopfs"), true);
startWorker();

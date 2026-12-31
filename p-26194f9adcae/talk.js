// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// The spoken conversation: the microphone's button in the composer. The person speaks, the
// end of the sentence is heard (turns.js), Whisper writes it, the chat's own model answers,
// the answer is read a sentence at a time while it arrives (voice.js), then the page listens
// again, until End. Whisper and the voice run in a worker of their own (worker.js as
// "inga-speech"), ended with the conversation. Nothing recorded is kept: the chat has the
// text. The bar above the composer shows the state in every one of them, and the microphone
// is open only while it does.
// It never stays silent: a long step shows its seconds, a voice too low or a microphone that
// gives nothing is said, "I have finished" closes a turn whatever the detector thinks, and
// the diagnosis (diagnosis.js) can be copied from the bar.
// Design: docs/superpowers/specs/2026-12-25-browser-voice-chat-design.md.

import { openMicrophone, createRecorder, draw, RATE } from "./capture.js";
import { VAD, createTurns, createPace, join, isNoise, isEcho, askLanguage, keepLanguage, inTurns, whispers, isTiny, hearing, languageName, languageEntry } from "./turns.js";
import { createDiagnosis } from "./diagnosis.js";
import { VOICE, voiceFor, createSentences, playSpeech } from "./voice.js";

// The languages of the bar's choice: Meetings' (any other is detected).
const LANGS = ["it", "en", "fr", "de", "es", "pt", "zh", "ja", "ru", "hi"];
const LANG_KEY = "inga.talk.lang", MODEL_KEY = "inga.talk.whisper";
const ICONS = { getting: "i-download", loading: "i-package", opening: "i-mic", listening: "i-mic", hearing: "i-mic", writing: "i-edit", thinking: "i-brain", speaking: "i-speaker", stopped: "i-stop" };

// When a step is said to be long, and when a microphone that gave only zeros is. Choices, not
// measured (2026-12-31).
const SLOW = { loading: 30000, writing: 20000 }, SILENT_MS = 4000;
// The steps whose seconds show.
const TIMED = ["loading", "hearing", "writing", "thinking"];

// `chat`: why() (an i18n key and arguments when no conversation can start), ask(text, lang),
// stop() (the answer, never its worker), busy(), measure(times) (those of the answer last
// asked); `reader` (voice.js) and `whisper` (meetings.js): what is stored, the downloads;
// `ui`: t, size1, ask, page() (its language), phone(), budget(), changed() (on or off),
// facts() (the lines about the browser and the model, for the diagnosis).
export function createTalk({ chat, reader, whisper, ui }) {
  const $ = (id) => document.getElementById(id);
  const { t } = ui;
  let on = null; // the conversation: everything below ends with it
  const diag = createDiagnosis();
  let timer = null;
  let shown = null; // {state, text: [key, ...], notes: [[key, ...], ...], bad}

  // ---- The bar ----
  function show(state, o = {}) {
    const since = shown?.state === state ? shown.since : performance.now();
    shown = { state, since, text: o.text ?? ["talk.s." + state], notes: o.note ? [o.note, ...(on?.facts ?? [])] : standing(), bad: o.bad };
    drawBar();
    // The composer changes with the bar, not under the question before it.
    if (on && !on.told) {
      on.told = true;
      ui.changed();
    }
  }
  // Every half second while the conversation lasts: the seconds of the step, and what is said
  // when it is long or when no sound comes.
  function tick() {
    if (!on || !shown) return;
    const ms = performance.now() - shown.since, s = shown.state;
    const secs = TIMED.includes(s) && ms >= 1000 ? t("talk.secs", Math.floor(ms / 1000)) : "";
    if ($("talk-secs").textContent !== secs) $("talk-secs").textContent = secs;
    const say = (key, ...args) => shown.notes[0]?.[0] !== key && show(s, { text: shown.text, note: [key, ...args] });
    if (ms > SLOW[s]) s === "writing" && !isTiny(on.model) ? say("talk.slow", on.model.label) : say("talk.slow.any");
    // Zeros since it was opened: a microphone taken by another program, or shut.
    if (s === "listening" && !on.sound && ms > SILENT_MS && !on.asleep) say("talk.silent");
  }
  // What the bar says when nothing just happened: what changed in this conversation, then
  // that this language has no voice, or how it goes.
  const standing = () => (on?.recorder ? [...(on.fetching ? [on.fetching] : []), ...on.facts, ...(isTiny(on.model) ? [["talk.tiny"]] : []), on.unread || ["talk.tip"]] : []);
  function drawBar() {
    const bar = $("talk-bar"), box = $("chat");
    // The bar takes the chat's room: its last lines stay in sight.
    const atEnd = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (atEnd) requestAnimationFrame(() => (box.scrollTop = box.scrollHeight));
    bar.hidden = !shown;
    $("talk").setAttribute("aria-pressed", String(!!on));
    $("talk").title = t(on ? "talk.end" : "talk.btn");
    $("talk").setAttribute("aria-label", $("talk").title);
    if (!shown) return;
    const s = shown.state;
    bar.dataset.state = s;
    $("talk-icon").setAttribute("href", "#" + ICONS[s]);
    // Written only when it changes: a live region is read out each time.
    const put = (id, text) => $(id).textContent !== text && ($(id).textContent = text);
    put("talk-state", typeof shown.text === "string" ? shown.text : t(...shown.text));
    if (!on || !TIMED.includes(s) || performance.now() - shown.since < 1000) put("talk-secs", "");
    put("talk-note", shown.notes.map((n) => (typeof n === "string" ? n : t(...n))).join(" "));
    $("talk-note").classList.toggle("err", !!shown.bad);
    $("talk-level").hidden = !on?.recorder;
    $("talk-cut").hidden = !on || !(s === "thinking" || s === "speaking");
    $("talk-done").hidden = !on?.recorder || on.asleep || !(s === "listening" || s === "hearing");
    $("talk-wake").hidden = !on?.asleep;
    $("talk-end").hidden = !on;
    $("talk-close").hidden = !!on;
    for (const id of ["talk-lang", "talk-model"]) $(id).closest("label").hidden = !on?.recorder;
  }
  function fill() {
    const sel = $("talk-lang"), page = ui.page();
    const langs = [page, ...LANGS.filter((c) => c !== page)].map((c) => new Option(languageEntry(c, page), c));
    langs.splice(1, 0, new Option(t("talk.lang.auto"), "auto"));
    sel.replaceChildren(...langs);
    // The page's language unless another was chosen: a short turn is easily taken for another.
    const was = read(LANG_KEY);
    sel.value = was === "auto" || LANGS.includes(was) ? was : page;
    if ($("talk-diag-text").hidden) $("talk-diag").textContent = t("talk.diag");
    drawBar();
  }
  // The language fixed for the turns, "" to detect it.
  const language = () => ($("talk-lang").value === "auto" ? "" : $("talk-lang").value);
  function read(key) {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  }
  function keep(key, value) {
    try {
      localStorage.setItem(key, value);
    } catch {}
  }

  // ---- Start and end ----
  async function start() {
    const why = chat.why();
    if (why) return show("stopped", { note: why, bad: true });
    if (!navigator.mediaDevices?.getUserMedia) return show("stopped", { note: ["talk.insecure"], bad: true });
    reader.stop();
    // Made and resumed inside the press: an iPhone gives sound only after a touch.
    const ctx = new AudioContext();
    ctx.resume().catch(() => {});
    const c = on = { ctx, answer: "", fetching: null, turns: createTurns(), levels: [], turn: 0, before: "", clickOnly: false, sound: false, asked: null, more: null, facts: [], unread: null, voice: false, failed: 0,
      alone: inTurns({ phone: ui.phone(), deviceMemory: navigator.deviceMemory, budget: ui.budget() }), model: null, offer: [] };
    shown = null;
    closeDiagnosis();
    diag.begin(c.turns);
    timer = setInterval(tick, 500);
    fresh(c);
    if (!(await getModels(c)) || on !== c) return;
    // Read before the microphone opens: it never looks open while nothing can hear.
    show("loading");
    const read = new Promise((resolve) => (c.loaded = resolve));
    speech(c);
    warm(c);
    await read;
    if (on !== c) return;
    show("opening");
    let stream;
    try {
      stream = await openMicrophone();
    } catch (e) {
      if (on !== c) return;
      const key = { NotAllowedError: "talk.refused", NotFoundError: "talk.nodevice" }[e?.name];
      return end(key ? [key] : ["talk.nomic", e?.message || String(e)], true);
    }
    if (on !== c) return stream.getTracks().forEach((tr) => tr.stop());
    c.stream = stream;
    for (const tr of stream.getAudioTracks()) tr.addEventListener("ended", () => on === c && end(["talk.unplugged"], true));
    c.source = ctx.createMediaStreamSource(stream);
    diag.microphone(ctx, stream);
    c.recorder = createRecorder(ctx, 1024, (x) => {
      if (on !== c) return;
      // An error here would only reach the browser's console, block after block.
      try {
        heardSamples(c, x);
      } catch (e) {
        end(["talk.worker", e?.message || String(e)], true);
      }
    });
    c.source.connect(c.recorder.node);
    // Suspended by the system (a call, the screen locked), or never let start.
    ctx.onstatechange = () => on === c && awake(c);
    await Promise.race([ctx.resume().catch(() => {}), new Promise((resolve) => setTimeout(resolve, 500))]);
    if (on !== c) return;
    show("listening");
    awake(c);
  }
  function awake(c) {
    c.asleep = c.ctx.state !== "running";
    if (c.asleep) show(shown.state, { text: ["talk.s.asleep"], note: ["talk.asleep"] });
    else if (shown.text[0] === "talk.s.asleep") show(shown.state);
  }

  // Whisper and the voice stored, asked once together with their sizes; false: not agreed,
  // or a download that failed.
  async function getModels(c) {
    const stored = await whisper.stored(), mouth = await reader.isStored();
    if (on !== c) return false;
    const w = whispers({ models: whisper.models, phone: ui.phone(), turns: c.alone, stored, chosen: whisper.chosen(), saved: read(MODEL_KEY) });
    let m = w.pick;
    c.offer = w.offer;
    const ears = stored.includes(m.name);
    c.model = m;
    fillModels(c);
    c.voice = mouth;
    if (ears && mouth) return true;
    const get = () => t("voice.get.ok", ui.size1((stored.includes(m.name) ? 0 : m.bytes) + (mouth ? 0 : VOICE.bytes)));
    let written = false; // "Only written answers": the voice is not downloaded
    const what = [ears ? "" : t("talk.get.whisper"), !ears && c.offer.some(isTiny) ? t("talk.tiny") : "", mouth ? "" : t("talk.get.voice", VOICE.label, ui.size1(VOICE.bytes))].filter(Boolean).join(" ");
    const ok = await ui.ask({
      title: t("talk.get.t"), message: what + " " + t("talk.get"), ok: get(), cancel: t("ask.cancel"),
      secondary: mouth ? undefined : { label: t("talk.get.only"), act: () => { written = true; $("ask-cancel").click(); } },
      choice: ears ? undefined : { label: t("talk.model"), options: c.offer.map((x) => [x.name, modelText(x)]), value: m.name, pick: (name) => ((m = c.offer.find((x) => x.name === name)), get()) },
    });
    if (on !== c) return false;
    if (!ok && !written) return void end();
    if (m !== c.model) keep(MODEL_KEY, m.name);
    c.model = m;
    $("talk-model").value = m.name;
    if (!stored.includes(m.name)) {
      show("getting", { text: ["mt.model.downloading", m.label] });
      if (!(await whisper.fetch(m))) return on === c && void end(["talk.get.failed", m.label], true);
    }
    if (on === c && !mouth && !written) {
      show("getting", { text: ["voice.downloading", VOICE.label] });
      c.voice = await reader.fetchVoice();
      if (on === c && !c.voice) return void end(["talk.get.failed", VOICE.label], true);
    }
    return on === c;
  }

  const modelText = (m) => t("talk.w", m.label, ui.size1(m.bytes));
  function fillModels(c) {
    $("talk-model").replaceChildren(...c.offer.map((m) => new Option(m.label, m.name)));
    $("talk-model").value = c.model.name;
  }
  // Another Whisper from the panel: downloaded first when it is not here, the conversation
  // going on with the one it has.
  async function changeModel() {
    const c = on, m = c?.offer.find((x) => x.name === $("talk-model").value);
    if (!m || m === c.model) return;
    const back = () => on === c && ($("talk-model").value = c.model.name);
    if (!(await whisper.stored()).includes(m.name)) {
      const ok = await ui.ask({ title: t("mt.get.t", m.label), message: [t("talk.get.whisper"), isTiny(m) ? t("talk.tiny") : "", t("talk.get")].filter(Boolean).join(" "), ok: t("voice.get.ok", ui.size1(m.bytes)), cancel: t("ask.cancel") });
      if (!ok || on !== c) return back();
      $("talk-model").disabled = true;
      c.fetching = ["mt.model.downloading", m.label];
      show(shown.state, { text: shown.text });
      const got = await whisper.fetch(m);
      $("talk-model").disabled = false;
      if (on !== c) return;
      c.fetching = null;
      if (!got) return back(), show(shown.state, { text: shown.text, note: ["talk.get.failed", m.label] });
    }
    if (on !== c) return;
    c.model = m;
    keep(MODEL_KEY, m.name);
    // Read ahead, unless the voice is at work in turns: then with the next words.
    if (!c.alone || !c.current) send(c, { type: "meet-load", name: m.name });
    show(shown.state, { text: shown.text });
  }

  // Ends the conversation: the microphone closed, the sound stopped, the speech worker's
  // memory given back. An answer being written goes on in the chat. `why`: said in the bar.
  function end(why = null, bad = false) {
    const c = on;
    if (!c) return;
    on = null;
    clearInterval(timer);
    diag.end(why && bad ? t(...why) : "");
    c.turns.reset(); // the sound not yet a turn is not kept
    c.loaded?.(); // start() waiting for it sees the end
    c.recorder?.close();
    c.source?.disconnect();
    c.stream?.getTracks().forEach((tr) => tr.stop());
    c.playing?.sound?.stop();
    c.worker?.terminate();
    c.ctx.onstatechange = null;
    c.ctx.close().catch(() => {});
    shown = null;
    if (why) show("stopped", { note: why, bad });
    else if (c.recorder) show("stopped", { note: ["talk.off"] });
    else drawBar();
    ui.changed();
  }

  // ---- The speech worker ----
  // The first reading: the voice too when the two stay together; Whisper last, so its answer
  // says that both are there.
  function warm(c) {
    if (c.voice && !c.alone) send(c, { type: "voice-load", name: VOICE.name, label: VOICE.label });
    send(c, { type: "meet-load", name: c.model.name });
  }
  function speech(c) {
    const w = (c.worker = new Worker("worker.js", { type: "module", name: "inga-speech" }));
    w.onmessage = ({ data }) => on === c && c.worker === w && onSpeech(c, data);
    w.onerror = (e) => {
      e.preventDefault?.();
      if (on === c && c.worker === w) end(["talk.worker", e.message || "?"], true);
    };
  }
  const send = (c, m) => c.worker.postMessage({ ...m, alone: c.alone });
  function onSpeech(c, m) {
    switch (m.type) {
      case "meet-loaded":
        diag.loaded(m);
        return c.loaded();
      case "heard":
        return written(c, m);
      case "speech":
        if (m.id !== c.making) return;
        c.making = c.failed = 0;
        c.sounds.push(m);
        play(c);
        return make(c);
      case "error": {
        diag.error(`${m.of?.type ?? "worker"}: ${m.message}`);
        // Two models did not fit: one at a time from now on, in a fresh worker.
        if (m.memory && !c.alone) {
          c.alone = true;
          c.worker.terminate();
          speech(c);
          c.facts.push(["talk.turns"]);
          show(shown.state);
          if (shown.state === "loading") warm(c);
          else if (c.asked) hear(c);
          else if (c.making) speak(c);
          return;
        }
        if (!m.of || m.of.type === "hear" || m.of.type === "meet-load" || m.panic) return end(["talk.worker", m.message], true);
        // A sentence the voice cannot say: said, then the next one; a voice that does not
        // load, or fails twice: the answers stay written.
        if (m.of.type === "voice-load" || ++c.failed > 1) {
          c.voice = false;
          c.facts.push(["talk.voice.bad", m.message]);
          c.queue = [];
          if (c.current) c.current.voice = null;
        }
        show(shown.state, { note: c.voice ? ["talk.voice.skip", m.message] : null });
        if (m.of.type === "voice-speak" && m.of.id === c.making) {
          c.making = 0;
          play(c);
          make(c);
        }
      }
    }
  }

  // ---- The person ----
  function heardSamples(c, x) {
    diag.block();
    c.sound ||= x.some((v) => v !== 0);
    // The page hears itself: while it thinks and speaks only the click interrupts.
    const working = shown.state === "thinking" || shown.state === "speaking";
    if (working && c.clickOnly) return c.turns.reset();
    for (const e of c.turns.push(x, !!c.playing?.sound)) {
      if (e.type === "start") began(c);
      else if (e.type === "noise") dropped(c, "talk.noise");
      else if (e.type === "faint") shown.state === "listening" && show("listening", { note: ["talk.faint"] });
      else ended(c, e);
    }
    c.levels.push(c.turns.level() / 4);
    draw($("talk-level"), c.levels);
  }
  function began(c) {
    // Over an answer: its sound waits until the words are written.
    if (c.current) hold(c);
    show("hearing");
  }
  // Nothing was said after all: the answer goes on, or the page listens again. A turn whose
  // text is on its way, or here, or that waits for the chat, goes on.
  function dropped(c, key) {
    if (c.asked) return c.asked.got ? take(c) : show("writing");
    if (c.next) {
      show("thinking");
      return free();
    }
    if (c.current) {
      show("thinking", { note: key && [key] });
      return release(c);
    }
    show("listening", { note: key && [key] });
  }
  const turnOf = (e) => ({ samples: e.samples, end: performance.now() - e.silence, byHand: e.by === "hand" });
  const joined = (a, b) => ({ samples: join([a.samples, b.samples]), end: b.end, byHand: a.byHand || b.byHand });
  const fits = (a, b) => (a.samples.length + b.samples.length) * 1000 <= VAD.maxMs * RATE;
  // A turn closed. Whisper writes one at a time and cannot be stopped: what is said meanwhile
  // waits in `c.more`.
  function ended(c, e) {
    const turn = turnOf(e);
    diag.turn(turn.samples.length / RATE, e.by);
    if (!c.asked) return hear(c, turn);
    c.more = c.more && fits(c.more, turn) ? joined(c.more, turn) : turn;
    if (c.asked.got) take(c);
    else show("writing");
  }
  // `turn` to Whisper; kept here until its text is back, for speech that goes on, or a worker
  // started again.
  function hear(c, turn = c.asked) {
    c.asked = { ...turn, id: ++c.turn, secs: turn.samples.length / RATE, got: null };
    show("writing");
    send(c, { type: "hear", id: c.turn, samples: c.asked.samples, name: c.model.name, language: askLanguage(language(), c.before, c.asked.secs), ...hearing(ui.search(), c.answer, c.asked.secs) });
  }
  function written(c, m) {
    if (m.id !== c.asked?.id) return;
    c.asked.got = m;
    diag.step("Whisper", 1000 * m.secs);
    if (m.load_secs > 0.05) diag.step("Whisper read", 1000 * m.load_secs);
    // Speech that goes on: its end says whether it belongs to this text, a noise leaves it.
    if (shown.state !== "hearing") take(c);
  }
  // The text of `c.asked`. Speech that went on is written again with it, once, where the two
  // fit Whisper's window; else it is a turn of its own, after this one.
  function take(c) {
    const turn = c.asked, more = c.more, m = turn.got;
    c.asked = c.more = null;
    if (more && fits(turn, more)) return hear(c, joined(turn, more));
    words(c, turn, m);
    if (more && on === c) hear(c, more);
  }
  function words(c, { end: at, secs, byHand }, m) {
    if (isNoise(m, secs, byHand)) {
      diag.result("no words");
      c.turns.noise();
      return dropped(c, "talk.noise");
    }
    if (c.current && isEcho(m.text, c.read)) {
      diag.result("the page's own voice");
      c.clickOnly = true;
      c.facts.push(["talk.echo"]);
      return dropped(c);
    }
    diag.result("words written");
    diag.step("text after the last word", performance.now() - at);
    c.before = keepLanguage(m, c.before);
    c.next = { text: ((c.next?.text ?? "") + " " + m.text).trim(), times: { text_ms: performance.now() - at }, at };
    if (c.current) cut(c);
    show("thinking");
    free(); // now, or when the answer stopped has ended
  }
  function free() {
    if (on?.next && shown.state === "thinking" && !chat.busy()) ask(on);
  }

  // ---- The answer ----
  function fresh(c) {
    c.playing?.sound?.stop();
    Object.assign(c, { current: null, queue: [], sounds: [], making: 0, playing: null, held: false, over: false, read: "" });
  }
  function ask(c) {
    const q = c.next;
    c.next = null;
    fresh(c);
    const lang = c.before, voice = c.voice ? voiceFor(lang) : null;
    c.unread = voice ? null : [c.voice ? "talk.novoice" : "talk.voiceoff", languageName(lang, ui.page())];
    c.answer = "";
    c.current = { voice, times: q.times, at: q.at, pace: createPace(), sentences: createSentences((s) => {
      if (!c.current?.voice) return;
      c.queue.push(s);
      make(c);
    }) };
    if (voice) send(c, { type: "voice-load", name: voice.name, label: voice.label });
    show("thinking");
    chat.ask(q.text, lang);
  }
  // The next sentence to the voice, one at a time.
  function make(c) {
    if (c.making || !c.current) return;
    if (!c.queue.length) {
      // In turns, with the last sentence made: Whisper is read while it plays.
      if (c.alone && c.over && c.current.voice && !c.ready) {
        c.ready = true;
        send(c, { type: "meet-load", name: c.model.name });
      }
      return finish(c);
    }
    c.saying = c.queue.shift();
    speak(c);
  }
  function speak(c) {
    const v = c.current.voice;
    c.ready = false;
    c.making = ++c.turn;
    send(c, { type: "voice-speak", id: c.making, name: v.name, label: v.label, text: c.saying, speed: 1, seed: 1 });
    c.read += " " + c.saying;
  }
  function play(c) {
    if (c.playing || c.held) return;
    const m = c.sounds.shift();
    if (!m) return finish(c);
    sound(c, m, 0);
    if (c.current.times.sound_ms == null) {
      c.current.times.sound_ms = performance.now() - c.current.at;
      diag.step("first sound", c.current.times.sound_ms);
      chat.measure(c.current.times);
    }
    if (shown.state === "thinking" && c.playing) show("speaking", { note: shown.notes[0]?.[0] === "talk.noise" ? shown.notes[0] : null });
  }
  function sound(c, m, at) {
    c.playing = { m, at, sound: playSpeech(c.ctx, m, () => {
      c.playing = null;
      play(c);
    }, at) };
  }
  function hold(c) {
    c.held = true;
    if (!c.playing?.sound) return;
    c.playing.at = c.playing.sound.stop();
    c.playing.sound = null;
  }
  function release(c) {
    c.held = false;
    if (c.playing) {
      sound(c, c.playing.m, c.playing.at);
      show("speaking");
    } else play(c);
  }
  // Everything written and read: the page listens again.
  function finish(c) {
    if (!c.over || c.making || c.queue.length || c.sounds.length || c.playing || c.held) return;
    fresh(c);
    show("listening");
  }
  // The answer stopped, its sound too; its text stays in the chat.
  function cut(c) {
    const writing = !c.over;
    fresh(c);
    if (writing) chat.stop();
  }

  // What fails outside a step that says it is said too.
  const begin = () => start().catch((e) => (on ? end(["talk.worker", e?.message || String(e)], true) : show("stopped", { note: ["talk.worker", e?.message || String(e)], bad: true })));
  $("talk").onclick = () => (on ? end() : begin());
  $("talk-end").onclick = () => end();
  $("talk-close").onclick = () => {
    shown = null;
    closeDiagnosis();
    drawBar();
    $("talk").focus();
  };
  // Interrupt: the answer and its sound stop, the page listens.
  $("talk-cut").onclick = () => {
    const c = on;
    if (!c) return;
    c.next = c.asked = c.more = null;
    cut(c);
    c.turns.reset();
    show("listening");
    $("talk-end").focus();
  };
  // "I have finished": the turn closed now, whatever the levels say.
  $("talk-done").onclick = () => {
    const c = on;
    if (!c || !(shown.state === "listening" || shown.state === "hearing")) return;
    const e = c.turns.finish();
    if (e) ended(c, e);
    else show("listening", { note: ["talk.nothing"] });
  };
  // The diagnosis: shown whole, then copied.
  function closeDiagnosis() {
    $("talk-diag-text").hidden = true;
    $("talk-diag").textContent = t("talk.diag");
  }
  $("talk-diag").onclick = async () => {
    const text = [...(await ui.facts()), ...diag.lines()].join("\n"), pre = $("talk-diag-text");
    pre.textContent = text;
    pre.hidden = false;
    let copied = true;
    await navigator.clipboard.writeText(text).catch(() => (copied = false));
    if (!copied) getSelection().selectAllChildren(pre);
    $("talk-diag").textContent = t(copied ? "talk.diag.ok" : "talk.diag.select");
  };
  $("talk-wake").onclick = () => on?.ctx.resume().catch(() => {});
  $("talk-lang").onchange = () => {
    if (on) on.before = "";
    keep(LANG_KEY, $("talk-lang").value);
  };
  $("talk-model").onchange = changeModel;

  return {
    fill,
    end,
    active: () => !!on,
    // A piece of the answer, and its end (`times`: those so far, for the answer's line).
    piece(text) {
      const c = on?.current;
      if (!c) return;
      c.pace.piece(performance.now(), !!on.making);
      if (c.times.word_ms == null) {
        c.times.word_ms = performance.now() - c.at;
        diag.step("first word", c.times.word_ms);
        if (!c.voice && shown.state === "thinking") show("thinking", { text: ["talk.s.answering"] });
      }
      on.answer += text;
      c.sentences.push(text);
    },
    times() {
      const c = on?.current;
      if (!c) return undefined;
      c.times.slower = c.pace.slower();
      return { ...c.times };
    },
    done() {
      const c = on;
      if (!c?.current) return;
      c.over = true;
      c.current.sentences.end();
      make(c);
    },
    // The chat is free again: a turn that waited for the answer it stopped goes.
    free,
    // A download's progress, in the bar too.
    progress(text) {
      if (on && shown?.state === "getting") show("getting", { text });
      else if (on?.fetching) {
        on.fetching = text;
        show(shown.state, { text: shown.text });
      }
    },
  };
}

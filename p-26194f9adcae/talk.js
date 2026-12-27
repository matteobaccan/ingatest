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
// Design: docs/superpowers/specs/2026-12-25-browser-voice-chat-design.md.

import { openMicrophone, createRecorder, draw, RATE } from "./capture.js";
import { createTurns, createPace, join, isNoise, isEcho, askLanguage, keepLanguage, inTurns, whispers, isTiny, hearing, languageName, languageEntry } from "./turns.js";
import { VOICE, voiceFor, createSentences, playSpeech } from "./voice.js";

// The languages of the bar's choice: Meetings' (any other is detected).
const LANGS = ["it", "en", "fr", "de", "es", "pt", "zh", "ja", "ru", "hi"];
const LANG_KEY = "inga.talk.lang", MODEL_KEY = "inga.talk.whisper";
const ICONS = { getting: "i-download", loading: "i-package", opening: "i-mic", listening: "i-mic", hearing: "i-mic", writing: "i-edit", thinking: "i-brain", speaking: "i-speaker", stopped: "i-stop" };

// `chat`: why() (an i18n key and arguments when no conversation can start), ask(text, lang),
// stop() (the answer, never its worker), busy(), measure(times) (those of the answer last
// asked); `reader` (voice.js) and `whisper` (meetings.js): what is stored, the downloads;
// `ui`: t, size1, ask, page() (its language), phone(), budget(), changed() (on or off).
export function createTalk({ chat, reader, whisper, ui }) {
  const $ = (id) => document.getElementById(id);
  const { t } = ui;
  let on = null; // the conversation: everything below ends with it
  let shown = null; // {state, text: [key, ...], notes: [[key, ...], ...], bad}

  // ---- The bar ----
  function show(state, o = {}) {
    shown = { state, text: o.text ?? ["talk.s." + state], notes: o.note ? [o.note, ...(on?.facts ?? [])] : standing(), bad: o.bad };
    drawBar();
    // The composer changes with the bar, not under the question before it.
    if (on && !on.told) {
      on.told = true;
      ui.changed();
    }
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
    put("talk-note", shown.notes.map((n) => (typeof n === "string" ? n : t(...n))).join(" "));
    $("talk-note").classList.toggle("err", !!shown.bad);
    $("talk-level").hidden = !on?.recorder;
    $("talk-cut").hidden = !on || !(s === "thinking" || s === "speaking");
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
    const c = on = { ctx, answer: "", fetching: null, turns: createTurns(), levels: [], turn: 0, before: "", clickOnly: false, facts: [], unread: null, voice: false, failed: 0,
      alone: inTurns({ phone: ui.phone(), deviceMemory: navigator.deviceMemory, budget: ui.budget() }), model: null, offer: [] };
    shown = null;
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
    c.recorder = createRecorder(ctx, 1024, (x) => on === c && heardSamples(c, x));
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
    // The page hears itself: while it thinks and speaks only the click interrupts.
    const working = shown.state === "thinking" || shown.state === "speaking";
    if (working && c.clickOnly) return c.turns.reset();
    for (const e of c.turns.push(x, !!c.playing?.sound)) {
      if (e.type === "start") began(c);
      else if (e.type === "noise") dropped(c, "talk.noise");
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
  // text was on its way, or that waits for the chat, goes on.
  function dropped(c, key) {
    if (c.asked) return hear(c);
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
  function ended(c, e) {
    c.asked = { samples: c.asked ? join([c.asked.samples, e.samples]) : e.samples, end: performance.now() - e.silence };
    hear(c);
  }
  // The turn in `c.asked` to Whisper; kept here until its text is back, for speech that goes
  // on, or a worker started again.
  function hear(c) {
    c.asked.id = ++c.turn;
    c.asked.secs = c.asked.samples.length / RATE;
    show("writing");
    send(c, { type: "hear", id: c.turn, samples: c.asked.samples, name: c.model.name, language: askLanguage(language(), c.before, c.asked.secs), ...hearing(ui.search(), c.answer, c.asked.secs) });
  }
  function written(c, m) {
    // An older text, or speech that goes on: written again with what follows.
    if (m.id !== c.asked?.id || shown.state !== "writing") return;
    const { end: at, secs } = c.asked;
    c.asked = null;
    if (isNoise(m, secs)) return dropped(c, "talk.noise");
    if (c.current && isEcho(m.text, c.read)) {
      c.clickOnly = true;
      c.facts.push(["talk.echo"]);
      return dropped(c);
    }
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

  $("talk").onclick = () => (on ? end() : start());
  $("talk-end").onclick = () => end();
  $("talk-close").onclick = () => {
    shown = null;
    drawBar();
    $("talk").focus();
  };
  // Interrupt: the answer and its sound stop, the page listens.
  $("talk-cut").onclick = () => {
    const c = on;
    if (!c) return;
    c.next = c.asked = null;
    cut(c);
    c.turns.reset();
    show("listening");
    $("talk-end").focus();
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

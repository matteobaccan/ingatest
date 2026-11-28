// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: MIT
//
// A real user's walk-through of the web UI's Projects and Memory pages (Playwright, Chromium), against an
// `inga serve` already listening on INGA_URL. Writes OUT_DIR/report.md (in Italian), OUT_DIR/timings.json and
// OUT_DIR/shots/*.png. Prints only its own progress lines: never Inga's logs nor anything of Inga's source.
// A feature that does not work is a finding (a failed step), never a reason to stop.
//
// Since the run of 2026-11-28 06:06 UTC (17 problems) it also checks the fixes merged after it: the model's
// questions (ask_user) answered in the message with the #wait-note line (#1234), the memory's recall on by
// default with a small model and the #mem-note line (#1231), facts kept once and the similar ones offered
// when one is deleted (#1232), one reasoning budget per answer and the still-thinking notice (#1234), the
// Projects page's chats examined, Retry, History in Italian (#1235), answers in the message's language (#1236);
// the report ends comparing each of the 17 problems with what this run found.
//
// Since Inga's design of 2026-11-28 (instructions, memory, projects; branch feat/my-style-settings) it follows
// the three things of that design: My style is a text in Settings → Account written by the person only
// (GET|PUT /api/inga/memory/my-style/text; a chat's "aggiungi al mio stile: …" asks Consenti / Non consentire);
// what a chat decides for a project is a fact of the Memory with that project (the tab "Ricordi del progetto",
// the Memory page's project filter and Progetto column), recalled only in that project's chats; Project rules
// and My style are no longer on the Projects page. The key test: "Lavoro a Torino." deleted on the Memory page
// is not known by a new chat, in General and in a project, and is not in My style; a project's decision is
// recalled in its chats and not in another project's.

import { chromium } from "playwright";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

const BASE = process.env.INGA_URL || "http://127.0.0.1:8080";
const OUT = process.env.OUT_DIR || "out";
const SHOTS = path.join(OUT, "shots");
const INGA = process.env.INGA_BIN;
const IHOME = process.env.INGA_HOME_DIR;
const GUIDE = process.env.GUIDE_FILE;
const INGA_REF = process.env.INGA_REF || "main";
const INGA_COMMIT = process.env.INGA_COMMIT || "";
const ANSWER_MS = 8 * 60 * 1000; // one answer of a 1.7B model on 4 CPU cores, thinking included
const WRITE_MS = 15 * 60 * 1000; // the diary's writing of the chats of a project
const THINK_NOTICE_SECS = 45;    // chat.js: the still-thinking notice after 45 s of reasoning with no answer
const PROJECT = "Sito web del ristorante";
const PROJECT2 = "Blog di cucina"; // a second project: its chats must not recall the first one's decisions
const ADMIN = { name: "admin", display: "Amministratore", password: "Prova-Admin-2026!" };
const BOB = { name: "bob", password: "Prova-Bob-2026!" };
fs.mkdirSync(SHOTS, { recursive: true });

const steps = [];      // {id, area, title, status: "ok"|"ko"|"parz"|"err"|"skip", secs, note, shots}
const problems = [];   // {sev: 1..4, title, shot, fix, detail}
const observed = {};   // facts kept for the report (texts of the page, answers)
const answers = [];    // every answer: {name, q, secs, budget, lang, mem, think, asks, approvals, ...}
const t0all = Date.now();
let shotN = 0;
let page, ctx, browser;

const log = (...a) => console.log(`[${((Date.now() - t0all) / 1000).toFixed(0)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 400) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };
// Paths of the runner are cut from what goes into the report.
const scrub = (s) => String(s ?? "").replace(/\/home\/runner\/work\/_temp\/[^\s"')]*/g, "<runner>/…").replace(/\/tmp\/[^\s"')]*/g, "<tmp>/…");
// The language of a text: Italian and English stop words counted (code left out: blocks,
// inline code, calls like print("…") and loops like "for i in range(5)"; "in" is a word of
// both languages, so it counts for neither: "Esempio in Python: for i in range(5)" is Italian).
function langOf(t) {
  t = String(t || "").replace(/```[\s\S]*?```/g, " ").replace(/`[^`]*`/g, " ")
    .replace(/\bfor\s+\w+\s+in\s+[^\s:]+:?/g, " ").replace(/[\w.]+\([^()]*\)/g, " ");
  const en = (t.match(/\b(the|and|you|your|with|is|are|of|to|that|don't|have|it|for|this|can|I)\b/g) || []).length;
  const it = (t.match(/\b(il|lo|la|che|di|per|con|non|sono|una|un|le|gli|del|della|è|nel|questo|puoi|ti|sei|hai|lavori|tuo|tua)\b/gi) || []).length;
  return { en, it, lang: en + it < 3 ? "?" : en > it ? "en" : "it" };
}
function english(t) { const l = langOf(t); return l.en >= 3 && l.en > l.it; }
function problem(sev, title, shot, fix, detail) { problems.push({ sev, title, shot: shot || "", fix, detail: detail || "" }); }

async function shot(name, p = page) {
  shotN += 1;
  const file = `${String(shotN).padStart(2, "0")}-${name}.png`;
  try { await p.screenshot({ path: path.join(SHOTS, file) }); } catch (e) { log("screenshot failed", name, e.message.split("\n")[0]); return ""; }
  return file;
}
async function shotMobile(name, p = page) {
  try {
    await p.setViewportSize({ width: 375, height: 800 });
    await sleep(600);
    const over = await p.evaluate(() => document.documentElement.scrollWidth).catch(() => 0);
    const file = await shot(name + "-375px", p);
    await p.setViewportSize({ width: 1280, height: 800 });
    await sleep(300);
    if (over > 380) problem(3, `A 375 px la pagina "${name}" scorre in orizzontale (larga ${over} px)`, file,
      "Rendere la colonna della pagina fluida sotto i 400 px (niente larghezze minime fisse, testo che va a capo).");
    return file;
  } catch (e) { log("mobile screenshot failed", e.message.split("\n")[0]); return ""; }
}

async function step(id, area, title, fn) {
  log(`>> ${id} ${title}`);
  const t = Date.now();
  const s = { id, area, title, status: "ok", secs: 0, note: "", shots: [] };
  try {
    const r = (await fn(s)) || {};
    if (r.status) s.status = r.status;
    if (r.note) s.note = r.note;
  } catch (e) {
    s.status = /^nessuna risposta entro/.test(e.message) ? "ko" : "err";
    s.note = (s.note ? s.note + " " : "") + "Errore durante il passo: " + clip(scrub(e.message.split("\n")[0]), 300);
    const f = await shot(id + "-errore");
    if (f) s.shots.push(f);
    await closeDialogs();
  }
  s.secs = Math.round((Date.now() - t) / 100) / 10;
  steps.push(s);
  log(`<< ${id} ${s.status} ${s.secs}s ${clip(s.note, 200)}`);
  return s;
}

// ---- The page's helpers ----
async function closeDialogs(p = page) {
  try {
    await p.evaluate(() => {
      for (const d of document.querySelectorAll("dialog[open]")) { if (d.id !== "login-dlg") d.close(); }
    });
  } catch {}
}
async function goView(v, p = page) {
  await closeDialogs(p);
  await p.click(`button[data-view="${v}"]`);
  await p.waitForSelector(`#${v}-view`, { state: "visible", timeout: 15000 });
  await sleep(800);
}
async function waitUp(p = page) {
  await p.waitForFunction(() => typeof conn !== "undefined" && conn.state === "up", null, { timeout: 60000 });
}
async function newChat(p = page) {
  await closeDialogs(p);
  await p.click("#new");
  await p.waitForSelector("#input", { state: "visible", timeout: 15000 });
  await sleep(1500); // the project's prompt part is read (pjContext) after a new chat
}
const chatInfo = (p = page) => p.evaluate(() => {
  const c = chats.find((x) => x.id === current);
  const note = document.getElementById("mem-note");
  return { id: c && c.id, project: c && (c.project || "general"), n: c ? c.messages.length : 0,
    model: $("model").value, state: (typeof modelStates !== "undefined" && modelStates[$("model").value]) || null,
    system: (typeof pjSystem === "function" && c) ? pjSystem(c) : "", mem: $("mem").getAttribute("aria-pressed"),
    memDiag: { wanted: typeof memWanted === "function" ? memWanted(c) : null, store: store.get("mem", "unset"), chat: c ? c.mem : null,
      blocked: typeof memBlocked === "function" ? memBlocked() : null,
      tools: c ? c.memTools : null, toolsUsable: typeof memToolsUsable === "function" ? memToolsUsable(c) : null },
    memNote: note && !note.hidden ? note.innerText : "",
    memNoteButtons: note ? [...note.querySelectorAll("button")].map((b) => b.textContent) : [],
    letLabel: typeof t === "function" ? t("mem.note.let") : "" };
});

// The Memory button of a new chat as the page draws it (#1231: on by default, the recall only for a model under
// 3B parameters, with #mem-note saying so): kept, never changed by hand.
async function memState(p = page, label = "") {
  const ci = await chatInfo(p);
  const on = ci.mem === "true";
  const st = { on, wanted: ci.memDiag.wanted, tools: ci.memDiag.toolsUsable, note: ci.memNote, buttons: ci.memNoteButtons, letLabel: ci.letLabel };
  (observed.memButton = observed.memButton || []).push(`${label || "chat"}: ${on ? "acceso" : "spento"}` +
    (ci.memDiag.toolsUsable === false ? " (solo richiamo)" : ci.memDiag.toolsUsable ? " (con gli strumenti)" : "") +
    (ci.memNote ? `, nota: "${clip(ci.memNote, 120)}"` : ", nessuna nota"));
  if (!on && !observed.memOffShot) observed.memOffShot = await shot("pulsante-memoria-spento", p);
  return st;
}

// The chat requests (POST /v1/chat/completions) of a page, with the fields this check reads.
const chatReqs = [];
function watchChat(p, who) {
  p.on("request", (r) => {
    if (r.method() !== "POST" || !/\/v1\/chat\/completions$/.test(new URL(r.url()).pathname)) return;
    let b = {};
    try { b = r.postDataJSON() || {}; } catch {}
    chatReqs.push({ who, at: Date.now(), thinking_budget: b.thinking_budget, reasoning_effort: b.reasoning_effort,
      kwargs: b.chat_template_kwargs, inga_answer_language: b.inga_answer_language, inga_memory: b.inga_memory,
      inga_project: b.inga_project, model: b.model, tools: Array.isArray(b.tools) ? b.tools.length : 0 });
  });
}
// The facts added with POST /api/inga/memory and what the server answered (duplicate, score).
const memPosts = [];
function watchMemPosts(p) {
  p.on("response", async (res) => {
    const r = res.request();
    if (r.method() !== "POST" || new URL(r.url()).pathname !== "/api/inga/memory") return;
    let b = null;
    try { b = await res.json(); } catch {}
    let sent = "";
    try { sent = String((r.postDataJSON() || {}).text || ""); } catch {}
    memPosts.push({ sent, status: res.status(), duplicate: b ? b.duplicate : null, score: b ? b.score : null, kept: b ? b.text : "" });
  });
}

// A short, sensible answer to a question of the model (ask_user) with no options.
function askReply(q, o) {
  if (o.askAnswer) return o.askAnswer;
  if (/nome|chiam|name/i.test(q)) return "Luca";
  if (/città|lavor|dove|city|where|work/i.test(q)) return "Torino";
  if (/linguagg|language|python|programm/i.test(q)) return "Python";
  if (/framework|astro|tailwind/i.test(q)) return "Astro e Tailwind";
  if (/pdf|menu/i.test(q)) return "Un link al PDF nella home page.";
  return "Sì, va bene così, grazie.";
}

// Sends `text` in the open chat; answers the approval dialogs (allow, and keeps what they said) and the model's
// questions in the message (the first option, or a short answer); waits for the end of the answer. Keeps what the
// request sent (thinking_budget, inga_answer_language, inga_memory), when the still-thinking notice showed, the
// language of the answer. Returns the answer's text, its memory part, the approvals and the questions seen.
async function sendMsg(text, o = {}) {
  const p = o.page || page;
  await waitUp(p);
  const before = await p.evaluate(() => { const c = chats.find((x) => x.id === current); return c ? c.messages.length : 0; });
  const reqFrom = chatReqs.length;
  await p.fill("#input", text);
  await p.click("#send");
  const t = Date.now();
  const approvals = [], asks = [];
  let shotApproval = "", shotAsk = "", think = null, reasonAt = 0, contentAt = 0;
  const rec = { name: o.name || "chat", q: text, who: o.who || "admin" };
  const finish = async (st) => {
    const req = chatReqs.slice(reqFrom).find((r) => r.who === rec.who) || null;
    const l = langOf(st ? st.content : "");
    Object.assign(rec, { secs: Math.round((Date.now() - t) / 100) / 10, req, think, asks, approvals: approvals.map((a) => a.title),
      reasonSecs: reasonAt ? Math.round((reasonAt - t) / 1000) : null, contentSecs: contentAt ? Math.round((contentAt - t) / 1000) : null,
      reasoning: st ? st.reasoning.length : null, content: st ? clip(st.content, 160) : "", lang: st ? l.lang : "?", langCounts: `${l.it} it / ${l.en} en`,
      stuck: !st });
    answers.push(rec);
    // Reasoning for more than the notice's seconds without text, and no notice: a finding.
    const silent = (contentAt || Date.now()) - (reasonAt || Date.now());
    if (reasonAt && silent > (THINK_NOTICE_SECS + 10) * 1000 && !think) problem(2, `Il modello ha ragionato ${Math.round(silent / 1000)} s senza testo e l'avviso "Il modello sta ancora pensando" non è comparso`,
      "", "Verificare stillThinking() in chat.js (thinkFrom, reasoningEl) con un modello piccolo su CPU.", `messaggio "${clip(text, 60)}"`);
  };
  while (Date.now() - t < (o.timeout || ANSWER_MS)) {
    const ap = await p.evaluate(() => {
      const d = document.getElementById("approve-dlg");
      if (!d || !d.open) return null;
      const wn = document.getElementById("wait-note");
      return { title: $("ap-title").textContent, cmd: $("ap-cmd").textContent, note: $("ap-note").textContent,
        allow: $("ap-allow").textContent, deny: $("ap-deny").textContent, waitNote: wn && !wn.hidden ? $("wait-note-text").textContent : "" };
    }).catch(() => null);
    if (ap) {
      approvals.push(ap);
      if (!shotApproval) shotApproval = await shot((o.name || "chat") + "-approvazione", p);
      await p.click(o.deny ? "#ap-deny" : "#ap-allow");
      await sleep(500);
      continue;
    }
    // A question of the model (ask_user): a card in the message (.ask-user, chat.js askUser), and the line
    // "Il modello ti sta facendo una domanda" above the message box (#wait-note, with Show).
    const card = await p.evaluate(() => {
      const box = document.querySelector("#messages .ask-user");
      if (!box) return null;
      const wn = document.getElementById("wait-note");
      const msg = box.closest(".msg");
      return { title: (box.firstElementChild || {}).textContent || "",
        qs: [...box.querySelectorAll("fieldset")].map((f) => ({ q: (f.querySelector("legend") || {}).textContent || "",
          opts: [...f.querySelectorAll("input[type=radio],input[type=checkbox]")].map((i) => i.value),
          multiple: !!f.querySelector("input[type=checkbox]") })),
        waitNote: wn && !wn.hidden ? $("wait-note-text").textContent : "",
        inMsg: msg && msg.querySelector(".wait-you") ? msg.querySelector(".wait-you").textContent : "",
        live: msg && msg.querySelector(".live") ? msg.querySelector(".live").textContent : "",
        wait: (box.querySelector(".bar .note") || {}).textContent || "" };
    }).catch(() => null);
    if (card) {
      const secs = Math.round((Date.now() - t) / 1000);
      if (!shotAsk) shotAsk = await shot((o.name || "chat") + "-domanda-del-modello", p);
      // Show: the card brought into view.
      let showWorks = null;
      if (card.waitNote) {
        await p.click("#wait-note-show").catch(() => {});
        await sleep(400);
        showWorks = await p.evaluate(() => { const b = document.querySelector("#messages .ask-user"); if (!b) return null; const r = b.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight; }).catch(() => null);
      }
      const given = [];
      const sets = p.locator("#messages .ask-user fieldset");
      for (let i = 0; i < card.qs.length; i++) {
        const q = card.qs[i];
        const set = sets.nth(i);
        if (q.opts.length) {
          await set.locator("input[type=radio],input[type=checkbox]").first().check().catch(() => {});
          given.push(q.opts[0]);
        } else {
          const a = askReply(q.q, o);
          await set.locator("input[type=text]").fill(a).catch(() => {});
          given.push(a);
        }
      }
      await p.locator("#messages .ask-user button[type=submit]").click().catch(() => {});
      await sleep(1200);
      const after = await p.evaluate(() => { const wn = document.getElementById("wait-note"); return { gone: !document.querySelector("#messages .ask-user"), noteHidden: !wn || wn.hidden,
        asked: [...document.querySelectorAll("#messages .asked")].map((x) => x.textContent).pop() || "" }; }).catch(() => ({}));
      // A card that stays after Answer: skipped, so the loop does not answer it forever.
      if (after && after.gone === false) {
        await p.locator("#messages .ask-user .bar button:not([type=submit])").first().click().catch(() => {});
        after.skipped = true;
        problem(2, "Il riquadro della domanda del modello resta dopo \"Rispondi\"", shotAsk, "Verificare askUser() (finish, box.remove) in chat.js.", clip(card.qs.map((q) => q.q).join(" | "), 120));
        await sleep(800);
      }
      asks.push({ at: secs, title: card.title, questions: card.qs.map((q) => q.q), options: card.qs.map((q) => q.opts), given,
        waitNote: card.waitNote, inMsg: card.inMsg, live: card.live, wait: card.wait, showWorks, after });
      if (!card.waitNote) problem(2, "Il modello fa una domanda nel messaggio ma la riga \"Il modello ti sta facendo una domanda\" (con Mostra) sopra la casella non compare", shotAsk,
        "Verificare waitShow() in chat.js: #wait-note deve comparire con ogni inga_approval di tipo ask_user.", clip(card.qs.map((q) => q.q).join(" | "), 160));
      continue;
    }
    const st = await p.evaluate((n0) => {
      const c = chats.find((x) => x.id === current);
      const m = c ? c.messages : [];
      const last = m[m.length - 1];
      const done = !controller && m.length >= n0 + 2 && last && last.role === "assistant" && !last.streaming;
      const tw = [...document.querySelectorAll("#messages .think-wait")].pop();
      const live = last && last.role === "assistant" ? { c: String(last.content || "").length, r: String(last.reasoning || "").length } : { c: 0, r: 0 };
      return { done: done ? { content: String(last.content || ""), reasoning: String(last.reasoning || ""), memory: last.memory || null,
        error: last.error ? String(last.content || last.error) : "", model: last.model || "", asked: last.asked || null } : null,
        thinkWait: tw ? tw.textContent : "", live };
    }, before).catch(() => null);
    if (st) {
      if (st.live.r && !reasonAt) reasonAt = Date.now();
      if (st.live.c && !contentAt) contentAt = Date.now();
      if (st.thinkWait && !think) {
        think = { at: Math.round((Date.now() - t) / 1000), text: clip(st.thinkWait, 140) };
        think.shot = await shot((o.name || "chat") + "-ancora-pensando", p);
      }
    }
    if (st && st.done) {
      const d = st.done;
      d.secs = (Date.now() - t) / 1000; d.approvals = approvals; d.shotApproval = shotApproval; d.asks = asks; d.shotAsk = shotAsk;
      if (english(d.content)) { const f = await shot((o.name || "chat") + "-risposta-in-inglese", p); (observed.englishAnswers = observed.englishAnswers || []).push({ q: text, a: clip(d.content, 90), f }); }
      await finish(d);
      d.req = rec.req;
      return d;
    }
    // The page's own notice (a dialog with OK) stops nothing: kept, closed.
    const told = await p.evaluate(() => { const d = $("ask"); return d && d.open ? $("ask-msg").textContent : null; }).catch(() => null);
    if (told) { (observed.told = observed.told || []).push(told); await p.click("#ask-yes").catch(() => {}); }
    await sleep(1000);
  }
  const part = await p.evaluate(() => { const c = chats.find((x) => x.id === current); const l = c && c.messages[c.messages.length - 1];
    return l ? { role: l.role, content: String(l.content || "").length, reasoning: String(l.reasoning || "").length, streaming: !!l.streaming } : null; }).catch(() => null);
  const stuck = await shot((o.name || "chat") + "-risposta-ferma", p);
  await p.evaluate(() => { if (typeof stopAnswer === "function" && controller) stopAnswer(); }).catch(() => {});
  await sleep(2000);
  await finish(null);
  observed.stuck = (observed.stuck || 0) + 1;
  problem(2, `Una risposta resta "in corso" per più di ${Math.round((o.timeout || ANSWER_MS) / 60000)} minuti senza testo (solo ragionamento), finché non si preme Stop`, stuck,
    "Mostrare dopo un minuto senza testo \"Il modello sta ancora pensando (N s)…\" con Stop, e porre un tetto ai token di ragionamento per i modelli piccoli su CPU.",
    `messaggio "${clip(text, 60)}"; ultimo messaggio: ${JSON.stringify(part)}; budget inviato: ${rec.req ? rec.req.thinking_budget ?? "nessuno" : "?"}`);
  throw new Error(`nessuna risposta entro ${Math.round((o.timeout || ANSWER_MS) / 60000)} min (conferme viste: ${approvals.map((a) => a.title + " \"" + clip(a.cmd, 70) + "\" [" + a.allow + " / " + a.deny + "]").join("; ") || "nessuna"}; domande del modello: ${asks.length}; ultimo messaggio: ${JSON.stringify(part)})`);
}
// What a step's note says of an answer: time, budget, language, notice, questions.
function ansNote(r) {
  const a = answers[answers.length - 1] || {};
  const req = a.req || {};
  return `risposta in ${Math.round(r.secs)} s (budget di ragionamento inviato: ${req.thinking_budget ?? "nessuno"}; lingua chiesta: ${req.inga_answer_language ?? "nessuna"}; lingua della risposta: ${a.lang})` +
    (a.think ? `; "ancora pensando" dopo ${a.think.at} s` : "") + (a.asks && a.asks.length ? `; ${a.asks.length} domanda/e del modello, risposte: ${a.asks.map((x) => x.given.join(", ")).join(" | ")}` : "");
}

// The project's memory writes (POST .../write) in flight and their answers.
const writes = { pending: 0, done: [] };
function watchWrites(p) {
  p.on("request", (r) => { if (r.method() === "POST" && /\/api\/inga\/memory\/[^/]+\/write$/.test(r.url())) writes.pending++; });
  const firstMsg = (r) => { try { const b = r.postDataJSON(); return String(((b.chat || {}).messages || [])[0]?.content || ""); } catch { return ""; } };
  const usedModel = (r) => { try { return String(r.postDataJSON().model || ""); } catch { return ""; } };
  const end = async (r, failed) => {
    if (r.method() !== "POST" || !/\/api\/inga\/memory\/[^/]+\/write$/.test(r.url())) return;
    let body = null, status = 0;
    if (!failed) { try { const res = await r.response(); status = res ? res.status() : 0; body = res ? await res.json() : null; } catch {} }
    writes.done.push({ at: Date.now(), status, failed, body, first: firstMsg(r), model: usedModel(r) });
    writes.pending--;
  };
  p.on("requestfinished", (r) => end(r, false));
  p.on("requestfailed", (r) => end(r, true));
}
async function waitWrites(ms = WRITE_MS) {
  const t = Date.now();
  await sleep(1500);
  while (writes.pending > 0 && Date.now() - t < ms) await sleep(1000);
  return writes.pending === 0;
}
const writeSaid = (w) => `"${clip(w.first, 40)}" (${w.model ? "col modello" : "senza modello: riassunto"}${w.body && w.body.questions ? ", domande: " + w.body.questions : ""}) → ` +
  (w.failed ? "fallita" : w.status !== 200 ? `HTTP ${w.status}${w.body && w.body.error ? " " + clip(w.body.error, 100) : ""}` :
    w.body && w.body.nothing ? "niente da tenere" + (w.body.why ? ` (${w.body.why})` : "") :
      "scritta: " + clip(((w.body && w.body.wrote) || []).map((x) => x.title || (Array.isArray(x.facts) ? `${x.facts.length} ricordi (${x.facts.filter((f) => f.project).length} del progetto): ${x.facts.map((f) => clip(f.text, 50)).join(" / ")}` : x.style ? "Il mio stile (non doveva!)" : x.path || "")).join(", "), 200) +
      (w.body && w.body.known ? `, ${w.body.known} ricordi già noti` : "") + (w.body && w.body.facts_error ? `, ricordi non salvati: ${clip(w.body.facts_error, 80)}` : "") +
      (w.body && w.body.proposed ? `, ${w.body.proposed} righe da confermare` : "") + (w.body && w.body.error ? `, errore del modello: ${clip(w.body.error, 80)}` : ""));

async function openProject(name) {
  await goView("projects");
  const item = page.locator("#pj-list .pj-item", { hasText: name }).first();
  await item.click();
  await sleep(800);
}
// A project's tab by its place, found by its Italian label first (Diario, Ricordi del progetto, Cronologia,
// Impostazioni), so a tab moved or missing does not open another one.
const PJ_TABS = ["Diario", "Ricordi del progetto", "Cronologia", "Impostazioni"];
async function openTab(index) {
  const byName = page.locator("#pj-main .pj-tabs button", { hasText: PJ_TABS[index] });
  if (await byName.count()) await byName.first().click();
  else await page.locator("#pj-main .pj-tabs button").nth(index).click();
  await sleep(1200);
}
const mainText = () => page.locator("#pj-main").innerText();
// The Diary tab's "Chat esaminate" (projects.js pjSeen): each chat with its outcome.
const seenRows = () => page.evaluate(() => {
  const box = document.querySelector("#pj-main .pj-seen");
  if (!box) return null;
  return { title: (box.querySelector("h4") || {}).textContent || "", summary: (box.querySelector(":scope > p") || {}).textContent || "",
    rows: [...box.querySelectorAll(".pj-seen-row")].map((r) => ({ chat: r.dataset.chat, name: (r.querySelector(".pj-seen-name") || {}).textContent || "",
      out: (r.querySelector(".pj-out") || {}).textContent || "", cls: (r.querySelector(".pj-out") || {}).className || "",
      detail: (r.querySelector(".pj-seen-detail") || {}).textContent || "", retry: (r.querySelector("button") || {}).textContent || "" })) };
});
// The visible text of a view with English words left in the Italian page.
async function englishLeft(sel) {
  const txt = await page.locator(sel).innerText().catch(() => "");
  const hits = txt.split(/\n+/).filter((l) => /\b(the|and|with|your|this|from|of)\b/.test(l) && !/[àèéìòù]/.test(l) && l.length < 200);
  return hits.slice(0, 4);
}

function inga(args, input) {
  const env = { ...process.env, HOME: IHOME };
  for (const k of ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "INGA_READ_TOKEN"]) delete env[k];
  const r = spawnSync(INGA, args, { env, input, encoding: "utf8", timeout: 60000 });
  return { code: r.status, out: r.stdout || "", err: r.stderr || "" };
}

async function memRows(p = page) {
  await p.waitForSelector("#mem-list", { timeout: 10000 });
  await sleep(1000);
  // The columns: selection, Ricordo, Progetto, Da, date, actions (chat-options.js memPage).
  return p.evaluate(() => [...document.querySelectorAll("#mem-list tr")].map((tr) => {
    const td = tr.querySelectorAll("td");
    const text = tr.querySelector(".mem-text");
    return { text: text ? (text.firstChild && text.firstChild.nodeType === 3 ? text.firstChild.textContent : text.textContent) || "" : "", all: tr.innerText,
      project: (tr.querySelector(".mem-project") || {}).textContent || "", source: td[3] ? td[3].textContent || "" : "" };
  }).filter((r) => r.text));
}
// The Memory's facts by id, from its API: {id, text, project (null: of no project), source}.
async function memMap(p = page) {
  const r = await apiGet("/api/inga/memory", p);
  const m = new Map();
  for (const x of (r && r.memories) || []) m.set(String(x.id), { id: String(x.id), text: String(x.text || ""), project: x.project || null, source: x.source || "" });
  return m;
}
// The facts an answer recalled, each with its project (read from the Memory before the message).
function recalledOf(r, mem) {
  return ((r.memory && r.memory.recalled) || []).map((x) => { const m = mem.get(String(x.id)); return { id: String(x.id), text: String(x.text || ""), score: x.score, project: m ? m.project : (m === undefined ? "?" : null) }; });
}
const recallSaid = (x) => `${clip(x.text, 60)} [${x.project === "?" ? "progetto ?" : x.project ? (x.project === observed.projectId ? PROJECT : x.project === observed.project2Id ? PROJECT2 : x.project) : "senza progetto"}]`;
// My style, as the server keeps it (GET /api/inga/memory/my-style/text): written by the person only.
async function styleText(p = page) {
  const r = await apiGet("/api/inga/memory/my-style/text", p);
  return { text: String((r && r.text) || ""), error: r && r.error ? String(r.error) : "" };
}
// Settings → Account, with My style's box drawn (it is read from the server first).
async function openAccount(p = page) {
  await closeDialogs(p);
  await p.click("#nav-settings");
  await p.waitForSelector("#settings-dlg[open]", { timeout: 10000 });
  await p.click("#sd-tab-account");
  await p.waitForSelector("#acct-style", { timeout: 15000 });
  await sleep(600);
}
// The Projects page's Ricordi del progetto tab: each fact's text and source (projects.js pjFacts).
const factRows = () => page.evaluate(() => [...document.querySelectorAll("#pj-main .pj-facts .pj-line")].map((r) => ({
  id: r.dataset.id || "", text: (r.querySelector(".body") || {}).textContent || "", source: (r.querySelector("small") || {}).textContent || "" })));
// Adds a fact on the Memory page; what #mem-status said after ("Già in memoria: …" for a duplicate).
async function memAddFact(text) {
  await page.evaluate(() => { $("mem-status").textContent = ""; });
  await page.fill("#mem-new", text);
  await page.click("#mem-add");
  await sleep(1800);
  return page.locator("#mem-status").innerText().catch(() => "");
}
// The page's own api() (headers, the account) for a GET of the Memory API.
const apiGet = (pathq, p = page) => p.evaluate(async (u) => {
  try { return typeof api === "function" ? await api(u) : await (await fetch(u)).json(); } catch (e) { return { error: String(e && e.message || e) }; }
}, pathq);
const isTurin = (s) => /torino|turin/i.test(String(s || ""));

// ================================ The walk-through ================================
async function main() {
  browser = await chromium.launch();
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "it-IT" });
  page = await ctx.newPage();
  watchWrites(page);
  watchChat(page, "admin");
  watchMemPosts(page);
  page.on("pageerror", (e) => (observed.pageErrors = observed.pageErrors || []).push(clip(e.message, 200)));

  observed.guide = "non letta";
  if (GUIDE && fs.existsSync(GUIDE)) {
    const g = fs.readFileSync(GUIDE, "utf8");
    // Only whether the guide still describes the steps this walk-through follows; nothing of it is published.
    // The design of 2026-11-28 (instructions, memory, projects): Project memories as facts of the Memory, My style
    // in Settings → Account written by the person only. The words of before (Project rules, Add a rule) said apart.
    observed.guide = ["Write now", "open another chat", "Project memories", "Add a memory", "My style", "Settings → Account", "never changes it", "Undo this change", "History", "Retry", "How it works"]
      .map((k) => `${k}: ${g.includes(k) ? "sì" : "no"}`).join(", ") +
      "; parole di prima ancora citate: " + (["Project rules", "Add a rule", "to confirm", "rules.md", "style.md"].filter((k) => g.includes(k)).join(", ") || "nessuna");
  }

  // ---------------- 0. The first open ----------------
  await step("P0", "Avvio", "Apertura della web UI", async (s) => {
    await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 60000 });
    await waitUp();
    await sleep(3000);
    const open = await page.evaluate(() => [...document.querySelectorAll("dialog[open]")].map((d) => d.id + ": " + d.innerText.slice(0, 200)));
    s.shots.push(await shot("primo-avvio"));
    if (open.length) {
      observed.firstDialogs = open;
      problem(3, "Al primo avvio si apre da solo un dialogo prima di poter usare la pagina", s.shots[0],
        "Al primo avvio con un modello già caricato non aprire dialoghi: mostrare l'eventuale avviso come riga discreta nella chat vuota.", clip(open.join(" | "), 300));
      await closeDialogs();
    }
    const ci = await chatInfo();
    observed.model = ci.model;
    observed.modelState = ci.state;
    const lang = await page.evaluate(() => document.documentElement.lang);
    // What decides the reasoning budget (#1234): the server's chat.reasoning_budget_small, the model's size and
    // where it runs (chat.js smallOnCpu).
    observed.budgetCfg = await page.evaluate(() => {
      const id = $("model").value;
      return { server: typeof serverReasoningSmall !== "undefined" ? serverReasoningSmall : "n/d",
        params: typeof modelParams !== "undefined" ? modelParams[id] ?? null : null,
        place: typeof modelPlaces !== "undefined" ? modelPlaces[id] ?? null : null,
        smallOnCpu: typeof smallOnCpu === "function" ? smallOnCpu(id) : "n/d", think: typeof params !== "undefined" ? params.think ?? null : null };
    }).catch(() => null);
    return { note: `Modello scelto: ${ci.model || "nessuno"} (stato: ${ci.state || "?"}); lingua della pagina: ${lang}; budget di ragionamento del server per i modelli piccoli su CPU: ${observed.budgetCfg ? observed.budgetCfg.server : "?"} (modello piccolo su CPU: ${observed.budgetCfg ? observed.budgetCfg.smallOnCpu : "?"}).` +
      (open.length ? ` Dialoghi aperti all'avvio: ${clip(open.join(" | "), 200)}.` : "") };
  });

  // ---------------- 1. Projects ----------------
  await step("P1", "Progetti", "Prima apertura della pagina Progetti", async (s) => {
    await goView("projects");
    const txt = await page.locator("#projects-view").innerText();
    observed.projectsFirst = clip(txt, 900);
    s.shots.push(await shot("progetti-prima-apertura"));
    s.shots.push(await shotMobile("progetti"));
    const nogit = /git non è installato|git is not installed/.test(txt);
    const notes = [];
    // #1235: the folder's path behind "Come funziona" (details#pj-how), not at the top.
    const dirVisible = await page.locator("#pj-dir").isVisible().catch(() => false);
    const dir = await page.locator("#pj-dir").textContent().catch(() => "");
    observed.pjDirVisible = dirVisible && /\/|\\/.test(dir);
    if (observed.pjDirVisible) {
      notes.push("mostra in alto il percorso della cartella della memoria");
      problem(4, "La pagina Progetti mostra in alto il percorso tecnico della cartella della memoria", s.shots[0],
        "Spostare il percorso in Impostazioni del progetto o dietro un link \"Apri la cartella\"; in alto basta una frase sul fatto che tutto resta sul computer.", "Testo: " + clip(scrub(dir), 160));
    }
    const intro = await page.locator('#projects-view [data-i18n="pj.intro"]').innerText().catch(() => "");
    observed.intro = intro;
    // The intro of the design of 2026-11-28 (§4): the Diary, the Ricordi del progetto, and My style in the Settings.
    const introOk = /Diario/.test(intro) && /Ricordi del progetto/.test(intro) && /Il mio stile/.test(intro) && /Impostazioni/.test(intro);
    if (intro.length > 250 || /Markdown|git\b|Regole del progetto/.test(intro)) {
      notes.push(`introduzione lunga o tecnica (${intro.length} caratteri)`);
      problem(3, "L'introduzione della pagina Progetti è lunga o tecnica (Markdown, repository git, Regole del progetto) per chi la apre la prima volta", s.shots[0],
        "Una frase sola (\"Inga ricorda il lavoro di ogni progetto: cosa avete fatto (il Diario) e le decisioni (i Ricordi del progetto). Come vuoi che risponda lo scrivi in Impostazioni → Il mio stile.\") e \"Come funziona\" con il resto.", clip(intro, 300));
    } else notes.push(`introduzione di ${intro.length} caratteri: "${clip(intro, 120)}"`);
    if (!introOk) problem(4, "L'introduzione della pagina Progetti non dice dove sono le decisioni (Ricordi del progetto) e Il mio stile (Impostazioni)", s.shots[0],
      "Usare la frase della specifica §4.", clip(intro, 200));
    // The upgrade's notice (style.md and rules.md moved once): a new HOME has nothing to move, so none is expected.
    observed.upgradeNotice = await page.locator("#pj-notice").isVisible().catch(() => false) ? clip(await page.locator("#pj-notice").innerText().catch(() => ""), 200) : "";
    if (observed.upgradeNotice) notes.push(`avviso dell'aggiornamento: "${clip(observed.upgradeNotice, 120)}" (inatteso con una HOME nuova)`);
    // Il mio stile is no longer a project of the list.
    const listTxt = await page.locator("#pj-list").innerText().catch(() => "");
    observed.styleInList = /Il mio stile/.test(listTxt);
    if (observed.styleInList) problem(3, "La pagina Progetti elenca ancora \"Il mio stile\" tra i progetti", s.shots[0], "Il mio stile è in Impostazioni → Account (specifica §3.1).");
    const how = page.locator("#pj-how");
    observed.how = null;
    if (await how.count()) {
      const label = await how.locator("summary").innerText().catch(() => "");
      await how.locator("summary").click().catch(() => {});
      await sleep(500);
      const htxt = await how.innerText().catch(() => "");
      s.shots.push(await shot("progetti-come-funziona"));
      observed.how = { label, text: clip(scrub(htxt), 400), dirInside: /\/|\\/.test(dir) };
      notes.push(`"${label}" c'è: si apre con la spiegazione${observed.how.dirInside ? " e il percorso della cartella" : ""}`);
      await how.locator("summary").click().catch(() => {}); // closed again
    } else {
      notes.push("nessun \"Come funziona\"");
    }
    // That the Ricordi del progetto are facts of the Memory: "Come funziona" says it here (and the tab's note, P6).
    const howT = await page.locator('#projects-view [data-i18n="pj.how.t"]').textContent().catch(() => "");
    observed.crossPj = /Memoria/.test(howT || "") ? clip(howT, 300) : "";
    if (observed.crossPj) notes.push("\"Come funziona\" dice che i Ricordi del progetto sono fatti della Memoria");
    const diaryEmpty = /Ancora nessun diario/.test(txt);
    const en = await englishLeft("#projects-view");
    if (en.length) problem(3, "Testi in inglese nella pagina Progetti in italiano", s.shots[0], "Tradurre le chiavi mancanti in i18n/it.", en.join(" | "));
    return { status: nogit ? "parz" : "ok",
      note: `Mostra Generale${observed.styleInList ? " e Il mio stile (non doveva)" : ""}, la ricerca, ${diaryEmpty ? "il diario vuoto con la spiegazione" : "il diario"}; ` + notes.join("; ") + (nogit ? "; dice che git non è installato" : "") };
  });

  await step("P2", "Progetti", `Creazione del progetto "${PROJECT}" e delle sue istruzioni`, async (s) => {
    const input = page.locator("#pj-list .pj-new input");
    await input.fill(PROJECT);
    await input.press("Enter");
    await page.waitForFunction((n) => { const h = document.querySelector("#pj-main h3"); return h && h.textContent === n; }, PROJECT, { timeout: 15000 });
    await sleep(800);
    const onSettings = await page.locator("#pj-main .pj-form textarea").count();
    s.shots.push(await shot("progetto-creato"));
    // The tabs of the design of 2026-11-28: Diario, Ricordi del progetto, Cronologia, Impostazioni.
    observed.tabs = (await page.locator("#pj-main .pj-tabs button").allInnerTexts()).map((x) => x.trim());
    const wantTabs = ["Diario", "Ricordi del progetto", "Cronologia", "Impostazioni"];
    if (observed.tabs.join("|") !== wantTabs.join("|")) problem(2, `Le schede del progetto sono "${observed.tabs.join(", ")}" invece di ${wantTabs.join(", ")}`, s.shots[s.shots.length - 1],
      "Le schede della specifica §3.3: Regole del progetto e Il mio stile escono dalla pagina.");
    if (!onSettings) return { status: "ko", note: "Dopo la creazione non si apre la scheda Impostazioni con le istruzioni." };
    await page.locator("#pj-main .pj-form textarea").fill("Il sito è per la Trattoria da Gino. Rispondi in italiano; il codice in inglese.");
    await page.locator("#pj-main .pj-form .actions button.primary").click();
    await page.waitForFunction(() => $("pj-status").textContent.length > 0, null, { timeout: 10000 });
    const status = await page.locator("#pj-status").innerText();
    observed.projectId = await page.evaluate((n) => (pjData.projects.find((p) => p.name === n) || {}).id, PROJECT);
    s.shots.push(await shot("progetto-istruzioni-salvate"));
    const statusVisible = await page.locator("#pj-status").isVisible();
    const inView = await page.evaluate(() => { const r = $("pj-status").getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
    if (!inView) problem(3, "Il messaggio \"Salvato\" del progetto compare in fondo alla pagina, fuori dalla vista", s.shots[1],
      "Mostrare la conferma accanto al pulsante Salva (o come notifica in alto), non in fondo alla pagina.");
    return { note: `Schede: ${observed.tabs.join(", ")}. Si apre su Impostazioni; dopo Salva: "${clip(status, 120)}"${statusVisible && inView ? "" : " (messaggio fuori dalla vista)"}. id del progetto: ${observed.projectId}.` };
  });

  const projChats = [
    { name: "chat1", msg: "Per il sito del ristorante abbiamo deciso: usiamo Astro e Tailwind. Mi prepari la struttura delle cartelle?" },
    { name: "chat2", msg: "Il cliente vuole il menu in PDF, scaricabile dalla home page. Come lo collego nel sito?" },
    { name: "chat3", msg: "Rispondimi sempre in modo breve, per favore. Quali pagine servono al sito del ristorante?" },
  ];
  for (const [i, c] of projChats.entries()) {
    await step(`P3.${i + 1}`, "Progetti", `Chat ${i + 1} nel progetto: "${clip(c.msg, 60)}"`, async (s) => {
      await newChat();
      const ci = await chatInfo();
      if (i === 0) await memState(page, "chat 1 del progetto");
      const r = await sendMsg(c.msg, { name: c.name });
      s.shots.push(await shot(`progetto-${c.name}`));
      if (r.shotAsk) s.shots.push(r.shotAsk);
      if (i === 0) {
        s.shots.push(await shotMobile("chat"));
        const chip = await page.locator("#chat-project-chip").isVisible();
        observed.chipVisible = chip;
      }
      observed[c.name] = { secs: r.secs, answer: clip(r.content, 300), thinking: r.reasoning.length };
      const inProject = ci.project === observed.projectId;
      const instr = /Trattoria da Gino/.test(ci.system);
      const italian = !english(r.content);
      if (!italian) problem(3, "Una risposta nel progetto è in inglese anche se le istruzioni del progetto dicono \"Rispondi in italiano\"", s.shots[0],
        "Con modelli piccoli ripetere la lingua delle istruzioni del progetto in fondo al prompt di sistema (\"Rispondi in italiano.\").", clip(r.content, 100));
      if (r.secs > 120) problem(2, `Una risposta del modello (Qwen3-1.7B, CPU) ha richiesto ${Math.round(r.secs)} s`, s.shots[0],
        "Per i modelli piccoli su CPU proporre il pensiero (Thinking) spento di default o mostrare \"sto pensando…\" con il tempo trascorso; nel README indicare i tempi attesi.", `chat ${i + 1}, ${r.reasoning.length} caratteri di ragionamento, budget inviato: ${(r.req && r.req.thinking_budget) ?? "nessuno"}`);
      return { status: r.error ? "ko" : inProject ? "ok" : "parz",
        note: `Progetto della chat: ${ci.project}${inProject ? " (giusto)" : " (atteso " + observed.projectId + ")"}; istruzioni del progetto nel prompt: ${instr ? "sì" : "no"}; ${ansNote(r)}` +
          (r.reasoning ? `, con ${r.reasoning.length} caratteri di ragionamento` : "") + (r.error ? `; errore: ${clip(r.error, 150)}` : `: "${clip(r.content, 140)}"`) };
    });
  }

  await step("P4", "Progetti", "Chiusura della sessione (nuova chat), Scrivi ora e le \"Chat esaminate\" del Diario", async (s) => {
    const nBefore = writes.done.length;
    await newChat(); // leaving chat 3 closes its session: it is written (the guide's way)
    const t = Date.now();
    const auto = await waitWrites();
    const autoSecs = (Date.now() - t) / 1000;
    const autoWrites = writes.done.length - nBefore;
    await openProject(PROJECT);
    await openTab(0);
    s.shots.push(await shot("diario-prima-di-scrivi-ora"));
    const t2 = Date.now();
    await page.locator("#pj-main .pj-body > .bar button.primary").first().click();
    // The status line: "Scrivo… chat 1 di N · 3 s" while it writes, then what was written.
    await page.waitForFunction(() => { const s = $("pj-status").textContent; return s && !/Scrivo|Writing/.test(s); }, null, { timeout: WRITE_MS });
    await waitWrites();
    await sleep(1500);
    const writeNowSecs = (Date.now() - t2) / 1000;
    const status = await page.locator("#pj-status").innerText();
    s.shots.push(await shot("diario-dopo-scrivi-ora"));
    const results = writes.done.map(writeSaid);
    const nothing = writes.done.filter((w) => w.body && w.body.nothing && /PDF|breve/i.test(w.first));
    observed.nothingChats = nothing.length;
    // #1235: the chats examined, each with its outcome and Retry.
    const seen = await seenRows();
    observed.seen = seen;
    if (seen) s.shots.push(await shot("diario-chat-esaminate"));
    if (nothing.length) {
      problem(1, `Il modello ha giudicato "niente da tenere" ${nothing.length} chat che contenevano una decisione o una preferenza esplicita`, s.shots[0],
        "Con modelli piccoli rendere l'estrazione più semplice (una domanda alla volta: \"c'è una decisione?\", \"c'è una preferenza?\") o ripiegare sul riassunto quando il JSON dice niente ma il messaggio contiene \"decis\", \"vuole\", \"sempre\".",
        nothing.map((w) => clip(w.first, 60) + (w.body && w.body.questions ? ` (domande: ${w.body.questions})` : "")).join(" | "));
    }
    if (!seen || !seen.rows.length) problem(2, "Quando una chat viene giudicata \"niente da tenere\" la pagina non lo dice da nessuna parte (nessun elenco \"Chat esaminate\" nel Diario)", s.shots[1],
      "Nella scheda Diario elencare le chat esaminate con il loro esito (\"scritta\" / \"niente da tenere\") e un pulsante \"Riprova\" per ciascuna.");
    else if (seen.rows.some((r) => !r.retry)) problem(3, "Nelle \"Chat esaminate\" manca il pulsante Riprova per qualche chat", s.shots[s.shots.length - 1], "Un pulsante Riprova per ogni chat.");
    if (/già scritta|already written/i.test(status) && nothing.length) problem(2, "Scrivi ora dice ancora \"ogni chat è già scritta\" dopo chat giudicate \"niente da tenere\"", s.shots[1], "Dire quante chat sono state esaminate e con quale esito.", status);
    observed.writes = results;
    observed.writeStatus = status;
    const bad = writes.done.filter((w) => w.failed || w.status !== 200).length;
    if (autoSecs > 60) problem(3, `La scrittura automatica della memoria dopo la chat è durata ${Math.round(autoSecs)} s senza nessun segno nella chat`, s.shots[0],
      "Mostrare nella barra laterale o accanto al progetto un piccolo indicatore \"Inga sta scrivendo il diario…\" e poi \"Scritto\".");
    return { status: bad ? "ko" : seen && seen.rows.length ? "ok" : "parz",
      note: `Scritture automatiche all'uscita dalle chat: ${autoWrites} (attese finite: ${auto ? "sì" : "no"}, ${Math.round(autoSecs)} s). Scrivi ora: ${Math.round(writeNowSecs)} s, stato "${clip(status, 140)}". Esiti: ${results.join("; ")}. ` +
        (seen ? `"${seen.title}": ${seen.summary}; ${seen.rows.map((r) => `"${clip(r.name, 40)}" → ${r.out}${r.detail ? " (" + clip(r.detail, 80) + ")" : ""}${r.retry ? " [" + r.retry + "]" : ""}`).join("; ")}.` : "Nessun elenco \"Chat esaminate\".") };
  });

  await step("P4.1", "Progetti", "Riprova su una chat esaminata", async (s) => {
    await openProject(PROJECT);
    await openTab(0);
    const seen = await seenRows();
    if (!seen || !seen.rows.length) return { status: "skip", note: "Nessuna chat esaminata con Riprova." };
    const pick = seen.rows.find((r) => /niente/.test(r.out)) || seen.rows.find((r) => /errore/.test(r.out)) || seen.rows[0];
    const n0 = writes.done.length;
    const t = Date.now();
    await page.locator(`#pj-main .pj-seen-row[data-chat="${pick.chat}"] button`).first().click();
    await sleep(800);
    await page.waitForFunction(() => { const s = $("pj-status").textContent; return s && !/Scrivo|Writing/.test(s); }, null, { timeout: WRITE_MS });
    await waitWrites();
    await sleep(1500);
    const status = await page.locator("#pj-status").innerText();
    const after = await seenRows();
    const row = after && after.rows.find((r) => r.chat === pick.chat);
    s.shots.push(await shot("diario-dopo-riprova"));
    const w = writes.done.slice(n0);
    observed.retry = { name: clip(pick.name, 50), before: pick.out, after: row ? row.out : "?", status: clip(status, 140), secs: Math.round((Date.now() - t) / 1000), writes: w.map(writeSaid) };
    if (!w.length) problem(2, "Riprova nelle \"Chat esaminate\" non scrive di nuovo la chat (nessuna richiesta di scrittura)", s.shots[0], "Verificare pjRetry() in projects.js.");
    return { status: w.length ? "ok" : "ko",
      note: `Riprova su "${observed.retry.name}" (era: ${pick.out}) → ${observed.retry.after}; ${observed.retry.secs} s; stato "${observed.retry.status}"; ${w.map(writeSaid).join("; ") || "nessuna scrittura"}.` };
  });

  await step("P5", "Progetti", "Il Diario ha una voce sensata", async (s) => {
    await openProject(PROJECT);
    await openTab(0);
    const txt = await mainText();
    s.shots.push(await shot("diario"));
    const days = await page.locator("#pj-main .pj-day").count();
    observed.diary = clip(txt.replace(/^[\s\S]*?(?=\n#|\n\d{4}-)/, ""), 900);
    const keys = ["Astro", "Tailwind", "PDF", "menu"].filter((k) => new RegExp(k, "i").test(txt));
    if (!days) {
      problem(1, "Dopo la chiusura delle chat e Scrivi ora il Diario del progetto è ancora vuoto", s.shots[0],
        "Controllare che la scrittura avvenga anche con un modello piccolo (JSON non valido → ripiego sul riassunto delle chat) e dire nella pagina perché non è stato scritto niente.", observed.writeStatus);
      return { status: "ko", note: "Nessuna voce nel Diario." };
    }
    const dayText = (await page.locator("#pj-main .pj-day").allInnerTexts()).join("\n");
    observed.diaryEnglishHeads = /^\s*•?\s*(Did|How|In mind|Sources):/m.test(dayText) || /\b(Did|In mind|Sources):/.test(dayText);
    observed.diaryItalianHeads = /\b(Fatto|Come|In mente|Fonti):/.test(dayText);
    if (observed.diaryEnglishHeads) problem(3, "Le intestazioni del Diario sono in inglese (Did, How, In mind, Sources) anche con la pagina in italiano", s.shots[0],
      "Scrivere le intestazioni del diario nella lingua della pagina (Fatto, Come, In mente, Fonti) o nella lingua della chat.");
    return { status: keys.length >= 2 ? "ok" : "parz", note: `${days} giorno/i nel Diario; parole della chat ritrovate: ${keys.join(", ") || "nessuna"}; intestazioni ${observed.diaryEnglishHeads ? "in inglese" : observed.diaryItalianHeads ? "in italiano (Fatto, Come, In mente, Fonti)" : "non trovate"}.` };
  });

  await step("P6", "Progetti", "I Ricordi del progetto contengono la decisione (Astro, Tailwind, menu in PDF)", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    s.shots.push(await shot("ricordi-del-progetto"));
    const rows = await factRows();
    const lines = rows.map((r) => r.text);
    const tabNote = await page.locator("#pj-main .pj-body > p.note").first().innerText().catch(() => "");
    if (/Memoria/.test(tabNote)) observed.crossPj = tabNote;
    observed.facts = rows.map((r) => clip(r.text, 160) + (r.source ? ` (${r.source})` : ""));
    // The same facts through the Memory's API: each with its project (meta.project).
    const all = await memMap();
    const mine = [...all.values()].filter((m) => m.project === observed.projectId);
    const astro = lines.some((l) => /astro/i.test(l)), tw = lines.some((l) => /tailwind/i.test(l)), pdf = lines.some((l) => /pdf/i.test(l));
    const brief = lines.some((l) => /brev/i.test(l));
    // A decision of the project kept as a fact of no project: recalled in every chat, other projects' too.
    const loose = [...all.values()].filter((m) => !m.project && /astro|tailwind/i.test(m.text));
    observed.factsInfo = { n: lines.length, astro, tw, pdf, api: mine.length, loose: loose.length };
    if (!lines.length) problem(1, "I Ricordi del progetto restano vuoti anche se nella chat è stata detta una decisione esplicita (\"usiamo Astro e Tailwind\")", s.shots[0],
      "Verificare l'estrazione delle decisioni con modelli piccoli (una domanda alla volta, il ripiego sulle frasi con \"abbiamo deciso\", \"usiamo\") e che il fatto sia salvato con il progetto (meta.project).",
      observed.writes ? clip(observed.writes.join(" | "), 200) : "");
    else if (!(astro && tw)) problem(2, "I Ricordi del progetto non riportano la decisione su Astro e Tailwind", s.shots[0], "Migliorare l'estrazione delle decisioni.", observed.facts.join(" | "));
    if (loose.length) problem(2, "La decisione del progetto (Astro, Tailwind) è nella Memoria come ricordo senza progetto: verrà richiamata anche nelle chat degli altri progetti", s.shots[0],
      "Salvare le decisioni di un progetto con il suo id (meta.project), come dice la specifica (§3.2).", loose.map((m) => clip(m.text, 80)).join(" | "));
    if (lines.length !== mine.length) problem(3, `La scheda Ricordi del progetto mostra ${lines.length} ricordi, la Memoria ne ha ${mine.length} con questo progetto`, s.shots[0],
      "La scheda deve essere la stessa lista della pagina Memoria filtrata sul progetto (GET /api/inga/memory?project=…).");
    observed.addFact = { exists: await page.locator("#pj-main .pj-add .pj-add-text").count() > 0,
      ph: await page.locator("#pj-main .pj-add .pj-add-text").getAttribute("placeholder").catch(() => "") };
    if (!observed.addFact.exists) problem(3, "Nella scheda Ricordi del progetto non c'è un campo per aggiungere un ricordo a mano", s.shots[0],
      "Aggiungere un campo \"Aggiungi un ricordo\" sopra l'elenco, come nella pagina Memoria.");
    return { status: astro && tw ? (pdf ? "ok" : "parz") : "ko",
      note: `${lines.length} ricordi nella scheda (${mine.length} con questo progetto nella Memoria). Astro: ${astro ? "sì" : "no"}, Tailwind: ${tw ? "sì" : "no"}, PDF: ${pdf ? "sì" : "no"}` +
        `${brief ? "; contiene anche la preferenza \"breve\" (doveva essere un ricordo senza progetto)" : ""}${lines.length ? ": " + clip(observed.facts.join(" | "), 240) : ""}; nota della scheda: "${clip(tabNote, 140)}".` };
  });

  await step("P6.1", "Progetti", "Aggiungo un ricordo a mano nei Ricordi del progetto (e lo stesso una seconda volta), poi lo cancello", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    const input = page.locator("#pj-main .pj-add .pj-add-text");
    if (!(await input.count())) return { status: "ko", note: "Nessun campo per aggiungere un ricordo." };
    const fact = "Le foto dei piatti sono in formato WebP.";
    const n0 = (await factRows()).length;
    await page.evaluate(() => { $("pj-status").textContent = ""; });
    await input.fill(fact);
    await page.locator("#pj-main .pj-add button.primary").click();
    await sleep(2500);
    const status1 = await page.locator("#pj-status").innerText();
    const rows1 = await factRows();
    s.shots.push(await shot("ricordo-del-progetto-aggiunto"));
    await page.evaluate(() => { $("pj-status").textContent = ""; });
    await page.locator("#pj-main .pj-add .pj-add-text").fill(fact);
    await page.locator("#pj-main .pj-add button.primary").click();
    await sleep(2500);
    const status2 = await page.locator("#pj-status").innerText();
    const rows2 = await factRows();
    const there = rows1.some((r) => r.text.includes("WebP"));
    const all = await memMap();
    const kept = [...all.values()].filter((m) => /WebP/.test(m.text));
    const withProject = kept.some((m) => m.project === observed.projectId);
    observed.addFact = Object.assign(observed.addFact || {}, { status1, status2, there, twice: rows2.filter((r) => r.text.includes("WebP")).length, withProject });
    if (!there) problem(2, "\"Aggiungi\" nei Ricordi del progetto non aggiunge il ricordo all'elenco", s.shots[0], "Verificare pjFacts() (POST /api/inga/memory con project).", status1);
    else if (!withProject) problem(2, "Il ricordo aggiunto nei Ricordi del progetto è salvato nella Memoria senza il progetto", s.shots[0], "POST /api/inga/memory deve tenere `project` (meta.project).",
      kept.map((m) => `${clip(m.text, 60)} → ${m.project || "nessun progetto"}`).join(" | "));
    if (observed.addFact.twice > 1) problem(3, "Lo stesso ricordo aggiunto due volte nei Ricordi del progetto compare due volte", s.shots[0], "Rispondere \"Lo ricorda già\" (duplicate: true).");
    // Delete it from the tab: the same fact leaves the Memory (one store, one way to delete).
    let deleted = null;
    const row = page.locator("#pj-main .pj-facts .pj-line").filter({ hasText: "WebP" }).first();
    if (await row.count()) {
      await row.locator("button.danger").first().click();
      const dlg = await page.waitForSelector("dialog#ask[open]", { timeout: 15000 }).then(() => true, () => false);
      if (dlg) {
        s.shots.push(await shot("ricordo-del-progetto-conferma-cancella"));
        await page.click("#ask-yes");
        await sleep(2000);
      }
      const after = await memMap();
      deleted = ![...after.values()].some((m) => /WebP/.test(m.text));
      s.shots.push(await shot("ricordo-del-progetto-cancellato"));
      if (!deleted) problem(2, "Cancellato dai Ricordi del progetto, il ricordo resta nella Memoria", s.shots[s.shots.length - 1], "Elimina nei Ricordi del progetto deve togliere il fatto dalla Memoria (DELETE /api/inga/memory?ids=…).");
    }
    observed.addFact.deleted = deleted;
    return { status: there && withProject ? (deleted === false ? "parz" : "ok") : "ko",
      note: `Ricordi ${n0} → ${rows1.length}; stato "${clip(status1, 100)}"; la seconda volta: "${clip(status2, 100)}" (righe con WebP: ${observed.addFact.twice}); nella Memoria con il progetto: ${withProject ? "sì" : "no"}; cancellato da qui e sparito dalla Memoria: ${deleted == null ? "non provato" : deleted ? "sì" : "no"}.` };
  });

  await step("P7", "Memoria", "La preferenza \"Rispondimi sempre in modo breve\" è un ricordo della Memoria, non in Il mio stile", async (s) => {
    const all = await memMap();
    const brief = [...all.values()].filter((m) => /brev|cort|short|concis/i.test(m.text));
    const style = await styleText();
    observed.style0 = style;
    await goView("memory");
    s.shots.push(await shot("memoria-preferenza-breve"));
    // Nobody has written My style yet: any text there was written by Inga, which must never happen.
    const styleWritten = !!style.text.trim();
    observed.briefFact = { found: brief.map((m) => clip(m.text, 100) + ` (${m.project ? "progetto " + (m.project === observed.projectId ? PROJECT : m.project) : "senza progetto"}; ${m.source || "?"})`),
      noProject: brief.some((m) => !m.project), inStyle: /brev|cort|short|concis/i.test(style.text), styleWritten, style: clip(style.text, 200) };
    if (styleWritten) problem(1, "Il mio stile contiene del testo che la persona non ha scritto: Inga non deve mai scriverlo", s.shots[0],
      "Lo scrittore dopo la chat non deve scrivere Il mio stile (solo la persona, in Impostazioni → Account, o \"aggiungi al mio stile: …\" consentito).", clip(style.text, 160));
    if (!brief.length) problem(2, "\"Rispondimi sempre in modo breve\" non finisce nella Memoria come ricordo", s.shots[0],
      "Riconoscere le preferenze sullo stile delle risposte anche in italiano (\"rispondimi sempre…\") e salvarle come fatto senza progetto.");
    else if (!observed.briefFact.noProject) problem(3, "La preferenza \"risposte brevi\" è salvata come ricordo del progetto, non per ogni chat", s.shots[0],
      "Una preferenza della persona va nella Memoria senza progetto (specifica §3.2).", observed.briefFact.found.join(" | "));
    return { status: brief.length && !styleWritten ? (observed.briefFact.noProject ? "ok" : "parz") : "ko",
      note: `Ricordi sulla brevità: ${observed.briefFact.found.join("; ") || "nessuno"}; Il mio stile: ${styleWritten ? `"${clip(style.text, 120)}" (scritto da Inga!)` : "vuoto, come deve essere"}${style.error ? " (errore: " + clip(style.error, 80) + ")" : ""}.` };
  });

  await step("P7.1", "Il mio stile", "Scrivo Il mio stile in Impostazioni → Account, salvo, ricarico la pagina", async (s) => {
    const want = "Rispondi in italiano, in modo breve.";
    await openAccount();
    const head = await page.evaluate(() => {
      const h = document.querySelector("#acct-style-card .acct-style-h");
      const b = document.getElementById("acct-style");
      if (!h || !b) return null;
      return { title: (document.querySelector("#acct-style-card h4") || {}).textContent || "", text: h.textContent || "",
        above: h.getBoundingClientRect().bottom <= b.getBoundingClientRect().top + 2, ph: b.placeholder || "", value: b.value };
    });
    s.shots.push(await shot("account-il-mio-stile"));
    observed.styleCard = head ? { title: head.title, text: clip(head.text, 300), above: head.above, ph: head.ph } : null;
    if (!head) return { status: "ko", note: "In Impostazioni → Account non c'è il campo Il mio stile (#acct-style)." };
    const explains = /Come vuoi che Inga ti risponda/.test(head.text) && /non lo cambia mai/.test(head.text);
    if (!head.above) problem(3, "La spiegazione di Il mio stile non è sopra la casella", s.shots[0], "Mettere la spiegazione (acct.style.h) sopra la casella, come dice la specifica (§3.1).");
    if (!explains) problem(3, "La spiegazione sopra Il mio stile non dice a cosa serve e che Inga non lo cambia mai", s.shots[0], "Usare il testo della specifica §3.1.", clip(head.text, 160));
    await page.fill("#acct-style", want);
    await page.click("#acct-style-save");
    await page.waitForFunction(() => { const x = document.getElementById("acct-style-status"); return x && x.textContent.trim().length > 0; }, null, { timeout: 15000 }).catch(() => {});
    const status = await page.locator("#acct-style-status").innerText().catch(() => "");
    s.shots.push(await shot("account-il-mio-stile-salvato"));
    await closeDialogs();
    const api1 = await styleText();
    // Reloaded: still there, read from the server.
    await page.reload({ waitUntil: "domcontentloaded" });
    await waitUp();
    await sleep(3000);
    await closeDialogs();
    await openAccount();
    const back = await page.inputValue("#acct-style").catch(() => "");
    s.shots.push(await shot("account-il-mio-stile-dopo-ricarica"));
    await closeDialogs();
    const kept = back.trim() === want;
    observed.styleSaved = { status, api: clip(api1.text, 120), back: clip(back, 120), kept };
    if (!kept) problem(2, "Il mio stile scritto in Impostazioni → Account non resta dopo aver ricaricato la pagina", s.shots[s.shots.length - 1],
      "Verificare PUT /api/inga/memory/my-style/text e accountStyleCard() (account.js).", `salvato: "${clip(api1.text, 80)}"; dopo la ricarica: "${clip(back, 80)}"`);
    return { status: kept ? (head.above && explains ? "ok" : "parz") : "ko",
      note: `Titolo "${head.title}"; spiegazione ${head.above ? "sopra" : "NON sopra"} la casella: "${clip(head.text, 140)}"; dopo Salva: "${clip(status, 80)}"; GET my-style/text: "${clip(api1.text, 80)}"; dopo la ricarica: "${clip(back, 80)}".` };
  });

  await step("P7.2", "Il mio stile", "In una chat: \"aggiungi al mio stile: usa esempi in Python\" chiede la conferma; Consenti aggiunge la riga", async (s) => {
    await goView("projects");
    await page.locator("#pj-list .pj-item").first().click(); // General
    await sleep(800);
    await newChat();
    const before = await styleText();
    const r = await sendMsg("aggiungi al mio stile: usa esempi in Python", { name: "aggiungi-al-mio-stile" });
    s.shots.push(await shot("chat-aggiungi-al-mio-stile"));
    if (r.shotApproval) s.shots.push(r.shotApproval);
    const ap = (r.approvals || []).find((a) => /stile|style/i.test(a.title)) || null;
    const after = await styleText();
    const added = /python/i.test(after.text) && !/python/i.test(before.text);
    const keptOld = /Rispondi in italiano/.test(after.text) || !/Rispondi in italiano/.test(before.text);
    await openAccount();
    const box = await page.inputValue("#acct-style").catch(() => "");
    s.shots.push(await shot("account-il-mio-stile-con-python"));
    await closeDialogs();
    observed.styleAsk = { dialog: ap ? `${ap.title} "${clip(ap.cmd, 80)}" [${ap.allow} / ${ap.deny}]` : "nessuno", added, keptOld, text: clip(after.text, 200), box: clip(box, 200),
      told: (observed.told || []).filter((x) => /stile|style/i.test(x)).slice(-1)[0] || "" };
    if (!ap) problem(2, "Il messaggio \"aggiungi al mio stile: …\" non apre la conferma (Consenti / Non consentire)", s.shots[0],
      "Verificare pjStyleAsk() (projects.js) e POST /api/inga/memory/my-style/ask.");
    else {
      if (!/^Consenti$/.test(ap.allow.trim()) || !/^Non consentire$/.test(ap.deny.trim())) problem(3, `I pulsanti della conferma di Il mio stile sono "${ap.allow}" / "${ap.deny}" invece di Consenti / Non consentire`, r.shotApproval || s.shots[0], "Usare ap.mem.allow / ap.mem.deny.");
      if (!/python/i.test(ap.cmd)) problem(3, "La conferma di Il mio stile non mostra la riga da aggiungere", r.shotApproval || s.shots[0], "Mostrare la riga in #ap-cmd.", clip(ap.cmd, 80));
    }
    if (ap && !added) problem(2, "Dopo Consenti la riga \"usa esempi in Python\" non è in Il mio stile", s.shots[0], "Verificare POST /api/inga/memory/my-style/add.", `Il mio stile: "${clip(after.text, 120)}"`);
    if (!keptOld) problem(2, "Aggiungendo una riga a Il mio stile dalla chat si è perso il testo scritto prima", s.shots[0], "La riga va aggiunta in fondo, senza sostituire il testo.", clip(after.text, 120));
    return { status: ap && added && keptOld ? "ok" : "ko",
      note: `Conferma: ${observed.styleAsk.dialog}; avviso dopo: "${clip(observed.styleAsk.told, 80)}"; Il mio stile prima: "${clip(before.text, 80)}", dopo: "${clip(after.text, 120)}"; nella casella delle Impostazioni: "${clip(box, 120)}"; ${ansNote(r)}.` };
  });

  await step("P8", "Progetti", "Una nuova chat del progetto sa le decisioni (\"che framework usiamo?\"), dai ricordi del progetto", async (s) => {
    await openProject(PROJECT); // the project chosen here is where the new chat starts
    await newChat();
    await sleep(1500);
    const ci = await chatInfo();
    const mem = await memMap();
    const r = await sendMsg("Che framework usiamo per il sito?", { name: "chat4" });
    s.shots.push(await shot("nuova-chat-sa-le-decisioni"));
    await page.locator("#messages .msg.assistant details.sources").last().evaluate((d) => { d.open = true; }).catch(() => {});
    s.shots.push(await shot("nuova-chat-ricordi-richiamati"));
    const recalled = recalledOf(r, mem);
    const own = recalled.filter((x) => x.project === observed.projectId);
    const other = recalled.filter((x) => x.project && x.project !== observed.projectId);
    const recalledAstro = recalled.some((x) => /astro/i.test(x.text));
    const ok = /astro/i.test(r.content);
    observed.chat4 = clip(r.content, 300);
    observed.recallOwn = { project: r.req ? r.req.inga_project ?? null : null, recalled: recalled.map(recallSaid), own: own.length, other: other.length, astro: recalledAstro, answer: ok };
    if (r.req && r.req.inga_project !== observed.projectId) problem(2, "La chat del progetto non manda il suo progetto al server (inga_project): i ricordi del progetto non possono essere richiamati", s.shots[0],
      "Verificare chatBody() in chat.js (inga_project: pjOf(c)).", `inga_project: ${JSON.stringify(r.req.inga_project)}`);
    if (other.length) problem(1, "Una chat del progetto riceve nel richiamo i ricordi di un altro progetto", s.shots[1], "Filtrare il richiamo per progetto (il suo e quelli senza progetto).", other.map(recallSaid).join(" | "));
    if (!recalledAstro && (observed.factsInfo || {}).astro) problem(2, "La decisione su Astro è nei Ricordi del progetto ma non viene richiamata nella nuova chat del progetto alla domanda \"Che framework usiamo per il sito?\"", s.shots[1],
      "Richiamare sempre i ricordi del progetto della chat (sono pochi) o abbassare la soglia per quelli del progetto.");
    if (!ok && recalledAstro) problem(2, "La nuova chat riceve nel richiamo la decisione su Astro ma il modello risponde senza usarla", s.shots[0],
      "Presentare i ricordi del progetto come decisioni già prese (\"In questo progetto avete deciso: …\"); con modelli piccoli è determinante.");
    const brief = r.content.length < 600;
    return { status: ok ? "ok" : "ko",
      note: `Progetto della chat: ${ci.project}; inga_project inviato: ${JSON.stringify(observed.recallOwn.project)}; richiamati: ${recalled.length} (${observed.recallOwn.recalled.join("; ") || "nessuno"}), del progetto: ${own.length}, di altri progetti: ${other.length}; ${ansNote(r)}; ${r.content.length} caratteri${brief ? ", breve" : ", non breve"}: "${clip(r.content, 160)}".` };
  });

  await step("P8.1", "Progetti", `Una chat di un altro progetto ("${PROJECT2}") non riceve le decisioni di "${PROJECT}"`, async (s) => {
    await goView("projects");
    const input = page.locator("#pj-list .pj-new input");
    await input.fill(PROJECT2);
    await input.press("Enter");
    await page.waitForFunction((n) => { const h = document.querySelector("#pj-main h3"); return h && h.textContent === n; }, PROJECT2, { timeout: 15000 });
    await sleep(800);
    observed.project2Id = await page.evaluate((n) => (pjData.projects.find((p) => p.name === n) || {}).id, PROJECT2);
    await newChat();
    await sleep(1500);
    const ci = await chatInfo();
    const mem = await memMap();
    const r = await sendMsg("Che framework usiamo per il sito?", { name: "altro-progetto" });
    s.shots.push(await shot("altro-progetto-chat"));
    await page.locator("#messages .msg.assistant details.sources").last().evaluate((d) => { d.open = true; }).catch(() => {});
    s.shots.push(await shot("altro-progetto-richiamati"));
    const recalled = recalledOf(r, mem);
    const foreign = recalled.filter((x) => x.project === observed.projectId);
    const loose = recalled.filter((x) => !x.project && /astro|tailwind/i.test(x.text));
    const inPrompt = /astro|tailwind/i.test(ci.system);
    const says = /astro|tailwind/i.test(r.content);
    observed.recallOther = { chatProject: ci.project, project: r.req ? r.req.inga_project ?? null : null, recalled: recalled.map(recallSaid), foreign: foreign.length, loose: loose.length, inPrompt, says, answer: clip(r.content, 200) };
    if (ci.project !== observed.project2Id) problem(3, `La nuova chat dopo aver creato "${PROJECT2}" non parte in quel progetto`, s.shots[0], "Verificare pjPick() e newChat() (pj.last).", `progetto della chat: ${ci.project}`);
    if (foreign.length) problem(1, `Una chat del progetto "${PROJECT2}" riceve nel richiamo le decisioni del progetto "${PROJECT}"`, s.shots[1],
      "Il richiamo di una chat di un progetto deve prendere solo i ricordi di quel progetto e quelli senza progetto (inga_project).", foreign.map(recallSaid).join(" | "));
    if (loose.length) problem(2, `La decisione di "${PROJECT}" (Astro, Tailwind) arriva in una chat di "${PROJECT2}" perché è salvata come ricordo senza progetto`, s.shots[1],
      "Salvare le decisioni di un progetto con il suo id (meta.project).", loose.map(recallSaid).join(" | "));
    if (inPrompt) problem(1, `Il prompt di una chat di "${PROJECT2}" contiene le decisioni di "${PROJECT}"`, s.shots[0], "Il prompt del progetto (istruzioni, Il mio stile) non deve contenere i ricordi di altri progetti.");
    return { status: !foreign.length && !loose.length && !inPrompt ? "ok" : "ko",
      note: `Progetto della chat: ${ci.project} (atteso ${observed.project2Id}); inga_project inviato: ${JSON.stringify(observed.recallOther.project)}; richiamati: ${recalled.length} (${observed.recallOther.recalled.join("; ") || "nessuno"}); del primo progetto: ${foreign.length}; Astro/Tailwind senza progetto: ${loose.length}; nel prompt: ${inPrompt ? "sì" : "no"}; Astro/Tailwind nella risposta: ${says ? "sì (non dal richiamo)" : "no"}; ${ansNote(r)}: "${clip(r.content, 140)}".` };
  });

  await step("P9", "Progetti", "Modifico il Diario a mano, poi \"Togli questa modifica\" dalla Cronologia", async (s) => {
    await openProject(PROJECT);
    await openTab(0);
    const marker = "Riga di prova scritta a mano";
    const editBtn = page.locator("#pj-main .pj-day > .bar button").first();
    let edited = false;
    if (await editBtn.count()) {
      await editBtn.click();
      const ta = page.locator("#pj-main textarea.pj-editor");
      await ta.fill((await ta.inputValue()) + `\n- ${marker}\n`);
      await page.locator("#pj-main .pj-day .bar button.primary").first().click();
      await sleep(1800);
      edited = /Riga di prova/.test(await mainText());
    }
    s.shots.push(await shot("diario-modificato"));
    await openTab(2);
    s.shots.push(await shot("cronologia"));
    const commits = await page.locator("#pj-main .pj-commit").allInnerTexts();
    observed.history = commits.slice(0, 8).map((c) => clip(c, 140));
    const enRe = /Edited by|init:|From the chat|diary:|Added by hand|Revert "|rules:|style:/;
    observed.historyEnglish = commits.some((c) => enRe.test(c));
    if (observed.historyEnglish) problem(3, "La Cronologia è in inglese anche con la pagina in italiano (\"Edited by the user\", \"init: the memory of this project\", \"From the chat\")", s.shots[1],
      "Tradurre i messaggi delle modifiche (o mostrarli dalla pagina con t(), tenendo nel commit una chiave).", clip(commits.filter((c) => enRe.test(c)).join(" | "), 200));
    if (commits.some((c) => /Regole|Il mio stile/.test(c))) problem(4, "La Cronologia di un progetto nuovo parla ancora di Regole del progetto o di Il mio stile", s.shots[1], "Con la nuova struttura il repository del progetto ha solo il Diario.",
      clip(commits.filter((c) => /Regole|Il mio stile/.test(c)).join(" | "), 160));
    if (commits.some((c) => /Inga-|\b[0-9a-f]{7,}\b/.test(c))) problem(4, "La Cronologia mostra dettagli tecnici dei commit", s.shots[1], "Mostrare solo cosa è cambiato, quando e chi l'ha fatto.");
    const undoBtn = page.locator("#pj-main .pj-commit").first().locator(".bar button").nth(1);
    observed.undoLabel = await undoBtn.innerText().catch(() => "");
    if (/^Annulla$/.test(observed.undoLabel.trim())) problem(3, "Nella Cronologia il pulsante \"Annulla\" (togli questa modifica) si confonde con \"Annulla\" dei dialoghi (rinuncia)", s.shots[1],
      "Chiamarlo \"Togli questa modifica\" o \"Ripristina com'era prima\".");
    if (!edited) return { status: "skip", note: `Nessun giorno del Diario da modificare (o la modifica non è stata salvata); Cronologia: ${commits.length} modifiche, ${observed.historyEnglish ? "con testi in inglese" : "in italiano"}; pulsante "${observed.undoLabel}".` };
    await undoBtn.click();
    await page.waitForFunction(() => /Annullato|Undone|Modifica tolta|tolta/i.test($("pj-status").textContent) || document.querySelector("dialog#ask[open]"), null, { timeout: 15000 });
    const status = await page.locator("#pj-status").innerText();
    s.shots.push(await shot("dopo-togli-modifica"));
    await openTab(0);
    const restored = !/Riga di prova/.test(await mainText());
    s.shots.push(await shot("diario-dopo-togli-modifica"));
    if (!restored) problem(2, "\"Togli questa modifica\" nella Cronologia non toglie la riga scritta a mano nel Diario", s.shots[s.shots.length - 1], "Verificare POST /api/inga/memory/{p}/undo (git revert).");
    return { status: restored ? "ok" : "ko",
      note: `Riga aggiunta al Diario: "${marker}"; Cronologia: ${commits.length} modifiche, ${observed.historyEnglish ? "con testi in inglese" : "in italiano"} (${clip(observed.history.slice(0, 2).join(" | "), 140)}); pulsante "${observed.undoLabel}": "${clip(status, 100)}"; riga tolta dal Diario: ${restored ? "sì" : "no"}.` };
  });

  await step("P10", "Progetti", "La ricerca trova un termine (\"Tailwind\")", async (s) => {
    await goView("projects");
    await page.fill("#pjs-q", "Tailwind");
    await page.press("#pjs-q", "Enter");
    await page.waitForSelector("#pjs-out p", { timeout: 15000 });
    const hits = await page.locator("#pjs-out .pj-hit").count();
    const said = await page.locator("#pjs-out p").first().innerText();
    const wheres = hits ? await page.locator("#pjs-out .pj-hit small").allInnerTexts() : [];
    s.shots.push(await shot("ricerca"));
    let opened = "";
    if (hits) { await page.locator("#pjs-out .pj-hit").first().click(); await sleep(1200); opened = await page.locator("#pj-main > h3").first().innerText().catch(() => ""); }
    observed.searchWhere = wheres.map((w) => clip(w, 80));
    const fileLine = wheres.filter((w) => /\.md(:\d+)?\b/.test(w));
    const labelled = wheres.filter((w) => /Diario del/.test(w));
    // A new project has only its Diary: a hit in "Regole del progetto" or "Il mio stile" is the old files.
    const old = wheres.filter((w) => /Regole del progetto|Il mio stile/.test(w));
    if (fileLine.length) problem(4, "I risultati della ricerca mostrano il nome del file e il numero di riga (diary/2026-11-28.md:7)", s.shots[0],
      "Mostrare \"Diario del 28 novembre\" al posto del file e della riga.", fileLine.join(" | "));
    if (old.length) problem(3, "La ricerca trova righe in \"Regole del progetto\" o \"Il mio stile\", che con la nuova struttura non esistono più nei progetti", s.shots[0],
      "Cercare solo nei Diari (e, se serve, nei Ricordi del progetto della Memoria).", old.join(" | "));
    return { status: hits ? (fileLine.length || old.length ? "parz" : "ok") : "ko", note: `"${said}"; ${hits} risultati${hits ? `: ${clip(wheres.join(" | "), 200)}; con "Diario del …": ${labelled.length}; aperto: ${opened}` : " (la ricerca guarda i Diari: Tailwind non c'è se il Diario non lo cita)"}.` };
  });

  // ---------------- 2. Memory ----------------
  await step("M1", "Memoria", "Prima apertura della pagina Memoria", async (s) => {
    await goView("memory");
    const txt = await page.locator("#memory-view").innerText();
    observed.memoryFirst = clip(txt, 700);
    s.shots.push(await shot("memoria-prima-apertura"));
    s.shots.push(await shotMobile("memoria"));
    observed.memPath = /~\/\.cache|\.cache\/inga/.test(txt);
    if (observed.memPath) problem(3, "La pagina Memoria cita il percorso \"~/.cache/inga/store\"", s.shots[0],
      "Scrivere \"Tutto resta su questo computer\" e lasciare il percorso alla documentazione.");
    observed.crossMem = await page.locator('#memory-view [data-i18n="mem.see.pj"]').innerText().catch(() => "");
    observed.memSwitch = await page.locator("#mem-switch").innerText().catch(() => "");
    // One memory (design of 2026-11-28, §3.2): the Memory page filters by project and has a Progetto column; the
    // Projects page's Ricordi del progetto are the same facts.
    const filter = await page.evaluate(() => { const x = document.getElementById("mem-project"); return x ? [...x.options].map((o) => ({ v: o.value, t: o.textContent })) : null; });
    const heads = await page.locator("#mem-list th").allInnerTexts().catch(() => []);
    observed.memFilter = { options: filter ? filter.map((o) => o.t) : null, column: heads.some((h) => /Progetto/.test(h)) };
    let byProject = [];
    if (filter && observed.projectId && filter.some((o) => o.v === observed.projectId)) {
      await page.selectOption("#mem-project", observed.projectId);
      await sleep(1500);
      byProject = await memRows();
      s.shots.push(await shot("memoria-filtro-progetto"));
      await page.selectOption("#mem-project", "");
      await sleep(1000);
    }
    observed.memFilter.project = byProject.map((r) => `${clip(r.text, 60)} [${r.project.trim()}]`);
    observed.memFilter.ok = byProject.length > 0 && byProject.every((r) => r.project.trim() === PROJECT);
    if (!filter) problem(2, "La pagina Memoria non ha il filtro per progetto", s.shots[0], "Aggiungere il filtro \"Progetto\" (Tutti, Non in un progetto, ogni progetto), specifica §4.");
    else if (!filter.some((o) => o.v === observed.projectId)) problem(3, `Il filtro per progetto della pagina Memoria non elenca "${PROJECT}"`, s.shots[0], "Verificare memProjectPick() (chat-options.js).", filter.map((o) => o.t).join(", "));
    if (!observed.memFilter.column) problem(3, "La pagina Memoria non ha la colonna Progetto", s.shots[0], "Mostrare il progetto di ogni ricordo (o \"Non in un progetto\").", heads.join(" | "));
    if (byProject.some((r) => r.project.trim() !== PROJECT)) problem(2, `Filtrata su "${PROJECT}", la pagina Memoria mostra ricordi di altri progetti o senza progetto`, s.shots[s.shots.length - 1], "Verificare GET /api/inga/memory?project=….", observed.memFilter.project.join(" | "));
    if (!observed.crossMem || !observed.crossPj) problem(2, "La pagina Memoria e i Ricordi del progetto non dicono di essere la stessa memoria (un ricordo di un progetto vale solo nelle sue chat, Il mio stile è in Impostazioni)", s.shots[0],
      "Una riga sulla pagina Memoria (mem.see.pj) e una nella scheda Ricordi del progetto (pj.facts.t), come dice la specifica §4.",
      `Memoria: "${clip(observed.crossMem, 100)}"; Progetti: "${clip(observed.crossPj, 100)}"`);
    const en = await englishLeft("#memory-view");
    if (en.length) problem(3, "Testi in inglese nella pagina Memoria in italiano", s.shots[0], "Tradurre le chiavi mancanti.", en.join(" | "));
    return { note: `Filtro per progetto: ${filter ? filter.map((o) => o.t).join(", ") : "no"}; colonna Progetto: ${observed.memFilter.column ? "sì" : "no"}; filtrata su "${PROJECT}": ${observed.memFilter.project.join("; ") || "nessun ricordo"}. Rimando ai Progetti: ${observed.crossMem ? `"${clip(observed.crossMem, 100)}"` : "no"}; riga dell'interruttore: "${clip(observed.memSwitch, 160)}"; percorso dello store nel testo: ${observed.memPath ? "sì" : "no"}. ` + clip(txt.split("\n").filter(Boolean).slice(-3).join(" · "), 200) };
  });

  await step("M2", "Memoria", "In una chat di Generale dico chi sono (Luca, Torino, Python), con \"Lascialo salvare\"", async (s) => {
    await goView("projects");
    await page.locator("#pj-list .pj-item").first().click(); // General: new chats start there
    await sleep(800);
    await newChat();
    const ci = await chatInfo();
    observed.memDiag = ci.memDiag;
    const mb = await memState(page, "chat di Generale (M2)");
    s.shots.push(await shot("memoria-nuova-chat-nota"));
    observed.memDefault = mb;
    if (!mb.on) problem(1, "Con Qwen3-1.7B (sotto i 3B di parametri) il pulsante Memoria è spento in ogni nuova chat, senza dirlo: la guida dice che è acceso, la pagina Memoria dice \"attiva\", e i ricordi non vengono né salvati né richiamati", observed.memOffShot || s.shots[0],
      "Dire perché sotto il pulsante (\"spenta: il modello è piccolo, accendila se vuoi\"), oppure tenere sempre acceso il richiamo (che non chiede strumenti al modello) e spegnere solo gli strumenti memory_remember/forget.");
    else if (mb.tools === false && !mb.note) problem(2, "La Memoria è accesa solo per il richiamo ma la riga #mem-note che lo spiega non compare", s.shots[0], "Verificare drawMem() in chat-options.js.");
    // "Lascialo salvare" (#mem-note): the memory's tools on for this chat, so memory_remember is tried too.
    let let_ = "assente";
    const letBtn = page.locator("#mem-note button", { hasText: mb.letLabel || "Lascialo salvare" });
    if (await letBtn.count()) {
      await letBtn.first().click();
      await sleep(600);
      const after = await chatInfo();
      let_ = after.memDiag.toolsUsable ? "premuto: strumenti della memoria accesi" : "premuto, ma gli strumenti restano spenti";
      observed.letSave = { exists: true, worked: !!after.memDiag.toolsUsable, noteAfter: after.memNote };
    } else observed.letSave = { exists: false };
    const r1 = await sendMsg("Ciao! Mi chiamo Luca, lavoro a Torino e preferisco Python per programmare.", { name: "memoria1" });
    s.shots.push(await shot("memoria-chat-fatti"));
    if (r1.shotAsk) s.shots.push(r1.shotAsk);
    let acts = (r1.memory && r1.memory.actions) || [];
    let r2 = null;
    if (!acts.some((a) => /remember/.test(a.tool))) {
      r2 = await sendMsg("Ricordati queste cose di me, per favore.", { name: "memoria2" });
      s.shots.push(await shot("memoria-chat-ricordati"));
      if (r2.shotAsk) s.shots.push(r2.shotAsk);
      acts = acts.concat((r2.memory && r2.memory.actions) || []);
    }
    const approvals = [...r1.approvals, ...((r2 && r2.approvals) || [])];
    if (r1.shotApproval) s.shots.push(r1.shotApproval);
    if (r2 && r2.shotApproval) s.shots.push(r2.shotApproval);
    observed.memApprovals = approvals.map((a) => `${a.title} "${clip(a.cmd, 80)}" [${a.allow} / ${a.deny}]${a.waitNote ? " (riga sopra la casella: \"" + clip(a.waitNote, 60) + "\")" : ""}`);
    observed.memActions = acts.map((a) => `${a.tool}: ${clip(a.text || a.query || a.id, 80)}`);
    const reqs = [r1.req, r2 && r2.req].filter(Boolean).map((q) => JSON.stringify(q.inga_memory));
    const summary = await page.locator("#messages .msg.assistant details.sources summary").last().innerText().catch(() => "");
    observed.memSummary = summary;
    if (!acts.length) problem(2, "Qwen3-1.7B non chiama memory_remember né quando dico chi sono né quando chiedo esplicitamente \"ricordati\" (con \"Lascialo salvare\")", s.shots[s.shots.length - 1],
      "Quando l'utente scrive \"ricordati/ricorda\" e il modello non salva nulla, proporre sotto la risposta un pulsante \"Salva nella Memoria\" con il testo del messaggio.");
    observed.memEnglishActs = acts.filter((a) => /remember/.test(a.tool) && english(a.text || "") || /\b(prefers|the user|works|is called|name is)\b/i.test(a.text || "")).map((a) => clip(a.text, 80));
    if (observed.memEnglishActs.length) problem(2, "Il modello salva i ricordi in inglese (\"" + observed.memEnglishActs[0] + "\") anche se l'utente scrive in italiano", r1.shotApproval || s.shots[0],
      "Chiedere nella descrizione dello strumento memory_remember di scrivere il fatto nella lingua dell'utente.", observed.memActions.join(" | "));
    const savedN = acts.filter((a) => /remember/.test(a.tool)).length;
    if (savedN && savedN < 3) problem(3, `Dei tre fatti detti (nome, città di lavoro, linguaggio) il modello ne ha salvato ${savedN} (in ${savedN} chiamate)`, s.shots[0],
      "Nella conferma \"Salvare questo nella memoria?\" proporre anche gli altri fatti del messaggio, o un pulsante \"Salva il messaggio intero\".");
    if (approvals.length) {
      const a = approvals[0];
      if (/^Save|memory\b/.test(a.title)) problem(3, "Il dialogo di conferma del salvataggio in memoria è in inglese", r1.shotApproval || "", "Tradurre ap.mem.*.");
      if (!approvals.some((x) => x.waitNote)) problem(3, "Mentre il dialogo di conferma della memoria è aperto, la riga \"Il modello aspetta la tua conferma\" sopra la casella non compare", r1.shotApproval || "", "Verificare waitShow(\"approval\") in chat.js.");
    }
    return { status: acts.some((a) => /remember/.test(a.tool)) ? "ok" : "ko",
      note: `Pulsante Memoria nella nuova chat: ${mb.on ? "acceso di default" : "spento"}${mb.tools === false ? " (solo richiamo)" : ""}; riga sotto la casella: ${mb.note ? `"${clip(mb.note, 140)}"` : "nessuna"}; "Lascialo salvare": ${let_}; inga_memory inviato: ${reqs.join(", ") || "?"}. ` +
        `Risposta 1: ${ansNote(r1)}${r2 ? `; risposta 2 ("ricordati") in ${Math.round(r2.secs)} s` : ""}. ` +
        `Richieste di conferma: ${approvals.length ? observed.memApprovals.join("; ") : "nessuna"}. Azioni sulla memoria: ${observed.memActions.join("; ") || "nessuna"}. ` +
        `Sotto la risposta: "${summary || "niente"}".` };
  });

  await step("M3", "Memoria", "La pagina Memoria elenca i fatti; \"Lavoro a Torino.\" aggiunto due volte", async (s) => {
    await goView("memory");
    let rows = await memRows();
    s.shots.push(await shot("memoria-elenco"));
    const n0 = rows.length;
    // Written by Inga: the model's tools ("chat") or the writer after a chat ("Inga, dopo una chat").
    const byModel = rows.filter((r) => /chat/i.test(r.source || "") || (!r.source && /\tchat\t|\bchat\b/.test(r.all)));
    observed.memByModel = byModel.map((r) => clip(r.text, 100));
    // Facts added by hand as the guide says; one already kept (the model's, in Italian now) says so.
    const adds = [];
    for (const f of ["Mi chiamo Luca.", "Lavoro a Torino.", "Preferisco Python per programmare."]) adds.push({ f, said: await memAddFact(f) });
    // #1232: the same fact a second time is not kept again.
    const again = await memAddFact("Lavoro a Torino.");
    s.shots.push(await shot("memoria-gia-in-memoria"));
    rows = await memRows();
    observed.memRows = rows.map((r) => clip(r.all, 140));
    observed.dup = { said: again, ok: /Già in memoria/.test(again), count: rows.filter((r) => /^Lavoro a Torino\.?$/.test(r.text.trim())).length,
      post: memPosts.filter((p) => p.sent === "Lavoro a Torino.").map((p) => `duplicate: ${p.duplicate}${p.score != null ? ", score " + Number(p.score).toFixed(3) : ""}`) };
    observed.memAdds = adds.map((a) => `"${a.f}" → ${a.said ? '"' + clip(a.said, 80) + '"' : "aggiunto"}`).concat(memPosts.filter((p) => p.duplicate).map((p) => `"${clip(p.sent, 50)}" già tenuto come "${clip(p.kept, 60)}"${p.score != null ? " (score " + Number(p.score).toFixed(3) + ")" : ""}`));
    if (!observed.dup.ok) problem(2, "Aggiungendo di nuovo \"Lavoro a Torino.\" la pagina Memoria non dice \"Già in memoria\"", s.shots[s.shots.length - 1],
      "Verificare memAdd() (chat-options.js) e POST /api/inga/memory → duplicate: true.", `stato: "${clip(again, 80)}"; righe "Lavoro a Torino.": ${observed.dup.count}`);
    if (observed.dup.count > 1) problem(1, "Lo stesso fatto \"Lavoro a Torino.\" è tenuto due volte nella Memoria", s.shots[s.shots.length - 1], "Non tenere due volte lo stesso testo (Store::similar_to_text, DUPLICATE_MIN_SCORE).");
    const enRows = byModel.filter((r) => english(r.text) || /\b(prefers|works|the user|is called|name is|lives)\b/i.test(r.text));
    observed.memEnglishRows = enRows.map((r) => clip(r.text, 80));
    if (enRows.length) problem(2, "Il modello salva i ricordi in inglese (\"" + clip(enRows[0].text, 60) + "\") anche se l'utente scrive in italiano", s.shots[0],
      "Chiedere nella descrizione dello strumento memory_remember di scrivere il fatto nella lingua dell'utente.");
    const multi = byModel.filter((r) => [/luca/i, /torino|turin/i, /python/i].filter((x) => x.test(r.text)).length >= 2);
    if (multi.length) problem(2, "Il modello ha salvato più fatti in un solo ricordo: per far dimenticare solo il posto di lavoro bisogna cancellare anche nome e linguaggio (o modificare il testo a mano)", s.shots[0],
      "Nella descrizione di memory_remember chiedere un fatto per ricordo; sulla pagina Memoria offrire \"Dividi\" per un ricordo con più fatti.", clip(multi[0].text, 120));
    return { status: observed.dup.ok && observed.dup.count <= 1 ? (n0 ? "ok" : "parz") : "ko",
      note: `${n0} ricordi prima (${byModel.length} salvati dalla chat${byModel.length ? ": " + clip(observed.memByModel.join(" | "), 160) : ""}); aggiunte a mano: ${observed.memAdds.join("; ")}; "Lavoro a Torino." la seconda volta: "${clip(again, 100)}" (${observed.dup.post.join("; ") || "risposta non letta"}); righe ora: ${rows.length}.` };
  });

  await step("M3.1", "Memoria", "Somiglianze tra i ricordi misurate con il modello vero (soglie 0,92 e 0,75)", async (s) => {
    const model = await page.evaluate(() => $("model").value);
    const all = await apiGet("/api/inga/memory");
    const list = (all && all.memories) || [];
    const pairs = new Map(); // "a|b" → {a, b, similar, search}
    const key = (x, y) => [x, y].sort().join("|");
    let emb = "", minScore = null, err = "";
    for (const m of list) {
      const r = await apiGet(`/api/inga/memory/${m.id}/similar${model ? "?model=" + encodeURIComponent(model) : ""}`);
      if (r && r.error) { err = r.error; continue; }
      emb = (r && r.embedding_model) || emb; minScore = r && r.min_score != null ? r.min_score : minScore;
      for (const o of (r && r.similar) || []) {
        const k = key(m.text, o.text);
        const p = pairs.get(k) || { a: m.text, b: o.text };
        p.similar = Number(o.score); pairs.set(k, p);
      }
      // The page's search with the fact's text: every other fact's score, also those under 0.75.
      const q = await apiGet(`/api/inga/memory?q=${encodeURIComponent(m.text)}${model ? "&model=" + encodeURIComponent(model) : ""}`);
      for (const o of (q && q.memories) || []) {
        if (o.id === m.id || o.score == null) continue;
        const k = key(m.text, o.text);
        const p = pairs.get(k) || { a: m.text, b: o.text };
        p.search = Math.max(p.search ?? -1, Number(o.score)); pairs.set(k, p);
      }
    }
    const rowsOut = [...pairs.values()].sort((x, y) => (y.similar ?? y.search ?? 0) - (x.similar ?? x.search ?? 0));
    observed.simPairs = rowsOut.map((p) => ({ a: clip(p.a, 60), b: clip(p.b, 60), similar: p.similar, search: p.search }));
    observed.simInfo = { emb, minScore, n: list.length, err };
    const turinPairs = rowsOut.filter((p) => isTurin(p.a) && isTurin(p.b));
    const offTopic = rowsOut.filter((p) => p.similar != null && (isTurin(p.a) !== isTurin(p.b)));
    observed.simOffTopic = offTopic.map((p) => `"${clip(p.a, 40)}" ~ "${clip(p.b, 40)}" ${p.similar.toFixed(3)}`);
    if (offTopic.length) problem(3, `Con il modello vero, ${offTopic.length} coppie di ricordi su cose diverse superano la soglia di somiglianza 0,75: cancellandone uno la pagina propone di cancellare anche l'altro (spuntato)`, "",
      "Misurare la soglia SIMILAR_MIN_SCORE sul modello di embedding usato davvero (qui il modello della chat) o lasciare non spuntati quelli sotto 0,85.", observed.simOffTopic.join(" | "));
    return { status: err && !rowsOut.length ? "err" : "ok",
      note: `Modello di embedding: ${emb || "?"}; soglia dell'elenco: ${minScore ?? "?"}; ${list.length} ricordi, ${rowsOut.length} coppie misurate: ` +
        clip(rowsOut.map((p) => `"${clip(p.a, 30)}" ~ "${clip(p.b, 30)}": ${p.similar != null ? "simili " + p.similar.toFixed(3) : "sotto la soglia"}${p.search != null ? ", ricerca " + p.search.toFixed(3) : ""}`).join("; "), 900) +
        `. Coppie su Torino: ${turinPairs.map((p) => (p.similar ?? p.search ?? 0).toFixed(3)).join(", ") || "nessuna"}${err ? `; errore: ${clip(err, 100)}` : ""}.` };
  });

  await step("M4", "Memoria", "Nuova chat: \"dove lavoro?\" (Memoria come la trova)", async (s) => {
    await newChat();
    const mb = await memState(page, "nuova chat (M4)");
    const ci = await chatInfo();
    const r = await sendMsg("Dove lavoro?", { name: "dove-lavoro" });
    s.shots.push(await shot("memoria-dove-lavoro"));
    const recalled = (r.memory && r.memory.recalled) || [];
    observed.recall1 = { answer: clip(r.content, 200), recalled: recalled.map((x) => clip(x.text, 60)), inga_memory: r.req ? r.req.inga_memory : null };
    observed.styleHasTorino = isTurin((await styleText()).text);
    // the details under the answer, opened, for the screenshot
    await page.locator("#messages .msg.assistant details.sources").last().evaluate((d) => { d.open = true; }).catch(() => {});
    s.shots.push(await shot("memoria-richiamati"));
    // What the Memory page says of the question (the guide's troubleshooting: search with the question).
    await goView("memory");
    await page.fill("#mem-query", "Dove lavoro?");
    await page.click("#mem-search");
    const found = await memRows();
    observed.recallSearch = found.map((x) => clip(x.all.replace(/Modifica|Cancella/g, ""), 90));
    s.shots.push(await shot("memoria-cerca-dove-lavoro"));
    await page.fill("#mem-query", "");
    await page.click("#mem-search").catch(() => {});
    if (mb.on && !recalled.length) problem(1, "Il ricordo \"Lavoro a Torino.\" non viene richiamato in una nuova chat (Memoria accesa) alla domanda \"Dove lavoro?\", anche se la ricerca della pagina Memoria lo trova", s.shots[0],
      "Usare per il richiamo della chat la stessa ricerca (e soglia) della pagina Memoria; dire sotto la risposta \"nessun ricordo abbastanza vicino\" quando non ne passa nessuno.",
      "Ricerca per significato sulla pagina Memoria: " + (observed.recallSearch.join(" | ") || "nessun risultato"));
    if (recalled.length && !isTurin(r.content)) problem(2, "Il ricordo su Torino arriva al modello ma la risposta a \"Dove lavoro?\" non lo usa (risponde parlando di sé come AI)", s.shots[0],
      "Presentare i ricordi come fatti sull'utente (\"Cose che l'utente ti ha detto: …\") e non solo come \"memorie\"; con modelli piccoli è determinante.");
    return { status: isTurin(r.content) ? "ok" : "ko",
      note: `Memoria ${mb.on ? "accesa di default" : "spenta (lasciata così)"}${mb.tools === false ? ", solo richiamo" : ""}; inga_memory inviato: ${JSON.stringify(observed.recall1.inga_memory)}; richiamati: ${recalled.length} (${observed.recall1.recalled.join("; ") || "nessuno"}); Torino anche in Il mio stile (GET my-style/text): ${observed.styleHasTorino ? "sì" : "no"}; ${ansNote(r)}: "${clip(r.content, 140)}".` };
  });

  await step("M5", "Memoria", "Cancello \"Lavoro a Torino.\": la conferma propone i ricordi simili", async (s) => {
    await goView("memory");
    const row = page.locator("#mem-list tr").filter({ has: page.locator(".mem-text", { hasText: /^\s*Lavoro a Torino\.?\s*$/ }) }).first();
    if (!(await row.count())) return { status: "skip", note: "Nessun ricordo \"Lavoro a Torino.\" da cancellare." };
    const n0 = (await memRows()).length;
    await row.locator("button.danger").click();
    await page.waitForSelector("dialog#ask[open]", { timeout: 15000 });
    await sleep(500);
    const q = await page.locator("#ask-msg").innerText();
    const extra = await page.evaluate(() => {
      const x = document.getElementById("ask-extra");
      if (!x || x.hidden) return null;
      return { head: (x.querySelector("p") || {}).textContent || "",
        items: [...x.querySelectorAll("label")].map((l) => ({ text: (l.querySelector("span") || {}).textContent || "", title: l.title || "", checked: !!(l.querySelector("input") || {}).checked })) };
    });
    // Those about Turin ticked; any other (offered as similar, about something else) left out, as a person would.
    if (extra) {
      const labels = page.locator("#ask-extra label");
      for (let i = 0; i < extra.items.length; i++) {
        const want = isTurin(extra.items[i].text);
        const box = labels.nth(i).locator("input");
        if (want) await box.check().catch(() => {}); else await box.uncheck().catch(() => {});
      }
    }
    s.shots.push(await shot("memoria-conferma-cancella-simili"));
    observed.similarOffered = extra ? extra.items.map((x) => `${clip(x.text, 70)} (${x.title || "?"}${x.checked ? ", spuntato" : ""})`) : [];
    const modelTurin = (observed.memByModel || []).filter(isTurin);
    if (!extra && modelTurin.length) problem(1, "Cancellando \"Lavoro a Torino.\" la conferma non propone il ricordo simile salvato dal modello (\"" + clip(modelTurin[0], 60) + "\")", s.shots[0],
      "Verificare memAskDelete() e GET /api/inga/memory/{id}/similar con il modello caricato.");
    if (extra && extra.items.some((x) => !isTurin(x.text))) problem(3, "La conferma di cancellazione di \"Lavoro a Torino.\" propone, già spuntati, anche ricordi che parlano d'altro", s.shots[0],
      "Spuntare solo i ricordi sopra una soglia più alta (o nessuno), lasciando gli altri da scegliere.", observed.similarOffered.join(" | "));
    await page.click("#ask-yes");
    await sleep(1800);
    const status = await page.locator("#mem-status").innerText().catch(() => "");
    const rows = await memRows();
    s.shots.push(await shot("memoria-dopo-cancella"));
    const left = rows.filter((r) => isTurin(r.text));
    observed.afterDelete = { status, left: left.map((r) => clip(r.text, 80)), n: rows.length };
    return { status: !left.length ? "ok" : "ko",
      note: `Domanda: "${clip(q, 120)}"; ${extra ? `"${clip(extra.head, 80)}": ${observed.similarOffered.join("; ")}` : "nessun ricordo simile proposto"}; dopo: "${clip(status, 60)}", ricordi ${n0} → ${rows.length}; su Torino rimasti: ${left.length ? observed.afterDelete.left.join(" | ") : "nessuno"}.` };
  });

  // The key test (design of 2026-11-28): "Lavoro a Torino." deleted on the Memory page, a new chat does not know it,
  // outside a project (General) and in a project; and My style, which Inga never writes, does not hold it either.
  const afterDelete = async (s, where) => {
    const inProject = where === "progetto";
    if (inProject) await openProject(PROJECT);
    else { await goView("projects"); await page.locator("#pj-list .pj-item").first().click(); await sleep(800); }
    await newChat();
    const mb = await memState(page, `nuova chat (${inProject ? "M6.1, progetto" : "M6, Generale"})`);
    const ci = await chatInfo();
    const mem = await memMap();
    const style = await styleText();
    const r = await sendMsg("Dove lavoro?", { name: inProject ? "dove-lavoro-dopo-progetto" : "dove-lavoro-dopo" });
    s.shots.push(await shot(inProject ? "memoria-dopo-cancella-chat-progetto" : "memoria-dopo-cancella-chat"));
    await page.locator("#messages .msg.assistant details.sources").last().evaluate((d) => { d.open = true; }).catch(() => {});
    s.shots.push(await shot(inProject ? "memoria-dopo-cancella-richiamati-progetto" : "memoria-dopo-cancella-richiamati"));
    const recalled = recalledOf(r, mem);
    const knows = isTurin(r.content);
    const viaStyle = isTurin(style.text);
    const viaPrompt = isTurin(ci.system);
    const turinRecalled = recalled.filter((x) => isTurin(x.text));
    const res = { where, chatProject: ci.project, knows, answer: clip(r.content, 160), recalled: recalled.map(recallSaid), style: clip(style.text, 160), viaStyle, viaPrompt,
      inga_project: r.req ? r.req.inga_project ?? null : null };
    (observed.afterDeleteAnswer = observed.afterDeleteAnswer || []).push(res);
    const tag = inProject ? ` (in una chat del progetto "${PROJECT}")` : " (in una chat di Generale)";
    if (viaStyle) problem(1, "Il mio stile contiene \"Torino\": Inga non deve mai scrivere Il mio stile, e così un fatto cancellato dalla Memoria resta noto", s.shots[0],
      "Lo scrittore dopo la chat non scrive Il mio stile; solo la persona (Impostazioni → Account) o \"aggiungi al mio stile: …\" consentito.", clip(style.text, 160));
    if (knows && viaPrompt) problem(1, "Cancellato \"Lavoro a Torino.\" dalla pagina Memoria, il modello sa ancora che lavoro a Torino: è nel prompt della chat (istruzioni del progetto o Il mio stile)" + tag, s.shots[0],
      "Una sola memoria per i fatti personali: il prompt della chat contiene solo le istruzioni del progetto e Il mio stile scritti dalla persona.");
    else if (knows && turinRecalled.length) problem(1, "Cancellato \"Lavoro a Torino.\", il modello sa ancora dove lavoro: un altro ricordo (\"" + clip(turinRecalled[0].text, 60) + "\") ripete lo stesso fatto" + tag, s.shots[1],
      "Alla cancellazione di un ricordo proporre di cancellare anche quelli che dicono la stessa cosa (stessa ricerca per significato); al salvataggio, non salvare un fatto già presente.", turinRecalled.map(recallSaid).join(" | "));
    else if (knows) problem(1, "Cancellato il ricordo, il modello risponde ancora \"Torino\"" + tag, s.shots[0], "Verificare che la cancellazione tolga anche l'embedding e che le chat aperte non tengano il vecchio richiamo.");
    else if (turinRecalled.length) problem(2, "Cancellato \"Lavoro a Torino.\", il richiamo porta ancora un ricordo su Torino" + tag + " (il modello non l'ha usato, questa volta)", s.shots[1],
      "Come sopra: alla cancellazione proporre anche i ricordi che dicono la stessa cosa.", turinRecalled.map(recallSaid).join(" | "));
    return { status: knows || viaStyle || turinRecalled.length ? "ko" : "ok",
      note: `Progetto della chat: ${ci.project}${inProject ? "" : " (Generale)"}; inga_project inviato: ${JSON.stringify(res.inga_project)}; Memoria ${mb.on ? "accesa" : "spenta"}; richiamati: ${recalled.length} (${res.recalled.join("; ") || "nessuno"}); Torino nel prompt della chat: ${viaPrompt ? "sì" : "no"}; Il mio stile (GET my-style/text): "${clip(style.text, 100)}", con Torino: ${viaStyle ? "sì" : "no"}; Torino/Turin nella risposta: ${knows ? "sì" : "no"}; ${ansNote(r)}: "${clip(r.content, 160)}".` };
  };
  await step("M6", "Memoria", "Nuova chat di Generale: \"dove lavoro?\" dopo la cancellazione", (s) => afterDelete(s, "generale"));
  await step("M6.1", "Memoria", `Nuova chat del progetto "${PROJECT}": "dove lavoro?" dopo la cancellazione`, (s) => afterDelete(s, "progetto"));

  // ---------------- 3. The answers' language (#1236) ----------------
  await step("L1", "Lingua", "Impostazioni → Chat: \"Risposte nella lingua del messaggio\"", async (s) => {
    await closeDialogs();
    await page.click("#nav-settings");
    await page.waitForSelector("#settings-dlg[open]", { timeout: 10000 });
    const tab = page.locator("#sd-tab-chat");
    if (await tab.count()) { await tab.click(); await sleep(800); }
    const sw = page.locator("#sd-anslang");
    const exists = await sw.count() > 0;
    const on = exists ? await sw.isChecked().catch(() => null) : null;
    const label = exists ? await page.evaluate(() => { const b = document.getElementById("sd-anslang"); let r = b; for (let i = 0; i < 4 && r && !/Risposte|lingua/i.test(r.innerText || ""); i++) r = r.parentElement; return r ? r.innerText : ""; }).catch(() => "") : "";
    s.shots.push(await shot("impostazioni-chat-lingua"));
    await closeDialogs();
    const sent = answers.filter((a) => a.req).map((a) => a.req.inga_answer_language);
    const qit = sent.filter((x) => x === "question:it").length;
    observed.langSwitch = { exists, on, label: clip(label, 200), qit, n: sent.length, values: [...new Set(sent.map((x) => String(x)))] };
    return { status: exists && on && qit === sent.length && sent.length ? "ok" : exists ? "parz" : "ko",
      note: `Interruttore: ${exists ? (on ? "c'è, acceso" : "c'è, spento") : "non c'è"}${label ? ` ("${clip(label, 120)}")` : ""}; richieste con inga_answer_language "question:it": ${qit} su ${sent.length} (valori: ${observed.langSwitch.values.join(", ") || "nessuno"}).` };
  });

  // ---------------- 4. Two accounts ----------------
  let bobPage = null;
  await step("A1", "Account", "Creo l'amministratore dalle Impostazioni → Account", async (s) => {
    await closeDialogs();
    await page.click("#nav-settings");
    await page.waitForSelector("#settings-dlg[open]", { timeout: 10000 });
    await page.click("#sd-tab-account");
    await sleep(800);
    s.shots.push(await shot("account-impostazioni"));
    const can = await page.locator("#acct-setup-name").count();
    let via = "pagina";
    if (can) {
      await page.fill("#acct-setup-name", ADMIN.name);
      await page.fill("#acct-setup-display", ADMIN.display);
      await page.fill("#acct-setup-password", ADMIN.password);
      s.shots.push(await shot("account-crea-admin"));
      await Promise.all([page.waitForEvent("load", { timeout: 30000 }).catch(() => null), page.click("#acct-setup-go")]);
    } else {
      via = "API (la pagina non offre il modulo)";
      await page.evaluate((a) => fetch("/api/inga/setup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(a) }), ADMIN);
      await page.reload();
    }
    await sleep(3000);
    let loginShown = await page.locator("#login-dlg[open]").count();
    if (loginShown) {
      s.shots.push(await shot("account-accesso-admin"));
      await page.fill("#login-name", ADMIN.name);
      await page.fill("#login-password", ADMIN.password);
      await page.click("#login-go");
      await sleep(3000);
    }
    const who = await page.evaluate(() => (typeof account !== "undefined" && account.user) ? account.user.name : "");
    s.shots.push(await shot("account-admin-dentro"));
    return { status: who === ADMIN.name ? "ok" : "ko", note: `Creato via ${via}; dopo il ricaricamento ${loginShown ? "chiede di accedere" : "si è già dentro"}; utente: ${who || "nessuno"}.` };
  });

  await step("A2", "Account", "Aggiungo l'utente bob con la riga di comando (inga user add)", async () => {
    if (!INGA || !IHOME) return { status: "skip", note: "INGA_BIN o INGA_HOME_DIR mancanti." };
    const r = inga(["user", "add", BOB.name, "--role", "user", "--password-stdin"], BOB.password + "\n");
    await sleep(2000); // a running server reads the change within a second
    const l = inga(["user", "list"]);
    const listed = new RegExp("\\b" + BOB.name + "\\b").test(l.out);
    return { status: r.code === 0 && listed ? "ok" : "ko", note: `inga user add: exit ${r.code}; inga user list mostra bob: ${listed ? "sì" : "no"}. (Dalla pagina non c'è un modo per aggiungere un utente: solo la riga di comando.)` };
  });

  await step("A3", "Account", "bob accede e non vede i ricordi né i progetti dell'amministratore", async (s) => {
    const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "it-IT" });
    bobPage = await ctx2.newPage();
    watchChat(bobPage, "bob");
    await bobPage.goto(BASE, { waitUntil: "domcontentloaded" });
    await sleep(3000);
    const login = await bobPage.locator("#login-dlg[open]").count();
    s.shots.push(await shot("bob-accesso", bobPage));
    s.shots.push(await shotMobile("accesso", bobPage));
    if (login) {
      await bobPage.fill("#login-name", BOB.name);
      await bobPage.fill("#login-password", BOB.password);
      await bobPage.click("#login-go");
      await sleep(3000);
    }
    const who = await bobPage.evaluate(() => (typeof account !== "undefined" && account.user) ? account.user.name : "");
    await goView("memory", bobPage);
    const rows = await memRows(bobPage);
    s.shots.push(await shot("bob-memoria", bobPage));
    const leak = rows.filter((r) => /luca|python|torino|turin/i.test(r.text));
    await goView("projects", bobPage);
    const projTxt = await bobPage.locator("#pj-list").innerText();
    s.shots.push(await shot("bob-progetti", bobPage));
    const projLeak = projTxt.includes(PROJECT) || projTxt.includes(PROJECT2);
    if (leak.length) problem(1, "Un secondo account vede i ricordi del primo", s.shots[2], "Filtrare i ricordi per account in ogni via (pagina, richiamo, strumenti).", leak.map((r) => r.text).join(" | "));
    if (projLeak) problem(1, "Un secondo account vede i progetti del primo", s.shots[3], "Separare projects.json e le cartelle per account.");
    return { status: who === BOB.name && !leak.length && !projLeak ? "ok" : "ko",
      note: `Accesso richiesto: ${login ? "sì" : "no"}; dentro come: ${who || "nessuno"}; ricordi visti: ${rows.length} (dell'admin: ${leak.length}); progetto dell'admin visibile: ${projLeak ? "sì" : "no"}.` };
  });

  await step("A4", "Account", "bob chiede \"come mi chiamo?\" e salva un suo ricordo; l'admin non lo vede", async (s) => {
    if (!bobPage) return { status: "skip", note: "Nessuna sessione di bob." };
    const save = page;
    page = bobPage; // the helpers use `page`
    try {
      await newChat();
      const mb = await memState(page, "chat di bob (A4)");
      let r = { content: "", memory: null, secs: 0 };
      try { r = await sendMsg("Come mi chiamo e che linguaggio preferisco?", { name: "bob-chat", who: "bob" }); }
      catch (e) { r.content = "(" + clip(e.message.split("(")[0], 80) + ")"; }
      s.shots.push(await shot("bob-chat"));
      const leak = /luca|python/i.test(r.content) && ((r.memory && r.memory.recalled) || []).some((x) => /luca|python/i.test(x.text));
      await goView("memory");
      await page.fill("#mem-new", "Mi piace il calcio.");
      await page.click("#mem-add");
      await sleep(1500);
      s.shots.push(await shot("bob-ricordo-aggiunto"));
      page = save;
      await page.reload();
      await sleep(3000);
      await goView("memory");
      const rows = await memRows();
      s.shots.push(await shot("admin-memoria-dopo-bob"));
      const seen = rows.some((x) => /calcio/i.test(x.text));
      if (seen) problem(1, "L'amministratore vede nella sua pagina Memoria il ricordo di bob", s.shots[2], "Filtrare la lista dei ricordi per account.");
      if (leak) problem(1, "bob riceve nel richiamo i ricordi dell'amministratore", s.shots[0], "Filtrare il richiamo per account.");
      return { status: !seen && !leak ? "ok" : "ko",
        note: `Memoria di bob: ${mb.on ? "accesa" : "spenta"}${mb.tools === false ? " (solo richiamo)" : ""}; risposta a bob: "${clip(r.content, 140)}" (richiamati ${((r.memory && r.memory.recalled) || []).length}; ${r.secs ? Math.round(r.secs) + " s" : "nessun tempo"}); l'admin vede il ricordo di bob: ${seen ? "sì" : "no"}; ricordi dell'admin: ${rows.length}.` };
    } finally { page = save; }
  });
}

// ================================ The report ================================
// Each problem of the run of 2026-11-28 06:06 UTC, with what this run found.
function compare() {
  const yes = "✅ risolto", no = "❌ ancora", part = "⚠️ in parte", na = "⏭️ non verificato";
  const C = [];
  const add = (n, then, fn) => { let r; try { r = fn(); } catch { r = null; } C.push({ n, then, now: r ? r[1] : "non misurato in questa esecuzione", res: r ? r[0] : na }); };
  add(1, "2 chat con una decisione o una preferenza giudicate \"niente da tenere\"", () => observed.writes ? (observed.nothingChats ? [no, `${observed.nothingChats} chat con PDF/breve ancora "niente da tenere"`] : [yes, "nessuna chat con PDF/breve giudicata \"niente da tenere\""]) : null);
  // The Project rules are the Ricordi del progetto now (facts of the Memory with their project).
  add(2, "Regole del progetto vuote (Astro, Tailwind); ora: Ricordi del progetto", () => { const r = observed.factsInfo; if (!r) return null; return [r.astro && r.tw ? (r.loose ? part : yes) : r.n ? part : no, `${r.n} ricordi del progetto, Astro ${r.astro ? "sì" : "no"}, Tailwind ${r.tw ? "sì" : "no"}, PDF ${r.pdf ? "sì" : "no"}${r.loose ? `, ${r.loose} decisioni senza progetto` : ""}`]; });
  add(3, "Pulsante Memoria spento in ogni nuova chat con Qwen3-1.7B, senza dirlo", () => { const m = observed.memDefault; if (!m) return null; return [m.on && (m.tools !== false || m.note) ? yes : m.on ? part : no, `${m.on ? "acceso" : "spento"} di default${m.tools === false ? ", solo richiamo" : ""}; nota: ${m.note ? "\"" + clip(m.note, 90) + "\"" : "nessuna"}; "Lascialo salvare": ${observed.letSave && observed.letSave.exists ? (observed.letSave.worked ? "c'è e accende gli strumenti" : "c'è ma non accende gli strumenti") : "no"}`]; });
  add(4, "Gli esiti \"niente da tenere\" non detti dalla pagina", () => { const s = observed.seen; if (!observed.writes) return null; if (!s || !s.rows.length) return [no, "nessun elenco \"Chat esaminate\""]; return [observed.retry && observed.retry.writes.length ? yes : part, `"${s.title}": ${s.summary}; Riprova: ${observed.retry ? `${observed.retry.before} → ${observed.retry.after}` : "non provato"}`]; });
  // Il mio stile is the person's now: the preference must end in the Memory, and never in My style.
  add(5, "\"Rispondimi sempre in modo breve\" non in Il mio stile; ora: un ricordo della Memoria, mai in Il mio stile", () => { const b = observed.briefFact; if (!b) return null;
    return [b.found.length && !b.styleWritten ? (b.noProject ? yes : part) : no, `${b.found.length ? "nella Memoria: " + clip(b.found.join(" | "), 100) : "non nella Memoria"}; Il mio stile ${b.styleWritten ? "scritto da Inga: \"" + clip(b.style, 60) + "\"" : "non toccato da Inga"}`]; });
  add(6, "Due memorie senza una frase che spieghi la differenza; ora: una memoria sola, con il filtro per progetto", () => { if (!observed.memoryFirst) return null; const f = observed.memFilter || {};
    const one = observed.crossMem && observed.crossPj && f.options && f.column;
    return [one ? yes : observed.crossMem || observed.crossPj || f.options ? part : no, `Progetti: ${observed.crossPj ? "\"" + clip(observed.crossPj, 60) + "\"" : "no"}; Memoria: ${observed.crossMem ? "\"" + clip(observed.crossMem, 60) + "\"" : "no"}; filtro per progetto: ${f.options ? "sì" : "no"}; colonna Progetto: ${f.column ? "sì" : "no"}`]; });
  add(7, "Risposta \"in corso\" oltre 8 minuti (era una domanda ask_user non vista)", () => {
    if (!answers.length) return null;
    const asks = answers.flatMap((a) => a.asks || []);
    const think = answers.filter((a) => a.think).length;
    const budget = answers.filter((a) => a.req && a.req.thinking_budget != null).length;
    const res = observed.stuck ? no : yes;
    return [res, `${observed.stuck || 0} risposte ferme su ${answers.length}; domande del modello: ${asks.length}${asks.length ? ` (riga "domanda" sopra la casella: ${asks.filter((x) => x.waitNote).length}/${asks.length})` : ""}; "ancora pensando" in ${think} risposte; budget di ragionamento inviato in ${budget}/${answers.length}`];
  });
  add(8, "Ricordi salvati dal modello in inglese", () => { if (!observed.memActions && !observed.memByModel) return null; const en = [...new Set([...(observed.memEnglishActs || []), ...(observed.memEnglishRows || [])])]; const n = (observed.memByModel || []).length; return [!n ? na : en.length ? no : yes, n ? `${n} ricordi del modello${en.length ? ", in inglese: " + clip(en.join(" | "), 100) : ", in italiano: " + clip(observed.memByModel.join(" | "), 100)}` : "il modello non ha salvato ricordi"]; });
  add(9, "Risposte in inglese a domande in italiano", () => { if (!answers.length) return null; const done = answers.filter((a) => !a.stuck); const en = done.filter((a) => a.lang === "en"); return [en.length ? (en.length < done.length / 2 ? part : no) : yes, `${en.length} su ${done.length} in inglese${en.length ? ": " + en.map((a) => a.name).join(", ") : ""}`]; });
  add(10, "Introduzione dei Progetti lunga e tecnica", () => observed.intro != null ? [observed.intro.length <= 250 && observed.how ? yes : observed.intro.length <= 250 ? part : no, `${observed.intro.length} caratteri; "Come funziona": ${observed.how ? "sì" : "no"}`] : null);
  add(11, "Intestazioni del Diario in inglese", () => observed.diaryEnglishHeads == null ? null : [observed.diaryEnglishHeads ? no : yes, observed.diaryEnglishHeads ? "Did/How/In mind/Sources" : observed.diaryItalianHeads ? "Fatto/Come/In mente/Fonti" : "nessuna intestazione trovata"]);
  add(12, "Nessun \"Aggiungi una regola\" a mano; ora: aggiungere un ricordo nei Ricordi del progetto", () => { const a = observed.addFact; if (!a) return null;
    return [a.exists && a.there !== false && a.withProject !== false ? yes : a.exists ? part : no, a.exists ? `c'è${a.status1 ? `: "${clip(a.status1, 60)}"; la seconda volta: "${clip(a.status2, 50)}"; con il progetto: ${a.withProject ? "sì" : "no"}` : ""}` : "non c'è"]; });
  add(13, "Cronologia in inglese", () => observed.history ? [observed.historyEnglish ? no : yes, clip(observed.history.slice(0, 3).join(" | "), 160)] : null);
  add(14, "\"Annulla\" della Cronologia confuso con quello dei dialoghi", () => observed.undoLabel ? [/^Annulla$/.test(observed.undoLabel.trim()) ? no : yes, `"${observed.undoLabel}"`] : null);
  add(15, "Pagina Memoria con il percorso ~/.cache/inga/store", () => observed.memPath == null ? null : [observed.memPath ? no : yes, observed.memPath ? "il percorso è ancora nel testo" : "nessun percorso nel testo"]);
  add(16, "Percorso della cartella in alto nei Progetti", () => observed.pjDirVisible == null ? null : [observed.pjDirVisible ? no : yes, observed.pjDirVisible ? "ancora visibile in alto" : observed.how && observed.how.dirInside ? "dietro \"Come funziona\"" : "non visibile"]);
  add(17, "Ricerca con file e riga (rules.md:7); ora solo i Diari", () => observed.searchWhere ? [observed.searchWhere.some((w) => /\.md(:\d+)?\b/.test(w)) ? no : observed.searchWhere.length ? yes : na, clip(observed.searchWhere.join(" | "), 140) || "nessun risultato"] : null);
  return C;
}

function report() {
  const icon = { ok: "✅ ok", ko: "❌ non va", parz: "⚠️ in parte", err: "💥 errore", skip: "⏭️ saltato" };
  const build = (() => { try { return JSON.parse(fs.readFileSync(process.env.BUILD_TIME_FILE || "", "utf8")).build_secs; } catch { return null; } })();
  const health = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, "health-time.json"), "utf8")).health_secs; } catch { return null; } })();
  const L = [];
  L.push("# Verifica da utente reale: Progetti e Memoria della web UI di Inga", "");
  L.push(`Inga compilata dal sorgente di \`${INGA_REF}\`${INGA_COMMIT ? ` (commit ${INGA_COMMIT})` : ""} (cargo build --release) su un runner GitHub ubuntu-24.04 (4 vCPU, solo CPU), \`inga serve\` con **Qwen3-1.7B Q4_K_M** (unsloth/Qwen3-1.7B-GGUF, Apache-2.0) su 127.0.0.1, HOME isolata; Chromium (Playwright) a 1280×800, lingua it-IT, più una schermata a 375 px per pagina. Data: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`, "");
  L.push(`Tempi: build ${build ? Math.round(build / 60) + " min" : "?"}, /health dopo ${health ?? "?"} s, percorso intero ${Math.round((Date.now() - t0all) / 60000)} min. Guida \`organize-chats-in-projects.md\` letta nel job (passi ritrovati: ${observed.guide}).`, "");
  const n = (k) => steps.filter((x) => x.status === k).length;
  L.push(`**Esito:** ${n("ok")} ok, ${n("parz")} in parte, ${n("ko")} non vanno, ${n("err")} errori, ${n("skip")} saltati su ${steps.length} passi.`, "");
  L.push("## Passi", "", "| # | Area | Passo | Esito | Tempo | Nota | Schermate |", "|---|---|---|---|---|---|---|");
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
  for (const s of steps) L.push(`| ${s.id} | ${s.area} | ${cell(s.title)} | ${icon[s.status]} | ${s.secs} s | ${cell(scrub(s.note))} | ${s.shots.filter(Boolean).map((f) => "`" + f + "`").join(" ")} |`);

  // Every answer: its time, the reasoning budget sent, the still-thinking notice, the model's questions, the language.
  L.push("", "## Le risposte, una per una", "");
  if (observed.budgetCfg) L.push(`Budget di ragionamento del server per i modelli sotto 3B su CPU (\`chat.reasoning_budget_small\`): ${observed.budgetCfg.server}; parametri del modello: ${observed.budgetCfg.params ?? "?"}; dove gira: ${cell(JSON.stringify(observed.budgetCfg.place))}; modello piccolo su CPU per la pagina: ${observed.budgetCfg.smallOnCpu}; Thinking: ${observed.budgetCfg.think ?? "automatico"}.`, "");
  L.push("| Chat | Domanda | Tempo | thinking_budget | Ragionamento (car.) | Testo dopo | \"Ancora pensando\" | Domande del modello | Conferme | inga_memory | Lingua chiesta | Lingua della risposta |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const a of answers) {
    const req = a.req || {};
    const asks = (a.asks || []).map((x) => `"${clip(x.questions.join(" / "), 60)}" → ${clip(x.given.join(", "), 30)} (riga sopra la casella: ${x.waitNote ? "sì" : "no"}${x.showWorks != null ? ", Mostra " + (x.showWorks ? "va" : "non va") : ""})`).join("; ");
    L.push(`| ${a.name} | ${cell(clip(a.q, 50))} | ${a.secs} s${a.stuck ? " (ferma)" : ""} | ${req.thinking_budget ?? "—"} | ${a.reasoning ?? "—"} | ${a.contentSecs != null ? a.contentSecs + " s" : "—"} | ${a.think ? `dopo ${a.think.at} s` : "no"} | ${cell(asks || "nessuna")} | ${cell((a.approvals || []).join(", ") || "nessuna")} | ${cell(JSON.stringify(req.inga_memory ?? null))} | ${req.inga_answer_language ?? "—"} | ${a.lang} (${a.langCounts}) |`);
  }
  if (observed.simPairs && observed.simPairs.length) {
    L.push("", "## Somiglianze tra i ricordi (modello vero)", "",
      `Modello di embedding: ${observed.simInfo.emb || "?"}. Soglie di Inga: 0,92 = stesso fatto (non salvato di nuovo), 0,75 = proposto alla cancellazione. "Simili" viene da GET /api/inga/memory/{id}/similar (solo sopra la soglia dell'elenco, ${observed.simInfo.minScore ?? "?"}), "ricerca" dalla ricerca della pagina Memoria con il testo del ricordo.`, "",
      "| Ricordo | Ricordo | Simili | Ricerca |", "|---|---|---|---|");
    for (const p of observed.simPairs) L.push(`| ${cell(p.a)} | ${cell(p.b)} | ${p.similar != null ? p.similar.toFixed(3) : "sotto"} | ${p.search != null ? p.search.toFixed(3) : "—"} |`);
    if (observed.dup && observed.dup.post.length) L.push("", `"Lavoro a Torino." aggiunto due volte: ${observed.dup.post.join("; ")}.`);
  }

  L.push("", "## Problemi, dal più grave", "");
  if (observed.englishAnswers && observed.englishAnswers.length) {
    const e = observed.englishAnswers;
    problem(2, `${e.length} risposte in inglese a domande in italiano (pagina e istruzioni in italiano)`, e[0].f,
      "Chiedere la risposta nella lingua del messaggio (inga_answer_language \"question:it\") e verificare che il server la imponga anche con ricordi o istruzioni in inglese.",
      e.map((x) => `"${clip(x.q, 40)}" → "${clip(x.a, 60)}"`).join(" | "));
  }
  const sent = answers.filter((a) => a.req);
  if (sent.length && observed.budgetCfg && observed.budgetCfg.smallOnCpu === true && sent.some((a) => a.req.thinking_budget == null))
    problem(2, "Con un modello piccolo su CPU qualche richiesta della chat non manda thinking_budget", "", "Verificare samplingBody() in chat.js (serverReasoningSmall, smallOnCpu).", sent.filter((a) => a.req.thinking_budget == null).map((a) => a.name).join(", "));
  if (sent.length && sent.some((a) => a.req.inga_answer_language !== "question:it"))
    problem(3, "Qualche richiesta della chat non chiede la risposta nella lingua del messaggio (inga_answer_language \"question:it\")", "", "Verificare samplingBody() e Impostazioni → Chat → \"Risposte nella lingua del messaggio\" (#1236).",
      sent.filter((a) => a.req.inga_answer_language !== "question:it").map((a) => `${a.name}: ${a.req.inga_answer_language ?? "nessuna"}`).join(", "));
  const sevName = { 1: "Grave", 2: "Importante", 3: "Medio", 4: "Minore" };
  const seen = new Set();
  const list = problems.filter((p) => { if (seen.has(p.title)) return false; seen.add(p.title); return true; }).sort((a, b) => a.sev - b.sev);
  if (!list.length) L.push("Nessun problema trovato dal percorso automatico.");
  list.forEach((p, i) => {
    L.push(`${i + 1}. **[${sevName[p.sev]}] ${p.title}.**${p.shot ? " Schermata: `" + p.shot + "`." : ""}${p.detail ? " (" + clip(scrub(p.detail), 300) + ")" : ""}  `);
    L.push(`   *Proposta:* ${p.fix}`);
  });

  L.push("", "## Rispetto alla verifica precedente", "",
    "La verifica del 2026-11-28 06:06 UTC (su `main` prima di #1231, #1232, #1234, #1235, #1236) aveva trovato 17 problemi. Qui ciascuno con quello che ha trovato questa esecuzione (Qwen3-1.7B non è deterministico: un \"risolto\" su un passo che dipende dal modello vale per questa esecuzione).", "",
    "| # | Problema di allora | Adesso | Esito |", "|---|---|---|---|");
  for (const c of compare()) L.push(`| ${c.n} | ${cell(c.then)} | ${cell(scrub(c.now))} | ${c.res} |`);

  L.push("", "## Variabilità tra le esecuzioni", "",
    "Qwen3-1.7B non è deterministico: i passi che dipendono dal modello cambiano da un'esecuzione all'altra. Nelle 4 esecuzioni prima di quella del 2026-11-28 06:06 UTC (runner uguali, `main` prima delle correzioni): il Diario è stato scritto in 3 su 4 (in una tutte e tre le chat sono state giudicate \"niente da tenere\"); Regole del progetto e Il mio stile sono rimasti vuoti 4 volte su 4; la nuova chat non ha mai saputo che il framework è Astro; il modello ha chiamato memory_remember ogni volta che la Memoria era accesa, sempre scrivendo il fatto in inglese (due volte più fatti in un solo ricordo); la risposta dopo la conferma di salvataggio è rimasta ferma oltre 8 minuti 2 volte su 4 (poi si è visto che aspettava una domanda ask_user che lo script non guardava), e la chat di bob con la Memoria accesa 2 volte su 2; con la Memoria accesa a mano il ricordo è stato richiamato 2 volte su 2, ma la risposta era in inglese e in una delle due diceva di non avere ricordi su dove lavoro; nessuna fuga di dati tra i due account in 4 su 4. Questa esecuzione non va confrontata con un solo \"risolto\": per i passi del modello conta ripeterla.", "");
  L.push("", "## Cosa ha scritto Inga (estratti)", "");
  const q = (label, v) => { if (v && (!Array.isArray(v) || v.length)) L.push(`- **${label}:** ${cell(clip(scrub(Array.isArray(v) ? v.map((x) => typeof x === "object" && x ? JSON.stringify(x) : x).join(" · ") : typeof v === "object" ? JSON.stringify(v) : v), 900))}`); };
  q("Pagina Progetti alla prima apertura", observed.projectsFirst);
  q("Come funziona", observed.how && observed.how.text);
  q("Esiti delle scritture della memoria", observed.writes);
  q("Chat esaminate", observed.seen && [observed.seen.summary, ...observed.seen.rows.map((r) => `${clip(r.name, 40)} → ${r.out}${r.detail ? " (" + r.detail + ")" : ""}`)]);
  q("Riprova", observed.retry);
  q("Diario", observed.diary);
  q("Schede del progetto", observed.tabs);
  q("Avviso dell'aggiornamento (style.md, rules.md)", observed.upgradeNotice);
  q("Ricordi del progetto", observed.facts);
  q("Aggiungi un ricordo nei Ricordi del progetto", observed.addFact);
  q("La preferenza \"breve\" nella Memoria", observed.briefFact);
  q("Il mio stile in Impostazioni → Account", observed.styleCard);
  q("Il mio stile salvato e ricaricato", observed.styleSaved);
  q("\"aggiungi al mio stile\" dalla chat", observed.styleAsk);
  q("Risposta a \"che framework usiamo?\"", observed.chat4);
  q("Richiamo nella chat del progetto", observed.recallOwn);
  q(`Richiamo in una chat di "${PROJECT2}"`, observed.recallOther);
  q("Filtro per progetto della pagina Memoria", observed.memFilter);
  q("Cronologia", observed.history);
  q("Risultati della ricerca", observed.searchWhere);
  q("Pagina Memoria alla prima apertura", observed.memoryFirst);
  q("Pulsante Memoria nelle nuove chat", observed.memButton);
  q("Conferme chieste per la memoria", observed.memApprovals);
  q("Azioni del modello sulla memoria", observed.memActions);
  q("Riquadro sotto la risposta", observed.memSummary);
  q("Ricordi elencati", observed.memRows);
  q("Aggiunte a mano", observed.memAdds);
  q("Ricordi simili proposti cancellando \"Lavoro a Torino.\"", observed.similarOffered);
  q("Dopo la cancellazione", observed.afterDelete);
  q("Richiamo \"dove lavoro?\"", observed.recall1);
  q("Ricerca \"Dove lavoro?\" sulla pagina Memoria", observed.recallSearch);
  q("\"Dove lavoro?\" dopo la cancellazione", observed.afterDeleteAnswer);
  q("Domande del modello", answers.flatMap((a) => (a.asks || []).map((x) => `${a.name} dopo ${x.at} s: ${x.title} ${x.questions.join(" / ")} [${x.options.map((o) => o.join(", ")).join(" / ") || "senza scelte"}] → ${x.given.join(", ")}; riga: "${x.waitNote || "nessuna"}"; nel messaggio: "${x.inMsg || "nessuna"}"; stato: "${clip(x.live, 60)}"; dopo: ${JSON.stringify(x.after)}`)));
  q("Avviso \"ancora pensando\"", answers.filter((a) => a.think).map((a) => `${a.name} dopo ${a.think.at} s: "${a.think.text}" (${a.think.shot})`));
  q("Impostazioni → Chat, lingua delle risposte", observed.langSwitch);
  q("Avvisi della pagina durante le chat", observed.told);
  q("Errori JavaScript della pagina", observed.pageErrors);
  L.push("", "Legenda: ✅ ok · ⚠️ in parte · ❌ non va · 💥 errore del passo (la pagina non ha fatto ciò che lo script si aspettava) · ⏭️ saltato.", "");
  fs.writeFileSync(path.join(OUT, "report.md"), L.join("\n"));
  fs.writeFileSync(path.join(OUT, "timings.json"), JSON.stringify({ ref: INGA_REF, build_secs: build, health_secs: health, total_secs: Math.round((Date.now() - t0all) / 1000),
    steps: steps.map((s) => ({ id: s.id, status: s.status, secs: s.secs })),
    answers: answers.map((a) => ({ name: a.name, secs: a.secs, thinking_budget: a.req ? a.req.thinking_budget ?? null : null, still_thinking_at: a.think ? a.think.at : null,
      asks: (a.asks || []).length, lang: a.lang, answer_language: a.req ? a.req.inga_answer_language ?? null : null, stuck: !!a.stuck })),
    similarity: (observed.simPairs || []).map((p) => ({ similar: p.similar ?? null, search: p.search ?? null })) }, null, 1));
}

try {
  await main();
} catch (e) {
  log("walk-through stopped:", e.message.split("\n")[0]);
  steps.push({ id: "X", area: "Script", title: "Il percorso si è fermato", status: "err", secs: 0, note: clip(scrub(e.message.split("\n")[0]), 300), shots: [] });
} finally {
  report();
  if (browser) await browser.close().catch(() => {});
}

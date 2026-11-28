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
// Projects page's chats examined, Retry, Add a rule, History in Italian (#1235), answers in the message's
// language (#1236); the report ends comparing each of the 17 problems with what this run found.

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
// The language of a text: Italian and English stop words counted (code blocks left out).
function langOf(t) {
  t = String(t || "").replace(/```[\s\S]*?```/g, " ");
  const en = (t.match(/\b(the|and|you|your|with|is|are|of|to|that|don't|have|it|in|for|this|can|I)\b/g) || []).length;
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
      model: b.model, tools: Array.isArray(b.tools) ? b.tools.length : 0 });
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
      "scritta: " + clip(((w.body && w.body.wrote) || []).map((x) => x.title || (x.style ? "Il mio stile" : x.path || "")).join(", "), 120) +
      (w.body && w.body.proposed ? `, ${w.body.proposed} righe da confermare` : "") + (w.body && w.body.error ? `, errore del modello: ${clip(w.body.error, 80)}` : ""));

async function openProject(name) {
  await goView("projects");
  const item = page.locator("#pj-list .pj-item", { hasText: name }).first();
  await item.click();
  await sleep(800);
}
async function openTab(index) {
  await page.locator("#pj-main .pj-tabs button").nth(index).click();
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
  return p.evaluate(() => [...document.querySelectorAll("#mem-list tr")].map((tr) => ({
    text: (tr.querySelector(".mem-text") || {}).textContent || "", all: tr.innerText }))
    .filter((r) => r.text));
}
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
    observed.guide = ["Write now", "open another chat", "Project rules", "My style", "Undo this change", "History", "Retry", "Add a rule", "How it works", "to confirm"]
      .map((k) => `${k}: ${g.includes(k) ? "sì" : "no"}`).join(", ");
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
    if (intro.length > 250) {
      notes.push(`introduzione lunga (${intro.length} caratteri)`);
      problem(3, "L'introduzione della pagina Progetti è lunga e tecnica (Markdown, repository git) per chi la apre la prima volta", s.shots[0],
        "Una frase sola (\"Inga si ricorda del lavoro di ogni progetto: cosa avete fatto, le decisioni, il tuo stile\") e un link \"Come funziona\" con il resto.", clip(intro, 300));
    } else notes.push(`introduzione di ${intro.length} caratteri: "${clip(intro, 120)}"`);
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
    observed.crossPj = await page.locator('#projects-view [data-i18n="pj.see.mem"]').innerText().catch(() => "");
    if (observed.crossPj) notes.push(`rimanda alla Memoria: "${clip(observed.crossPj, 100)}"`);
    const diaryEmpty = /Ancora nessun diario/.test(txt);
    const en = await englishLeft("#projects-view");
    if (en.length) problem(3, "Testi in inglese nella pagina Progetti in italiano", s.shots[0], "Tradurre le chiavi mancanti in i18n/it.", en.join(" | "));
    return { status: nogit ? "parz" : "ok",
      note: `Mostra Generale e Il mio stile, la ricerca, ${diaryEmpty ? "il diario vuoto con la spiegazione" : "il diario"}; ` + notes.join("; ") + (nogit ? "; dice che git non è installato" : "") };
  });

  await step("P2", "Progetti", `Creazione del progetto "${PROJECT}" e delle sue istruzioni`, async (s) => {
    const input = page.locator("#pj-list .pj-new input");
    await input.fill(PROJECT);
    await input.press("Enter");
    await page.waitForFunction((n) => { const h = document.querySelector("#pj-main h3"); return h && h.textContent === n; }, PROJECT, { timeout: 15000 });
    await sleep(800);
    const onSettings = await page.locator("#pj-main .pj-form textarea").count();
    s.shots.push(await shot("progetto-creato"));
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
    return { note: `Si apre su Impostazioni; dopo Salva: "${clip(status, 120)}"${statusVisible && inView ? "" : " (messaggio fuori dalla vista)"}. id del progetto: ${observed.projectId}.` };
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

  await step("P6", "Progetti", "Le Regole del progetto contengono la decisione (Astro, Tailwind, menu in PDF)", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    s.shots.push(await shot("regole-progetto"));
    const lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    const heads = await page.locator("#pj-main .pj-lines h4").allInnerTexts();
    observed.rules = lines.map((l) => clip(l, 160));
    const astro = lines.some((l) => /astro/i.test(l)), tw = lines.some((l) => /tailwind/i.test(l)), pdf = lines.some((l) => /pdf/i.test(l));
    const toConfirm = lines.filter((l) => /da confermare|to confirm/i.test(l)).length;
    const brief = lines.some((l) => /brev/i.test(l));
    observed.rulesInfo = { n: lines.length, astro, tw, pdf, toConfirm, heads };
    if (!lines.length) problem(1, "Le Regole del progetto restano vuote anche se nella chat è stata detta una decisione esplicita (\"usiamo Astro e Tailwind\")", s.shots[0],
      "Verificare il prompt di estrazione con modelli piccoli; in mancanza di un modello capace, dirlo nella pagina (\"il modello caricato è troppo piccolo per estrarre le regole\") e offrire \"Aggiungi una regola\" a mano.");
    else if (!(astro && tw)) problem(2, "Le Regole del progetto non riportano la decisione su Astro e Tailwind", s.shots[0], "Come sopra: migliorare l'estrazione delle decisioni.", observed.rules.join(" | "));
    if (heads.some((h) => /^(Decisions|Preferences|Conventions|References|People)$/.test(h.trim()))) problem(3, "I titoli delle Regole del progetto sono in inglese (Decisions, Preferences…)", s.shots[0], "Tradurli con pjHead() (projects.js).", heads.join(" | "));
    observed.addRule = { exists: await page.locator("#pj-main .pj-add .pj-add-text").count() > 0,
      ph: await page.locator("#pj-main .pj-add .pj-add-text").getAttribute("placeholder").catch(() => "") };
    if (!observed.addRule.exists) problem(3, "Nella scheda Regole del progetto non c'è un modo semplice per aggiungere una regola a mano (solo Modifica del file Markdown intero)", s.shots[0],
      "Aggiungere un campo \"Aggiungi una regola\" sotto l'elenco, come nella pagina Memoria.");
    return { status: astro && tw ? (pdf ? "ok" : "parz") : "ko",
      note: `${lines.length} righe (${toConfirm} "da confermare"), sotto i titoli: ${heads.join(", ") || "nessuno"}. Astro: ${astro ? "sì" : "no"}, Tailwind: ${tw ? "sì" : "no"}, PDF: ${pdf ? "sì" : "no"}${brief ? "; contiene anche la preferenza \"breve\" (doveva andare in Il mio stile)" : ""}${lines.length ? ": " + clip(observed.rules.join(" | "), 240) : ""}.` };
  });

  await step("P6.1", "Progetti", "Aggiungi una regola a mano (e la stessa una seconda volta)", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    const input = page.locator("#pj-main .pj-add .pj-add-text");
    if (!(await input.count())) return { status: "ko", note: "Nessun campo \"Aggiungi una regola\"." };
    const rule = "Le foto dei piatti sono in formato WebP.";
    const heading = await page.locator("#pj-main .pj-add select option:checked").innerText().catch(() => "");
    const n0 = (await page.locator("#pj-main .pj-line").allInnerTexts()).length;
    await input.fill(rule);
    await page.locator("#pj-main .pj-add button.primary").click();
    await sleep(1800);
    const status1 = await page.locator("#pj-status").innerText();
    const lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    s.shots.push(await shot("regola-aggiunta"));
    await page.locator("#pj-main .pj-add .pj-add-text").fill(rule);
    await page.locator("#pj-main .pj-add button.primary").click();
    await sleep(1800);
    const status2 = await page.locator("#pj-status").innerText();
    const lines2 = await page.locator("#pj-main .pj-line").allInnerTexts();
    const there = lines.some((l) => l.includes("WebP"));
    observed.addRule = Object.assign(observed.addRule || {}, { heading, status1, status2, there, twice: lines2.filter((l) => l.includes("WebP")).length });
    if (!there) problem(2, "\"Aggiungi una regola\" non aggiunge la riga alle Regole del progetto", s.shots[0], "Verificare pjAdd() e PUT .../files {add, heading}.", status1);
    if (observed.addRule.twice > 1) problem(3, "La stessa regola aggiunta due volte compare due volte", s.shots[0], "Rispondere \"Questa riga c'è già\" (already: true).");
    return { status: there ? "ok" : "ko",
      note: `Sotto "${heading}": righe ${n0} → ${lines.length}; stato "${clip(status1, 100)}"; la seconda volta: "${clip(status2, 100)}" (righe con WebP: ${observed.addRule.twice}).` };
  });

  await step("P7", "Progetti", "Il mio stile contiene la preferenza (risposte brevi)", async (s) => {
    await goView("projects");
    await page.locator("#pj-list .pj-item").last().click();
    await sleep(1200);
    const lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    observed.style = lines.map((l) => clip(l, 160));
    s.shots.push(await shot("il-mio-stile"));
    const brief = lines.some((l) => /brev|cort|short|concis/i.test(l));
    observed.styleBrief = brief;
    observed.styleConfirm = lines.filter((l) => /da confermare|to confirm/i.test(l)).length;
    const addStyle = await page.locator("#pj-main .pj-add .pj-add-text").count();
    if (!brief) problem(2, "\"Rispondimi sempre in modo breve\" non finisce in Il mio stile", s.shots[0],
      "Riconoscere le preferenze sullo stile delle risposte anche in italiano (\"rispondimi sempre…\"), e permettere di aggiungerle a mano in Il mio stile.", observed.style.join(" | ") || "vuoto");
    return { status: brief ? "ok" : "ko", note: `${lines.length} righe (${observed.styleConfirm} "da confermare")${lines.length ? ": " + clip(observed.style.join(" | "), 200) : ""}; campo per aggiungere a mano: ${addStyle ? "sì" : "no"}.` };
  });

  await step("P8", "Progetti", "Una nuova chat del progetto sa le decisioni (\"che framework usiamo?\")", async (s) => {
    await openProject(PROJECT); // the project chosen here is where the new chat starts
    await newChat();
    await sleep(1500);
    const ci = await chatInfo();
    const r = await sendMsg("Che framework usiamo per il sito?", { name: "chat4" });
    s.shots.push(await shot("nuova-chat-sa-le-regole"));
    const ctxHas = /astro/i.test(ci.system);
    const ok = /astro/i.test(r.content);
    observed.chat4 = clip(r.content, 300);
    if (!ok && ctxHas) problem(2, "La nuova chat ha le regole nel prompt ma il modello risponde senza usarle", s.shots[0],
      "Mettere le regole del progetto più in evidenza nel prompt (in cima, con \"Decisioni già prese in questo progetto:\"); con modelli piccoli è determinante.");
    const brief = r.content.length < 600;
    return { status: ok ? "ok" : "ko",
      note: `Progetto della chat: ${ci.project}; le regole nel prompt: ${ctxHas ? "sì" : "no"}; ${ansNote(r)}; ${r.content.length} caratteri${brief ? ", breve" : ", non breve"}: "${clip(r.content, 160)}".` };
  });

  await step("P9", "Progetti", "Cancello una regola, poi \"Togli questa modifica\" dalla Cronologia", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    let lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    let removed = "";
    if (lines.length) {
      removed = lines[0];
      await page.locator("#pj-main .pj-line button.icon").first().click();
      await sleep(1500);
    } else {
      // No rule to delete: a line written by hand with Modifica, then taken back.
      await page.locator("#pj-main .pj-day > .bar:not(.pj-add) button").first().click();
      const ta = page.locator("#pj-main textarea.pj-editor");
      await ta.fill((await ta.inputValue()) + "\n- Riga di prova scritta a mano\n");
      await page.locator("#pj-main .pj-day .bar button.primary").first().click();
      await sleep(1500);
      removed = "(aggiunta) Riga di prova scritta a mano";
    }
    const afterDel = await page.locator("#pj-main .pj-line").allInnerTexts();
    s.shots.push(await shot("regola-cancellata"));
    await openTab(2);
    s.shots.push(await shot("cronologia"));
    const commits = await page.locator("#pj-main .pj-commit").allInnerTexts();
    observed.history = commits.slice(0, 8).map((c) => clip(c, 140));
    observed.historyEnglish = commits.some((c) => /Edited by|init:|From the chat|diary:|Added by hand|rules:/.test(c));
    if (observed.historyEnglish) problem(3, "La Cronologia è in inglese anche con la pagina in italiano (\"Edited by the user\", \"init: the memory of this project\", \"From the chat\")", s.shots[1],
      "Tradurre i messaggi delle modifiche (o mostrarli dalla pagina con t(), tenendo nel commit una chiave).", clip(commits.filter((c) => /Edited by|init:|From the chat|diary:|Added by hand|rules:/.test(c)).join(" | "), 200));
    const undoBtn = page.locator("#pj-main .pj-commit").first().locator(".bar button").nth(1);
    observed.undoLabel = await undoBtn.innerText().catch(() => "");
    await undoBtn.click();
    await page.waitForFunction(() => /Annullato|Undone|Modifica tolta|tolta/i.test($("pj-status").textContent) || document.querySelector("dialog#ask[open]"), null, { timeout: 15000 });
    const status = await page.locator("#pj-status").innerText();
    s.shots.push(await shot("dopo-togli-modifica"));
    await openTab(1);
    const back = await page.locator("#pj-main .pj-line").allInnerTexts();
    const restored = lines.length ? back.length === lines.length : !back.some((l) => /Riga di prova/.test(l));
    s.shots.push(await shot("regole-dopo-togli-modifica"));
    if (commits.some((c) => /Inga-|\b[0-9a-f]{7,}\b/.test(c))) problem(4, "La Cronologia mostra dettagli tecnici dei commit", s.shots[1], "Mostrare solo cosa è cambiato, quando e chi l'ha fatto.");
    if (/^Annulla$/.test(observed.undoLabel.trim())) problem(3, "Nella Cronologia il pulsante \"Annulla\" (togli questa modifica) si confonde con \"Annulla\" dei dialoghi (rinuncia)", s.shots[1],
      "Chiamarlo \"Togli questa modifica\" o \"Ripristina com'era prima\".");
    return { status: restored ? "ok" : "ko",
      note: `Riga tolta: "${clip(removed, 100)}" (righe ${lines.length} → ${afterDel.length}); Cronologia: ${commits.length} modifiche, ${observed.historyEnglish ? "con testi in inglese" : "in italiano"}; pulsante "${observed.undoLabel}": "${clip(status, 100)}"; righe dopo: ${back.length}.` };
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
    if (hits) { await page.locator("#pjs-out .pj-hit").first().click(); await sleep(1200); opened = await page.locator("#pj-main > h3").first().innerText(); }
    observed.searchWhere = wheres.map((w) => clip(w, 80));
    const fileLine = wheres.filter((w) => /\.md(:\d+)?\b/.test(w));
    const labelled = wheres.filter((w) => /Regole del progetto|Diario del|Il mio stile/.test(w));
    if (fileLine.length) problem(4, "I risultati della ricerca mostrano il nome del file e il numero di riga (rules.md:7)", s.shots[0],
      "Mostrare \"Regole del progetto\" o \"Diario del 28 novembre\" al posto del file e della riga.", fileLine.join(" | "));
    return { status: hits ? (fileLine.length ? "parz" : "ok") : "ko", note: `"${said}"; ${hits} risultati${hits ? `: ${clip(wheres.join(" | "), 200)}; con "Regole del progetto"/"Diario del …": ${labelled.length}; aperto: ${opened}` : ""}.` };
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
    if (!observed.crossMem || !observed.crossPj) problem(2, "Due \"memorie\" diverse: la pagina Memoria (fatti brevi) e la memoria del lavoro nei Progetti (Diario, Regole, Il mio stile), senza una frase che spieghi la differenza", s.shots[0],
      "In cima a ciascuna pagina una riga che rimanda all'altra (\"Le decisioni e lo stile dei progetti sono in Progetti\"); oppure rinominare la pagina Memoria in \"Fatti su di te\".",
      "Memoria: " + clip(txt, 160));
    const en = await englishLeft("#memory-view");
    if (en.length) problem(3, "Testi in inglese nella pagina Memoria in italiano", s.shots[0], "Tradurre le chiavi mancanti.", en.join(" | "));
    return { note: `Rimando ai Progetti: ${observed.crossMem ? `"${clip(observed.crossMem, 100)}"` : "no"}; riga dell'interruttore: "${clip(observed.memSwitch, 160)}"; percorso dello store nel testo: ${observed.memPath ? "sì" : "no"}. ` + clip(txt.split("\n").filter(Boolean).slice(-3).join(" · "), 200) };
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
    const byModel = rows.filter((r) => /\tchat\t|\bchat\b/.test(r.all));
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
    observed.styleHasTorino = isTurin(ci.system);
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
      note: `Memoria ${mb.on ? "accesa di default" : "spenta (lasciata così)"}${mb.tools === false ? ", solo richiamo" : ""}; inga_memory inviato: ${JSON.stringify(observed.recall1.inga_memory)}; richiamati: ${recalled.length} (${observed.recall1.recalled.join("; ") || "nessuno"}); Torino anche nel prompt del progetto (Il mio stile): ${observed.styleHasTorino ? "sì" : "no"}; ${ansNote(r)}: "${clip(r.content, 140)}".` };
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

  await step("M6", "Memoria", "Nuova chat: \"dove lavoro?\" dopo la cancellazione", async (s) => {
    await newChat();
    const mb = await memState(page, "nuova chat (M6)");
    const ci = await chatInfo();
    const r = await sendMsg("Dove lavoro?", { name: "dove-lavoro-dopo" });
    s.shots.push(await shot("memoria-dopo-cancella-chat"));
    const recalled = (r.memory && r.memory.recalled) || [];
    const knows = isTurin(r.content);
    const viaStyle = isTurin(ci.system);
    observed.afterDeleteAnswer = { knows, answer: clip(r.content, 160), recalled: recalled.map((x) => clip(x.text, 60)) };
    if (knows && viaStyle) problem(1, "Cancellato il ricordo \"Lavoro a Torino\" dalla pagina Memoria, il modello sa ancora che lavoro a Torino: lo ha scritto anche Il mio stile del progetto, che è un'altra memoria", s.shots[0],
      "Una sola memoria per i fatti personali: Il mio stile solo per lo stile delle risposte, oppure Cancella sulla pagina Memoria che propone di togliere la stessa riga da Il mio stile (e viceversa).");
    else if (knows && recalled.some((x) => isTurin(x.text))) problem(1, "Cancellato \"Lavoro a Torino.\", il modello sa ancora dove lavoro: un altro ricordo (\"" + clip(recalled.find((x) => isTurin(x.text)).text, 60) + "\") ripete lo stesso fatto", s.shots[0],
      "Alla cancellazione di un ricordo proporre di cancellare anche quelli che dicono la stessa cosa (stessa ricerca per significato); al salvataggio, non salvare un fatto già presente.");
    else if (knows) problem(1, "Cancellato il ricordo, il modello risponde ancora \"Torino\"", s.shots[0], "Verificare che la cancellazione tolga anche l'embedding e che le chat aperte non tengano il vecchio richiamo.");
    return { status: knows ? "ko" : "ok",
      note: `Memoria ${mb.on ? "accesa" : "spenta"}; richiamati: ${recalled.length} (${observed.afterDeleteAnswer.recalled.join("; ") || "nessuno"}); Torino nel prompt del progetto: ${viaStyle ? "sì" : "no"}; Torino/Turin nella risposta: ${knows ? "sì" : "no"}; ${ansNote(r)}: "${clip(r.content, 160)}".` };
  });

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
    const projLeak = projTxt.includes(PROJECT);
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
  add(2, "Regole del progetto vuote (Astro, Tailwind)", () => { const r = observed.rulesInfo; if (!r) return null; return [r.astro && r.tw ? (r.toConfirm ? part : yes) : r.n ? part : no, `${r.n} righe, Astro ${r.astro ? "sì" : "no"}, Tailwind ${r.tw ? "sì" : "no"}, PDF ${r.pdf ? "sì" : "no"}, ${r.toConfirm} "da confermare"`]; });
  add(3, "Pulsante Memoria spento in ogni nuova chat con Qwen3-1.7B, senza dirlo", () => { const m = observed.memDefault; if (!m) return null; return [m.on && (m.tools !== false || m.note) ? yes : m.on ? part : no, `${m.on ? "acceso" : "spento"} di default${m.tools === false ? ", solo richiamo" : ""}; nota: ${m.note ? "\"" + clip(m.note, 90) + "\"" : "nessuna"}; "Lascialo salvare": ${observed.letSave && observed.letSave.exists ? (observed.letSave.worked ? "c'è e accende gli strumenti" : "c'è ma non accende gli strumenti") : "no"}`]; });
  add(4, "Gli esiti \"niente da tenere\" non detti dalla pagina", () => { const s = observed.seen; if (!observed.writes) return null; if (!s || !s.rows.length) return [no, "nessun elenco \"Chat esaminate\""]; return [observed.retry && observed.retry.writes.length ? yes : part, `"${s.title}": ${s.summary}; Riprova: ${observed.retry ? `${observed.retry.before} → ${observed.retry.after}` : "non provato"}`]; });
  add(5, "\"Rispondimi sempre in modo breve\" non in Il mio stile", () => observed.style ? [observed.styleBrief ? (observed.styleConfirm ? part : yes) : no, observed.style.length ? clip(observed.style.join(" | "), 140) : "vuoto"] : null);
  add(6, "Due memorie senza una frase che spieghi la differenza", () => observed.memoryFirst ? [observed.crossMem && observed.crossPj ? yes : observed.crossMem || observed.crossPj ? part : no, `Progetti: ${observed.crossPj ? "\"" + clip(observed.crossPj, 70) + "\"" : "no"}; Memoria: ${observed.crossMem ? "\"" + clip(observed.crossMem, 70) + "\"" : "no"}`] : null);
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
  add(12, "Nessun \"Aggiungi una regola\" a mano", () => observed.addRule ? [observed.addRule.exists && observed.addRule.there !== false ? yes : observed.addRule.exists ? part : no, observed.addRule.exists ? `c'è${observed.addRule.status1 ? `: "${clip(observed.addRule.status1, 60)}"; la seconda volta: "${clip(observed.addRule.status2, 50)}"` : ""}` : "non c'è"] : null);
  add(13, "Cronologia in inglese", () => observed.history ? [observed.historyEnglish ? no : yes, clip(observed.history.slice(0, 3).join(" | "), 160)] : null);
  add(14, "\"Annulla\" della Cronologia confuso con quello dei dialoghi", () => observed.undoLabel ? [/^Annulla$/.test(observed.undoLabel.trim()) ? no : yes, `"${observed.undoLabel}"`] : null);
  add(15, "Pagina Memoria con il percorso ~/.cache/inga/store", () => observed.memPath == null ? null : [observed.memPath ? no : yes, observed.memPath ? "il percorso è ancora nel testo" : "nessun percorso nel testo"]);
  add(16, "Percorso della cartella in alto nei Progetti", () => observed.pjDirVisible == null ? null : [observed.pjDirVisible ? no : yes, observed.pjDirVisible ? "ancora visibile in alto" : observed.how && observed.how.dirInside ? "dietro \"Come funziona\"" : "non visibile"]);
  add(17, "Ricerca con file e riga (rules.md:7)", () => observed.searchWhere ? [observed.searchWhere.some((w) => /\.md(:\d+)?\b/.test(w)) ? no : observed.searchWhere.length ? yes : na, clip(observed.searchWhere.join(" | "), 140) || "nessun risultato"] : null);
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
  const q = (label, v) => { if (v && (!Array.isArray(v) || v.length)) L.push(`- **${label}:** ${cell(clip(scrub(Array.isArray(v) ? v.join(" · ") : typeof v === "object" ? JSON.stringify(v) : v), 900))}`); };
  q("Pagina Progetti alla prima apertura", observed.projectsFirst);
  q("Come funziona", observed.how && observed.how.text);
  q("Esiti delle scritture della memoria", observed.writes);
  q("Chat esaminate", observed.seen && [observed.seen.summary, ...observed.seen.rows.map((r) => `${clip(r.name, 40)} → ${r.out}${r.detail ? " (" + r.detail + ")" : ""}`)]);
  q("Riprova", observed.retry);
  q("Diario", observed.diary);
  q("Regole del progetto", observed.rules);
  q("Aggiungi una regola", observed.addRule);
  q("Il mio stile", observed.style);
  q("Risposta a \"che framework usiamo?\"", observed.chat4);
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

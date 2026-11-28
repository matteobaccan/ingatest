// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: MIT
//
// A real user's walk-through of the web UI's Projects and Memory pages (Playwright, Chromium), against an
// `inga serve` already listening on INGA_URL. Writes OUT_DIR/report.md (in Italian), OUT_DIR/timings.json and
// OUT_DIR/shots/*.png. Prints only its own progress lines: never Inga's logs nor anything of Inga's source.
// A feature that does not work is a finding (a failed step), never a reason to stop.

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
const ANSWER_MS = 8 * 60 * 1000; // one answer of a 1.7B model on 4 CPU cores, thinking included
const WRITE_MS = 15 * 60 * 1000; // the diary's writing of the chats of a project
const PROJECT = "Sito web del ristorante";
const ADMIN = { name: "admin", display: "Amministratore", password: "Prova-Admin-2026!" };
const BOB = { name: "bob", password: "Prova-Bob-2026!" };
fs.mkdirSync(SHOTS, { recursive: true });

const steps = [];      // {id, area, title, status: "ok"|"ko"|"parz"|"err"|"skip", secs, note, shots}
const problems = [];   // {sev: 1..4, title, shot, fix, detail}
const observed = {};   // facts kept for the report (texts of the page, answers)
const t0all = Date.now();
let shotN = 0;
let page, ctx, browser;

const log = (...a) => console.log(`[${((Date.now() - t0all) / 1000).toFixed(0)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clip = (s, n = 400) => { s = String(s ?? "").replace(/\s+/g, " ").trim(); return s.length > n ? s.slice(0, n) + "…" : s; };
// Paths of the runner are cut from what goes into the report.
const scrub = (s) => String(s ?? "").replace(/\/home\/runner\/work\/_temp\/[^\s"')]*/g, "<runner>/…").replace(/\/tmp\/[^\s"')]*/g, "<tmp>/…");
// Whether a text reads as English rather than Italian (stop words counted; code blocks left out).
function english(t) {
  t = String(t || "").replace(/```[\s\S]*?```/g, " ");
  const en = (t.match(/\b(the|and|you|your|with|is|are|of|to|that|don't|have)\b/gi) || []).length;
  const it = (t.match(/\b(il|la|che|di|per|con|non|sono|una|un|le|gli|del|della|è)\b/gi) || []).length;
  return en >= 3 && en > it;
}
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
  return { id: c && c.id, project: c && (c.project || "general"), n: c ? c.messages.length : 0,
    model: $("model").value, state: (typeof modelStates !== "undefined" && modelStates[$("model").value]) || null,
    system: (typeof pjSystem === "function" && c) ? pjSystem(c) : "", mem: $("mem").getAttribute("aria-pressed"),
    memDiag: { wanted: typeof memWanted === "function" ? memWanted(c) : null, store: store.get("mem", "unset"), chat: c ? c.mem : null,
      blocked: typeof memBlocked === "function" ? memBlocked() : null } };
});

// The chat's Memory button on, as the guide says it is; how it was is kept (a model under 3B starts each chat
// with its tools off, the Memory among them).
async function ensureMem(p = page) {
  const ci = await chatInfo(p);
  const was = ci.memDiag;
  if (!was.wanted) {
    if (!observed.memOffShot) observed.memOffShot = await shot("pulsante-memoria-spento", p);
    await p.click("#mem"); await sleep(500);
  }
  const now = (await chatInfo(p)).memDiag;
  (observed.memButton = observed.memButton || []).push(was.wanted ? "già accesa" : now.wanted ? "spenta, accesa a mano" : "spenta, non si accende");
  return { was: !!was.wanted, now: !!now.wanted };
}

// Sends `text` in the open chat; answers the approval dialogs (allow, and keeps what they said); waits for the
// end of the answer. Returns the answer's text, its memory part and the approvals seen.
async function sendMsg(text, o = {}) {
  const p = o.page || page;
  await waitUp(p);
  const before = await p.evaluate(() => { const c = chats.find((x) => x.id === current); return c ? c.messages.length : 0; });
  await p.fill("#input", text);
  await p.click("#send");
  const t = Date.now();
  const approvals = [];
  let shotApproval = "";
  while (Date.now() - t < (o.timeout || ANSWER_MS)) {
    const ap = await p.evaluate(() => {
      const d = document.getElementById("approve-dlg");
      if (!d || !d.open) return null;
      return { title: $("ap-title").textContent, cmd: $("ap-cmd").textContent, note: $("ap-note").textContent,
        allow: $("ap-allow").textContent, deny: $("ap-deny").textContent };
    }).catch(() => null);
    if (ap) {
      approvals.push(ap);
      if (!shotApproval) shotApproval = await shot((o.name || "chat") + "-approvazione", p);
      await p.click(o.deny ? "#ap-deny" : "#ap-allow");
      await sleep(500);
      continue;
    }
    const st = await p.evaluate((n0) => {
      const c = chats.find((x) => x.id === current);
      const m = c ? c.messages : [];
      const last = m[m.length - 1];
      const done = !controller && m.length >= n0 + 2 && last && last.role === "assistant" && !last.streaming;
      return done ? { content: String(last.content || ""), reasoning: String(last.reasoning || ""), memory: last.memory || null,
        error: last.error ? String(last.content || last.error) : "", model: last.model || "" } : null;
    }, before).catch(() => null);
    if (st) {
      st.secs = (Date.now() - t) / 1000; st.approvals = approvals; st.shotApproval = shotApproval;
      if (english(st.content)) { const f = await shot((o.name || "chat") + "-risposta-in-inglese", p); (observed.englishAnswers = observed.englishAnswers || []).push({ q: text, a: clip(st.content, 90), f }); }
      return st;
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
  problem(2, `Una risposta resta "in corso" per più di ${Math.round((o.timeout || ANSWER_MS) / 60000)} minuti senza testo (solo ragionamento), finché non si preme Stop`, stuck,
    "Mostrare dopo un minuto senza testo \"Il modello sta ancora pensando (N s)…\" con Stop, e porre un tetto ai token di ragionamento per i modelli piccoli su CPU.",
    `messaggio "${clip(text, 60)}"; ultimo messaggio: ${JSON.stringify(part)}`);
  throw new Error(`nessuna risposta entro ${Math.round((o.timeout || ANSWER_MS) / 60000)} min (conferme viste: ${approvals.map((a) => a.title + " \"" + clip(a.cmd, 70) + "\" [" + a.allow + " / " + a.deny + "]").join("; ") || "nessuna"}; ultimo messaggio: ${JSON.stringify(part)})`);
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

// ================================ The walk-through ================================
async function main() {
  browser = await chromium.launch();
  ctx = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1, locale: "it-IT" });
  page = await ctx.newPage();
  watchWrites(page);
  page.on("pageerror", (e) => (observed.pageErrors = observed.pageErrors || []).push(clip(e.message, 200)));

  observed.guide = "non letta";
  if (GUIDE && fs.existsSync(GUIDE)) {
    const g = fs.readFileSync(GUIDE, "utf8");
    // Only whether the guide still describes the steps this walk-through follows; nothing of it is published.
    observed.guide = ["Write now", "open another chat", "Project rules", "My style", "Undo", "History"]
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
    return { note: `Modello scelto: ${ci.model || "nessuno"} (stato: ${ci.state || "?"}); lingua della pagina: ${lang}.` +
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
    const dir = await page.locator("#pj-dir").innerText();
    const notes = [];
    if (/\/|\\/.test(dir)) {
      notes.push("mostra il percorso della cartella della memoria");
      problem(4, "La pagina Progetti mostra in alto il percorso tecnico della cartella della memoria", s.shots[0],
        "Spostare il percorso in Impostazioni del progetto o dietro un link \"Apri la cartella\"; in alto basta una frase sul fatto che tutto resta sul computer.", "Testo: " + clip(scrub(dir), 160));
    }
    const intro = await page.locator('#projects-view [data-i18n="pj.intro"]').innerText().catch(() => "");
    if (intro.length > 250) {
      notes.push(`introduzione lunga (${intro.length} caratteri, cita Markdown e repository git)`);
      problem(3, "L'introduzione della pagina Progetti è lunga e tecnica (Markdown, repository git) per chi la apre la prima volta", s.shots[0],
        "Una frase sola (\"Inga si ricorda del lavoro di ogni progetto: cosa avete fatto, le decisioni, il tuo stile\") e un link \"Come funziona\" con il resto.", clip(intro, 300));
    }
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
      const r = await sendMsg(c.msg, { name: c.name });
      s.shots.push(await shot(`progetto-${c.name}`));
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
        "Per i modelli piccoli su CPU proporre il pensiero (Thinking) spento di default o mostrare \"sto pensando…\" con il tempo trascorso; nel README indicare i tempi attesi.", `chat ${i + 1}, ${r.reasoning.length} caratteri di ragionamento`);
      return { status: r.error ? "ko" : inProject ? "ok" : "parz",
        note: `Progetto della chat: ${ci.project}${inProject ? " (giusto)" : " (atteso " + observed.projectId + ")"}; istruzioni del progetto nel prompt: ${instr ? "sì" : "no"}; risposta in ${Math.round(r.secs)} s` +
          (r.reasoning ? `, con ${r.reasoning.length} caratteri di ragionamento` : "") + (r.error ? `; errore: ${clip(r.error, 150)}` : `: "${clip(r.content, 140)}"`) };
    });
  }

  await step("P4", "Progetti", "Chiusura della sessione (nuova chat) e Scrivi ora sul Diario", async (s) => {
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
    await page.locator("#pj-main .pj-body .bar button.primary").first().click();
    // The status line: "Scrivo… chat 1 di N · 3 s" while it writes, then what was written.
    await page.waitForFunction(() => { const s = $("pj-status").textContent; return s && !/Scrivo|Writing/.test(s); }, null, { timeout: WRITE_MS });
    await waitWrites();
    const writeNowSecs = (Date.now() - t2) / 1000;
    const status = await page.locator("#pj-status").innerText();
    s.shots.push(await shot("diario-dopo-scrivi-ora"));
    const results = writes.done.map((w) => `"${clip(w.first, 40)}" (${w.model ? "col modello" : "senza modello: riassunto"}) → ` + (w.failed ? "fallita" : w.status !== 200 ? `HTTP ${w.status}${w.body && w.body.error ? " " + clip(w.body.error, 100) : ""}` :
      w.body && w.body.nothing ? "niente da tenere" : "scritta: " + clip(((w.body && w.body.wrote) || []).map((x) => x.title || (x.style ? "Il mio stile" : x.path || "")).join(", "), 120)));
    const nothing = writes.done.filter((w) => w.body && w.body.nothing && /PDF|breve/i.test(w.first));
    if (nothing.length) {
      problem(1, `Il modello ha giudicato "niente da tenere" ${nothing.length} chat che contenevano una decisione o una preferenza esplicita`, s.shots[0],
        "Con modelli piccoli rendere l'estrazione più semplice (una domanda alla volta: \"c'è una decisione?\", \"c'è una preferenza?\") o ripiegare sul riassunto quando il JSON dice niente ma il messaggio contiene \"decis\", \"vuole\", \"sempre\".",
        nothing.map((w) => clip(w.first, 60)).join(" | "));
      problem(2, "Quando una chat viene giudicata \"niente da tenere\" la pagina non lo dice da nessuna parte (la scrittura automatica è silenziosa e Scrivi ora dice poi \"ogni chat è già scritta\")", s.shots[1],
        "Nella scheda Diario elencare le chat esaminate con il loro esito (\"scritta\" / \"niente da tenere\") e un pulsante \"Riprova\" per ciascuna.");
    }
    observed.writes = results;
    observed.writeStatus = status;
    const bad = writes.done.filter((w) => w.failed || w.status !== 200).length;
    if (autoSecs > 60) problem(3, `La scrittura automatica della memoria dopo la chat è durata ${Math.round(autoSecs)} s senza nessun segno nella chat`, s.shots[0],
      "Mostrare nella barra laterale o accanto al progetto un piccolo indicatore \"Inga sta scrivendo il diario…\" e poi \"Scritto\".");
    return { status: bad ? "ko" : "ok",
      note: `Scritture automatiche all'uscita dalle chat: ${autoWrites} (attese finite: ${auto ? "sì" : "no"}, ${Math.round(autoSecs)} s). Scrivi ora: ${Math.round(writeNowSecs)} s, stato "${clip(status, 140)}". Esiti: ${results.join("; ")}.` };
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
    if (/\b(Did|How|In mind|Sources)\b/.test(txt)) problem(3, "Le intestazioni del Diario sono in inglese (Did, How, In mind, Sources) anche con la pagina in italiano", s.shots[0],
      "Scrivere le intestazioni del diario nella lingua della pagina (Fatto, Come, In mente, Fonti) o nella lingua della chat.");
    return { status: keys.length >= 2 ? "ok" : "parz", note: `${days} giorno/i nel Diario; parole della chat ritrovate: ${keys.join(", ") || "nessuna"}.` };
  });

  await step("P6", "Progetti", "Le Regole del progetto contengono la decisione (Astro, Tailwind, menu in PDF)", async (s) => {
    await openProject(PROJECT);
    await openTab(1);
    const txt = await mainText();
    s.shots.push(await shot("regole-progetto"));
    const lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    observed.rules = lines.map((l) => clip(l, 160));
    const astro = lines.some((l) => /astro/i.test(l)), tw = lines.some((l) => /tailwind/i.test(l)), pdf = lines.some((l) => /pdf/i.test(l));
    const brief = lines.some((l) => /brev/i.test(l));
    if (!lines.length) problem(1, "Le Regole del progetto restano vuote anche se nella chat è stata detta una decisione esplicita (\"usiamo Astro e Tailwind\")", s.shots[0],
      "Verificare il prompt di estrazione con modelli piccoli; in mancanza di un modello capace, dirlo nella pagina (\"il modello caricato è troppo piccolo per estrarre le regole\") e offrire \"Aggiungi una regola\" a mano.");
    else if (!(astro && tw)) problem(2, "Le Regole del progetto non riportano la decisione su Astro e Tailwind", s.shots[0], "Come sopra: migliorare l'estrazione delle decisioni e permettere di aggiungere una regola a mano.", observed.rules.join(" | "));
    if (!lines.length) {
      const addBtn = /Aggiungi/.test(txt);
      if (!addBtn) problem(3, "Nella scheda Regole del progetto non c'è un modo semplice per aggiungere una regola a mano (solo Modifica del file Markdown intero)", s.shots[0],
        "Aggiungere un campo \"Aggiungi una regola\" sotto l'elenco, come nella pagina Memoria.");
    }
    return { status: astro && tw ? (pdf ? "ok" : "parz") : "ko",
      note: `${lines.length} righe. Astro: ${astro ? "sì" : "no"}, Tailwind: ${tw ? "sì" : "no"}, PDF: ${pdf ? "sì" : "no"}${brief ? "; contiene anche la preferenza \"breve\" (doveva andare in Il mio stile)" : ""}.` };
  });

  await step("P7", "Progetti", "Il mio stile contiene la preferenza (risposte brevi)", async (s) => {
    await goView("projects");
    await page.locator("#pj-list .pj-item").last().click();
    await sleep(1200);
    const lines = await page.locator("#pj-main .pj-line").allInnerTexts();
    observed.style = lines.map((l) => clip(l, 160));
    s.shots.push(await shot("il-mio-stile"));
    const brief = lines.some((l) => /brev|cort|short|concis/i.test(l));
    if (!brief) problem(2, "\"Rispondimi sempre in modo breve\" non finisce in Il mio stile", s.shots[0],
      "Riconoscere le preferenze sullo stile delle risposte anche in italiano (\"rispondimi sempre…\"), e permettere di aggiungerle a mano in Il mio stile.", observed.style.join(" | ") || "vuoto");
    return { status: brief ? "ok" : "ko", note: `${lines.length} righe${lines.length ? ": " + clip(observed.style.join(" | "), 200) : ""}.` };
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
      note: `Progetto della chat: ${ci.project}; le regole nel prompt: ${ctxHas ? "sì" : "no"}; risposta (${Math.round(r.secs)} s, ${r.content.length} caratteri${brief ? ", breve" : ", non breve"}): "${clip(r.content, 160)}".` };
  });

  await step("P9", "Progetti", "Cancello una regola, poi Annulla dalla Cronologia", async (s) => {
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
      await page.locator("#pj-main .pj-body .bar button").first().click();
      const ta = page.locator("#pj-main textarea.pj-editor");
      await ta.fill((await ta.inputValue()) + "\n- Riga di prova scritta a mano\n");
      await page.locator("#pj-main .bar button.primary").first().click();
      await sleep(1500);
      removed = "(aggiunta) Riga di prova scritta a mano";
    }
    const afterDel = await page.locator("#pj-main .pj-line").allInnerTexts();
    s.shots.push(await shot("regola-cancellata"));
    await openTab(2);
    s.shots.push(await shot("cronologia"));
    const commits = await page.locator("#pj-main .pj-commit").allInnerTexts();
    observed.history = commits.slice(0, 6).map((c) => clip(c, 140));
    if (commits.some((c) => /Edited by|init:|From the chat/.test(c))) problem(3, "La Cronologia è in inglese anche con la pagina in italiano (\"Edited by the user\", \"init: the memory of this project\", \"From the chat\")", s.shots[1],
      "Tradurre i messaggi delle modifiche (o mostrarli dalla pagina con t(), tenendo nel commit una chiave).");
    await page.locator("#pj-main .pj-commit").first().locator(".bar button").nth(1).click();
    await page.waitForFunction(() => /Annullato|Undone/i.test($("pj-status").textContent) || document.querySelector("dialog#ask[open]"), null, { timeout: 15000 });
    const status = await page.locator("#pj-status").innerText();
    s.shots.push(await shot("dopo-annulla"));
    await openTab(1);
    const back = await page.locator("#pj-main .pj-line").allInnerTexts();
    const restored = lines.length ? back.length === lines.length : !back.some((l) => /Riga di prova/.test(l));
    s.shots.push(await shot("regole-dopo-annulla"));
    if (commits.some((c) => /Inga-|[0-9a-f]{7,}/.test(c))) problem(4, "La Cronologia mostra dettagli tecnici dei commit", s.shots[1], "Mostrare solo cosa è cambiato, quando e chi l'ha fatto.");
    const annulla = await page.evaluate(() => t("pj.undo"));
    if (annulla === "Annulla") problem(3, "Nella Cronologia il pulsante \"Annulla\" (togli questa modifica) si confonde con \"Annulla\" dei dialoghi (rinuncia)", s.shots[1],
      "Chiamarlo \"Togli questa modifica\" o \"Ripristina com'era prima\".");
    return { status: restored ? "ok" : "ko",
      note: `Riga tolta: "${clip(removed, 100)}" (righe ${lines.length} → ${afterDel.length}); Cronologia: ${commits.length} modifiche; Annulla: "${clip(status, 100)}"; righe dopo Annulla: ${back.length}.` };
  });

  await step("P10", "Progetti", "La ricerca trova un termine (\"Tailwind\")", async (s) => {
    await goView("projects");
    await page.fill("#pjs-q", "Tailwind");
    await page.press("#pjs-q", "Enter");
    await page.waitForSelector("#pjs-out p", { timeout: 15000 });
    const hits = await page.locator("#pjs-out .pj-hit").count();
    const said = await page.locator("#pjs-out p").first().innerText();
    s.shots.push(await shot("ricerca"));
    let opened = "";
    if (hits) { await page.locator("#pjs-out .pj-hit").first().click(); await sleep(1200); opened = await page.locator("#pj-main > h3").first().innerText(); }
    const where = hits ? await page.locator("#pjs-out .pj-hit small").first().innerText() : "";
    if (/\.md:\d+/.test(where)) problem(4, "I risultati della ricerca mostrano il nome del file e il numero di riga (rules.md:7)", s.shots[0],
      "Mostrare \"Regole del progetto\" o \"Diario del 28 novembre\" al posto del file e della riga.", where);
    return { status: hits ? "ok" : "ko", note: `"${said}"; ${hits} risultati${hits ? `, il primo: "${clip(where, 80)}", aperto: ${opened}` : ""}.` };
  });

  // ---------------- 2. Memory ----------------
  await step("M1", "Memoria", "Prima apertura della pagina Memoria", async (s) => {
    await goView("memory");
    const txt = await page.locator("#memory-view").innerText();
    observed.memoryFirst = clip(txt, 700);
    s.shots.push(await shot("memoria-prima-apertura"));
    s.shots.push(await shotMobile("memoria"));
    if (/~\/\.cache|\.cache\/inga/.test(txt)) problem(3, "La pagina Memoria cita il percorso \"~/.cache/inga/store\"", s.shots[0],
      "Scrivere \"Tutto resta su questo computer\" e lasciare il percorso alla documentazione.");
    problem(2, "Due \"memorie\" diverse: la pagina Memoria (fatti brevi) e la memoria del lavoro nei Progetti (Diario, Regole, Il mio stile), senza una frase che spieghi la differenza", s.shots[0],
      "In cima a ciascuna pagina una riga che rimanda all'altra (\"Le decisioni e lo stile dei progetti sono in Progetti\"); oppure rinominare la pagina Memoria in \"Fatti su di te\".",
      "Memoria: " + clip(txt, 160));
    const en = await englishLeft("#memory-view");
    if (en.length) problem(3, "Testi in inglese nella pagina Memoria in italiano", s.shots[0], "Tradurre le chiavi mancanti.", en.join(" | "));
    return { note: clip(txt.split("\n").filter(Boolean).slice(-3).join(" · "), 220) };
  });

  await step("M2", "Memoria", "In una chat di Generale dico chi sono (Luca, Torino, Python)", async (s) => {
    await goView("projects");
    await page.locator("#pj-list .pj-item").first().click(); // General: new chats start there
    await sleep(800);
    await newChat();
    const ci = await chatInfo();
    observed.memDiag = ci.memDiag;
    const mb = await ensureMem();
    const memOn = mb.now;
    if (!mb.was) problem(1, "Con Qwen3-1.7B (sotto i 3B di parametri) il pulsante Memoria è spento in ogni nuova chat, senza dirlo: la guida dice che è acceso, la pagina Memoria dice \"attiva\", e i ricordi non vengono né salvati né richiamati", observed.memOffShot || "",
      "Dire perché sotto il pulsante (\"spenta: il modello è piccolo, accendila se vuoi\"), oppure tenere sempre acceso il richiamo (che non chiede strumenti al modello) e spegnere solo gli strumenti memory_remember/forget.");
    const r1 = await sendMsg("Ciao! Mi chiamo Luca, lavoro a Torino e preferisco Python per programmare.", { name: "memoria1" });
    s.shots.push(await shot("memoria-chat-fatti"));
    let acts = (r1.memory && r1.memory.actions) || [];
    let r2 = null;
    if (!acts.length) {
      r2 = await sendMsg("Ricordati queste cose di me, per favore.", { name: "memoria2" });
      s.shots.push(await shot("memoria-chat-ricordati"));
      acts = (r2.memory && r2.memory.actions) || [];
    }
    const approvals = [...r1.approvals, ...((r2 && r2.approvals) || [])];
    if (r1.shotApproval) s.shots.push(r1.shotApproval);
    if (r2 && r2.shotApproval) s.shots.push(r2.shotApproval);
    observed.memApprovals = approvals.map((a) => `${a.title} "${clip(a.cmd, 80)}" [${a.allow} / ${a.deny}]`);
    observed.memActions = acts.map((a) => `${a.tool}: ${clip(a.text || a.query || a.id, 80)}`);
    const summary = await page.locator("#messages .msg.assistant details.sources summary").last().innerText().catch(() => "");
    observed.memSummary = summary;
    if (!acts.length) problem(2, "Qwen3-1.7B non chiama memory_remember né quando dico chi sono né quando chiedo esplicitamente \"ricordati\"", s.shots[s.shots.length - 1],
      "Quando l'utente scrive \"ricordati/ricorda\" e il modello non salva nulla, proporre sotto la risposta un pulsante \"Salva nella Memoria\" con il testo del messaggio.");
    if (acts.some((a) => /\b(prefers|the user|works|is called|name is)\b/i.test(a.text || ""))) problem(2, "Il modello salva i ricordi in inglese (\"Prefers Python for programming\") anche se l'utente scrive in italiano", r1.shotApproval || s.shots[0],
      "Chiedere nella descrizione dello strumento memory_remember di scrivere il fatto nella lingua dell'utente.", observed.memActions.join(" | "));
    const savedN = acts.filter((a) => /remember/.test(a.tool)).length;
    if (savedN && savedN < 3) problem(3, `Dei tre fatti detti (nome, città di lavoro, linguaggio) il modello ne ha salvato ${savedN}`, s.shots[0],
      "Nella conferma \"Salvare questo nella memoria?\" proporre anche gli altri fatti del messaggio, o un pulsante \"Salva il messaggio intero\".");
    if (approvals.length) {
      const a = approvals[0];
      if (/^Save|memory\b/.test(a.title)) problem(3, "Il dialogo di conferma del salvataggio in memoria è in inglese", r1.shotApproval || "", "Tradurre ap.mem.*.");
    }
    return { status: acts.some((a) => /remember/.test(a.tool)) ? "ok" : "ko",
      note: `Pulsante Memoria: ${mb.was ? "acceso di default" : memOn ? "spento nella nuova chat, acceso a mano" : "spento e non si accende"}. ` +
        `Risposta 1 in ${Math.round(r1.secs)} s${r2 ? `, risposta 2 (\"ricordati\") in ${Math.round(r2.secs)} s` : ""}. ` +
        `Richieste di conferma: ${approvals.length ? observed.memApprovals.join("; ") : "nessuna"}. Azioni sulla memoria: ${observed.memActions.join("; ") || "nessuna"}. ` +
        `Sotto la risposta: "${summary || "niente"}".` };
  });

  await step("M3", "Memoria", "La pagina Memoria elenca i fatti", async (s) => {
    await goView("memory");
    let rows = await memRows();
    s.shots.push(await shot("memoria-elenco"));
    const n0 = rows.length;
    let added = false;
    if (!rows.some((r) => /torino|turin/i.test(r.text))) {
      // As the guide says when the model saves nothing: added by hand on the page.
      for (const f of ["Mi chiamo Luca.", "Lavoro a Torino.", "Preferisco Python per programmare."]) {
        await page.fill("#mem-new", f);
        await page.click("#mem-add");
        await sleep(1500);
      }
      added = true;
      rows = await memRows();
      s.shots.push(await shot("memoria-aggiunti-a-mano"));
    }
    observed.memRows = rows.map((r) => clip(r.all, 140));
    const enRows = rows.filter((r) => /\bchat\b/.test(r.all) && /\b(prefers|works|the user|is called|name is|lives)\b/i.test(r.text));
    if (enRows.length) problem(2, "Il modello salva i ricordi in inglese (\"" + clip(enRows[0].text, 60) + "\") anche se l'utente scrive in italiano", s.shots[0],
      "Chiedere nella descrizione dello strumento memory_remember di scrivere il fatto nella lingua dell'utente.");
    return { status: n0 ? "ok" : "parz", note: `${n0} ricordi salvati dalla chat${added ? `; aggiunti a mano i 3 fatti (ora ${rows.length})` : ""}: ${clip(observed.memRows.join(" | "), 260)}.` };
  });

  await step("M4", "Memoria", "Nuova chat: \"dove lavoro?\"", async (s) => {
    await newChat();
    const mb = await ensureMem();
    const ci = await chatInfo();
    const r = await sendMsg("Dove lavoro?", { name: "dove-lavoro" });
    s.shots.push(await shot("memoria-dove-lavoro"));
    const recalled = (r.memory && r.memory.recalled) || [];
    observed.recall1 = { answer: clip(r.content, 200), recalled: recalled.map((x) => clip(x.text, 60)) };
    observed.styleHasTorino = /torino|turin/i.test(ci.system);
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
    if (!recalled.length) problem(1, "Il ricordo \"Lavoro a Torino.\" non viene richiamato in una nuova chat (Memoria accesa) alla domanda \"Dove lavoro?\", anche se la ricerca della pagina Memoria lo trova", s.shots[0],
      "Usare per il richiamo della chat la stessa ricerca (e soglia) della pagina Memoria; dire sotto la risposta \"nessun ricordo abbastanza vicino\" quando non ne passa nessuno.",
      "Ricerca per significato sulla pagina Memoria: " + (observed.recallSearch.join(" | ") || "nessun risultato"));
    if (recalled.length && !/torino|turin/i.test(r.content)) problem(2, "Il ricordo su Torino arriva al modello ma la risposta a \"Dove lavoro?\" non lo usa (risponde parlando di sé come AI)", s.shots[0],
      "Presentare i ricordi come fatti sull'utente (\"Cose che l'utente ti ha detto: …\") e non solo come \"memorie\"; con modelli piccoli è determinante.");
    return { status: /torino|turin/i.test(r.content) ? "ok" : "ko",
      note: `Memoria ${mb.was ? "già accesa" : "accesa a mano"}; richiamati: ${recalled.length} (${observed.recall1.recalled.join("; ") || "nessuno"}); Torino anche nel prompt del progetto (Il mio stile): ${observed.styleHasTorino ? "sì" : "no"}; risposta in ${Math.round(r.secs)} s: "${clip(r.content, 140)}".` };
  });

  await step("M5", "Memoria", "Cancello il ricordo su Torino", async (s) => {
    await goView("memory");
    const row = page.locator("#mem-list tr", { hasText: /Torino/i }).first();
    if (!(await row.count())) return { status: "skip", note: "Nessun ricordo su Torino da cancellare." };
    await row.locator("button.danger").click();
    await page.waitForSelector("dialog#ask[open]", { timeout: 5000 });
    const q = await page.locator("#ask-msg").innerText();
    const rowText = await row.locator(".mem-text").innerText().catch(() => "");
    if (/luca|python/i.test(rowText)) problem(2, "Il modello ha salvato più fatti in un solo ricordo: per far dimenticare solo il posto di lavoro bisogna cancellare anche nome e linguaggio (o modificare il testo a mano)", "MEMSHOT",
      "Nella descrizione di memory_remember chiedere un fatto per ricordo; sulla pagina Memoria offrire \"Dividi\" per un ricordo con più fatti.", clip(rowText, 120));
    s.shots.push(await shot("memoria-conferma-cancella"));
    for (const pr of problems) if (pr.shot === "MEMSHOT") pr.shot = s.shots[0];
    await page.click("#ask-yes");
    await sleep(1500);
    const rows = await memRows();
    s.shots.push(await shot("memoria-dopo-cancella"));
    const gone = !rows.some((r) => /torino|turin/i.test(r.text));
    return { status: gone ? "ok" : "ko", note: `Domanda: "${clip(q, 120)}"; ricordi rimasti: ${rows.length}; Torino ${gone ? "sparito" : "ancora presente"}.` };
  });

  await step("M6", "Memoria", "Nuova chat: \"dove lavoro?\" dopo la cancellazione", async (s) => {
    await newChat();
    await ensureMem();
    const ci = await chatInfo();
    const r = await sendMsg("Dove lavoro?", { name: "dove-lavoro-dopo" });
    s.shots.push(await shot("memoria-dopo-cancella-chat"));
    const recalled = (r.memory && r.memory.recalled) || [];
    const knows = /torino|turin/i.test(r.content);
    const viaStyle = /torino|turin/i.test(ci.system);
    if (knows && viaStyle) problem(1, "Cancellato il ricordo \"Lavoro a Torino\" dalla pagina Memoria, il modello sa ancora che lavoro a Torino: lo ha scritto anche Il mio stile del progetto, che è un'altra memoria", s.shots[0],
      "Una sola memoria per i fatti personali: Il mio stile solo per lo stile delle risposte, oppure Cancella sulla pagina Memoria che propone di togliere la stessa riga da Il mio stile (e viceversa).");
    else if (knows && recalled.some((x) => /torino|turin/i.test(x.text))) problem(1, "Cancellato \"Lavoro a Torino.\", il modello sa ancora dove lavoro: un altro ricordo, salvato dal modello in inglese (\"" + clip(recalled.find((x) => /torino|turin/i.test(x.text)).text, 60) + "\"), ripete lo stesso fatto", s.shots[0],
      "Alla cancellazione di un ricordo proporre di cancellare anche quelli che dicono la stessa cosa (stessa ricerca per significato); al salvataggio, non salvare un fatto già presente.");
    else if (knows) problem(1, "Cancellato il ricordo, il modello risponde ancora \"Torino\"", s.shots[0], "Verificare che la cancellazione tolga anche l'embedding e che le chat aperte non tengano il vecchio richiamo.");
    return { status: knows ? "ko" : "ok",
      note: `Richiamati: ${recalled.length}; Torino nel prompt del progetto: ${viaStyle ? "sì" : "no"}; risposta: "${clip(r.content, 160)}".` };
  });

  // ---------------- 3. Two accounts ----------------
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
      await ensureMem();
      let r = { content: "", memory: null };
      try { r = await sendMsg("Come mi chiamo e che linguaggio preferisco?", { name: "bob-chat" }); }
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
        note: `Risposta a bob: "${clip(r.content, 140)}" (richiamati ${((r.memory && r.memory.recalled) || []).length}); l'admin vede il ricordo di bob: ${seen ? "sì" : "no"}; ricordi dell'admin: ${rows.length}.` };
    } finally { page = save; }
  });
}

// ================================ The report ================================
function report() {
  const icon = { ok: "✅ ok", ko: "❌ non va", parz: "⚠️ in parte", err: "💥 errore", skip: "⏭️ saltato" };
  const build = (() => { try { return JSON.parse(fs.readFileSync(process.env.BUILD_TIME_FILE || "", "utf8")).build_secs; } catch { return null; } })();
  const health = (() => { try { return JSON.parse(fs.readFileSync(path.join(OUT, "health-time.json"), "utf8")).health_secs; } catch { return null; } })();
  const L = [];
  L.push("# Verifica da utente reale: Progetti e Memoria della web UI di Inga", "");
  L.push(`Inga compilata dal sorgente di \`main\` (cargo build --release) su un runner GitHub ubuntu-24.04 (4 vCPU, solo CPU), \`inga serve\` con **Qwen3-1.7B Q4_K_M** (unsloth/Qwen3-1.7B-GGUF, Apache-2.0) su 127.0.0.1, HOME isolata; Chromium (Playwright) a 1280×800, lingua it-IT, più una schermata a 375 px per pagina. Data: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC.`, "");
  L.push(`Tempi: build ${build ? Math.round(build / 60) + " min" : "?"}, /health dopo ${health ?? "?"} s, percorso intero ${Math.round((Date.now() - t0all) / 60000)} min. Guida \`organize-chats-in-projects.md\` letta nel job (passi ritrovati: ${observed.guide}).`, "");
  const n = (k) => steps.filter((x) => x.status === k).length;
  L.push(`**Esito:** ${n("ok")} ok, ${n("parz")} in parte, ${n("ko")} non vanno, ${n("err")} errori, ${n("skip")} saltati su ${steps.length} passi.`, "");
  L.push("## Passi", "", "| # | Area | Passo | Esito | Tempo | Nota | Schermate |", "|---|---|---|---|---|---|---|");
  const cell = (s) => String(s).replace(/\|/g, "\\|").replace(/\n/g, " ");
  for (const s of steps) L.push(`| ${s.id} | ${s.area} | ${cell(s.title)} | ${icon[s.status]} | ${s.secs} s | ${cell(s.note)} | ${s.shots.filter(Boolean).map((f) => "`" + f + "`").join(" ")} |`);
  L.push("", "## Problemi, dal più grave", "");
  if (observed.englishAnswers && observed.englishAnswers.length) {
    const e = observed.englishAnswers;
    problem(2, `${e.length} risposte in inglese a domande in italiano (pagina e istruzioni in italiano)`, e[0].f,
      "Aggiungere al prompt di sistema della web UI la lingua della pagina (\"Rispondi in italiano\") quando la chat non ne dice un'altra; con i ricordi richiamati (in inglese) è ancora più necessario.",
      e.map((x) => `"${clip(x.q, 40)}" → "${clip(x.a, 60)}"`).join(" | "));
  }
  const sevName = { 1: "Grave", 2: "Importante", 3: "Medio", 4: "Minore" };
  const seen = new Set();
  const list = problems.filter((p) => { if (seen.has(p.title)) return false; seen.add(p.title); return true; }).sort((a, b) => a.sev - b.sev);
  if (!list.length) L.push("Nessun problema trovato dal percorso automatico.");
  list.forEach((p, i) => {
    L.push(`${i + 1}. **[${sevName[p.sev]}] ${p.title}.**${p.shot ? " Schermata: `" + p.shot + "`." : ""}${p.detail ? " (" + clip(scrub(p.detail), 300) + ")" : ""}  `);
    L.push(`   *Proposta:* ${p.fix}`);
  });
  L.push("", "## Variabilità tra le esecuzioni", "",
    "Qwen3-1.7B non è deterministico: i passi che dipendono dal modello cambiano da un'esecuzione all'altra. Nelle 4 esecuzioni precedenti di questo stesso workflow (runner uguali, stesso `main`): il Diario è stato scritto in 3 su 4 (in una tutte e tre le chat sono state giudicate \"niente da tenere\"); Regole del progetto e Il mio stile sono rimasti vuoti 4 volte su 4; la nuova chat non ha mai saputo che il framework è Astro; il modello ha chiamato memory_remember ogni volta che la Memoria era accesa, sempre scrivendo il fatto in inglese (due volte più fatti in un solo ricordo); la risposta dopo la conferma di salvataggio è rimasta ferma oltre 8 minuti 2 volte su 4, e la chat di bob con la Memoria accesa 2 volte su 2; con la Memoria accesa a mano il ricordo è stato richiamato 2 volte su 2, ma la risposta era in inglese e in una delle due diceva di non avere ricordi su dove lavoro; nessuna fuga di dati tra i due account in 4 su 4.", "");
  L.push("", "## Cosa ha scritto Inga (estratti)", "");
  const q = (label, v) => { if (v && (!Array.isArray(v) || v.length)) L.push(`- **${label}:** ${cell(clip(Array.isArray(v) ? v.join(" · ") : typeof v === "object" ? JSON.stringify(v) : v, 900))}`); };
  q("Pagina Progetti alla prima apertura", observed.projectsFirst && scrub(observed.projectsFirst));
  q("Esiti delle scritture della memoria", observed.writes);
  q("Diario", observed.diary);
  q("Regole del progetto", observed.rules);
  q("Il mio stile", observed.style);
  q("Risposta a \"che framework usiamo?\"", observed.chat4);
  q("Cronologia", observed.history);
  q("Pagina Memoria alla prima apertura", observed.memoryFirst && scrub(observed.memoryFirst));
  q("Conferme chieste per la memoria", observed.memApprovals);
  q("Azioni del modello sulla memoria", observed.memActions);
  q("Riquadro sotto la risposta", observed.memSummary);
  q("Ricordi elencati", observed.memRows);
  q("Richiamo \"dove lavoro?\"", observed.recall1);
  q("Ricerca \"Dove lavoro?\" sulla pagina Memoria", observed.recallSearch);
  q("Pulsante Memoria nelle nuove chat", observed.memButton);
  q("Avvisi della pagina durante le chat", observed.told);
  q("Errori JavaScript della pagina", observed.pageErrors);
  L.push("", "Legenda: ✅ ok · ⚠️ in parte · ❌ non va · 💥 errore del passo (la pagina non ha fatto ciò che lo script si aspettava) · ⏭️ saltato.", "");
  fs.writeFileSync(path.join(OUT, "report.md"), L.join("\n"));
  fs.writeFileSync(path.join(OUT, "timings.json"), JSON.stringify({ build_secs: build, health_secs: health, total_secs: Math.round((Date.now() - t0all) / 1000),
    steps: steps.map((s) => ({ id: s.id, status: s.status, secs: s.secs })) }, null, 1));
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

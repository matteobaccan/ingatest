// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// The Christmas hat of Inga's logo in the side bar and of the tab's icon, from 8 December to
// 6 January, both included, by the date of the device that shows the page. The days and the
// drawing are the ones of inga serve's web UI, copied from
// crates/inga-server/webui/js/hat.js: keep the two in sync (its tests/webui/hat.rs checks it).

function hatDay(d) {
  const m = d.getMonth(), n = d.getDate();
  return (m === 11 && n >= 8) || (m === 0 && n <= 6);
}
// The hat in the logo's 512 x 512 box, its point over the box's top edge (`#brand-mark svg`
// lets it overflow, index.html).
const HAT = `<g class="ia-hat" transform="translate(0 -58)">
  <path d="M 112,176 C 126,86 214,10 330,4 C 408,0 462,40 474,112 C 446,88 418,82 392,92 C 408,122 412,150 408,178 Z" fill="#D92D20"/>
  <path d="M 392,92 C 372,62 342,50 312,52 C 346,64 368,96 376,176 L 408,178 C 412,150 408,122 392,92 Z" fill="#B42318"/>
  <rect x="84" y="150" width="348" height="62" rx="31" fill="#FFFFFF" stroke="#D0D0DC" stroke-width="8"/>
  <circle cx="474" cy="126" r="36" fill="#FFFFFF" stroke="#D0D0DC" stroke-width="8"/>
</g>`;
// The tab's icon with the hat: logo.svg's drawing in a larger box, so that the hat is not cut.
const HAT_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-20 -110 552 632">
  <rect width="512" height="512" rx="112" fill="#0C0C0E"/>
  <g transform="translate(256 256) scale(1.08) translate(-256 -256)">
  <path d="M 244,102 C 178,102 122,136 100,194 C 132,198 172,192 244,168 Z" fill="#A5B4FC"/>
  <path d="M 94,212 C 78,252 80,290 92,314 C 136,304 184,288 244,254 L 244,184 C 178,208 132,214 94,212 Z" fill="#818CF8"/>
  <path d="M 100,328 C 122,378 170,410 244,410 L 244,272 C 186,302 140,318 100,328 Z" fill="#6366F1"/>
  <path d="M 268,102 C 334,102 390,136 412,194 C 380,198 340,192 268,168 Z" fill="#A5B4FC"/>
  <path d="M 418,212 C 434,252 432,290 420,314 C 376,304 328,288 268,254 L 268,184 C 334,208 380,214 418,212 Z" fill="#818CF8"/>
  <path d="M 412,328 C 390,378 342,410 268,410 L 268,272 C 326,302 372,318 412,328 Z" fill="#6366F1"/>
  </g>
  ${HAT}
</svg>`;
const icon = document.querySelector("link[rel=icon]"), plain = icon.getAttribute("href");
// Puts the hat on or takes it off, as the day says.
function hatApply() {
  const on = hatDay(new Date());
  const worn = document.querySelector("#brand-mark .ia-hat");
  if (on === !!worn) return;
  // Inside the globe's group, so it comes in with it.
  if (on) document.querySelector("#brand-mark .ia-all").insertAdjacentHTML("beforeend", HAT);
  else worn.remove();
  icon.setAttribute("href", on ? "data:image/svg+xml," + encodeURIComponent(HAT_ICON) : plain);
}
hatApply();
// A page left open for days: looked at again when its tab is.
document.addEventListener("visibilitychange", hatApply);

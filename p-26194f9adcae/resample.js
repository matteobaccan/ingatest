// Inga -- Local LLM inference engine in Rust.
// Copyright (c) Matteo Baccan -- https://github.com/matteobaccan/inga
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms (AGPL-3.0 section 7): ADDITIONAL-TERMS.md

// Sound at any rate as 16 kHz, what the speech models read, in blocks of any size: the same
// samples whatever the blocks. Everything above 8 kHz is taken out first: left in, a third of
// the samples kept of a 48 kHz microphone folds it back onto the speech at full level (a tone
// of 9 kHz came out at 7, one of 14 at 2, until 2026-12-25). Flat to 7 kHz, 57 dB down from
// 9 kHz on, about 2.4 ms for a second at 48 kHz (measured in Node.js 22 on a 4 vCPU Xeon).
// The class is that of `inga serve`'s page (crates/inga-server/webui/js/resample.js), which a
// test compares: that page is one classic script, this one loads modules.
export class To16k {
  constructor(from) {
    const gcd = (a, b) => (b ? gcd(b, a % b) : a), g = gcd(from, 16000);
    // An output sample every `step` / `phases` input samples.
    this.step = from / g;
    this.phases = 16000 / g;
    // The low-pass: cut at half the lower rate, 16 zero crossings of the sinc on each side.
    this.cut = Math.min(1, 16000 / from);
    this.half = Math.ceil(16 / this.cut);
    this.kernels = [];
    // The input kept, from `half` samples before the next output; silence before the start.
    this.kept = new Float32Array(this.half);
    this.at = this.half;
    this.phase = 0;
  }
  // The weights of the 2 `half` input samples around an output `phase` / `phases` of a sample
  // after the input's: a sinc under a Kaiser window (beta 6.5), made the first time.
  kernel(phase) {
    if (this.kernels[phase]) return this.kernels[phase];
    const bessel = (x) => { let sum = 1, term = 1; for (let i = 1; term > 1e-9 * sum; i++) sum += term *= (x / 2 / i) ** 2; return sum; };
    const n = 2 * this.half, out = new Float64Array(n);
    let sum = 0;
    for (let k = 0; k < n; k++) {
      const t = k - this.half + 1 - phase / this.phases, x = Math.PI * t * this.cut, r = t / this.half;
      sum += out[k] = (x ? Math.sin(x) / x : 1) * bessel(6.5 * Math.sqrt(Math.max(0, 1 - r * r)));
    }
    // The same level whatever the phase.
    return this.kernels[phase] = Float32Array.from(out, (w) => w / sum);
  }
  // The output samples that the input so far gives.
  push(x) {
    if (this.step === this.phases) return Float32Array.from(x);
    const all = new Float32Array(this.kept.length + x.length), n = 2 * this.half;
    all.set(this.kept);
    all.set(x, this.kept.length);
    const out = new Float32Array(Math.max(0, Math.ceil(((all.length - this.at) * this.phases) / this.step)));
    let made = 0;
    while (this.at + this.half < all.length) {
      const w = this.kernel(this.phase), from = this.at - this.half + 1;
      let s = 0;
      for (let k = 0; k < n; k++) s += all[from + k] * w[k];
      out[made++] = s;
      this.phase += this.step;
      this.at += Math.floor(this.phase / this.phases);
      this.phase %= this.phases;
    }
    const gone = Math.max(0, Math.min(this.at - this.half, all.length));
    this.kept = all.slice(gone);
    this.at -= gone;
    return out.subarray(0, made);
  }
  // What is left at the sound's end (a thousandth of a second), silence after it.
  end() {
    return this.step === this.phases ? new Float32Array(0) : this.push(new Float32Array(this.half));
  }
}

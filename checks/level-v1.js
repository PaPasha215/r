// Shared stereo gain. Measure before EQ and the listener's volume control.
// No audio is retained: ten 50 ms power measurements and a running mean.
class RadioLevel extends AudioWorkletProcessor {
  constructor() {
    super();
    this.history = new Float64Array(10);
    this.window = Math.round(sampleRate / 20);
    this.reset();
    this.port.onmessage = ({data}) => {
      if (data.id !== this.id) {
        this.id = data.id;
        this.reset();
      }
      this.reference = data.db;
      if (this.valid(this.reference)) this.base = this.offset(this.reference);
    };
  }
  valid(db) { return Number.isFinite(db) && db > -45 && db <= 0; }
  offset(db) { return Math.min(3, Math.max(-7, -16 - db)); }
  reset() {
    this.history.fill(0);
    this.count = this.frames = this.energy = this.mean = this.active = 0;
    this.base = this.trim = 0;
    this.reference = null;
    this.gain = this.target = 1;
    this.step = 0;
  }
  measure() {
    const power = this.energy / this.window;
    this.frames = this.energy = 0;
    this.history[this.count++ % 10] = power;
    let sum = 0;
    for (let i = 0; i < 10; i++) sum += this.history[i];
    const recent = sum / Math.min(this.count, 10);
    // While a stream is being checked, estimate the track level from audible sections.
    if (!this.valid(this.reference) && power > 0.0001 && power > this.mean * .04) {
      this.mean += (power - this.mean) / Math.min(++this.active, 600);
      if (this.active >= 20) this.base = this.offset(10 * Math.log10(this.mean));
    }
    const ref = this.valid(this.reference) ? this.reference : 10 * Math.log10(this.mean || 1);
    const delta = 10 * Math.log10(recent || 1e-12) - ref;
    // Leave rests, fades and small changes alone. Do not chase individual beats.
    let adjustment = 0;
    if (this.count >= 10 && (this.valid(this.reference) || this.active >= 20)) {
      if (delta > 3) adjustment = -Math.min(2, (delta - 3) * .45);
      if (delta < -3 && delta > -18 && power > 0.0001)
        adjustment = Math.min(2, (-delta - 3) * .4) * Math.min(1, (18 + delta) / 5);
    }
    this.trim += (adjustment - this.trim) * (adjustment < this.trim ? .32 : .18);
    this.target = 10 ** ((this.base + this.trim) / 20);
    this.step = 1 - Math.exp(-1 / (sampleRate * (this.target < this.gain ? .09 : .22)));
  }
  process(inputs, outputs) {
    const input = inputs[0], out = outputs[0];
    if (!input.length || !out.length) return true;
    const l = input[0], r = input[1] || l;
    for (let i = 0; i < l.length; i++) {
      this.energy += (l[i]*l[i] + r[i]*r[i]) * .5;
      if (++this.frames === this.window) this.measure();
      this.gain += (this.target - this.gain) * this.step;
      let g = this.gain;
      const peak = Math.max(Math.abs(l[i]), Math.abs(r[i])) * g;
      if (peak > .94) g *= (.94 + .06 * Math.tanh((peak - .94) / .06)) / peak;
      out[0][i] = l[i] * g;
      if (out[1]) out[1][i] = r[i] * g;
    }
    return true;
  }
}
registerProcessor('radio-level', RadioLevel);

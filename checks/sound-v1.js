/* Pirate RADIO. In-memory, single-channel decoded PCM. All marks are hints for listening. */
(function (root) {
  'use strict';
  const rounded = x => Math.round(x * 1000) / 1000;
  const BANDS = [70, 145, 215, 285, 365, 460, 570, 700, 860, 1050, 1280, 1550, 1900, 2350, 2920, 3710];
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  // 40 ms Hann window, zero-padded. Allocate tables and scratch space only once per file.
  function spectrum(rate) {
    const length = Math.round(rate * 0.04);
    let n = 1;
    while (n < length) n *= 2;
    const window = new Float32Array(length), reverse = new Uint32Array(n);
    const re = new Float32Array(n), im = new Float32Array(n), power = new Float32Array(n / 2);
    const cosine = new Float32Array(n / 2), sine = new Float32Array(n / 2);
    for (let i = 0; i < length; i++) window[i] = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (length - 1));
    for (let i = 0; i < n; i++) reverse[i] = (reverse[i >> 1] >> 1) | ((i & 1) * (n >> 1));
    for (let i = 0; i < n / 2; i++) {
      cosine[i] = Math.cos(2 * Math.PI * i / n);
      sine[i] = -Math.sin(2 * Math.PI * i / n);
    }
    function compute(x, start) {
      re.fill(0); im.fill(0);
      for (let i = 0; i < length; i++) re[reverse[i]] = x[start + i] * window[i];
      for (let step = 1; step < n; step *= 2) {
        const stride = n / (2 * step);
        for (let off = 0; off < n; off += 2 * step) {
          for (let i = off, k = 0; i < off + step; i++, k += stride) {
            const j = i + step;
            const r = re[j] * cosine[k] - im[j] * sine[k];
            const m = re[j] * sine[k] + im[j] * cosine[k];
            re[j] = re[i] - r; im[j] = im[i] - m;
            re[i] += r; im[i] += m;
          }
        }
      }
      for (let i = 0; i < power.length; i++) power[i] = re[i] ** 2 + im[i] ** 2;
      return power;
    }
    return { compute, length, hz: rate / n };
  }

  // Compare changes in 15 log-energy bands in successive, partly overlapping 400 ms windows.
  // Three signs per character. Keeping only changes suppresses gain and static EQ differences.
  function encode(now, prev) {
    let code = '';
    for (let i = 0; i < 15; i += 3) {
      let v = 0;
      for (let j = i; j < i + 3; j++) {
        const ratio = (now[j] + 1e-14) / (prev[j] + 1e-14);
        v = (v << 2) | (ratio > 1.55 ? 1 : ratio < 1 / 1.55 ? 2 : 0);
      }
      code += ALPHABET[v];
    }
    return code;
  }

  function analyze(samples, rate) {
    if (!(samples instanceof Float32Array) || samples.length === 0 || !Number.isFinite(rate) || rate < 8000 || rate > 384000) {
      throw new Error('Для проверки нужен непустой звуковой канал с известной частотой дискретизации.');
    }
    const duration = samples.length / rate;
    const warnings = [], silences = [], beeps = [];
    let quietStart = -1, peak = 0, energy = 0;
    for (let block = 0, start = 0; start < samples.length; block++) {
      const end = Math.min(samples.length, Math.round((block + 1) * rate / 100));
      let sum = 0;
      for (let j = start; j < end; j++) {
        const x = samples[j];
        sum += x * x;
        peak = Math.max(peak, Math.abs(x));
      }
      if (!Number.isFinite(sum)) throw new Error('В звуковом канале обнаружены недопустимые значения.');
      energy += sum;
      if (sum / (end - start) < 10 ** -5.5) {
        if (quietStart === -1) quietStart = start;
      } else if (quietStart !== -1) {
        if (quietStart >= rate * 5 && start <= samples.length - rate * 5 && start - quietStart >= 0.7 * rate) {
          silences.push([rounded(quietStart / rate), rounded(start / rate)]);
        }
        quietStart = -1;
      }
      start = end;
    }
    const fft = spectrum(rate), hz = fft.hz;
    const edges = BANDS.map(f => Math.ceil(f / hz));
    const hifreq = new Float64Array(Math.floor(rate / 2000));
    const radius = Math.ceil(51 / hz);
    let tone = null;
    const shortTones = [];
    function closeTone() {
      if (!tone) return;
      const len = tone.end - tone.start;
      // Isolated near-pure signals, or repeated short stationary tones
      // over music. A pitched instrument alone is not evidence of editing.
      if (len >= 0.1199 && len <= 2.5 && tone.hi - tone.lo <= 6 && tone.max / tone.min < 3.5) {
        if (tone.purity > 0.93 && len >= 0.1599) beeps.push([rounded(tone.start), rounded(tone.end)]);
        else if (tone.purity > 0.56 && tone.hi-tone.lo <= 4) shortTones.push(tone);
      }
      tone = null;
    }

    let code = '', previous = null, lastSlice = null;
    const slice = new Float64Array(15);
    for (let frame = 0; ; frame++) {
      const start = Math.round(frame * rate / 50);
      if (start + fft.length > samples.length) break;
      const p = fft.compute(samples, start);
      let total = 0, max = 0;
      for (let k = 1; k < p.length; k++) {
        total += p[k];
        if (p[k] > p[max]) max = k;
        const band = Math.floor(k * hz / 1000);
        if (band < hifreq.length) hifreq[band] += p[k];
      }
      let freq = 0, purity = 0, power = 0;
      if (max * hz >= 550 && max * hz <= 3200 && total > 0.00001 * fft.length ** 2) {
        let local = 0, weighted = 0;
        for (let k = max - radius; k <= max + radius; k++) {
          local += p[k]; weighted += p[k] * k;
        }
        if (local > 0.56 * total) {freq = weighted * hz / local; purity = local / total; power = local;}
      }
      if (!freq || (tone && (Math.abs(tone.freq - freq) > 6 || (tone.purity > 0.93) !== (purity > 0.93)))) closeTone();
      if (freq) {
        if (!tone) tone = { freq, start: frame / 50, min: power, max: power, purity, lo: freq, hi: freq };
        tone.end = frame / 50 + 0.04;
        tone.purity = Math.min(tone.purity,purity);
        tone.min = Math.min(tone.min, power); tone.max = Math.max(tone.max, power);
        tone.lo = Math.min(tone.lo, freq); tone.hi = Math.max(tone.hi, freq);
      }

      for (let b = 0; b < 15; b++) {
        for (let k = edges[b]; k < edges[b + 1]; k++) slice[b] += p[k];
      }
      if (frame % 10 === 9) {
        if (lastSlice) {
          const combined = new Float64Array(15);
          let highest = 0;
          for (let b = 0; b < 15; b++) {
            combined[b] = lastSlice[b] + slice[b];
            highest = Math.max(highest, combined[b]);
          }
          // Ignore faint encoding noise below the most active band.
          for (let b = 0; b < 15; b++) combined[b] = Math.max(combined[b], highest * 0.0001);
          if (previous) code += encode(combined, previous);
          previous = combined;
        }
        lastSlice = slice.slice();
        slice.fill(0);
      }
    }
    closeTone();
    for (const t of shortTones) {
      if (shortTones.some(other=>Math.abs(t.start-other.start)>.45 && Math.abs(t.freq-other.freq)<4))
        beeps.push([rounded(t.start),rounded(t.end)]);
    }
    beeps.sort((a,b)=>a[0]-b[0]);
    const rms = Math.sqrt(energy / samples.length);
    if (rms < 0.0001) warnings.push('Запись почти без звука. Проверьте громкость и содержимое.');
    if (silences.length) warnings.push('Найдены паузы от 0,7 с внутри записи. Прослушайте отмеченные участки.');
    if (beeps.length) warnings.push('Найдены ровные высокие тоны. Это могут быть сигналы заглушения или часть музыки.');
    // Only report an abrupt and sustained drop with meaningful energy in both preceding bands.
    let cutoffHz = null;
    const maxPower = Math.max(...hifreq);
    for (let i = 10; i <= hifreq.length - 2; i++) {
      if (hifreq[i - 1] > maxPower * 1e-6 && hifreq[i - 2] > maxPower * 1e-6 &&
          Math.max(...hifreq.subarray(i)) < hifreq[i - 1] * 0.001) {
        cutoffHz = i * 1000;
        warnings.push('Резкий спад спектра около ' + i + ' кГц. По нему нельзя установить исходное качество записи.');
        break;
      }
    }
    return { duration, silences, beeps, warnings, cutoffHz, fingerprint: code.length >= 100 ? 'pr1:' + code : null,
      peak: rounded(peak), rmsDb: rms > 0 ? Math.round(200 * Math.log10(rms)) / 10 : null };
  }

  function decode(fp) {
    if (typeof fp !== 'string' || !fp.startsWith('pr1:') || fp.length < 104 || (fp.length - 4) % 5) return null;
    const a = new Int8Array((fp.length - 4) * 3);
    for (let i = 4, j = 0; i < fp.length; i++) {
      let v = ALPHABET.indexOf(fp[i]);
      if (v === -1) return null;
      for (let k = 0; k < 3; k++, v >>= 2) {
        if ((v & 3) === 3) return null;
        a[j++] = (v & 3) === 2 ? -1 : v & 1;
      }
    }
    return a;
  }

  // Cosine similarity on signed changes, allowing encoder padding or a short intro.
  // Scores are evidence of resemblance only. Never attest a particular release by this score.
  function compare(first, second) {
    const a = decode(first), b = decode(second);
    if (!a || !b || Math.min(a.length, b.length) < Math.max(a.length, b.length) * 0.8) return null;
    let best = null;
    for (let offset = -150; offset <= 150; offset += 15) {
      const start = Math.max(0, -offset), end = Math.min(a.length, b.length - offset);
      if (end - start < Math.min(a.length, b.length) * 0.8) continue;
      let dot = 0, A = 0, B = 0;
      for (let i = start; i < end; i++) {
        const x = a[i], y = b[i + offset];
        dot += x * y; A += x * x; B += y * y;
      }
      if (Math.min(A, B) < Math.max(32, (end - start) * 0.04)) continue;
      best = Math.max(best || 0, dot / Math.sqrt(A * B));
    }
    return best === null ? null : rounded(Math.min(1, best));
  }
  root.PirateSound = Object.freeze({ analyze, compare });
})(typeof self !== 'undefined' ? self : globalThis);

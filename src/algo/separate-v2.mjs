import { istft, stft } from '../core/voice/dsp.js';
import { trackContours } from './separate-contour.mjs';

const EPSILON = 1e-12;
const gaussian = (distance) => Math.exp(-0.5 * distance * distance);

function sampleAt(values, bin) {
  const k = Math.floor(bin);
  const fraction = bin - k;
  return (values[k] ?? 0) * (1 - fraction) + (values[k + 1] ?? 0) * fraction;
}

function trackPitch(power, targets, binHz, rangeCents) {
  const energy = power.reduce((sum, value) => sum + value, 0);
  return targets.map((target, voice) => {
    const candidates = Math.ceil(rangeCents / 5);
    let best = target;
    let bestScore = 0;
    for (let step = -candidates; step <= candidates; step++) {
      const cents = candidates ? step * rangeCents / candidates : 0;
      const f0 = target * 2 ** (cents / 1200);
      let score = 0;
      for (let h = 1; h <= 16 && h * f0 < Math.min(4500, binHz * (power.length - 1)); h++) {
        const hz = h * f0;
        const contested = targets.some((other, index) => index !== voice &&
          Math.abs(hz - other * Math.max(1, Math.round(hz / other))) < 2.5 * binHz);
        if (contested) continue;
        const bin = hz / binHz;
        const center = sampleAt(power, bin);
        const sides = (sampleAt(power, bin - 3) + sampleAt(power, bin + 3)) / 2;
        score += Math.sqrt(Math.max(0, center - sides));
      }
      score *= gaussian(cents / 40);
      if (score > bestScore) {
        best = f0;
        bestScore = score;
      }
    }
    return { f0: best, voiced: bestScore > 0.035 * Math.sqrt(energy) && energy > EPSILON };
  });
}

function harmonicPowers(power, pitches, binHz, widthBins) {
  const partials = [];
  const byVoice = pitches.map(() => []);
  for (let voice = 0; voice < pitches.length; voice++) {
    const spacing = pitches[voice] / binHz;
    for (let h = 1; h * spacing < power.length; h++) {
      const center = h * spacing;
      const from = Math.max(0, Math.ceil(center - 3 * widthBins));
      const to = Math.min(power.length - 1, Math.floor(center + 3 * widthBins));
      const shape = Float64Array.from({ length: to - from + 1 }, (_, k) =>
        gaussian((from + k - center) / widthBins));
      const measured = sampleAt(power, center);
      const partial = { voice, center, from, shape, measured, gain: measured, prior: 0, overlap: 0 };
      byVoice[voice].push(partial);
      partials.push(partial);
    }
  }

  for (const partial of partials) {
    for (let voice = 0; voice < pitches.length; voice++) {
      if (voice === partial.voice) continue;
      const spacing = pitches[voice] / binHz;
      const nearest = spacing * Math.max(1, Math.round(partial.center / spacing));
      partial.overlap = Math.max(partial.overlap,
        gaussian((partial.center - nearest) / (1.5 * widthBins)));
    }
  }

  // Predict a shared harmonic from the same voice's adjacent, clearer partials.
  for (const voice of byVoice) {
    for (let h = 0; h < voice.length; h++) {
      const partial = voice[h];
      let sum = 0;
      let weight = 0;
      for (let j = Math.max(0, h - 3); j <= Math.min(voice.length - 1, h + 3); j++) {
        if (j === h) continue;
        const other = voice[j];
        const confidence = (1 - other.overlap) ** 2 / (j - h) ** 2;
        sum += confidence * Math.sqrt(other.measured);
        weight += confidence;
      }
      partial.prior = weight > 0 ? (sum / weight) ** 2 : partial.measured / pitches.length;
      partial.gain = (1 - partial.overlap) * partial.measured + partial.overlap * partial.prior;
    }
  }

  const combined = new Float64Array(power.length);
  for (const partial of partials) {
    for (let i = 0; i < partial.shape.length; i++) {
      combined[partial.from + i] += partial.gain * partial.shape[i];
    }
  }
  // Projected coordinate descent for non-negative regularized least squares.
  for (let pass = 0; pass < 5; pass++) {
    for (const partial of partials) {
      const ridge = 3 * partial.overlap ** 2;
      let gradient = ridge * (partial.prior - partial.gain);
      let curvature = ridge;
      for (let i = 0; i < partial.shape.length; i++) {
        const k = partial.from + i;
        const shape = partial.shape[i];
        gradient += shape * (power[k] - combined[k]);
        curvature += shape * shape;
      }
      const next = Math.max(0, partial.gain + gradient / curvature);
      const change = next - partial.gain;
      for (let i = 0; i < partial.shape.length; i++) {
        combined[partial.from + i] += change * partial.shape[i];
      }
      partial.gain = next;
    }
  }

  const modeled = pitches.map(() => new Float64Array(power.length));
  for (const partial of partials) {
    for (let i = 0; i < partial.shape.length; i++) {
      modeled[partial.voice][partial.from + i] += partial.gain * partial.shape[i];
    }
  }
  return { modeled, combined };
}

// Estimate a local spectral envelope at each bin, including the gaps between
// partials. A wider neighborhood at high frequencies follows speech bandwidth.
function bandEnergy(power, binHz) {
  const integral = new Float64Array(power.length + 1);
  for (let k = 0; k < power.length; k++) integral[k + 1] = integral[k] + power[k];
  return power.map((_, k) => {
    const radius = Math.ceil(Math.max(220 / binHz, 0.13 * k));
    return integral[Math.min(power.length, k + radius + 1)] - integral[Math.max(0, k - radius)];
  });
}

function separateAtScale(mix, sampleRate, targets, { frame, hop, rangeCents, widthBins, contours = null, contourHop = hop }) {
  const padding = frame / 2;
  const padded = new Float32Array(mix.length + frame + hop);
  padded.set(mix, padding);
  const spectrum = stft(padded, { frame, hop });
  const half = frame / 2;
  const binHz = sampleRate / frame;
  const output = targets.map(() => []);
  const f0Tracks = targets.map(() => new Float32Array(Math.ceil(mix.length / hop)));
  const powers = spectrum.frames.map(({ re, im }) =>
    Float64Array.from({ length: half + 1 }, (_, k) => re[k] ** 2 + im[k] ** 2));
  // 有跟踪曲线时用它当每帧的基频中心；否则退回"在固定目标附近搜索"。
  const pitchFrames = contours
    ? powers.map((_, t) => contours.map((curve) => {
      const idx = Math.min(curve.length - 1, Math.max(0, Math.round((t * hop) / contourHop)));
      const f0 = curve[idx] || 0;
      return { f0, voiced: f0 > 0 };
    }))
    : powers.map((power) => trackPitch(power, targets, binHz, rangeCents));

  for (let t = 0; t < spectrum.frames.length; t++) {
    const { re, im } = spectrum.frames[t];
    const power = powers[t];
    const tracks = pitchFrames[t];
    const pitches = tracks.map(({ f0, voiced }, voice) => {
      if (contours) return voiced ? f0 : targets[voice];
      const before = pitchFrames[t - 1]?.[voice];
      const after = pitchFrames[t + 1]?.[voice];
      return voiced && before?.voiced && after?.voiced
        ? before.f0 + f0 + after.f0 - Math.min(before.f0, f0, after.f0) - Math.max(before.f0, f0, after.f0)
        : f0;
    });
    const { modeled, combined } = harmonicPowers(power, pitches, binHz, widthBins);
    const bands = modeled.map((bins) => bandEnergy(bins, binHz));
    const activity = modeled.map((bins) => bins.reduce((sum, value) => sum + value, 0));
    const totalActivity = activity.reduce((sum, value) => sum + value, 0);
    const allBands = bandEnergy(combined, binHz);

    for (let voice = 0; voice < targets.length; voice++) {
      if (t < f0Tracks[voice].length && tracks[voice].voiced) f0Tracks[voice][t] = pitches[voice];
      const reOut = new Float32Array(frame);
      const imOut = new Float32Array(frame);
      const global = totalActivity > EPSILON ? activity[voice] / totalActivity : 1 / targets.length;
      for (let k = 0; k <= half; k++) {
        const harmonic = Math.max(0, combined[k]);
        const residual = Math.max(0, power[k] - harmonic);
        const local = allBands[k] > EPSILON ? bands[voice][k] / allBands[k] : global;
        const background = 0.4 * local + 0.6 * global;
        const mask = (modeled[voice][k] + residual * background) / Math.max(EPSILON, harmonic + residual);
        reOut[k] = re[k] * mask;
        imOut[k] = im[k] * mask;
        if (k > 0 && k < half) {
          reOut[frame - k] = reOut[k];
          imOut[frame - k] = -imOut[k];
        }
      }
      output[voice].push({ re: reOut, im: imOut });
    }
  }

  return targets.map((target, voice) => {
    const signal = istft({ frames: output[voice] }, spectrum);
    return { target, signal: signal.slice(padding, padding + mix.length), f0Track: f0Tracks[voice] };
  });
}

/**
 * Separate a mono mix into target-ordered, mix-length stems.
 * f0Track[t] describes the frame centered at sample t * hop. Zero means
 * insufficient pitch evidence. frame and hop refer to the middle window size.
 */
export function separateVoices(mix, sampleRate, targets, opts = {}) {
  const {
    frame = 2048, hop = frame / 8, rangeCents = 20,
    preservePitch = false, bandSemitones = 3,
  } = opts;
  const notes = Array.from(targets);
  if (!notes.length) return [];
  if (!Number.isInteger(frame) || frame < 32 || frame > 65536 || (frame & (frame - 1)) ||
      !Number.isInteger(hop) || hop < 1 || hop > frame / 2 ||
      !Number.isFinite(rangeCents) || rangeCents < 0 || rangeCents > 1200) {
    throw new RangeError('Invalid analysis options');
  }
  if (!Number.isFinite(sampleRate) || sampleRate <= 0 ||
      notes.some((target) => !Number.isFinite(target) || target <= 0 || target >= sampleRate / 2)) {
    throw new RangeError('Targets must be positive frequencies below Nyquist');
  }
  if (!mix.length) return notes.map((target) => ({
    target, signal: new Float32Array(0), f0Track: new Float32Array(0),
  }));

  // Short windows follow onsets; long windows distinguish nearby partials.
  // preservePitch 时先逐帧跟踪每人的音高曲线，再交给联合拟合，避免把语调压平。
  let contours = null;
  if (preservePitch) {
    const probe = stft(mix, { frame, hop });
    const probeBinHz = sampleRate / frame;
    const probePowers = probe.frames.map(({ re, im }) =>
      Float32Array.from({ length: frame / 2 }, (_, k) => Math.hypot(re[k], im[k])));
    contours = trackContours(probePowers, notes, probeBinHz, { bandSemitones, hop });
  }
  const shared = { rangeCents, contours, contourHop: hop };
  const middle = separateAtScale(mix, sampleRate, notes, { frame, hop, widthBins: 1.05, ...shared });
  const short = separateAtScale(mix, sampleRate, notes, {
    frame: frame / 2, hop: Math.max(1, Math.round(hop / 2)), widthBins: 0.8, ...shared,
  });
  const long = separateAtScale(mix, sampleRate, notes, {
    frame: frame * 2, hop: hop * 2, widthBins: 1.8, ...shared,
  });
  for (let voice = 0; voice < middle.length; voice++) {
    const { signal } = middle[voice];
    for (let i = 0; i < signal.length; i++) {
      signal[i] = 0.5 * signal[i] + 0.25 * (short[voice].signal[i] + long[voice].signal[i]);
    }
  }
  return middle;
}

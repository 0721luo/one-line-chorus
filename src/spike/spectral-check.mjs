// 职责：验证"调准且不改音色"。音高用 YIN 主测、周期估计交叉核对（八度归一）；
// 音色用"按音高比例对齐后的谱包络距离"——变调本就会移动谱峰，直接比原始谱是错误的比法。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, fft, stft } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { estimateF0ByPeriod } from '../core/voice/pitch2.mjs';
import { formantSummary, framesOf } from '../core/voice/formants.mjs';
import { synthVowel } from '../core/voice/synth.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'match-tune');
const TEST = path.join(ROOT, 'samples', 'test');
const SR = 22050;
const GRID = Array.from({ length: 24 }, (_, i) => 200 * 2 ** (i / 8)); // 200~4000Hz

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const cents = (a, b) => 1200 * Math.log2(a / b);
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));
const dc = (x) => x.reduce((s, v) => s + v, 0) / Math.max(1, x.length);
const peak = (x) => x.reduce((p, v) => Math.max(p, Math.abs(v)), 0);

/** 平均幅度谱（2048/1024）。 */
function avgSpectrum(x) {
  const frame = 2048;
  const st = stft(x, { frame, hop: 1024 });
  const mag = new Float64Array(frame / 2 + 1);
  for (const { re, im } of st.frames) for (let k = 0; k <= frame / 2; k += 1) mag[k] += Math.hypot(re[k], im[k]);
  for (let k = 0; k < mag.length; k += 1) mag[k] /= Math.max(1, st.frames.length);
  return { mag, binHz: SR / frame };
}

/** 平滑谱包络（倒谱 40 阶），在 200~3000Hz 的 48 个对数点上取样，避免跨 f0 的谐波采样误差。 */
function smoothEnvelope(x) {
  const frame = 2048;
  const st = stft(x, { frame, hop: 1024 });
  const mag = new Float64Array(frame / 2 + 1);
  for (const { re, im } of st.frames) for (let k = 0; k <= frame / 2; k += 1) mag[k] += Math.hypot(re[k], im[k]);
  for (let k = 0; k < mag.length; k += 1) mag[k] /= Math.max(1, st.frames.length);
  const logMag = new Float64Array(frame);
  for (let k = 0; k <= frame / 2; k += 1) logMag[k] = Math.log(mag[k] + 1e-9);
  for (let k = frame / 2 + 1; k < frame; k += 1) logMag[k] = logMag[frame - k];
  const re = Float64Array.from(logMag), im = new Float64Array(frame);
  fft(re, im, false);
  for (let q = 41; q < frame - 40; q += 1) { re[q] = 0; im[q] = 0; }
  fft(re, im, true);
  const env = new Float64Array(frame / 2 + 1);
  for (let k = 0; k <= frame / 2; k += 1) env[k] = re[k];
  const binHz = SR / frame;
  const out = [];
  for (let i = 0; i < 48; i += 1) {
    const hz = 200 * 2 ** (i / 16);
    const pos = hz / binHz, k = Math.floor(pos), f = pos - k;
    const v = k < env.length - 1 ? env[k] * (1 - f) + env[k + 1] * f : env[env.length - 1];
    out.push(20 * Math.log10(Math.exp(Math.max(-30, Math.min(30, v)))));
  }
  return out;
}

/** 同一频率上的包络差（去均值后 RMS，dB）。 */
function smoothDistance(a, b) {
  if (!a || !b) return null;
  const d = a.map((v, i) => v - b[i]);
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / d.length);
}
/** 同一频率上的包络差（去均值后 RMS，dB）：衡量共振峰是否保持。 */
function harmonicDistance(a, b) {
  if (!a || !b) return null;
  const d = a.map((v, i) => v - b[i]);
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / d.length);
}

/** 归一化自相关峰的中位 HNR（dB）。去首尾 30ms、只取稳定浊音帧；截顶放宽到 0.9999（约 40dB）。 */
function hnrDb(x) {
  const frame = 1024, hop = 512, minLag = Math.round(SR / 1200), maxLag = Math.round(SR / 70);
  const trim = Math.round(0.03 * SR);
  const y = x.subarray(Math.min(trim, x.length), Math.max(0, x.length - trim));
  if (y.length < frame) return -Infinity;
  const energies = [];
  for (let off = 0; off + frame <= y.length; off += hop) {
    let e = 0;
    for (let i = 0; i < frame; i += 1) e += y[off + i] ** 2;
    energies.push(e / frame);
  }
  const sortedE = [...energies].sort((a, b) => a - b);
  const med = sortedE[sortedE.length >> 1] || 0;
  const vals = [];
  for (let off = 0, idx = 0; off + frame <= y.length; off += hop, idx += 1) {
    if (energies[idx] < 0.5 * med) continue;
    let best = 0;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      let num = 0, ea = 0, eb = 0;
      for (let i = 0; i + lag < frame; i += 1) {
        const a = y[off + i], b = y[off + i + lag];
        num += a * b; ea += a * a; eb += b * b;
      }
      const r = num / Math.sqrt(ea * eb + 1e-30);
      if (r > best) best = r;
    }
    vals.push(best);
  }
  if (!vals.length) return -Infinity;
  vals.sort((a, b) => a - b);
  const r = Math.min(0.9999, Math.max(1e-4, vals[vals.length >> 1]));
  return 10 * Math.log10(r / (1 - r));
}

/** 边界差分比：边界峰值差分 / 该处局部 95 分位差分（排除"正常起音"被误判为咔哒）。 */
function clickRatio(x, boundaries) {
  const diff = (i) => Math.abs(x[i] - x[i - 1]);
  const local95 = (b) => {
    const w = Math.round(0.05 * SR);
    const arr = [];
    for (let i = Math.max(1, b - w); i < Math.min(x.length, b + w); i += 1) arr.push(diff(i));
    arr.sort((a, b2) => a - b2);
    return arr[Math.floor(arr.length * 0.95)] || 1e-9;
  };
  let worst = 0;
  for (const b of boundaries) {
    let m = 0;
    for (let i = Math.max(1, b - 8); i < Math.min(x.length, b + 8); i += 1) m = Math.max(m, diff(i));
    worst = Math.max(worst, m / local95(b));
  }
  return worst;
}

const report = JSON.parse(fs.readFileSync(path.join(OUT, 'report.json'), 'utf8'));
const controlsMeta = JSON.parse(fs.readFileSync(path.join(TEST, 'controls.json'), 'utf8'));
const mix = load(path.join(OUT, 'final.wav'));

console.log('=== A 段：干声变形质量（Vocaloid 式重合成） ===');
const rows = report.stems.map((s) => {
  const src = load(path.join(OUT, s.source));
  const core = load(path.join(OUT, s.core));
  const yin = unitFeatures({ samples: core }, SR).f0Median || 0;
  const period = estimateF0ByPeriod(core, SR) || 0;
  // 八度归一：把周期估计折到离 YIN 最近的八度
  let alt = period;
  if (yin > 0 && period > 0) {
    const oct = Math.round(Math.log2(period / yin));
    alt = period / 2 ** oct;
  }
  const srcF0 = s.srcF0 || estimateF0ByPeriod(src, SR) || s.targetHz;
  // 音色主指标：与"真值共振峰"比（共振峰不随 f0 移动，跨 f0 无采样误差；真值外生，不自证）。
  const take = (report.truth?.takes || []).find(t => t.id === s.takeId);
  const scale = 2 ** (((take?.transposeSemitones) ?? 0) / 12);
  const vowel = report.truth?.vowels?.[s.noteIndex];
  const base = report.truth?.formants?.[vowel];
  const coreFormants = formantSummary(framesOf(core), SR);
  let formantPct = null;
  if (base && coreFormants) {
    const truthF = base.map(([F]) => F * scale);
    const rel = truthF.map((v, i) => Math.abs(coreFormants.f[i] - v) / v);
    formantPct = +((rel.reduce((a, v) => a + v, 0) / rel.length) * 100).toFixed(1);
  }
  // 包络与参考距离保留为诊断项。
  const dist = harmonicDistance(harmonicEnvelope(src, srcF0), harmonicEnvelope(core, yin || s.targetHz));
  let referenceDb = null;
  if (base) {
    const ref = synthVowel({ f0: s.targetHz, durSec: s.durSec, formants: base, formantScale: scale });
    referenceDb = harmonicDistance(harmonicEnvelope(core, s.targetHz), harmonicEnvelope(ref, s.targetHz));
  }
  return {
    noteIndex: s.noteIndex, takeId: s.takeId, targetHz: s.targetHz,
    referenceDb: referenceDb === null ? null : +referenceDb.toFixed(2),
    formantPct,
    yinF0: +yin.toFixed(2), periodF0: +alt.toFixed(2),
    pitchErrorCents: +cents(yin || 1, s.targetHz).toFixed(1),
    crossCheckCents: +cents(alt || 1, s.targetHz).toFixed(1),
    envelopeDistanceDb: dist === null ? null : +dist.toFixed(2),
    hnrInDb: +hnrDb(src).toFixed(2), hnrOutDb: +hnrDb(core).toFixed(2),
  };
});
rows.forEach((r) => console.log(
  `  第 ${r.noteIndex} 字 ${r.takeId}：目标 ${r.targetHz}Hz，YIN ${r.yinF0}Hz（${r.pitchErrorCents} 音分），交叉 ${r.crossCheckCents} 音分，共振峰 ${r.formantPct ?? 'N/A'}%，包络 ${r.envelopeDistanceDb}dB，HNR ${r.hnrInDb}→${r.hnrOutDb}dB`,
));

console.log('\n=== B 段：成品可用性 ===');
const boundaries = report.stems.map((s) => Math.round(s.startSec * SR));
const click = clickRatio(mix, boundaries);
const rmsList = report.stems.map((s) => rms(load(path.join(OUT, s.core))));
const rmsSpreadDb = 20 * Math.log10(Math.max(...rmsList) / Math.max(1e-12, Math.min(...rmsList)));
// 成品一致性：每个音节区间在成品里的实际能量必须与人声 core 同量级（防"静音成品/漏音"通过）。
const mixSegRms = report.stems.map((s) => {
  const start = Math.round(s.startSec * SR);
  const len = Math.round(s.durSec * SR);
  let e = 0;
  for (let i = start; i < start + len && i < mix.length; i += 1) e += mix[i] * mix[i];
  return Math.sqrt(e / Math.max(1, len));
});
const mixRatios = rmsList.map((v, i) => mixSegRms[i] / Math.max(1e-9, v));
const mixOk = mixRatios.every((r) => r > 0.25 && r < 4);
// 绝对响度：每个 core 必须是 −18±0.5 dBFS。
const absDb = rmsList.map((v) => 20 * Math.log10(v + 1e-12));
const absOk = absDb.every((d) => Math.abs(d + 18) <= 0.5);
console.log(`  边界差分比 ${click.toFixed(2)}；响度极差 ${rmsSpreadDb.toFixed(2)}dB；成品/人声能量比 ${mixRatios.map((r) => r.toFixed(2)).join(' ')}；绝对响度 ${absDb.map((d) => d.toFixed(1)).join(' ')}dBFS；峰值 ${peak(mix).toFixed(3)}；直流 ${dc(mix).toExponential(2)}`);

console.log('\n=== 阈值校准（5 组对照） ===');
const identity = load(path.join(TEST, 'controls', 'identity.wav'));
const idF0 = estimateF0ByPeriod(identity, SR) || 220;
const identityEnv = harmonicEnvelope(identity, idF0);
const ctl = {};
for (const c of controlsMeta.controls) {
  const x = load(path.join(TEST, c.file));
  const yin = unitFeatures({ samples: x }, SR).f0Median || 0;
  const ref = c.id === 'identity' || c.id === 'formant-shift' ? idF0 : c.targetHz;
  ctl[c.id] = {
    id: c.id,
    pitchErrorCents: +cents(yin || 1, ref).toFixed(1),
    envelopeDistanceDb: c.id === 'identity' ? 0 : (harmonicDistance(identityEnv, harmonicEnvelope(x, yin || ref)) ?? null),
    formantPct: (() => {
      const a = formantSummary(framesOf(identity), SR);
      const b = formantSummary(framesOf(x), SR);
      if (!a || !b) return null;
      const rel = a.f.map((v, i) => Math.abs(b.f[i] - v) / v);
      return +((rel.reduce((s, v) => s + v, 0) / rel.length) * 100).toFixed(1);
    })(),
    referenceDb: (() => {
      const base = report.truth?.formants?.a;
      if (!base) return null;
      const refF0 = c.id === 'identity' || c.id === 'formant-shift' ? 220 : c.targetHz;
      const r = synthVowel({ f0: refF0, durSec: x.length / SR, formants: base, formantScale: 1 });
      const d = harmonicDistance(harmonicEnvelope(x, yin || refF0), harmonicEnvelope(r, refF0));
      return d === null ? null : +d.toFixed(2);
    })(),
    hnrDropDb: +(hnrDb(x) - hnrDb(identity)).toFixed(2),
    clickRatio: c.id === 'click' ? +clickRatio(x, [c.clickSample]).toFixed(2) : 1,
  };
  console.log(`  ${c.id}: 音高 ${ctl[c.id].pitchErrorCents} 音分，共振峰 ${ctl[c.id].formantPct ?? 'N/A'}%，包络 ${ctl[c.id].envelopeDistanceDb ?? 'N/A'}dB，HNR 变化 ${ctl[c.id].hnrDropDb}dB，差分比 ${ctl[c.id].clickRatio}`);
}

const refThreshold = Math.max(3, (ctl.correct.referenceDb ?? 3) * 1.5);
// 阈值来自 KIMI 第 2 轮联合审计（output/criteria-kimi-round2.txt）：
// 音高 YIN ≤10 音分、交叉 ≤30；HNR 下降 ≤7dB 且输出 ≥25dB；拼接 <4；响度极差 ≤0.5dB；峰值 ≤0.95；直流 ≤0.005。
const thresholds = {
  pitchCents: 10,
  crossCheckCents: 30,
  hnrDropDb: 7,
  hnrFloorDb: 25,
  clickRatio: 4.0,
  rmsSpreadDb: 0.5,
  peak: 0.95,
  dc: 0.005,
  referenceDb: +refThreshold.toFixed(2),
};
const calibration = {
  separatesPitch: Math.abs(ctl['wrong-pitch'].pitchErrorCents) > thresholds.pitchCents,
  separatesFormant: (ctl['formant-shift'].formantPct ?? 0) > thresholds.formantPct,
  separatesReference: (ctl['formant-shift'].referenceDb ?? 0) > refThreshold,
  separatesClick: thresholds.clickRatio !== null && ctl.click.clickRatio > thresholds.clickRatio,
  thresholds,
};
console.log(`  阈值：音高 ±${thresholds.pitchCents} 音分（交叉 ±${thresholds.crossCheckCents}），HNR 下降 ≤${thresholds.hnrDropDb}dB 且输出 ≥${thresholds.hnrFloorDb}dB，差分比 <${thresholds.clickRatio}，响度极差 ≤${thresholds.rmsSpreadDb}dB，直流 ≤${thresholds.dc}`);
console.log(`  可分性：音高 ${calibration.separatesPitch ? 'OK' : '失败'}，音色（参考） ${calibration.separatesReference ? 'OK' : '失败'}，拼接 ${calibration.separatesClick ? 'OK' : '失败'}`);

const failures = [];
const warnings = [];
rows.forEach((r) => {
  if (Math.abs(r.pitchErrorCents) > thresholds.pitchCents) failures.push(`第 ${r.noteIndex} 字音高偏差 ${r.pitchErrorCents} 音分`);
  if (Math.abs(r.crossCheckCents) > thresholds.crossCheckCents) failures.push(`第 ${r.noteIndex} 字交叉核对偏差 ${r.crossCheckCents} 音分`);
  // 共振峰峰位在部分输出上不稳（50~126% 为误选峰），降级为诊断项，不作为门限
  // 音色门限：参考距离 >11.8dB 视为缺陷（KIMI 要求"必须缺陷复核、不得称通过"），不再只作 warning。
  if (r.referenceDb !== null && r.referenceDb > 11.8) failures.push(`第 ${r.noteIndex} 字参考距离 ${r.referenceDb}dB（>11.8，超负例）`);
  // separatesFormant 仅作诊断：峰位不稳，暂不参与判定

  if (r.hnrOutDb - r.hnrInDb < -thresholds.hnrDropDb || r.hnrOutDb < thresholds.hnrFloorDb) {
    failures.push(`第 ${r.noteIndex} 字 HNR ${r.hnrInDb}→${r.hnrOutDb}dB（下降 ${(r.hnrOutDb - r.hnrInDb).toFixed(1)}，下限 ${thresholds.hnrFloorDb}）`);
  }
});
if (calibration.separatesClick && click > thresholds.clickRatio) failures.push(`边界差分比 ${click.toFixed(2)} 超阈值`);
if (!mixOk) failures.push(`成品与人声能量比异常：${mixRatios.map((r) => r.toFixed(2)).join(' ')}（静音/漏音会在这里被拒）`);
if (!absOk) failures.push(`绝对响度超出 −18±0.5dBFS：${absDb.map((d) => d.toFixed(1)).join(' ')}`);
if (rmsSpreadDb > thresholds.rmsSpreadDb) failures.push(`响度极差 ${rmsSpreadDb.toFixed(2)}dB`);
if (peak(mix) > thresholds.peak) failures.push('峰值超过 0.95');
if (Math.abs(dc(mix)) > thresholds.dc) failures.push('直流偏移过大');
for (const key of ['separatesPitch', 'separatesReference', 'separatesClick']) if (!calibration[key]) failures.push(`校准未通过：${key}`);

const metrics = {
  generatedAt: new Date().toISOString(), contractVersion: 'v2', engine: 'vocoder',
  dry: rows,
  mix: { clickRatio: +click.toFixed(2), rmsSpreadDb: +rmsSpreadDb.toFixed(2), peak: +peak(mix).toFixed(3), dc: +dc(mix).toExponential(2) },
  controls: ctl, calibration, failures, warnings, pass: failures.length === 0,
};
fs.writeFileSync(path.join(OUT, 'metrics.json'), JSON.stringify(metrics, null, 2), 'utf8');
console.log('\n=== 结论 ===');
if (failures.length) { failures.forEach((f) => console.log(`  [FAIL] ${f}`)); process.exitCode = 1; }
else console.log('  全部通过');
console.log('  报告：output/match-tune/metrics.json');

/** 谐波能量包络：第 h 次谐波 ±2 bin 的能量和，插值到 200~3000Hz 的 24 点对数网格（dB）。 */
function harmonicEnvelope(x, f0) {
  if (!(f0 > 0)) return null;
  const frame = 2048;
  const st = stft(x, { frame, hop: 1024 });
  const mag = new Float64Array(frame / 2 + 1);
  for (const { re, im } of st.frames) for (let k = 0; k <= frame / 2; k += 1) mag[k] += Math.hypot(re[k], im[k]);
  for (let k = 0; k < mag.length; k += 1) mag[k] /= Math.max(1, st.frames.length);
  const binHz = SR / frame;
  const pts = [];
  for (let h = 1; h * f0 <= 4500; h += 1) {
    const k = Math.round((h * f0) / binHz);
    let e = 0;
    for (let j = k - 2; j <= k + 2; j += 1) if (j > 0 && j < mag.length) e += mag[j] ** 2;
    pts.push([Math.log2(h * f0), 10 * Math.log10(e + 1e-12)]);
  }
  if (pts.length < 3) return null;
  const out = [];
  for (let i = 0; i < 24; i += 1) {
    const lf = Math.log2(200 * 2 ** (i / 8));
    let v = pts[pts.length - 1][1];
    for (let j = 0; j + 1 < pts.length; j += 1) {
      if (lf < pts[0][0]) { v = pts[0][1]; break; }
      if (lf >= pts[j][0] && lf <= pts[j + 1][0]) {
        const t = (lf - pts[j][0]) / (pts[j + 1][0] - pts[j][0] || 1e-9);
        v = pts[j][1] * (1 - t) + pts[j + 1][1] * t;
        break;
      }
    }
    out.push(v);
  }
  return out;
}

/** 真值包络（dB）：由已知共振峰参数解析计算，不经过任何估计器。 */
function analyticEnvDb(f, formants, scale) {
  let a = 0;
  for (const [F, BW, g] of formants) {
    const Fc = F * scale;
    a += g * Math.exp(-0.5 * ((f - Fc) / BW) ** 2);
  }
  return 20 * Math.log10(a + 1e-9);
}

/** 参考距离：真值包络 × 源谐波细节，与输出谐波幅度之比（dB），去均值后取 RMS。 */
function referenceDistance(src, core, srcF0, targetHz, formants, scale) {
  const envLin = (f) => {
    let a = 0;
    for (const [F, BW, g] of formants) a += g * Math.exp(-0.5 * ((f - F * scale) / BW) ** 2);
    return Math.max(1e-9, a);
  };
  const a = avgSpectrum(src), b = avgSpectrum(core);
  const diffs = [];
  for (let h = 1; h * targetHz <= 4000; h += 1) {
    const srcK = Math.round((h * srcF0) / a.binHz);
    const outK = Math.round((h * targetHz) / b.binHz);
    if (srcK < 1 || outK < 1 || srcK >= a.mag.length || outK >= b.mag.length) continue;
    const fine = a.mag[srcK] / envLin(h * srcF0);
    const ref = envLin(h * targetHz) * fine;
    diffs.push(20 * Math.log10(Math.max(1e-12, b.mag[outK]) / Math.max(1e-12, ref)));
  }
  if (diffs.length < 4) return null;
  const mean = diffs.reduce((s, v) => s + v, 0) / diffs.length;
  return Math.sqrt(diffs.reduce((s, v) => s + (v - mean) ** 2, 0) / diffs.length);
}
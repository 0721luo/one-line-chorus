// 职责：分离算法的验收度量。
//   S1 合成"人声+伴奏"：绝对 SI-SDR 与相对原混合的提升（标准夹具 ≥ +3dB；挑战组单列）
//   S2 真实歌曲片段：同音量 A/B 的诊断量（伴奏漏出、辅音保留、f0 连续性；HNR 只作参考，不设硬门槛）
//   S3 干净人声误伤：整段 SI-SDR ≥ 25dB，并按擦音/爆破音/尾辅音分别查局部丢失
//   S4 实时性：1 分钟音频 ≤ 60 秒，固定机器/采样率/声道并记录峰值内存
// 用法：node src/spike/check-separate.mjs [--only=S1,S2,S3,S4] [--json]
// 导出 siSdr / hnr 供其他脚本复用；只有直接运行才执行验收。

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, fft, stft } from '../core/voice/dsp.js';
import { separate } from '../core/voice/separate.mjs';
import { buildMixes, buildCleanVocals, buildStereoChallenge, loadCleanInterview, SR } from './build-mix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'samples', 'web');
const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const load = (name, dir = WEB) => decodeWav(new Uint8Array(fs.readFileSync(path.join(dir, name)))).channels[0];
const db10 = (v) => 10 * Math.log10(Math.max(v, 1e-20));
const fmt = (v, d = 2) => (Number.isFinite(v) ? v.toFixed(d) : String(v));

/** SI-SDR（scale-invariant）：a = <est,ref>/<ref,ref>；SDR = 10log10(Σ(a·ref)² / Σ(est−a·ref)²)。 */
export function siSdr(est, ref) {
  const n = Math.min(est.length, ref.length);
  let dot = 0;
  let rr = 0;
  for (let i = 0; i < n; i += 1) { dot += est[i] * ref[i]; rr += ref[i] * ref[i]; }
  if (rr <= 0) return Number.NEGATIVE_INFINITY;
  const a = dot / rr;
  let eTarget = 0;
  let eNoise = 0;
  for (let i = 0; i < n; i += 1) {
    const t = a * ref[i];
    const e = est[i] - t;
    eTarget += t * t;
    eNoise += e * e;
  }
  return db10(eTarget / Math.max(1e-20, eNoise));
}

/**
 * HNR：逐帧归一化自相关峰（滞后 τ ∈ [sr/1000, sr/60]）取中位数，10log10(r/(1−r))，r 截顶 0.9999，去首尾 30ms。
 * 自相关用 FFT 计算（帧长 2048，补零到 4096，无循环混叠）。
 */
export function hnr(x, sr, { frame = 2048, hop = 512 } = {}) {
  const trim = Math.round(0.03 * sr);
  if (x.length <= trim * 2 + frame) return Number.NEGATIVE_INFINITY;
  const y = x.subarray(trim, x.length - trim);
  const nfft = frame * 2;
  const minLag = Math.max(2, Math.floor(sr / 1000));
  const maxLag = Math.min(frame - 1, Math.ceil(sr / 60));
  const re = new Float64Array(nfft);
  const im = new Float64Array(nfft);
  const cs = new Float64Array(nfft + 1);
  const rs = [];
  for (let off = 0; off + frame <= y.length; off += hop) {
    let e0 = 0;
    for (let i = 0; i < frame; i += 1) { const s = y[off + i]; e0 += s * s; }
    if (e0 < 1e-9) continue;
    re.fill(0); im.fill(0);
    for (let i = 0; i < frame; i += 1) re[i] = y[off + i];
    fft(re, im, false);
    for (let k = 0; k < nfft; k += 1) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; }
    fft(re, im, true);
    cs[0] = 0;
    for (let i = 0; i < nfft; i += 1) {
      const s = i < frame ? y[off + i] : 0;
      cs[i + 1] = cs[i] + s * s;
    }
    let best = 0;
    for (let tau = minLag; tau <= maxLag; tau += 1) {
      const eb = cs[frame + tau] - cs[tau];
      const r = re[tau] / Math.sqrt(e0 * eb + 1e-30);
      if (r > best) best = r;
    }
    rs.push(best);
  }
  if (!rs.length) return Number.NEGATIVE_INFINITY;
  rs.sort((p, q) => p - q);
  const r = Math.min(0.9999, rs[rs.length >> 1]);
  return db10(r / (1 - r));
}

const rmsOf = (x) => {
  let s = 0;
  for (let i = 0; i < x.length; i += 1) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
};

/** 把输出缩放到与输入同音量（同 RMS），用于 A/B 比较。 */
function matchLevel(est, ref) {
  const g = rmsOf(ref) / Math.max(1e-12, rmsOf(est));
  const out = new Float32Array(est.length);
  for (let i = 0; i < est.length; i += 1) out[i] = est[i] * g;
  return out;
}

/** 逐帧特征（帧长 512≈23ms，步长 256）：能量、高频占比（>3kHz）、归一化自相关峰。 */
export function frameStats(x, sr) {
  const frame = 512;
  const hop = 256;
  const out = [];
  const re = new Float64Array(frame);
  const im = new Float64Array(frame);
  const minLag = Math.max(2, Math.floor(sr / 1000));
  const maxLag = Math.min(frame - 1, Math.ceil(sr / 60));
  for (let off = 0; off + frame <= x.length; off += hop) {
    let e = 0;
    for (let i = 0; i < frame; i += 1) { const s = x[off + i]; e += s * s; re[i] = s * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (frame - 1))); im[i] = 0; }
    fft(re, im, false);
    let hi = 0;
    let all = 0;
    for (let k = 1; k < frame / 2; k += 1) {
      const p = re[k] * re[k] + im[k] * im[k];
      all += p;
      if ((k * sr) / frame >= 3000) hi += p;
    }
    let best = 0;
    for (let tau = minLag; tau <= maxLag; tau += 1) {
      let c = 0;
      let ea = 0;
      let eb = 0;
      for (let i = 0; i + tau < frame; i += 1) {
        const a = x[off + i];
        const b = x[off + i + tau];
        c += a * b;
        ea += a * a;
        eb += b * b;
      }
      const r = c / Math.sqrt(ea * eb + 1e-30);
      if (r > best) best = r;
    }
    out.push({ start: off, end: off + frame, energy: e / frame, hfRatio: all > 0 ? hi / all : 0, nacf: best });
  }
  return out;
}

/**
 * 干净语音的局部丢失检查：按擦音/爆破音/尾辅音分帧，分别算能量保留（dB）与该类帧的 SI-SDR，
 * 并给出逐帧 SI-SDR 的第 5 百分位（整段分数容易掩盖局部丢失）。
 */
export function localConsonantReport(est, ref, sr) {
  const fsRef = frameStats(ref, sr);
  const maxE = Math.max(...fsRef.map((f) => f.energy));
  const active = fsRef.filter((f) => f.energy >= 0.01 * maxE);
  const classes = { fricative: [], plosive: [], finalConsonant: [] };
  fsRef.forEach((f, i) => {
    const prev = fsRef.slice(Math.max(0, i - 3), i);
    const minPrev = prev.length ? Math.min(...prev.map((p) => p.energy)) : 0;
    const prevVoiced = i > 0 && fsRef[i - 1].nacf >= 0.6;
    const voicedBefore = fsRef.slice(Math.max(0, i - 3), i).some((p) => p.nacf >= 0.6);
    if (f.energy >= 0.01 * maxE && f.hfRatio >= 0.6 && f.nacf < 0.5) classes.fricative.push(f);
    if (f.energy >= 0.02 * maxE && prev.length && f.energy >= 4 * (minPrev + 1e-12)) classes.plosive.push(f);
    if (!prevVoiced && voicedBefore && f.energy >= 0.02 * maxE && f.nacf < 0.5) classes.finalConsonant.push(f);
  });
  const report = { frameSiSdrP5: null, classes: {} };
  const perFrame = active.map((f) => siSdr(est.subarray(f.start, f.end), ref.subarray(f.start, f.end))).filter(Number.isFinite).sort((a, b) => a - b);
  report.frameSiSdrP5 = perFrame.length ? perFrame[Math.floor(perFrame.length * 0.05)] : null;
  for (const [name, frames] of Object.entries(classes)) {
    if (!frames.length) { report.classes[name] = { frames: 0 }; continue; }
    let eIn = 0;
    let eOut = 0;
    const estCat = [];
    const refCat = [];
    for (const f of frames) {
      for (let i = f.start; i < f.end; i += 1) { eIn += ref[i] * ref[i]; eOut += est[i] * est[i]; }
      estCat.push(...est.subarray(f.start, f.end));
      refCat.push(...ref.subarray(f.start, f.end));
    }
    report.classes[name] = { frames: frames.length, retentionDb: db10(eOut / Math.max(1e-20, eIn)), siSdrDb: siSdr(Float32Array.from(estCat), Float32Array.from(refCat)) };
  }
  return report;
}

/** 把 truth timeline 变成逐帧真值 f0（与 separate 的 f0 帧对齐用）。 */
function truthF0At(timeline, tSec) {
  for (const seg of timeline) if (tSec >= seg.startSec && tSec <= seg.endSec) return seg.f0Hz;
  return 0;
}

/** 按 f0 轨迹把一段信号的频谱能量分成"谐波带内/带外"（用于量伴奏漏出）。 */
function bandSplit(x, sr, f0, f0HopSec) {
  const frame = 2048;
  const hop = 512;
  // 与 separate 一样前端补 frame/2，保证第 t 帧与 f0 轨迹的第 t 帧对齐
  const padded = new Float32Array(x.length + frame);
  padded.set(x, frame / 2);
  const st = stft(padded, { frame, hop });
  const half = frame / 2;
  const binHz = sr / frame;
  let inBand = 0;
  let outBand = 0;
  const mask = new Float32Array(half + 1);
  for (let t = 0; t < st.frames.length; t += 1) {
    const { re, im } = st.frames[t];
    const f = f0[Math.min(f0.length - 1, t)] || 0;
    mask.fill(0);
    if (f > 0) {
      for (let h = 1; h * f < 4200 && h <= 40; h += 1) {
        const c = (h * f) / binHz;
        const sig = Math.sqrt(1.5 * 1.5 + (h * f * 0.008) ** 2 / (binHz * binHz));
        for (let k = Math.max(0, Math.floor(c - 3 * sig)); k <= Math.min(half, Math.ceil(c + 3 * sig)); k += 1) {
          const d = (k - c) / sig;
          const w = Math.exp(-0.5 * d * d);
          if (w > mask[k]) mask[k] = w;
        }
      }
    }
    for (let k = 0; k <= half; k += 1) {
      const p = re[k] * re[k] + im[k] * im[k];
      inBand += mask[k] * p;
      outBand += (1 - mask[k]) * p;
    }
  }
  return { inBand, outBand };
}

/** 一段真实素材的同音量 A/B 诊断：伴奏漏出、辅音（高频）保留、f0 连续性，HNR 仅作参考。 */
function diagnose(seg, sr, opts) {
  const r = separate(seg, sr, opts);
  if (r.ok === false) return null;
  const out = matchLevel(r.signal, seg);
  const before = bandSplit(seg, sr, r.f0, r.f0HopSec);
  const after = bandSplit(out, sr, r.f0, r.f0HopSec);
  let hiIn = 0;
  let hiOut = 0;
  for (const f of frameStats(seg, sr)) hiIn += f.energy * f.hfRatio;
  for (const f of frameStats(out, sr)) hiOut += f.energy * f.hfRatio;
  let voiced = 0;
  let jumps = 0;
  for (let t = 1; t < r.f0.length; t += 1) {
    if (!(r.f0[t] > 0) || !(r.f0[t - 1] > 0)) continue;
    voiced += 1;
    if (Math.abs(1200 * Math.log2(r.f0[t] / r.f0[t - 1])) > 100) jumps += 1;
  }
  return {
    strength: +r.stats.strength.toFixed(2),
    accompaniment: +r.stats.accompaniment.toFixed(2),
    confidence: +r.confidence.toFixed(2),
    voicedRatio: +r.stats.voicedRatio.toFixed(2),
    f0JumpRatio: +(jumps / Math.max(1, voiced)).toFixed(3),
    leakBeforeDb: +db10(before.outBand / Math.max(1e-20, before.inBand + before.outBand)).toFixed(2),
    leakAfterDb: +db10(after.outBand / Math.max(1e-20, after.inBand + after.outBand)).toFixed(2),
    hfRetentionDb: +db10(hiOut / Math.max(1e-20, hiIn)).toFixed(2),
    hnrBeforeDb: +hnr(seg, sr).toFixed(2),
    hnrAfterDb: +hnr(out, sr).toFixed(2),
    vocalRms: +r.vocalRms.toFixed(4),
  };
}

function run(x, sr, opts) {
  const t0 = performance.now();
  const r = separate(x, sr, opts);
  const ms = performance.now() - t0;
  if (r.ok === false) return { ...r, ms };
  return { ...r, ms };
}

function main() {
  const args = process.argv.slice(2);
  const onlyArg = args.find((a) => a.startsWith('--only='));
  const ONLY = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').map((s) => s.trim().toUpperCase())) : null;
  const want = (k) => !ONLY || ONLY.has(k);
  const WRITE_JSON = args.includes('--json');

  const report = { generatedAt: new Date().toISOString(), node: process.version, rows: {} };
  const pass = { S1: null, S2: null, S3: null, S4: null };

  // ---------------- S1：合成"人声+伴奏"混合 ----------------
  if (want('S1')) {
    console.log('=== S1 合成"人声+伴奏"混合：绝对 SI-SDR 与相对原混合的提升（标准夹具判据 ≥ +3dB） ===');
    const rows = [];
    for (const m of buildMixes()) {
      const base = siSdr(m.mix, m.ref);
      const r = run(m.mix, m.sr);
      if (r.ok === false) { console.log(`  ${m.id}：分离失败 ${r.code} ${r.message}`); rows.push({ id: m.id, ok: false }); continue; }
      const after = siSdr(r.signal, m.ref);
      let f0Info = '';
      if (r.f0 && r.f0HopSec && m.timeline.length) {
        let voiced = 0;
        let good = 0;
        let octave = 0;
        for (let t = 0; t < r.f0.length; t += 1) {
          const truth = truthF0At(m.timeline, t * r.f0HopSec - (r.f0CenterOffsetSec || 0));
          if (!(truth > 0)) continue;
          voiced += 1;
          const est = r.f0[t];
          if (!(est > 0)) continue;
          const cents = 1200 * Math.log2(est / truth);
          if (Math.abs(cents) <= 50) good += 1;
          else if (Math.abs(Math.abs(cents) - 1200) <= 50) octave += 1;
        }
        f0Info = `  f0 命中 ${(100 * good / Math.max(1, voiced)).toFixed(0)}%（八度错 ${(100 * octave / Math.max(1, voiced)).toFixed(0)}%）`;
      }
      const row = {
        id: m.id, group: m.group, desc: m.desc, levelDb: m.levelDb,
        baselineDb: +base.toFixed(2), siSdrDb: +after.toFixed(2), gainDb: +(after - base).toFixed(2),
        strength: +r.stats.strength.toFixed(2), accompaniment: +r.stats.accompaniment.toFixed(2),
        confidence: +r.confidence.toFixed(2), ms: +r.ms.toFixed(0), pass: after >= 3,
      };
      rows.push(row);
      console.log(`  [${m.group === 'standard' ? '标准' : '挑战'}] ${m.id.padEnd(15)} 混合 ${fmt(base)}dB → 分离 ${fmt(after)}dB（${after - base >= 0 ? '+' : ''}${fmt(after - base)}dB） ${row.pass ? '过线' : '未过线'}  强度 ${row.strength} 伴奏证据 ${row.accompaniment}${f0Info}`);
    }
    report.rows.S1 = rows;
    // 立体声挑战：同一段 mid，带/不带侧声道各跑一次
    const sc = buildStereoChallenge();
    const base = siSdr(sc.mid, sc.ref);
    const mono = run(sc.mid, sc.sr);
    const withSide = run(sc.mid, sc.sr, { side: sc.side });
    if (mono.ok !== false && withSide.ok !== false) {
      const a = siSdr(mono.signal, sc.ref);
      const b = siSdr(withSide.signal, sc.ref);
      const row = { id: sc.id, group: 'challenge', desc: sc.desc, baselineDb: +base.toFixed(2), monoDb: +a.toFixed(2), withSideDb: +b.toFixed(2), gainDb: +(b - base).toFixed(2), pass: b >= 3 };
      rows.push(row);
      console.log(`  [挑战] ${sc.id.padEnd(15)} 混合 ${fmt(base)}dB → 单声道 ${fmt(a)}dB / 加侧声道 ${fmt(b)}dB（${b - base >= 0 ? '+' : ''}${fmt(b - base)}dB） ${row.pass ? '过线' : '未过线'}`);
    }
    const standard = rows.filter((r) => r.group === 'standard');
    pass.S1 = standard.length > 0 && standard.every((r) => r.pass);
    const challenge = rows.filter((r) => r.group === 'challenge');
    console.log(`  标准夹具：${pass.S1 ? '全部过线' : '有未过线'}；挑战组：${challenge.filter((r) => r.pass).length}/${challenge.length} 过线（单列，不作为 S1 判据）`);
  }

  // ---------------- S2：真实素材（同音量 A/B 诊断，不设硬门槛） ----------------
  if (want('S2')) {
    console.log('\n=== S2 真实素材：同音量 A/B 诊断（伴奏漏出/辅音保留/f0 连续性；HNR 仅参考，门槛已撤） ===');
    const rows = [];
    const song = load('web-22k.wav');
    console.log('  [演唱 web-22k.wav] 自动档（按伴奏证据决定强度） / 强制档（accLo=0.02, accHi=0.1）');
    for (const s of [2, 12, 22, 32, 42, 52]) {
      const seg = song.subarray(Math.round(s * SR), Math.round((s + 8) * SR));
      const auto = diagnose(seg, SR, {});
      const forced = diagnose(seg, SR, { accLo: 0.02, accHi: 0.1 });
      rows.push({ id: `song@${s}s`, auto, forced });
      console.log(`   ${String(s).padStart(2)}s 自动：强度 ${auto.strength} 证据 ${auto.accompaniment} | 漏出 ${auto.leakBeforeDb}→${auto.leakAfterDb}dB 高频 ${auto.hfRetentionDb}dB 跳变 ${(100 * auto.f0JumpRatio).toFixed(1)}% | HNR ${auto.hnrBeforeDb}→${auto.hnrAfterDb}`);
      console.log(`        强制：强度 ${forced.strength} | 漏出 ${forced.leakBeforeDb}→${forced.leakAfterDb}dB 高频 ${forced.hfRetentionDb}dB 跳变 ${(100 * forced.f0JumpRatio).toFixed(1)}% | HNR ${forced.hnrBeforeDb}→${forced.hnrAfterDb}`);
    }
    const interview = load('BV1tsCFzMEqc-22k.wav');
    console.log('  [访谈 BV1tsCFzMEqc-22k.wav 的垫乐重段] 自动档');
    for (const s of [60, 94, 174, 204, 384, 570]) {
      const seg = interview.subarray(Math.round(s * SR), Math.round((s + 8) * SR));
      const auto = diagnose(seg, SR, {});
      rows.push({ id: `interview@${s}s`, auto });
      console.log(`   ${String(s).padStart(3)}s 自动：强度 ${auto.strength} 证据 ${auto.accompaniment} 置信 ${auto.confidence} | 漏出 ${auto.leakBeforeDb}→${auto.leakAfterDb}dB 高频 ${auto.hfRetentionDb}dB 跳变 ${(100 * auto.f0JumpRatio).toFixed(1)}% | HNR ${auto.hnrBeforeDb}→${auto.hnrAfterDb}`);
    }
    report.rows.S2 = rows;
    // S2 是诊断项，但**不能因为"跑出了报告"就算达标**。分三种状态如实记录：
    //   bypass   —— 自动档强度为 0，等于没处理（真实演唱素材目前全部落在这里）
    //   improved —— 自动档确实降低了漏出
    //   reported —— 只跑了强制档作对照
    const autoRows = rows.filter((r) => r.auto);
    const bypass = autoRows.filter((r) => (r.auto.strength ?? 0) === 0).length;
    const improved = autoRows.filter((r) => (r.auto.strength ?? 0) > 0 && (r.auto.leakAfterDb ?? 0) < (r.auto.leakBeforeDb ?? 0)).length;
    report.s2Status = {
      total: autoRows.length, bypass, improved, reported: autoRows.length - bypass - improved,
      note: bypass === autoRows.length ? '自动档全部直通：真实演唱素材上的分离效果未得到验证' : '部分片段有实测改善',
    };
    // pass 只表示"诊断跑通且状态已如实记录"，不代表真实演唱的分离达标。
    pass.S2 = rows.length > 0;
    console.log(`  状态：直通 ${bypass}/${autoRows.length}，实测改善 ${improved}/${autoRows.length}，仅报告 ${autoRows.length - bypass - improved}/${autoRows.length}`);
    console.log('  判据：诊断项（伴奏漏出/字词可辨性/f0 连续性），不设 HNR 硬门槛；');
    console.log('        「达标」仅表示诊断跑通，**不代表真实演唱的分离效果已验证**。');
  }

  // ---------------- S3：干净人声误伤 ----------------
  if (want('S3')) {
    console.log('\n=== S3 干净人声误伤：整段 SI-SDR ≥ 25dB，并按辅音类别查局部丢失 ===');
    const rows = [];
    const forcedOpts = { accLo: 0.02, accHi: 0.1 };
    const report3 = (id, signal, sr, isGate) => {
      const r = run(signal, sr);
      if (r.ok === false) return;
      const v = siSdr(r.signal, signal);
      const local = localConsonantReport(r.signal, signal, sr);
      const cls = Object.entries(local.classes).map(([k, c2]) => (c2.frames ? `${k} ${c2.frames}帧 保留 ${fmt(c2.retentionDb, 1)}dB SI-SDR ${fmt(c2.siSdrDb, 1)}dB` : `${k} 无`)).join('；');
      const p5 = local.frameSiSdrP5;
      const ok = v >= 25 && (p5 === null || p5 >= 20);
      rows.push({ id, siSdrDb: Number.isFinite(v) ? +v.toFixed(2) : null, passthrough: r.stats.strength === 0, strength: +r.stats.strength.toFixed(3), accompaniment: +r.stats.accompaniment.toFixed(3), frameSiSdrP5: p5 === null ? null : +p5.toFixed(2), classes: local.classes, pass: ok, gate: isGate });
      const shown = r.stats.strength === 0 ? '直通（强度 0）' : `${fmt(v)}dB`;
      console.log(`  ${id.padEnd(22)} SI-SDR ${shown}  伴奏证据 ${r.stats.accompaniment.toFixed(3)}  逐帧 P5 ${p5 === null ? '—' : fmt(p5, 1) + 'dB'} ${isGate ? (ok ? '达标' : '未达标') : ''}`);
      console.log(`      局部：${cls}`);
      // 对照：强行处理（把阈值压到最低）时的损伤，说明为什么默认要直通
      const rf = run(signal, sr, forcedOpts);
      if (rf.ok !== false) {
        const vf = siSdr(rf.signal, signal);
        const lf = localConsonantReport(rf.signal, signal, sr);
        const cf = Object.entries(lf.classes).map(([k, c2]) => (c2.frames ? `${k} 保留 ${fmt(c2.retentionDb, 1)}dB` : `${k} 无`)).join('；');
        rows[rows.length - 1].forced = { siSdrDb: +vf.toFixed(2), frameSiSdrP5: lf.frameSiSdrP5 === null ? null : +lf.frameSiSdrP5.toFixed(2), classes: lf.classes };
        console.log(`      强行处理对照：SI-SDR ${fmt(vf)}dB，逐帧 P5 ${lf.frameSiSdrP5 === null ? '—' : fmt(lf.frameSiSdrP5, 1) + 'dB'}；${cf}`);
      }
    };
    for (const c of buildCleanVocals()) report3(c.id, c.signal, SR, true);
    for (const which of [1, 2]) { const real = loadCleanInterview(which); report3(`clean-interview${which === 1 ? '' : '2'}.wav`, real.signal, real.sampleRate, true); }
    report.rows.S3 = rows;
    pass.S3 = rows.length > 0 && rows.filter((r) => r.gate).every((r) => r.pass);
  }

  // ---------------- S4：实时性 ----------------
  if (want('S4')) {
    console.log('\n=== S4 实时性：1 分钟音频 ≤ 60 秒（单线程 Node） ===');
    const song = load('web-22k.wav');
    const seg = song.subarray(0, Math.round(60 * SR));
    const before = process.memoryUsage();
    const r = run(seg, SR);
    const after = process.memoryUsage();
    const sec = r.ms / 1000;
    const row = {
      audioSec: 60, sampleRate: SR, channels: 1,
      processSec: +sec.toFixed(2), realtimeFactor: +(60 / sec).toFixed(1),
      cpu: os.cpus()[0]?.model || 'unknown', cpuCount: os.cpus().length, node: process.version,
      heapUsedMb: +(after.heapUsed / 1048576).toFixed(1), rssMb: +(after.rss / 1048576).toFixed(1),
      maxRssMb: +(process.resourceUsage().maxRSS / 1024).toFixed(1),
      heapDeltaMb: +((after.heapUsed - before.heapUsed) / 1048576).toFixed(1),
      pass: sec <= 60,
    };
    report.rows.S4 = row;
    pass.S4 = row.pass;
    console.log(`  60s / ${SR}Hz / 单声道：处理 ${fmt(sec)}s（${fmt(60 / sec, 1)}× 实时） ${row.pass ? '达标' : '未达标'}`);
    console.log(`  机器：${row.cpu} ×${row.cpuCount}，Node ${row.node}；内存 heap ${row.heapUsedMb}MB（Δ${row.heapDeltaMb}MB）、rss ${row.rssMb}MB、峰值 RSS ${row.maxRssMb}MB`);
  }

  console.log('\n=== 汇总 ===');
  for (const k of ['S1', 'S2', 'S3', 'S4']) {
    const v = pass[k];
    if (k === 'S2' && v !== null && report.s2Status) {
      // S2 不能只报"达标"：它是诊断项，且真实演唱素材上自动档可能全部直通。
      const s = report.s2Status;
      console.log(`  S2：诊断跑通（自动档直通 ${s.bypass}/${s.total}，实测改善 ${s.improved}/${s.total}）——分离效果${s.improved > 0 ? '部分验证' : '未验证'}`);
      continue;
    }
    console.log(`  ${k}：${v === null ? '未跑' : v ? '达标' : '未达标'}`);
  }
  report.pass = pass;
  if (WRITE_JSON) {
    const out = path.join(ROOT, 'output', 'separate-check.json');
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n报告：${path.relative(ROOT, out)}`);
  }
}

if (IS_MAIN) main();

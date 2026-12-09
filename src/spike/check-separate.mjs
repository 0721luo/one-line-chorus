// 职责：分离算法的验收度量——S1 合成混合 SI-SDR、S2 真实歌曲 HNR 提升、S3 干净人声误伤、S4 实时性。
// 用法：node src/spike/check-separate.mjs [--only=S1,S2,S3,S4] [--json]
// 判据（来自任务书）：S1 SI-SDR ≥ +3dB；S2 HNR 提升 ≥ +3dB；S3 SI-SDR ≥ 25dB；S4 1 分钟音频 ≤ 60 秒。
// 导出 siSdr / hnr 供其他脚本复用；只有直接运行才执行验收。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, fft } from '../core/voice/dsp.js';
import { separate } from '../core/voice/separate.mjs';
import { buildMixes, buildCleanVocals, SR } from './build-mix.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'samples', 'web');
const IS_MAIN = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

const load = (name) => decodeWav(new Uint8Array(fs.readFileSync(path.join(WEB, name)))).channels[0];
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

/** 把 truth timeline 变成逐帧真值 f0（与 separate 的 f0 帧对齐用）。 */
function truthF0At(timeline, tSec) {
  for (const seg of timeline) if (tSec >= seg.startSec && tSec <= seg.endSec) return seg.f0Hz;
  return 0;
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
    console.log('=== S1 合成"人声+伴奏"混合：SI-SDR（相对干净人声），判据 ≥ +3dB ===');
    const rows = [];
    for (const m of buildMixes()) {
      const base = siSdr(m.mix, m.ref);
      const r = run(m.mix, m.sr);
      if (r.ok === false) { console.log(`  ${m.id}：分离失败 ${r.code} ${r.message}`); rows.push({ id: m.id, ok: false }); continue; }
      const after = siSdr(r.signal, m.ref);
      // f0 跟踪精度（真值来自 timeline；separate 返回的 f0 与其帧中心对齐）
      let f0Info = '';
      if (r.f0 && r.f0HopSec) {
        let voiced = 0;
        let good = 0;
        let octave = 0;
        for (let t = 0; t < r.f0.length; t += 1) {
          const tSec = t * r.f0HopSec;
          const truth = truthF0At(m.timeline, tSec);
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
      const row = { id: m.id, desc: m.desc, levelDb: m.levelDb, baselineDb: +base.toFixed(2), siSdrDb: +after.toFixed(2), gainDb: +(after - base).toFixed(2), ms: +r.ms.toFixed(0), pass: after >= 3 };
      rows.push(row);
      console.log(`  ${m.id.padEnd(9)} 混合 ${fmt(base)}dB → 分离 ${fmt(after)}dB（+${fmt(after - base)}dB） ${row.pass ? '达标' : '未达标'}${f0Info}  [${m.desc}]`);
    }
    report.rows.S1 = rows;
    pass.S1 = rows.length > 0 && rows.every((r) => r.pass);
  }

  // ---------------- S2：真实歌曲片段 HNR ----------------
  if (want('S2')) {
    console.log('\n=== S2 真实歌曲片段：HNR 提升，判据 ≥ +3dB ===');
    const song = load('web-22k.wav');
    const starts = [2, 12, 22, 32, 42, 52];
    const dur = 8;
    const rows = [];
    for (const s of starts) {
      const seg = song.subarray(Math.round(s * SR), Math.round((s + dur) * SR));
      const before = hnr(seg, SR);
      const r = run(seg, SR);
      if (r.ok === false) { console.log(`  ${s}s 起：分离失败 ${r.code}`); continue; }
      const after = hnr(r.signal, SR);
      const row = { startSec: s, durSec: dur, beforeDb: +before.toFixed(2), afterDb: +after.toFixed(2), gainDb: +(after - before).toFixed(2), ms: +r.ms.toFixed(0), pass: after - before >= 3 };
      rows.push(row);
      console.log(`  ${String(s).padStart(2)}s~${s + dur}s：HNR ${fmt(before)}dB → ${fmt(after)}dB（${after - before >= 0 ? '+' : ''}${fmt(after - before)}dB） ${row.pass ? '达标' : '未达标'}`);
    }
    const mean = rows.reduce((a, r) => a + r.gainDb, 0) / Math.max(1, rows.length);
    console.log(`  平均提升 ${fmt(mean)}dB`);
    report.rows.S2 = rows;
    pass.S2 = rows.length > 0 && rows.every((r) => r.pass);
  }

  // ---------------- S3：干净人声误伤 ----------------
  if (want('S3')) {
    console.log('\n=== S3 干净人声误伤：SI-SDR ≥ 25dB ===');
    const rows = [];
    for (const c of buildCleanVocals()) {
      const r = run(c.signal, SR);
      if (r.ok === false) { console.log(`  ${c.id}：分离失败`); continue; }
      const v = siSdr(r.signal, c.signal);
      rows.push({ id: c.id, siSdrDb: +v.toFixed(2), pass: v >= 25 });
      console.log(`  ${c.id.padEnd(14)} SI-SDR ${fmt(v)}dB ${v >= 25 ? '达标' : '未达标'}`);
    }
    report.rows.S3 = rows;
    pass.S3 = rows.length > 0 && rows.every((r) => r.pass);
    // 真实语音（访谈录音）只作参考：录音本身带环境噪声与垫乐，不是"干净人声"，不计入判据。
    for (const [name, startSec] of [['BV1tsCFzMEqc-22k.wav', 60], ['BV1XtChziEJY-22k.wav', 120]]) {
      const file = path.join(WEB, name);
      if (!fs.existsSync(file)) continue;
      const seg = load(name).subarray(Math.round(startSec * SR), Math.round((startSec + 8) * SR));
      const r = run(seg, SR);
      if (r.ok === false) continue;
      const v = siSdr(r.signal, seg);
      rows.push({ id: `${name}@${startSec}s`, siSdrDb: +v.toFixed(2), real: true, note: '参考项，不计入判据' });
      console.log(`  ${(name + '@' + startSec + 's').padEnd(28)} SI-SDR ${fmt(v)}dB（参考，录音含环境噪声与垫乐，不计入判据）`);
    }
  }

  // ---------------- S4：实时性 ----------------
  if (want('S4')) {
    console.log('\n=== S4 实时性：1 分钟音频 ≤ 60 秒（单线程 Node） ===');
    const song = load('web-22k.wav');
    const seg = song.subarray(0, Math.round(60 * SR));
    const r = run(seg, SR);
    const sec = r.ms / 1000;
    const row = { audioSec: 60, processSec: +sec.toFixed(2), realtimeFactor: +(60 / sec).toFixed(1), pass: sec <= 60 };
    report.rows.S4 = row;
    pass.S4 = row.pass;
    console.log(`  60s 音频处理 ${fmt(sec)}s（${fmt(60 / sec, 1)}× 实时） ${row.pass ? '达标' : '未达标'}`);
  }

  console.log('\n=== 汇总 ===');
  for (const k of ['S1', 'S2', 'S3', 'S4']) {
    const v = pass[k];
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

// 职责：真实人声单元级验证——从网上下载的歌曲音源里取浊音段，变调 ±3 半音，量音高、HNR、包络。
// 说明：这是"单元级"验证，不涉及多 take 匹配；用于回答"合成器在真实人声上会不会崩"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, stft } from '../core/voice/dsp.js';
import { unitFeatures } from '../core/analyze.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WEB = path.join(ROOT, 'samples', 'web');
const OUT = path.join(ROOT, 'output', 'web');
const SR = 22050;
fs.mkdirSync(OUT, { recursive: true });

const load = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];
const rms = (x) => Math.sqrt(x.reduce((s, v) => s + v * v, 0) / Math.max(1, x.length));

function hnrDb(x) {
  const frame = 1024, hop = 512, minLag = Math.round(SR / 1200), maxLag = Math.round(SR / 70);
  const trim = Math.round(0.03 * SR);
  const y = x.subarray(Math.min(trim, x.length), Math.max(0, x.length - trim));
  if (y.length < frame) return -Infinity;
  const vals = [];
  for (let off = 0; off + frame <= y.length; off += hop) {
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

function envelope(x, f0) {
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

function envDistance(a, b, ratio) {
  if (!a || !b) return null;
  const d = [];
  for (let i = 0; i < a.length; i += 1) {
    const f = 200 * 2 ** (i / 8) * ratio;
    const pos = 8 * Math.log2(f / 200);
    const k = Math.floor(pos), fr = pos - k;
    if (k < 0 || k + 1 >= b.length) continue;
    d.push(a[i] - (b[k] * (1 - fr) + b[k + 1] * fr));
  }
  if (d.length < 4) return null;
  const mean = d.reduce((s, v) => s + v, 0) / d.length;
  return Math.sqrt(d.reduce((s, v) => s + (v - mean) ** 2, 0) / d.length);
}

const src = load(path.join(WEB, 'web-22k.wav'));
const winSec = 0.6, win = Math.round(winSec * SR), hop = Math.round(0.3 * SR);
const windows = [];
for (let off = 0; off + win <= src.length; off += hop) {
  const seg = src.subarray(off, off + win);
  windows.push({ off, rms: rms(seg), seg });
}
windows.sort((a, b) => b.rms - a.rms);
const picks = [];
for (const w of windows) {
  if (picks.every((p) => Math.abs(p.off - w.off) > win)) picks.push(w);
  if (picks.length >= 6) break;
}

console.log('=== 真实人声单元级验证（vocoder2，±3 半音） ===');
const rows = [];
for (const p of picks) {
  const unit = unitFeatures({ samples: p.seg }, SR);
  if (unit.ok === false) { console.log(`  ${(p.off / SR).toFixed(1)}s 单元分析失败：${unit.code} ${unit.message}`); continue; }
  if (!(unit.f0Median > 0)) { console.log(`  ${(p.off / SR).toFixed(1)}s 无有效浊音（f0=0）`); continue; }
  for (const semis of [3, -3]) {
    const targetHz = unit.f0Median * 2 ** (semis / 12);
    const res = resynthesize2(unit, targetHz, winSec, SR);
    if (!res.ok) { console.log(`  ${(p.off / SR).toFixed(1)}s ${semis > 0 ? '+' : ''}${semis}: ${res.code} ${res.message}`); continue; }
    const measured = unitFeatures({ samples: res.signal }, SR).f0Median || 0;
    const errCents = measured > 0 ? 1200 * Math.log2(measured / targetHz) : NaN;
    const envSrc = envelope(p.seg, unit.f0Median);
    const envOut = envelope(res.signal, targetHz);
    const dist = envDistance(envSrc, envOut, targetHz / unit.f0Median);
    rows.push({
      at: +(p.off / SR).toFixed(1), semis, srcF0: +unit.f0Median.toFixed(1), target: +targetHz.toFixed(1),
      measured: +measured.toFixed(1), errCents: +errCents.toFixed(1),
      hnrIn: +hnrDb(p.seg).toFixed(1), hnrOut: +hnrDb(res.signal).toFixed(1),
      envDist: dist === null ? null : +dist.toFixed(2),
    });
    fs.writeFileSync(path.join(OUT, `seg-${(p.off / SR).toFixed(1)}s-${semis > 0 ? 'up' : 'dn'}${Math.abs(semis)}.wav`), encodeWav([res.signal], SR));
  }
}
rows.sort((a, b) => a.at - b.at || b.semis - a.semis);
for (const r of rows) {
  console.log(`  ${r.at}s ${r.semis > 0 ? '+' : ''}${r.semis}半音：源 ${r.srcF0}Hz → 目标 ${r.target}Hz，实测 ${r.measured}Hz（${r.errCents} 音分），HNR ${r.hnrIn}→${r.hnrOut}dB，包络 ${r.envDist}dB`);
}
const errs = rows.map((r) => Math.abs(r.errCents)).filter(Number.isFinite);
const drops = rows.map((r) => r.hnrOut - r.hnrIn);
const envs = rows.map((r) => r.envDist).filter((v) => v !== null);
const stat = (a) => a.length ? { n: a.length, med: +a.slice().sort((x, y) => x - y)[a.length >> 1].toFixed(2), max: +Math.max(...a).toFixed(2) } : null;
console.log('\n汇总：');
console.log('  音高绝对误差', JSON.stringify(stat(errs)));
if (drops.length) console.log('  HNR 变化', JSON.stringify({ n: drops.length, min: +Math.min(...drops).toFixed(1), med: +drops.slice().sort((x, y) => x - y)[drops.length >> 1].toFixed(1) }));
else console.log('  HNR 变化：无样本');
console.log('  包络距离', JSON.stringify(stat(envs)));
fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ rows, stat: { errs: stat(errs), drops, envs: stat(envs) } }, null, 2), 'utf8');
console.log(`  产物：${path.relative(ROOT, OUT)}/`);

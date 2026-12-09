import fs from 'node:fs';
import { decodeWav, fft } from './src/core/voice/dsp.js';
const SR = 22050;
function hnrOf(x, sr, frame = 2048, hop = 512) {
  const nfft = frame * 2; const minLag = Math.max(2, Math.floor(sr / 1000)); const maxLag = Math.min(frame - 1, Math.ceil(sr / 60));
  const re = new Float64Array(nfft), im = new Float64Array(nfft), cs = new Float64Array(nfft + 1); const rs = [];
  for (let off = 0; off + frame <= x.length; off += hop) {
    let e0 = 0; for (let i = 0; i < frame; i++) { const s = x[off + i]; e0 += s * s; }
    if (e0 < 1e-9) continue;
    re.fill(0); im.fill(0); for (let i = 0; i < frame; i++) re[i] = x[off + i];
    fft(re, im, false); for (let k = 0; k < nfft; k++) { re[k] = re[k] * re[k] + im[k] * im[k]; im[k] = 0; } fft(re, im, true);
    cs[0] = 0; for (let i = 0; i < nfft; i++) { const s = i < frame ? x[off + i] : 0; cs[i + 1] = cs[i] + s * s; }
    let best = 0; for (let tau = minLag; tau <= maxLag; tau++) { const eb = cs[frame + tau] - cs[tau]; const r = re[tau] / Math.sqrt(e0 * eb + 1e-30); if (r > best) best = r; }
    rs.push(best);
  }
  if (!rs.length) return -99; rs.sort((a, b) => a - b); const r = Math.min(0.9999, rs[rs.length >> 1]); return 10 * Math.log10(r / (1 - r));
}
for (const name of process.argv.slice(2)) {
  const x = decodeWav(new Uint8Array(fs.readFileSync('samples/web/' + name))).channels[0];
  const dur = x.length / SR; const rows = [];
  for (let s = 0; s + 6 <= dur; s += 6) { rows.push({ s, h: hnrOf(x.subarray(Math.round(s * SR), Math.round((s + 6) * SR)), SR) }); }
  rows.sort((a, b) => b.h - a.h);
  let rmsAll = 0; for (let i = 0; i < x.length; i++) rmsAll += x[i] * x[i];
  console.log(name, 'dur', dur.toFixed(1), 'rms', Math.sqrt(rmsAll / x.length).toFixed(4), 'top windows:', rows.slice(0, 6).map(r => `${r.s}s:${r.h.toFixed(1)}dB`).join(' '), '| median window', rows[rows.length >> 1].h.toFixed(1));
}

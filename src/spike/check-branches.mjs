// 职责：等 RMS 夹具——检验谐波/噪声两路电平标定。输入浊音段与噪声段 RMS 相同，输出也应相同（±1dB）。
import { unitFeatures } from '../core/analyze.mjs';
import { resynthesize2 } from '../core/voice/vocoder2.mjs';

const SR = 22050;

function buildFixture(sr = SR, sec = 0.3) {
  const n = Math.round(sec * sr);
  const x = new Float32Array(n * 2);
  // 浊音段：400Hz + 2/3 次谐波
  for (let i = 0; i < n; i += 1) {
    const t = i / sr;
    x[i] = 0.25 * (Math.sin(2 * Math.PI * 400 * t) + 0.5 * Math.sin(2 * Math.PI * 800 * t) + 0.3 * Math.sin(2 * Math.PI * 1200 * t));
  }
  // 噪声段
  let seed = 12345;
  const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
  for (let i = 0; i < n; i += 1) x[n + i] = rand() * 0.2;
  // 归一化两段到相同 RMS
  const rms = (a, b) => { let e = 0; for (let i = a; i < b; i += 1) e += x[i] * x[i]; return Math.sqrt(e / (b - a)); };
  const rt = rms(0, n), rn = rms(n, 2 * n);
  for (let i = 0; i < n; i += 1) x[i] *= 0.1 / rt;
  for (let i = n; i < 2 * n; i += 1) x[i] *= 0.1 / rn;
  return { x, n };
}

const segRms = (x, a, b) => { let e = 0; for (let i = a; i < b; i += 1) e += x[i] * x[i]; return Math.sqrt(e / Math.max(1, b - a)); };
const db = (v) => 20 * Math.log10(v + 1e-12);

console.log('=== 等 RMS 夹具：两路电平标定 ===');
for (const shift of [0, 2, -2]) {
  const { x, n } = buildFixture();
  const unit = unitFeatures({ samples: x }, SR);
  if (unit.ok === false) { console.log('夹具分析失败', unit.message); process.exit(1); }
  const target = unit.f0Median * 2 ** (shift / 12);
  const res = resynthesize2(unit, target, (2 * n) / SR, SR);
  if (res.ok === false) { console.log('重合成失败', res.message); process.exit(1); }
  const a = Math.round(0.3 * SR);
  const rTone = segRms(res.signal, 0, a);
  const rNoise = segRms(res.signal, a, 2 * a);
  const diff = db(rTone) - db(rNoise);
  console.log(`  移调 ${shift > 0 ? '+' : ''}${shift}：浊音段 ${db(rTone).toFixed(2)}dB，噪声段 ${db(rNoise).toFixed(2)}dB，差 ${diff.toFixed(2)}dB ${Math.abs(diff) <= 1 ? 'PASS' : 'FAIL'}`);
}


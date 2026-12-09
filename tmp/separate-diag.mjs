// 临时诊断：看 separate 在干净人声上的 f0 跟踪与掩码行为（不属于交付物）。
import { separate } from '../src/core/voice/separate.mjs';
import { buildCleanVocals, buildMixes, SR } from '../src/spike/build-mix.mjs';

const cents = (a, b) => 1200 * Math.log2(a / b);
const truthAt = (timeline, tSec) => {
  for (const s of timeline) if (tSec >= s.startSec && tSec <= s.endSec) return s.f0Hz;
  return 0;
};

function analyze(id, x, timeline, opts) {
  const r = separate(x, SR, opts);
  const hist = new Map();
  let voiced = 0, hit = 0, zero = 0;
  const examples = [];
  for (let t = 0; t < r.f0.length; t += 1) {
    const tSec = t * r.f0HopSec;
    const truth = truthAt(timeline, tSec);
    if (!(truth > 0)) continue;
    voiced += 1;
    const est = r.f0[t];
    if (!(est > 0)) { zero += 1; hist.set('unvoiced', (hist.get('unvoiced') || 0) + 1); continue; }
    const c = cents(est, truth);
    if (Math.abs(c) <= 50) hit += 1;
    const key = Math.abs(c) <= 50 ? 'ok' : (Math.abs(Math.abs(c) - 1200) <= 50 ? 'octave' : (Math.abs(c) <= 150 ? 'near' : 'far'));
    hist.set(key, (hist.get(key) || 0) + 1);
    if (key !== 'ok' && examples.length < 12) examples.push(`t=${tSec.toFixed(2)} truth=${truth.toFixed(1)} est=${est.toFixed(1)} (${c.toFixed(0)}c)`);
  }
  console.log(`${id}: 帧 ${voiced}，命中 ${(100 * hit / voiced).toFixed(0)}%，未检出 ${(100 * zero / voiced).toFixed(0)}%，分布 ${JSON.stringify(Object.fromEntries(hist))}`);
  if (examples.length) console.log('   例：' + examples.join(' | '));
}

const clean = buildCleanVocals();
const mixes = buildMixes();
const { vocalTrack } = await import('../src/spike/build-mix.mjs');
const tl = vocalTrack([64, 67, 69, 72, 74, 72, 69, 67, 64, 62, 64, 67], ['a', 'e', 'i', 'o', 'u']).timeline;
analyze('clean-steady', clean[0].signal, tl);
analyze('clean-vibrato', clean[1].signal, tl);
for (const m of mixes) analyze(m.id, m.mix, m.timeline);

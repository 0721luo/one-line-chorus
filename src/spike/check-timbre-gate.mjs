// 职责：把三条音色相关的回归合并成**一个硬门禁**，给后续调参一个统一的安全网。
//
// 背景：本轮有三次"我的指标变好、另一条既有回归变差"的经历
//   1. 倒谱阶数 26→60：谱包络距离变好，但谐波距离 8dB 级恶化，run-match 门禁打穿；
//   2. max-lift 迭代 3→1：包络距离完全不变，但 check-onset 的 Y3 从通过变成 9.59dB > 6；
//   3. 倒谱阶数按源 f0 自适应：包络距离略好，但 spectral-check 第 7 字 HNR 掉了 1.73dB。
// 三次都快得"只差一点点"，靠人肉看三份报告很容易漏掉一次。
//
// 这三个量测的不是同一件事，不能简单合成"一个音色误差"去最小化：
//   - 谐波距离（timbre.mjs）守住**元音谐波之间的相对强弱**；
//   - Y3 元音高频比（check-onset）守住**宽带亮度分布**；
//   - HNR（spectral-check）守住**波形周期性**。
// 每个都能检出另外两个漏掉的退化，所以要求三者同时达标，并合成一个超限量 V。
//
// 用法：先跑 run-match / check-onset / spectral-check 生成指标，再
//   node src/spike/check-timbre-gate.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { frameSizes } from '../core/voice/vocoder2.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const readJson = (p) => {
  const full = path.join(ROOT, p);
  if (!fs.existsSync(full)) return null;
  try { return JSON.parse(fs.readFileSync(full, 'utf8')); } catch { return null; }
};

const match = readJson('output/match-tune/metrics.json');

// `output/web/onset-metrics.json` 是 `check-onset.mjs` 的产物。
// 早前这里直接读那个文件，于是**只要有人中途用别的参数跑过一次 check-onset，
// 门禁就会读到过期/来自别的配置的数据**——实测踩过：跑 plain 包络实验时 check-onset
// 写入了坏指标，之后即使把代码回退，门禁仍然报 FAIL（V=0.887），直到重跑 check-onset 才恢复。
// 现在改成由门禁自己先跑一遍 check-onset，保证输入与当前代码一致。
{
  const { spawnSync } = await import('node:child_process');
  const r = spawnSync(process.execPath, [path.join(HERE, 'check-onset.mjs')], { stdio: 'ignore' });
  if (r.status !== 0) {
    console.error('门禁前置：check-onset 运行失败，无法取得 Y3 指标。');
    process.exit(2);
  }
}
const onset = readJson('output/web/onset-metrics.json');

const missing = [];
if (!match) missing.push('output/match-tune/metrics.json（先跑 run-match）');
if (!onset) missing.push('output/web/onset-metrics.json（check-onset 未产出）');
if (missing.length) {
  console.error('缺少指标文件：');
  for (const m of missing) console.error('  - ' + m);
  process.exit(2);
}

// ---- 1) 谐波距离：门禁 14.0dB ----
const DIST_GATE = 14.0;
const dists = (match.dry ?? []).map((d) => d.referenceDb).filter((v) => Number.isFinite(v));
const distMax = dists.length ? Math.max(...dists) : NaN;

// ---- 2) Y3 亮度：中位 ≤3dB、单字 ≤6dB ----
const B_MED_GATE = 3;
const B_MAX_GATE = 6;
const bMedian = onset.onsetVowel?.median;
const bMax = onset.onsetVowel?.max;

// ---- 3) HNR：输出不低于 max(25, 输入−7) ----
const HNR_FLOOR = 25;
const HNR_DROP = 7;
const hnrs = (match.dry ?? [])
  .map((d) => ({ hi: d.hnrInDb, ho: d.hnrOutDb }))
  .filter((h) => Number.isFinite(h.hi) && Number.isFinite(h.ho));
let hnrWorst = NaN, hnrWorstAt = null;
for (const h of hnrs) {
  const allowed = Math.max(HNR_FLOOR, h.hi - HNR_DROP);
  const excess = (allowed - h.ho) / HNR_DROP;
  if (!Number.isFinite(hnrWorst) || excess > hnrWorst) { hnrWorst = excess; hnrWorstAt = h; }
}

// ---- 合成超限量 V ----
const terms = [
  { name: '谐波距离（max/14）', value: Number.isFinite(distMax) ? distMax / DIST_GATE - 1 : NaN, raw: `${distMax.toFixed(2)}dB / ${DIST_GATE}dB`, n: dists.length },
  { name: 'Y3 元音中位（med/3）', value: Number.isFinite(bMedian) ? bMedian / B_MED_GATE - 1 : NaN, raw: `${bMedian}dB / ${B_MED_GATE}dB`, n: onset.onsetVowel?.n ?? 0 },
  { name: 'Y3 元音单字（max/6）', value: Number.isFinite(bMax) ? bMax / B_MAX_GATE - 1 : NaN, raw: `${bMax}dB / ${B_MAX_GATE}dB`, n: onset.onsetVowel?.n ?? 0 },
  { name: 'HNR（降幅/7）', value: Number.isFinite(hnrWorst) ? hnrWorst : NaN, raw: hnrWorstAt ? `输入${hnrWorstAt.hi.toFixed(2)}→输出${hnrWorstAt.ho.toFixed(2)}dB` : '无数据', n: hnrs.length },
];

const usable = terms.filter((t) => Number.isFinite(t.value));
// 四个分项**必须全部可测**。早先的写法把不可测项过滤掉再取最大，于是只要还剩一项达标
// 就可能 PASS——实测"其余三项全缺、只剩 Y3 中位"时会给出 V=-0.5 并判 PASS，
// 等于把门禁关掉了。审计缺失时要判失败并说明缺哪项，不能静默通过。
const unmeasurable = terms.filter((t) => !Number.isFinite(t.value));
if (unmeasurable.length) {
  console.log('=== 音色合并门禁 ===');
  for (const t of terms) {
    const v = Number.isFinite(t.value) ? t.value.toFixed(3).padStart(8) : '   不可测';
    console.log(`   · ${t.name.padEnd(22)} 超限 ${v}   (${t.raw}，样本 ${t.n})`);
  }
  console.log(`\n  FAIL：${unmeasurable.length} 个分项不可测（${unmeasurable.map((t) => t.name).join('、')}），`);
  console.log('        门禁要求四项全部可测，否则不能判定"音色没有退化"。');
  fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'output', 'timbre-gate.json'), JSON.stringify({
    generatedAt: new Date().toISOString(), V: null, pass: false, reason: 'unmeasurable-terms',
    unmeasurable: unmeasurable.map((t) => t.name),
    terms: terms.map((t) => ({ name: t.name, excess: Number.isFinite(t.value) ? +t.value.toFixed(4) : null, raw: t.raw, samples: t.n })),
  }, null, 2), 'utf8');
  process.exit(2);
}
const V = Math.max(...terms.map((t) => t.value));

console.log('=== 音色合并门禁 ===');
console.log('  分项（超限量 ≤0 为达标）');
for (const t of terms) {
  const v = Number.isFinite(t.value) ? t.value.toFixed(3).padStart(8) : '   不可测';
  const mark = Number.isFinite(t.value) ? (t.value <= 0 ? '✓' : '✗') : '·';
  console.log(`   ${mark} ${t.name.padEnd(22)} 超限 ${v}   (${t.raw}，样本 ${t.n})`);
}
console.log(`\n  V = ${V.toFixed(3)}  →  ${V <= 0 ? 'PASS' : 'FAIL'}`);
if (V > 0) {
  const worst = terms.filter((t) => t.value > 0).sort((a, b) => b.value - a.value);
  console.log(`  最先失守：${worst[0].name}（超限 ${worst[0].value.toFixed(3)}，${worst[0].raw}）`);
}

// ---- 分析窗不变量 ----
// 上面四项的素材是 22.05kHz，而 22.05kHz 下合成窗恰好**等于**分析网格的 1024/256。
// 这意味着凡是"把合成网格当分析网格用"的错位 bug，在这四项里结构上测不出来
// （实测漏掉过一个：清浊边界错位，整首成品音色 0.300 vs 修好后 0.264）。
// 音频层面没法用短片段稳定判别（试过 1 秒窗和 0.35 秒窗，两种实现的高低会反转），
// 所以这里改测一个能确定成立的不变量：22.05kHz 必须仍然取 1024/256——
// 整套门禁的标定就是按这个窗长做的，动了它等于让门禁悄悄失去意义。
const fs22050 = frameSizes(22050);
const fs44100 = frameSizes(44100);
const frameOk = fs22050.frame === 1024 && fs22050.hop === 256;
console.log(`   ${frameOk ? '✓' : '✗'} ${'22.05kHz 分析窗不变量'.padEnd(20)} ${String(fs22050.frame + '/' + fs22050.hop).padStart(8)}   (基线必须为 1024/256)`);
console.log(`     （44.1kHz 时为 ${fs44100.frame}/${fs44100.hop}，分析网格 1024/256 由 analysisIndex 换算）`);

fs.mkdirSync(path.join(ROOT, 'output'), { recursive: true });
fs.writeFileSync(path.join(ROOT, 'output', 'timbre-gate.json'), JSON.stringify({
  generatedAt: new Date().toISOString(),
  V, pass: V <= 0,
  terms: terms.map((t) => ({ name: t.name, excess: Number.isFinite(t.value) ? +t.value.toFixed(4) : null, raw: t.raw, samples: t.n })),
}, null, 2), 'utf8');
console.log('  报告：output/timbre-gate.json');

process.exit(V <= 0 ? 0 : 1);

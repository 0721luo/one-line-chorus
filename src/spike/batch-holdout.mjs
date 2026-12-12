// 职责：批量留出验证——对**没参与调参**的歌端到端跑一遍，只统计、不调参、不早退。
//
// 为什么单独写：之前的"留出验证"是手工一次跑一首，容易看到结果就顺手改参数（过拟合的来源）。
// 这里固定流程：跑 → 收集 → 落盘，全部结束后再统一看分布。
//
// 用法：node src/spike/batch-holdout.mjs [--out dir] [--voices a,b,c,d] <song...>

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const argv = process.argv.slice(2);
const opt = (k, d) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
const outDir = opt('out', 'output/batch');
// 人声源也必须是**相对路径**：run-song 对 --song/--voice 统一做 path.join(ROOT, x)，
// 传绝对路径会被拼成两遍（同一个坑踩了两次）。
const voices = opt('voices', 'a,b,c,d').split(',').map((v) => `samples/tigers/voice-${v}.wav`).join(',');
const songs = argv.filter((a, i) => !a.startsWith('--') && argv[i - 1] !== '--out' && argv[i - 1] !== '--voices');

fs.mkdirSync(path.join(ROOT, outDir), { recursive: true });

const db = (v) => (Number.isFinite(v) ? +v.toFixed(2) : null);
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return +s[Math.min(s.length - 1, Math.floor(s.length * p))].toFixed(3); };

const rows = [];
for (const song of songs) {
  const tag = path.basename(song).replace(/\.wav$/i, '').replace(/[^\w.-]/g, '_');
  const t0 = Date.now();
  const run = spawnSync(process.execPath, [
    path.join(ROOT, 'src/spike/run-song.mjs'),
    // run-song 内部是 `path.join(ROOT, songPath)`，所以这里必须传**相对路径**，
    // 传绝对路径会被拼成 ROOT\D:\... 这种双前缀（实测批量 4 首全挂在 ENOENT）。
    '--song', song, '--voice', voices, '--out', path.join(outDir, tag),
  ], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const sec = +((Date.now() - t0) / 1000).toFixed(1);
  const logPath = path.join(ROOT, outDir, `${tag}.log.txt`);
  fs.writeFileSync(logPath, `${run.stdout ?? ''}\n${run.stderr ?? ''}`, 'utf8');

  const repPath = path.join(ROOT, outDir, `${tag}.json`);
  if (!fs.existsSync(repPath)) {
    rows.push({ tag, song, ok: false, sec, reason: (run.stderr ?? '').split('\n').filter(Boolean).slice(-1)[0] ?? 'unknown', log: logPath });
    continue;
  }
  const j = JSON.parse(fs.readFileSync(repPath, 'utf8'));
  const timbre = j.rows.map((r) => r.timbreDist).filter((v) => v != null);
  const errs = j.rows.map((r) => Math.abs(r.errCents)).filter((v) => Number.isFinite(v));
  const shifts = j.rows.map((r) => Math.abs(r.shift)).filter(Number.isFinite);
  rows.push({
    tag, song, ok: true, sec,
    notes: j.notes, filled: j.filled, skipped: j.skipped, reuse: j.duplicatedSyllables,
    pitchMedianCents: db(j.pitch?.medianCents), pitchMaxCents: db(j.pitch?.maxCents),
    timbreMedian: pct(timbre, 0.5), timbreP90: pct(timbre, 0.9),
    shiftMax: shifts.length ? +Math.max(...shifts).toFixed(1) : null,
    contourDistorted: j.contour?.distorted ?? null,
    ratio: j.originalVocal?.ratioDb ?? null,
    origSharePct: j.originalVocal?.energySharePct ?? null,
    balanceSource: j.originalVocal?.balanceSource ?? null,
    outSharePct: j.balance?.achievedSharePct ?? null,
    shareTargetPct: j.balance?.targetSharePct ?? null,
    balanceLimitedBy: j.balance?.limitedBy ?? null,
    p90DevDb: j.balance?.frameDeviationDb ?? null,
    polisDb: j.polishDeltaDb?.medianDb ?? null,
    eqDeltaDb: j.ltasEqDelta?.medianDb ?? null,
    peak: j.peak ?? null,
    // Astra 指出的采集缺口：报告里的字段名是 accompanimentMaxSampleDiff，不是 accompMaxDiff
    accompDiff: j.accompanimentMaxSampleDiff ?? null,
    // 回退分支没有"目标占比"，但**必须**有实际占比（用于 <=20% 判据）
    vocalSharePct: j.levels?.vocalSharePct ?? null,
    vocalOverAccompDb: j.levels?.vocalOverAccompDb ?? null,
    balanceWarning: j.balanceWarning ? String(j.balanceWarning).slice(0, 60) : null,
  });
  console.log(`  [${rows.length}] ${tag} ${sec}s 填入 ${j.filled}/${j.notes} 音高 ${rows.at(-1).pitchMedianCents}音分 音色 ${rows.at(-1).timbreMedian}`);
}

const ok = rows.filter((r) => r.ok);
const nums = (f) => ok.map(f).filter((v) => Number.isFinite(v));
const summary = {
  generatedAt: new Date().toISOString(),
  voices: opt('voices', 'a,b,c,d'),
  total: rows.length, succeeded: ok.length, failed: rows.length - ok.length,
  pitchMedianCents: { p50: pct(nums((r) => r.pitchMedianCents), 0.5), p90: pct(nums((r) => r.pitchMedianCents), 0.9), max: nums((r) => r.pitchMedianCents).length ? Math.max(...nums((r) => r.pitchMedianCents)) : null },
  timbreMedian: { p50: pct(nums((r) => r.timbreMedian), 0.5), p90: pct(nums((r) => r.timbreMedian), 0.9) },
  reuse: nums((r) => r.reuse),
  shiftMax: nums((r) => r.shiftMax).length ? Math.max(...nums((r) => r.shiftMax)) : null,
  shareErrorPp: ok.filter((r) => Number.isFinite(r.outSharePct) && Number.isFinite(r.shareTargetPct)).map((r) => +(r.outSharePct - r.shareTargetPct).toFixed(2)),
  p90DevDb: nums((r) => r.p90DevDb),
  rows,
};
fs.writeFileSync(path.join(ROOT, outDir, 'batch-summary.json'), JSON.stringify(summary, null, 2), 'utf8');

console.log('\n=== 批量汇总 ===');
console.log(`成功 ${summary.succeeded}/${summary.total}`);
console.log(`音高中位  p50 ${summary.pitchMedianCents.p50}  p90 ${summary.pitchMedianCents.p90}  max ${summary.pitchMedianCents.max} 音分`);
console.log(`音色中位  p50 ${summary.timbreMedian.p50}  p90 ${summary.timbreMedian.p90}`);
console.log(`复用合计  ${summary.reuse.reduce((a, b) => a + b, 0)}   移调最大 ${summary.shiftMax}`);
console.log(`占比误差(pp) ${summary.shareErrorPp.join(', ') || '无'}`);
console.log(`p90 偏差(dB) ${summary.p90DevDb.join(', ') || '无'}`);

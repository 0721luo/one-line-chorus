// 职责：成品体检表——把"音量平衡 / 音色 / 音高 / 时值 / 复用 / 轮廓"汇总成一张可比较的表。
// 与 report.json 的区别：这里直接读**落盘文件**（成品人声总线与伴奏总线），不信任 run-song 的内联自检，
// 因此能回答"成品听起来是不是和原曲一个比例"这个 run-song 自己算不出来的问题。
//
// 用法：
//   node src/spike/audit-song.mjs <tag> [<tag> ...]        # 读 output/song/<tag>.json 与同名 wav
//   node src/spike/audit-song.mjs <tag> --check            # 额外做门限判定（失败退出码 1）
//
// 口径：
//   - "有声段 RMS"与 fill-notes 的 activeRms 一致（阈值 = 该段峰值 × 1%），两边同口径才可比；
//   - 原曲比例取 Demucs 分离出的 vocal/accomp 干声，成品比例取 -vocal.wav / -accomp.wav；
//   - 比例用 dB 表示（人声相对伴奏），差值越小说明"和原曲一个平衡"。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav } from '../core/voice/dsp.js';
import { frameRatioStats, hasReliableOriginalVocal } from '../core/voice/balance.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

export function activeRms(x) {
  let peak = 0;
  for (let i = 0; i < x.length; i += 1) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
  if (!(peak > 0)) return 0;
  const thr = peak * 0.01;
  let s = 0, n = 0;
  for (let i = 0; i < x.length; i += 1) { const a = Math.abs(x[i]); if (a > thr) { s += x[i] * x[i]; n += 1; } }
  return n ? Math.sqrt(s / n) : 0;
}

const db = (v) => 20 * Math.log10(Math.max(v, 1e-9));

const readWav = (p) => decodeWav(new Uint8Array(fs.readFileSync(p))).channels[0];

/** 读一首的体检数据；缺文件时对应项为 null，不猜。 */
export function auditSong(tag, rootDir = ROOT) {
  const jsonPath = path.join(rootDir, 'output', 'song', `${tag}.json`);
  if (!fs.existsSync(jsonPath)) return { tag, error: `找不到 ${jsonPath}` };
  const j = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const stemVocal = j.stems?.vocal, stemAccomp = j.stems?.accomp;
  const outVocal = path.join(rootDir, 'output', 'song', `${tag}-vocal.wav`);
  const outAccomp = path.join(rootDir, 'output', 'song', `${tag}-accomp.wav`);
  const need = [stemVocal, stemAccomp, outVocal, outAccomp];
  const missing = need.filter((p) => !p || !fs.existsSync(p));
  if (missing.length) return { tag, error: `缺文件：${missing.map((p) => path.basename(String(p))).join(', ')}` };

  const stemV = readWav(stemVocal), stemA = readWav(stemAccomp);
  const outV = readWav(outVocal), outA = readWav(outAccomp);
  const orig = frameRatioStats(stemV, stemA, 44100);
  const out = frameRatioStats(outV, outA, 44100);

  // 伴奏逐样本一致性：成品伴奏总线必须与分离干声完全相同（硬约束）
  let accompMaxDiff = 0;
  const n = Math.min(stemA.length, outA.length);
  for (let i = 0; i < n; i += 1) { const e = Math.abs(stemA[i] - outA[i]); if (e > accompMaxDiff) accompMaxDiff = e; }

  // 三轨可加性：落盘的 人声 + 伴奏 必须等于 成品（否则说明某一轨被编码削顶或写错了）
  const mixPath = path.join(rootDir, 'output', 'song', `${tag}.wav`);
  let mixAdditivityDiff = null;
  if (fs.existsSync(mixPath)) {
    const mix = readWav(mixPath);
    const m = Math.min(mix.length, Math.min(outV.length, outA.length));
    let worst = 0;
    for (let i = 0; i < m; i += 1) { const e = Math.abs(outV[i] + outA[i] - mix[i]); if (e > worst) worst = e; }
    mixAdditivityDiff = worst;
  }

  const rows = j.rows ?? [];
  const tri = (k) => rows.map((r) => r[k]).filter(Number.isFinite).sort((x, y) => x - y);
  const md = (arr) => (arr.length ? arr[arr.length >> 1] : null);
  const q = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : null);

  const timbre = tri('timbreDist');
  const shifts = rows.map((r) => Math.abs(r.shift ?? 0));
  const stretchOut = rows.filter((r) => r.stretch > 1.2 || r.stretch < 0.8).length;

  return {
    tag,
    song: j.song,
    notes: { filled: j.filled, notes: j.notes, skipped: j.skipped, retried: j.retried, dup: j.duplicatedSyllables },
    balance: {
      // 护栏口径 p90（最响时刻），p50 只作参照：密度类改动（延音填空隙）必然抬高 p50，
      // 用 p50 当硬判据会把正确做法判死（见 task-log 与 fill-notes 注释）。
      origRatioP90Db: orig.p90 === null ? null : +orig.p90.toFixed(2),
      outRatioP90Db: out.p90 === null ? null : +out.p90.toFixed(2),
      origRatioP50Db: orig.p50 === null ? null : +orig.p50.toFixed(2),
      outRatioP50Db: out.p50 === null ? null : +out.p50.toFixed(2),
      deltaDb: orig.p90 !== null && out.p90 !== null ? +(out.p90 - orig.p90).toFixed(2) : null,
      origVocalShare: +(100 * orig.vocalShare).toFixed(2),
      origVocalP95Dbfs: orig.vocalP95Dbfs === null ? null : +orig.vocalP95Dbfs.toFixed(1),
      origReliable: hasReliableOriginalVocal(orig),
      outVocalShare: +(100 * out.vocalShare).toFixed(2),
      origFrames: orig.frames, outFrames: out.frames,
    },
    pitch: j.pitch,
    timbre: { median: md(timbre), p90: q(timbre, 0.9), worst: timbre.at(-1), n: timbre.length },
    shift: { maxAbs: +Math.max(0, ...shifts).toFixed(1), overLimit: shifts.filter((v) => v > 9).length },
    stretch: { ...j.stretch, outOfRange: stretchOut },
    contour: j.contour,
    level: j.levels,
    peak: j.peak,
    accompanimentOverLimit: !!j.accompanimentOverLimit,
    accompanimentPeak: j.accompanimentPeak ?? null,
    polishDeltaDb: j.polishDeltaDb?.medianDb ?? null,
    ltas: j.ltas ?? null,
    sourceConsistency: j.sourceConsistency ?? null,
    accompMaxDiff,
    mixAdditivityDiff,
    octave: j.vocalOctave,
    balanceSource: j.originalVocal?.balanceSource ?? null,
    fill: {
      // 音节占音符时值的比例与目标增益：用于判断"人声是不是被刻意压低/抬高"
      targetOverAccompDb: j.levels?.vocalOverAccompDb ?? null,
    },
  };
}

/** 门限判定：返回不达标项列表。阈值即本轮验收线，改动要写进 task-log。 */
export const LIMITS = {
  accompMaxDiff: 0,            // 伴奏必须逐样本相同
  mixAdditivityDiff: 2e-4,     // 人声+伴奏 与成品的三轨可加性（PCM16 三次量化余量）
  balanceSharePct: 3,          // 整曲能量占比相对原曲的偏差（主判据，"人声与旋律的比例"）
  frameRatioGuardDb: 3.5,      // 字上帧比护栏（生成端钳在 ±3dB，这里留 0.5dB 往返余量）
  balanceDeltaDb: 1.5,       // 成品人声/伴奏比相对原曲的偏差
  pitchMedianCents: 5,       // 音高中位
  timbreMedian: 0.35,        // 逐音节音色中位
  shiftOverLimit: 0,         // 移调超过 ±9 半音的位置数
  peak: 0.99,                // 成品峰值上限（伴奏自己就超限时豁免，见 judge）
  origVocalShareMin: 5,      // 原曲人声能量占比低于此值 → 不是"换人声"场景，音量比判据不适用
  // 无原唱（fallback）场景的双门限：比例是**上限**（人声不高于伴奏 6dB），
  // 且整曲人声占两轨能量 ≤20%（第 1 轮 song3 实测 75.3%，听感上已经不是"伴奏主导"）
  fallbackRatioMaxDb: -6,
  fallbackShareMax: 20,
  polishMedianDb: 2,         // 润色层（EQ/压缩/混响）逐帧包络差中位上限
  contourDistorted: 0,        // 非整八度的旋律轮廓失真处数（必须为 0）
  octaveJumpRateMax: 0.12,    // 八度折叠占相邻音对的比例上限（主动取舍，但不能太多）
};

export function judge(row) {
  const fail = [];
  const notes = [];
  const push = (name, val, limit, cmp) => {
    if (val === null || val === undefined || Number.isNaN(val)) { fail.push(`${name}: 不可测`); return; }
    if (cmp === '<=' ? !(val <= limit) : !(val >= limit)) fail.push(`${name}: ${val}（门限 ${cmp}${limit}）`);
  };
  push('伴奏逐样本差', row.accompMaxDiff, LIMITS.accompMaxDiff, '<=');
  push('三轨可加性', row.mixAdditivityDiff, LIMITS.mixAdditivityDiff, '<=');
  // 原曲有没有可靠原唱：与生成端**同一判据**（能量占比 ≥0.1% 且 P95 ≥−50dBFS），
  // 不能用另一套阈值，否则会出现"生成端认为有原唱、验收端认为没有"的分裂。
  if (row.balance.origReliable) {
    // 主判据：整曲能量占比（用户口径的"人声与旋律的比例"，把密度算进去）
    push('音量占比偏差(百分点)', Math.abs(row.balance.outVocalShare - row.balance.origVocalShare), LIMITS.balanceSharePct, '<=');
    // 护栏：字上帧比不能被推到刺耳
    if (Number.isFinite(row.balance.outRatioP90Db) && Number.isFinite(row.balance.origRatioP90Db)) {
      const dr = Math.abs(row.balance.outRatioP90Db - row.balance.origRatioP90Db);
      if (dr > LIMITS.frameRatioGuardDb) fail.push(`字上帧比偏差 ${dr.toFixed(2)}dB（护栏 ${LIMITS.frameRatioGuardDb}dB）`);
      else if (dr > 3) notes.push(`字上帧比偏差 ${dr.toFixed(2)}dB（护栏内，但已接近 ${LIMITS.frameRatioGuardDb}dB）`);
    }
  } else if (row.balanceSource === 'fallback') {
    push('无原唱·人声比例上限dB', row.balance.outRatioP50Db, LIMITS.fallbackRatioMaxDb, '<=');
    push('无原唱·人声能量占比%', row.balance.outVocalShare, LIMITS.fallbackShareMax, '<=');
    notes.push(`原曲人声只占 ${row.balance.origVocalShare}% 能量 → 按"无原唱"处理（回退值 + 能量上限）`);
  } else {
    notes.push(`原曲人声只占 ${row.balance.origVocalShare}% 能量，但报告未标记 fallback，无法判定`);
    fail.push('无原唱场景缺 fallback 标记');
  }
  push('音高中位音分', row.pitch?.medianCents, LIMITS.pitchMedianCents, '<=');
  push('音色中位', row.timbre.median, LIMITS.timbreMedian, '<=');
  push('移调越界数', row.shift.overLimit, LIMITS.shiftOverLimit, '<=');
  // 轮廓失真：留出验证时才发现这个门禁一直是"只打印不判负"的
  // （`BV13FC` 出现 1 处八度失真，门禁照样通过）。旋律走形是听感上最刺眼的问题，
  // 必须进硬判据。阈值取 0：一首都不能有，除非是**刻意的**八度折叠（由生成端单独统计）。
  // 两个口径分开判：非整八度的音程错误必须为 0；整八度折叠是主动取舍，用比例上限控制。
  push('轮廓失真数', row.contour?.distorted, LIMITS.contourDistorted, '<=');
  push('八度折叠占比', row.contour?.octaveJumpRate, LIMITS.octaveJumpRateMax, '<=');
  // 润色层是"送到耳朵前的最后一道"，它改了多少必须也进成品门禁
  // （逐帧口径修正后，实测中位 0.84~1.84dB，门限 2dB）
  if (row.polishDeltaDb !== null) push('润色增量中位dB', row.polishDeltaDb, LIMITS.polishMedianDb, '<=');
  // 伴奏自身峰值就超过上限时，成品峰值只能跟着它——README 已列为已知边界，这里豁免但要记一笔
  if (row.accompanimentOverLimit) notes.push(`伴奏峰值 ${row.accompanimentPeak} 已超限，成品峰值豁免`);
  else push('峰值', row.peak, LIMITS.peak, '<=');
  return { fail, notes };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const check = process.argv.includes('--check');
  const tags = args.length ? args : ['final', 'song2', 'song3'];
  let bad = 0;
  for (const tag of tags) {
    const row = auditSong(tag);
    if (row.error) { console.log(`\n[${tag}] ${row.error}`); bad += 1; continue; }
    console.log(`\n=== ${tag}（${path.basename(row.song)}）===`);
    console.log(`  填入 ${row.notes.filled}/${row.notes.notes}  跳过 ${row.notes.skipped}  备选 ${row.notes.retried}  复用 ${row.notes.dup}`);
    console.log(`  整曲能量占比（主判据） 原曲 ${row.balance.origVocalShare}% → 成品 ${row.balance.outVocalShare}%`);
    console.log(`  字上帧比 p90（护栏） 原曲 ${row.balance.origRatioP90Db}dB → 成品 ${row.balance.outRatioP90Db}dB（差 ${row.balance.deltaDb}dB）`);
    console.log(`  字上帧比 p50（参照） 原曲 ${row.balance.origRatioP50Db}dB → 成品 ${row.balance.outRatioP50Db}dB`);
    console.log(`  音高 中位 ${row.pitch?.medianCents} 音分（max ${row.pitch?.maxCents}）  音色 中位 ${row.timbre.median} / p90 ${row.timbre.p90} / worst ${row.timbre.worst}`);
    console.log(`  移调 max ${row.shift.maxAbs} 半音（越界 ${row.shift.overLimit}）  伸缩越界 ${row.stretch.outOfRange}/${row.stretch.total}  轮廓失真 ${row.contour?.distorted}`);
    console.log(`  峰值 ${row.peak}  润色增量 ${row.polishDeltaDb}dB  伴奏差 ${row.accompMaxDiff}  八度 ${JSON.stringify(row.octave)}`);
    if (check) {
      const { fail, notes } = judge(row);
      for (const nt of notes) console.log(`  · ${nt}`);
      if (fail.length) { console.log(`  ✗ ${fail.join('；')}`); bad += 1; } else console.log('  ✓ 全部达标');
    }
  }
  process.exit(check && bad ? 1 : 0);
}

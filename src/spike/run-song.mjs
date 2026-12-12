// 职责：完整流水线——原曲 → 分离 → 扒谱 → 分词 → 调音填入 → 合成。
//   S1 Demucs 分离出原曲人声与伴奏
//   S2 从原曲人声扒出音符（音高 + 起止时间）
//   S3 输入语音用 FunASR 分词，逐字分析音高
//   S4 逐音符挑音节、调音、适当加减速（超 1.2 倍走延音，不整体变速）
//   S5 伴奏逐样本不动，人声叠加；峰值按逐样本求安全增益
// 用法：
//   node src/spike/run-song.mjs --song <原曲.wav> --voice <人声源.wav> --out <标签>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav, resample } from '../core/voice/dsp.js';
import { separateSong, separatorAvailable } from '../core/separator.mjs';
import { frameRatioDb, frameRatioStats, hasReliableOriginalVocal, energyShare } from '../core/voice/balance.mjs';
import { bandsFor, bandLevelsDb } from '../core/voice/ltaeq.mjs';
import { transcribe, charsFromAlignment } from './transcribe.mjs';
import { alignerAvailable, runAligner } from '../core/aligner.mjs';
import { fillNotes } from '../core/fill-notes.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const OUT = path.join(ROOT, 'output', 'song');
fs.mkdirSync(OUT, { recursive: true });

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (!argv[i].startsWith('--')) continue;
    const k = argv[i].slice(2);
    o[k] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return o;
}
const args = parseArgs(process.argv.slice(2));
const songPath = args.song, voicePath = args.voice, tag = args.out ?? 'song';
if (!songPath || !voicePath) { console.error('必须用 --song 和 --voice 指定原曲与人声源'); process.exit(2); }

const t0 = Date.now();
console.log('=== 原曲人声替换流水线 ===');
console.log(`  原曲：${songPath}`);
console.log(`  人声源：${voicePath}`);

// ---- S1 分离 ----
const s1 = Date.now();
if (!separatorAvailable()) { console.error('S1 失败：分离器不可用（需要 tools/aligner 里的 Demucs）'); process.exit(1); }
const sep = separateSong(path.join(ROOT, songPath), { force: args.forcesep === true });
if (!sep.ok) { console.error(`S1 失败：${sep.message}`); process.exit(1); }
console.log(`\n[S1 分离] ${sep.cached ? '命中缓存' : '新分离'}，${((Date.now() - s1) / 1000).toFixed(1)}s`);
const accWav = decodeWav(new Uint8Array(fs.readFileSync(sep.accompPath)));
const vocWav = decodeWav(new Uint8Array(fs.readFileSync(sep.vocalPath)));
const SR = accWav.sampleRate;
console.log(`  采样率 ${SR}Hz，时长 ${(accWav.channels[0].length / SR).toFixed(1)}s`);

// ---- S1b 音量平衡的目标：用原曲干声的实测比例，而不是固定 +6dB ----
// 口径见 src/core/voice/balance.mjs（逐 50ms 帧、活跃帧中位）。fill-notes 里会用同一口径闭环。
// 原曲本来就没有可替换的人声时（实测第三首干声只占混音能量 0.00%、P95 −63dBFS），
// 按原曲比例会把成品人声压到听不见，所以回退到"人声比伴奏低 6dB"的伴奏主导编配，并显式告警。
const origBal = frameRatioDb(vocWav.channels[0], accWav.channels[0], SR);
const origStats = frameRatioStats(vocWav.channels[0], accWav.channels[0], SR);
// 整曲能量占比：用户口径的"人声与旋律的比例"。帧比只看字上那几帧，会把稀疏人声算得偏响，
// 所以有原唱时以**占比**为准（帧比留作护栏，见 fill-notes 的 balance.mode）。
const origShare = energyShare(vocWav.channels[0], accWav.channels[0]);
const hasOrigVocal = hasReliableOriginalVocal(origBal);
// 原曲干声的各带电平：给 fill-notes 做频响对齐（LTAS 匹配）用。
// 原曲干声不可靠时（第三首）不给，避免把"分离残留"的谱当目标。
const origVocalLtas = hasOrigVocal ? bandLevelsDb(vocWav.channels[0], SR, bandsFor(SR)) : null;
const FALLBACK_BALANCE_DB = -6;
const balanceTargetDb = hasOrigVocal ? origBal.ratioDb : FALLBACK_BALANCE_DB;
const balanceSource = hasOrigVocal ? 'original' : 'fallback';
const balanceWarning = hasOrigVocal ? null : {
  vocalSharePct: +(100 * origBal.vocalShare).toFixed(2),
  vocalP95Dbfs: origBal.vocalP95Dbfs === null ? null : +origBal.vocalP95Dbfs.toFixed(1),
  fallbackDb: FALLBACK_BALANCE_DB,
  message: `分离出的人声干声只占混音能量 ${(100 * origBal.vocalShare).toFixed(2)}%、50ms 帧 P95 ${origBal.vocalP95Dbfs === null ? '无' : origBal.vocalP95Dbfs.toFixed(1) + 'dBFS'}，`
    + `判定"原曲没有可替换的人声"：音量比回退到 ${FALLBACK_BALANCE_DB}dB（伴奏主导），且扒出来的音符可能是分离残留，成品只能当"加唱"听。`,
};
if (balanceWarning) {
  console.log(`\n[S1b 警告] ${balanceWarning.message}`);
}

// ---- S2 扒谱 ----
const s2 = Date.now();
const tr = transcribe(vocWav.channels[0], SR, args.maxnote ? { minNoteSec: Number(args.maxnote) } : {});
console.log(`\n[S2 扒谱] ${tr.notes.length} 个音符（原始切分 ${tr.stats.rawNotes}），平均 ${tr.stats.avgNoteSec}s，${((Date.now() - s2) / 1000).toFixed(1)}s`);
const midiHist = {};
for (const n of tr.notes) midiHist[n.midiRounded] = (midiHist[n.midiRounded] ?? 0) + 1;
console.log(`  音高分布：${Object.entries(midiHist).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([m, c]) => `MIDI${m}×${c}`).join('  ')}`);

// ---- S3 分词（支持多个音源）----
const s3 = Date.now();
const voicePaths = String(voicePath).split(',').map((s) => s.trim()).filter(Boolean);
const voices = [];
for (const vp of voicePaths) {
  const aligned = !args.noalign && alignerAvailable() ? runAligner(path.join(ROOT, vp), { force: args.forcealign === true }) : null;
  // **必须把音源重采样到伴奏的采样率**。
  // 分离出来的伴奏是 44.1kHz，而这里的音源多是 22.05kHz：
  // 之前直接把 22.05k 的样本按 44.1k 送进分析，于是
  //   - YIN 算出的基频全部是真实值的 **2 倍**（f0 = sr/lag，sr 虚高一倍）；
  //   - 每一段的"时长"只有真实的 **一半**。
  // 后续的八度折叠会把 2 倍误差当成"音太高"再折回来，表面上还能出成品，
  // 但源谐波是按错误的基频去取的（k0 = h·srcF0/binHz），共振峰位置全错，
  // 报告里的 srcF0 / shift / stretch 也都是错的。
  const vw = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, vp))));
  let vs = vw.channels[0];
  if (vw.sampleRate !== SR) vs = resample(vs, vw.sampleRate, SR);
  // 缓存键要带上**源文件真实采样率**和版本号：
  // 之前只用了 `路径|mtime|目标采样率`，所以"改成先重采样再分析"之后旧缓存依然命中，
  // 拿到的还是按错误采样率算出来的候选（基频 2 倍、时长一半），改动等于没生效。
  voices.push({
    path: vp,
    samples: vs,
    aligned,
    cacheKey: `${vp}|${fs.statSync(path.join(ROOT, vp)).mtimeMs}|${vw.sampleRate}->${SR}|units-v2`,
  });
}
console.log(`\n[S3 分词] ${voices.length} 个音源，${voices.map((v) => `${path.basename(v.path)}${v.aligned ? `(${v.aligned.units.length}字)` : '(启发式)'}`).join('  ')}，${((Date.now() - s3) / 1000).toFixed(1)}s`);

// ---- S2b 逐字扒谱：把音符归到原曲歌词的字上 ----
let charNotes = [];
if (!args.nochar && alignerAvailable()) {
  const s2b = Date.now();
  const vocalAlign = runAligner(sep.vocalPath, { force: args.forcealign === true });
  if (vocalAlign) {
    charNotes = charsFromAlignment(vocalAlign, tr.notes);
    console.log(`\n[S2b 逐字扒谱] 原曲歌词「${vocalAlign.text.slice(0, 40)}${vocalAlign.text.length > 40 ? '…' : ''}」`);
    console.log(`  ${vocalAlign.units.length} 个字里有 ${charNotes.length} 个带可用音符；平均每字 ${(charNotes.reduce((s, c) => s + c.durSec, 0) / Math.max(1, charNotes.length)).toFixed(2)}s，${((Date.now() - s2b) / 1000).toFixed(1)}s`);
  }
}
// 没有逐字结果时的兜底：把相邻音符**合并成音节级位置**。
//
// 直接按音符填（一音符一音节）在 ASR 拿不到歌词时会把旋律切得很碎：
// 实测第三首原曲 196 个音符、平均 0.104 秒一个，短到连一个元音都放不下，
// 而且每个音符都要单独变调一次，听感上是"顿开"的。
// 合并规则：间隔 <35ms 且音高差 ≤2 半音就连起来；合并后时长上限 0.45 秒
// （再长就该靠合成器的延音，而不是继续并）。
function mergeNotesIntoSyllables(notes, { maxGapSec = 0.035, maxPitchGap = 2, maxDurSec = 0.45 } = {}) {
  const out = [];
  for (const n of notes) {
    const last = out[out.length - 1];
    if (last) {
      const gap = n.startSec - (last.startSec + last.durSec);
      // 判断"音高接近"要和**这一组的最后一个原始音**比，不能用组均值：
      // 用均值时 60→62→59 这种一路漂移的会被并成一个音（组均值被前面的音带偏），
      // 虽然相邻两两之间其实跳了 3 个半音。
      const samePitch = Math.abs(n.midi - last.lastRawMidi) <= maxPitchGap;
      const merged = Math.max(last.durSec, n.startSec + n.durSec - last.startSec);
      if (gap >= -0.005 && gap < maxGapSec && samePitch && merged <= maxDurSec) {
        // 时长加权平均音高，保持轮廓
        const w0 = last.durSec, w1 = n.durSec;
        last.midi = (last.midi * w0 + n.midi * w1) / (w0 + w1);
        last.f0 = 440 * 2 ** ((last.midi - 69) / 12);
        last.durSec = merged;
        last.mergedCount = (last.mergedCount ?? 1) + 1;
        last.lastRawMidi = n.midi;
        continue;
      }
    }
    out.push({ startSec: n.startSec, durSec: n.durSec, midi: n.midi, f0: n.f0, mergedCount: 1, lastRawMidi: n.midi });
  }
  // lastRawMidi 只用于合并判断，不往外传
  for (const o of out) delete o.lastRawMidi;
  return out;
}

// 填入用的时间线：有逐字结果就按字（一字一音节），否则按**合并后的**音符
const timeline = charNotes.length
  ? charNotes.map((c) => ({ startSec: c.startSec, durSec: c.durSec, midi: c.midi, text: c.text }))
  : mergeNotesIntoSyllables(tr.notes);
const timelineKind = charNotes.length ? '逐字' : '逐音符-合并';
if (!charNotes.length) {
  const before = tr.notes.length, after = timeline.length;
  const avg = timeline.reduce((s, n) => s + n.durSec, 0) / Math.max(1, after);
  console.log(`\n[S2b 兜底] 拿不到歌词，改用音符合并：${before} → ${after} 个位置，平均 ${avg.toFixed(2)}s`);
}
console.log(`\n  填入时间线：${timelineKind}，${timeline.length} 个位置`);

// 近乎纯伴奏的原曲：人声干声几乎没能量，转录只能找到零星几个音。
// 这种情况流水线仍然会跑完（音符合法），但成品实际上等于"没换人声"，
// 必须明确告警，否则用户会以为自己的音源没生效。实测第四首人声干声 50ms 窗 RMS 恒为 0.0018、
// 浊音帧只占 4%，全曲只转出 6 个音符。
const instrumentalWarning = (() => {
  const songSec = tr.stats?.frames ? tr.stats.frames * (tr.stats.hopSec ?? 0.01) : 0;
  const sungSec = timeline.reduce((s, n) => s + n.durSec, 0);
  const ratio = songSec > 0 ? sungSec / songSec : 0;
  if (!(ratio < 0.05) || !songSec) return null;
  return {
    sungRatio: +ratio.toFixed(3),
    notes: timeline.length,
    message: `原曲几乎没有人声（可唱部分只占 ${(ratio * 100).toFixed(1)}%，全曲 ${songSec.toFixed(0)} 秒里只有 ${timeline.length} 个音），成品会几乎只有伴奏。`,
  };
})();
if (instrumentalWarning) {
  console.log(`\n[警告] ${instrumentalWarning.message}`);
  console.log('       如果你的原曲确实有演唱，请检查分离步骤是否把人声切掉了。');
}

// ---- S4 + S5 填入与合成 ----
const s4 = Date.now();
const res = fillNotes({
  accompaniment: accWav.channels[0],
  sampleRate: SR,
  notes: timeline,
  voices,
  opts: {
    ...(args.nocache ? { noCache: true } : {}),
    // 人声/伴奏比的目标：原曲实测值，或"原曲没唱"时的回退值（fill-notes 内部会闭环校正）
    balanceTargetDb,
    // 整曲占比目标（主判据）：只有原曲有可靠原唱时才给；无原唱走回退分支
    ...(hasOrigVocal ? { balanceTargetShare: origShare } : {}),
    // 护栏口径是 p90（"最响的时刻"），所以要把原曲的 p90 一起传进去
    ...(hasOrigVocal ? { frameRatioTargetStats: origStats } : {}),
    // 频响对齐的目标谱（原曲干声逐带电平）；缺失时自动跳过 EQ
    ...(origVocalLtas ? { targetVocalLtas: origVocalLtas } : {}),
    ...(args.noltaseq ? { ltasEq: false } : {}),
    // 细档 EQ：1/3 倍频程控制点，允许更深削减（默认关，需显式开启以便对照）
    ...(args.eqfine ? { ltasEqOpts: { fine: true, bandGainMin: -6, bandGainMax: 4, totalNegativeCap: -15, amount: 0.7 } } : {}),
    // 低架深度可调：默认 −3.5，试验档 −6
    ...(args.lowshelf ? { lowShelfOpts: { lowShelfMin: -Number(args.lowshelf) } } : {}),
    balanceSource,
    ...(args.noreverb ? { reverb: false } : {}),
    // 润色链的三个开关：默认全开（听感更"成品"），要最大保真时逐个关掉
    ...(args.nocompress ? { compress: false } : {}),
    ...(args.nopresence ? { presenceDip: false } : {}),
    // 音源谱一致性惩罚：越大越倾向只从"谱上接近的那一簇"音源里选材
    ...(args.srctimbre ? { sourceTimbreCost: Number(args.srctimbre) } : {}),
    // 每个音源的候选扫描上限：越大越少复用同一段音频，但越慢（800≈90s，1500≈250s）
    ...(args.candidates ? { maxCandidates: Number(args.candidates) } : {}),
    // 人声八度：默认自动；也可强制指定（0 = 不移动，-1 = 降一个八度）
    ...(args.octave !== undefined ? { vocalOctave: Number(args.octave) } : {}),
    ...(args['no-fold'] ? { octaveFold: false } : {}),
    ...(args.foldweight !== undefined ? { foldSourceDeviationWeight: Number(args.foldweight) } : {}),
    // 同一段源音频最多复用几次
    ...(args.reuse ? { maxReusePerSpan: Number(args.reuse) } : {}),
    // 局部延音（把元音尾巴填进字间空隙，提高覆盖率而不是推电平）
    ...(args.nosustain ? { sustain: false } : {}),
    ...(args.sustain ? { sustainMaxSec: Number(args.sustain) } : {}),
    // 字上帧比护栏（dB）；调大=允许字上更响以对齐占比，调小=更保守
    ...(args.guard ? { frameRatioGuardDb: Number(args.guard) } : {}),
    // 伸缩超出 0.8~1.2 的惩罚强度：越大越坚持"天然时值合适"，但可能换来更多复用
    ...(args.stretchcost ? { stretchCost: Number(args.stretchcost) } : {}),
    // 变速上下限（硬约束）
    ...(args.stretchmin ? { stretchMin: Number(args.stretchmin) } : {}),
    ...(args.stretchmax ? { stretchMax: Number(args.stretchmax) } : {}),
    // 音节占音符时值的比例（默认 0.95）。调小 → 目标更短 → 需要的拉伸更少（变速越界下降），
    // 代价是音节填不满整个音符、音符末尾会留一点空。
    ...(args.fill ? { fill: Number(args.fill) } : {}),
  },
});
if (res.ok === false) { console.error(`\nS4 失败：${res.code} ${res.message}`); process.exit(1); }
const r = res.report;
console.log(`\n[S4 填入] ${r.filled}/${r.notes} 个位置填入，${r.skipped} 个跳过，${r.retried} 个用到备选，${((Date.now() - s4) / 1000).toFixed(1)}s`);
console.log(`  候选音节 ${r.voice.candidates} 个（${r.voice.sources} 个音源：${(r.voice.perSource ?? []).map((p) => p.candidates).join(' + ')}）；人声八度移 ${r.vocalOctave.shift}；低切 ${r.highpassHz}Hz`);
console.log(`  复制音节 ${r.duplicatedSyllables}/${r.filled}（同一源音节被多个位置复用）`);
console.log(`  变速：${r.stretch.inRange} 个在 0.8~1.2 内，${r.stretch.sustained} 个走延音（不变速），${r.stretch.overCompressed} 个压缩到 0.8 以下`);
if (r.pitch) console.log(`  音高误差：中位 ${r.pitch.medianCents} 音分，最大 ${r.pitch.maxCents} 音分（${r.pitch.measured}/${r.filled} 可测）`);
if (r.balance) {
  if (r.balance.mode === 'share') {
    console.log(`  音量平衡：整曲占比目标 ${r.balance.targetSharePct}%（原曲干声）`
      + ` → 实测 ${r.balance.achievedSharePct}%（差 ${r.balance.errorPct} 个百分点，增益 ${r.balance.gainDb}dB）`);
    const why = { 'guardrail-high': '护栏上界', 'guardrail-low': '护栏下界', share: '占比已对齐', 'no-feasible': '无护栏内解' }[r.balance.limitedBy] ?? r.balance.limitedBy;
    console.log(`            最响时刻 p90 ${r.balance.frameRatioDb}dB（原曲 ${r.balance.frameRatioTargetDb}dB，`
      + `偏离 ${r.balance.frameDeviationDb}dB，护栏 ±${r.balance.guardDb}dB；受限于${why}`
      + `${r.balance.guardExcessDb ? `，越界 ${r.balance.guardExcessDb}dB` : ''}）`
      + `；典型帧 p50 ${r.balance.frameRatioP50Db}dB（原曲 ${r.balance.frameRatioTargetP50Db}dB）`);
  } else {
    console.log(`  音量平衡：目标 ${r.balance.targetDb}dB（${r.balance.source === 'original' ? '原曲干声比' : '回退值'}）`
      + ` → 实测 ${r.balance.achievedDb}dB（差 ${r.balance.errorDb}dB${r.balance.closedLoop ? `，闭环修正 ${r.balance.gainDb}dB` : '，未需修正'}）`);
  }
} else {
  console.log('  音量平衡：未启用（沿用固定比例）');
}
console.log(`\n[S5 合成] 伴奏逐样本差 ${r.accompanimentMaxSampleDiff.toExponential(2)}；峰值 ${r.peak}（人声安全增益 ${r.peakGain}）`);
if (r.accompanimentOverLimit) {
  console.log(`  注意：分离出的伴奏本身峰值 ${r.accompanimentPeak} 就超过了限幅上限 ${r.peakLimit}。`);
  console.log('        伴奏一个样本都不能动，所以成品峰值只能跟着它——这不是限幅失效。');
}

// 复用告警：`duplicatedSyllables` 大于 0 意味着同一段源波形在成品里出现了多次。
// 这是能直接听出来的东西（同一口气反复出现），也是**候选不够**的信号。
// 之前它只会静默地出现在报告里——第 22 轮就因此差点把一次"第三首复用 0→13"的回归放过去，
// 因为控制台一切正常。现在必须显式告警，并且写进报告。
const reuseWarning = r.duplicatedSyllables > 0 ? {
  duplicatedSyllables: r.duplicatedSyllables,
  ratio: +(r.duplicatedSyllables / Math.max(1, r.filled)).toFixed(3),
  message: `有 ${r.duplicatedSyllables} 个音节复用了同一段源音频（占已填 ${(100 * r.duplicatedSyllables / Math.max(1, r.filled)).toFixed(0)}%）。`
    + '通常是候选不足：可以加音源、调大 --candidates，或放宽 --srctimbre。',
} : null;
if (reuseWarning) console.log(`\n[警告] ${reuseWarning.message}`);

fs.writeFileSync(path.join(OUT, `${tag}.wav`), encodeWav([res.mix], SR));
fs.writeFileSync(path.join(OUT, `${tag}-vocal.wav`), encodeWav([res.vocalBus], SR));
fs.writeFileSync(path.join(OUT, `${tag}-accomp.wav`), encodeWav([res.accompaniment], SR));
fs.writeFileSync(path.join(OUT, `${tag}-baseline.wav`), encodeWav([res.baseline], SR));
fs.writeFileSync(path.join(OUT, `${tag}.json`), JSON.stringify({
  generatedAt: new Date().toISOString(), song: songPath, voice: voicePath,
  stems: { vocal: sep.vocalPath, accomp: sep.accompPath, cached: sep.cached },
  transcription: { notes: tr.notes, stats: tr.stats },
  timelineKind, charNotes,
  // 近乎纯伴奏时"成品几乎只有伴奏"这件事必须**机器可读**，不能只打在控制台上
  instrumentalWarning,
  // 原曲人声干声不可靠时（能量占比过低）同样必须机器可读：它决定音量比走原曲值还是回退值
  balanceWarning,
  originalVocal: {
    ratioDb: origBal.ratioDb === null ? null : +origBal.ratioDb.toFixed(2),
    energySharePct: +(100 * origShare).toFixed(2),
    vocalSharePct: +(100 * origBal.vocalShare).toFixed(2),
    vocalP95Dbfs: origBal.vocalP95Dbfs === null ? null : +origBal.vocalP95Dbfs.toFixed(1),
    activeFrames: origBal.frames,
    balanceSource, balanceTargetDb: +balanceTargetDb.toFixed(2),
  },
  // 同上：复用也必须机器可读 + 显式告警
  reuseWarning,
  baselinePath: path.join(OUT, `${tag}-baseline.wav`), ...r,
}, null, 2), 'utf8');
console.log(`\n总耗时 ${((Date.now() - t0) / 1000).toFixed(1)}s`);
console.log(`成品：output/song/${tag}.wav（人声总线 -vocal.wav / 伴奏总线 -accomp.wav / 报告 ${tag}.json）`);

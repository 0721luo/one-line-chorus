// 职责：按**给定的音符时间线**（来自原曲人声扒谱）把新的人声填进去，伴奏逐样本不动。
// 与 replace-vocal.mjs 的区别：这里不假设旋律模板、不估计速度，音符位置直接来自原曲人声，
// 所以节奏天然与原曲一致。
//
// 关键做法：
//  - 新音节的**元音起点**对齐到原曲音符的起点（辅音落在音符之前），否则实际音高会晚到；
//  - 拉长超过 1.2 倍时走延音（头尾自然速度 + 中间稳定段循环），不做整体变速；
//  - 峰值约束按逐样本求增益区间，取交集内最大的增益——伴奏不动，只降人声。

// safeVocalGain / maxSafeGain 抽到 voice/levels.mjs：fill-notes 与 replace-vocal 两个入口共用同一份实现。
// frameRatioDb / gainForRatio 抽到 voice/balance.mjs：run-song 定目标、这里闭环、audit-song 验收，三处同一口径。
import { safeVocalGain, maxSafeGain } from './voice/levels.mjs';
import { frameRatioDb, frameRatioStats, gainForRatio, energyShare, gainForShare, gainForFrameDb } from './voice/balance.mjs';
import { bandsFor, bandLevelsDb, planBandGains, applyBandGains, planLowShelf, applyLowShelf } from './voice/ltaeq.mjs';
import { unitFeatures } from './analyze.mjs';
import { renderSyllable, tuneStem } from './tune.mjs';
import { formantDistance, ltasDistance, longTermLogSpectrum, frameWiseEnvelopeDelta } from './formant.mjs';
import { collectSyllables, planUnits, chooseVocalOctave } from './replace-vocal.mjs';

const midiToHz = (m) => 440 * 2 ** ((m - 69) / 12);

/**
 * 把过长的音节裁短到指定时长（保留浊音/元音，砍掉尾部）。
 * 用于"目标音符比候选音节短"的情况——裁短元音尾部比整体压缩更自然，
 * 这样就不必把变速压到 0.8 倍以下。
 *
 * 注意不能简单截断前 N 个样本：短音节的辅音占比大，直接截断很可能把整段元音裁掉，
 * 渲染出来就没有浊音了（实测 10 个位置因此失败）。所以裁短后要检查浊音帧数，
 * 不够就把窗口往后挪到浊音区。
 */
export function trimUnit(unit, maxDurSec, sampleRate) {
  const maxLen = Math.round(maxDurSec * sampleRate);
  const n = unit.samples.length;
  if (n <= maxLen) return unit;
  const hop = unit.hop ?? 256;
  const totalFrames = unit.voicedMask ? unit.voicedMask.length : Math.ceil(n / hop);
  const keepFrames = Math.max(2, Math.floor(maxLen / hop));

  // 找一个长度为 keepFrames 的窗口，里面浊音帧尽量多（滑动求和）
  let bestStart = 0, bestVoiced = -1;
  if (unit.voicedMask) {
    for (let s = 0; s + keepFrames <= totalFrames; s += 1) {
      let v = 0;
      for (let k = s; k < s + keepFrames; k += 1) if (unit.voicedMask[k] === 1) v += 1;
      if (v > bestVoiced) { bestVoiced = v; bestStart = s; }
    }
  }
  const startFrame = bestStart;
  const startSample = Math.min(n - maxLen, startFrame * hop);
  const cut = Math.max(0, startSample);

  const frames = Math.max(2, Math.min(keepFrames, totalFrames - startFrame));
  const f0Frames = unit.f0Frames ? unit.f0Frames.slice(startFrame, startFrame + frames) : unit.f0Frames;
  const voicedMask = unit.voicedMask ? unit.voicedMask.slice(startFrame, startFrame + frames) : unit.voicedMask;
  const vals = [];
  if (f0Frames && voicedMask) for (let i = 0; i < frames; i += 1) if (voicedMask[i] === 1 && f0Frames[i] > 0) vals.push(f0Frames[i]);
  vals.sort((a, b) => a - b);
  // 硬切会在切点造成波形突跳——实测成品里出现过差分比 12.34（判据线 3）的咔哒。
  // 两端各加一个很短的淡入淡出（约 5ms），把突跳抹平而不影响可听的音节主体。
  const body = Float32Array.from(unit.samples.subarray(cut, cut + maxLen));
  const fade = Math.max(1, Math.min(Math.round(0.005 * sampleRate), Math.floor(body.length / 4)));
  for (let i = 0; i < fade; i += 1) {
    const w = i / fade;
    body[i] *= w;
    body[body.length - 1 - i] *= w;
  }
  return {
    ...unit,
    samples: body,
    analysisSamples: body,
    f0Frames, voicedMask,
    transientMask: unit.transientMask ? unit.transientMask.slice(startFrame, startFrame + frames) : unit.transientMask,
    startSample: unit.startSample + cut,
    endSample: unit.startSample + cut + maxLen,
    f0Median: vals.length ? vals[vals.length >> 1] : unit.f0Median,
    trimmed: true,
  };
}

/** 逐样本求"伴奏不动、只降人声"的最大安全增益：|accomp[i] + g·vocal[i]| ≤ limit 对所有 i 成立。 */

/**
 * @param {object} cfg
 *   accompaniment: Float32Array（**不会被修改**）
 *   sampleRate
 *   notes: [{startSec, durSec, midi}] 扒谱得到的音符
 *   voice: Float32Array 人声源（单个）
 *   voices: [{samples, cacheKey, aligned}] 多个音源——供需不平衡时用多个录音补足候选
 *   opts: { aligned, fill=0.95, vocalTargetDb, reverb, engine, ... }
 */
/**
 * 探测"这段录音能提供几个可用音节"——用的是**和 fillNotes 完全相同**的切分器与默认参数。
 *
 * 为什么需要它：多人分配必须知道每个人实际能唱多少。早先用 transcribe 的音符数估算，
 * 实测严重高估（C 估 17、fillNotes 实际只认 0），因为 fillNotes 还有浊音比例、最短区域、
 * 时长范围等更严的门槛。用同一把尺子量，分配才不会把人分到"填不满"的位置上。
 */
export function probeSyllableCount(samples, sampleRate, opts = {}) {
  try {
    const r = collectSyllables(samples, sampleRate, opts);
    return r.units.length;
  } catch {
    return 0;
  }
}

export function fillNotes(cfg) {
  const { accompaniment, sampleRate, notes: notesIn } = cfg;
  let opts = cfg.opts ?? {};
  const fill = opts.fill ?? 0.95;
  // 移调硬约束的**当前生效值**：默认 9，兜底轮会临时放宽到 12/15。
  // 渲染前必须按这个值重验——因为 trimUnit 会重算 f0Median，早先只验未裁剪单元，
  // 实测放过了一个 22.1 半音的单元（第三首第 56 音）。
  let shiftLimit = opts.maxShiftSemitones ?? 9;

  // 防御：音符时间线必须落在伴奏范围内。
  // 越界的音会被静默丢掉——`vocal[d2]` 的下标检查会跳过它，但 `filled` 仍然照加，
  // 结果报告写着"已填入 N 个"，成品却是静音（实测伴奏比时间线短时复现：filled=2、人声全零）。
  // 这里显式裁掉越界音符，并把它计入报告，让"填了几个"和"听到了几个"永远一致。
  const songDurSec = accompaniment.length / sampleRate;
  const notes = [];
  let beyondAccompaniment = 0;
  for (const n of notesIn) {
    if (!(n.startSec < songDurSec - 1e-6)) { beyondAccompaniment += 1; continue; }
    const maxDur = songDurSec - n.startSec;
    notes.push(n.durSec <= maxDur ? n : { ...n, durSec: maxDur });
  }
  if (!notes.length) {
    return {
      ok: false,
      code: 'NOTHING_TO_FILL',
      message: `音符时间线全部落在伴奏之外（伴奏 ${songDurSec.toFixed(2)} 秒，共 ${notesIn.length} 个音）`,
    };
  }
  // 首尾相接的音会被裁剪，后面的统计沿用裁剪后的时值
  const noteDurRange = [Math.min(...notes.map((n) => n.durSec * fill)), Math.max(...notes.map((n) => n.durSec * fill))];

  // 候选池可以来自多个音源：曲子需要的音节数常常超过单个录音能提供的，
  // 合并多个录音能显著减少"同一段波形反复变调"（实测 112 个位置只用到 55 个不同片段）。
  const sources = cfg.voices ?? [{ samples: cfg.voice, cacheKey: opts.cacheKey, aligned: opts.aligned }];
  const units = [];
  const perSource = [];
  const tPhase = { scan: 0, plan: 0, render: 0, post: 0 };
  let _t = Date.now();
  sources.forEach((s, si) => {
    const r = collectSyllables(s.samples, sampleRate, {
      ...opts,
      aligned: s.aligned ?? opts.aligned,
      cacheKey: s.cacheKey ?? opts.cacheKey,
      noteDurRange,
      // 音符多时要多扫一些候选：候选太少会导致同一段源音频被反复复用。
      // 但扫描是主要耗时，多音源时每个音源少扫一些更划算（4 个音源 × 800 ≈ 140 秒）。
      maxCandidates: opts.maxCandidates ?? Math.max(800, notes.length * 4),
    });
    tPhase.scan += Date.now() - _t; _t = Date.now();
    for (const u of r.units) units.push({ ...u, sourceIndex: si });
    perSource.push({ source: si, candidates: r.units.length, stats: r.stats });
  });
  const stats = {
    candidates: units.length,
    sources: perSource.length,
    perSource,
    voice: perSource[0]?.stats ?? {},
  };
  if (units.length < notes.length) {
    // 候选不够时自动扩大扫描再试一次：常见于启发式切分（没有强制对齐结果）或音源偏短。
    // 扩扫只在本来就要失败时付一次代价，不影响正常路径。
    _t = Date.now();
    sources.forEach((s, si) => {
      const r = collectSyllables(s.samples, sampleRate, {
        ...opts,
        aligned: s.aligned ?? opts.aligned,
        cacheKey: s.cacheKey ?? opts.cacheKey,
        noteDurRange,
        quickScreen: false,
        maxCandidates: (opts.maxCandidates ?? Math.max(800, notes.length * 4)) * 3,
      });
      const have = new Set(units.map((u) => `${u.sourceIndex ?? 0}:${u.startSample}-${u.endSample}`));
      for (const u of r.units) {
        const key = `${si}:${u.startSample}-${u.endSample}`;
        if (have.has(key)) continue;
        units.push({ ...u, sourceIndex: si });
        have.add(key);
      }
      if (perSource[si]) perSource[si].widenedCandidates = r.units.length;
    });
    tPhase.scan += Date.now() - _t;
    stats.widened = true;
    stats.candidates = units.length;
  }
  if (units.length < notes.length) {
    // "字数不足"是产品里必然发生的情况（用户只说了一句话，却要填一句歌词）。
    // 早先一律报错，等于让这个人一个音都唱不出来——正是多人场景下最糟的结果。
    // 现在按 PRD 约定处理：**先延长元音、再允许复用**，并把复用次数记进报告。
    // 只有在连一个音节都拿不到时才真的失败（那不是字数不足，是没有可用的声音）。
    if (units.length === 0) {
      return { ok: false, code: 'NOT_ENOUGH_UNITS', message: '这段录音里没有可用的浊音音节，无法填入。请重录一句更长、更清晰的话。' };
    }
    opts = { ...opts, allowUnitReuse: true };
    stats.unitReuseForShort = notes.length - units.length;
  }

  // 人声八度：按**模拟复用压力**选，而不是只看覆盖率——
  // 覆盖率高但候选集中会导致同一片段被反复复用（实测移 -1 覆盖 113 但复制 59/112，
  // 移 0 覆盖 112 但复制只有 12/113）。时长也要传进去，否则伸缩不可行的候选会被算进来。
  const singlesForOctave = units.filter((u) => !u.chars || u.chars === 1);
  const midis = notes.map((n) => n.midi);
  const oct = opts.vocalOctave !== undefined
    ? { octaveShift: opts.vocalOctave, coverage: midis.length, freshFill: midis.length, reuse: 0 }
    : chooseVocalOctave(midis, singlesForOctave.length ? singlesForOctave : units, {
      ...opts,
      durations: notes.map((n) => n.durSec * fill),
    });
  const targets = notes.map((n, k) => ({
    hz: midiToHz(n.midi + 12 * oct.octaveShift),
    durSec: n.durSec * fill,
    // 归一化位置：必须用**绝对时间轴**（相对整首片段）才能和源片段的 tPos 对齐。
    // 之前按"第 k 个音 / 总数"归一化，第 2 个人负责的段落会被拉回 0 附近，位置匹配反而错位。
    t: Number.isFinite(opts.clipDurationSec) && opts.clipDurationSec > 0
      ? Math.max(0, Math.min(1, n.startSec / opts.clipDurationSec))
      : (notes.length > 1 ? k / (notes.length - 1) : 0),
  }));

  // 逐音八度折叠：原曲音域常常比人声能唱的范围宽得多（实测跨 38 个半音，而人声只有 ~27 个）。
  // 只用一个全局八度时，超出的那些音几乎没有可行候选，系统只好反复复用同一段源音频
  // （实测 136 个位置只用到 93 个不同片段）。这里给每个音单独选八度：
  // 默认就是全局八度，只有当它能用的候选太少时才上下移一个八度，取候选最多的那个。
  // 目标频率始终是 12 的整数倍偏移，旋律轮廓不变，只是个别音换到另一个八度唱。
  const minFeasible = opts.minFeasibleCandidates ?? 8;
  // 移调越大，音色偏离越明显（包络保住了，但谐波间距变了）。移调中位 6.6 半音时听感上
  // 已经明显不是同一个人了。所以除了"候选太少要折叠"，还要在移调过大时主动找更近的八度。
  const maxPreferShift = opts.maxPreferShiftSemitones ?? 6;
  const sourceForCount = units.filter((u) => !u.chars || u.chars === 1);
  const countFeasible = (hz, durSec) => {
    let c = 0;
    for (const u of sourceForCount) {
      if (Math.abs(12 * Math.log2(hz / u.f0Median)) > (opts.maxShiftSemitones ?? 9)) continue;
      const st = durSec / ((u.endSample - u.startSample) / sampleRate);
      if (st >= 0.3 && st <= 12) c += 1;
    }
    return c;
  };
  const medianF0 = (() => {
    const v = sourceForCount.map((u) => u.f0Median).filter((x) => x > 0).sort((a, b) => a - b);
    return v.length ? v[v.length >> 1] : 0;
  })();
  const folded = [];
  let prevOutMidi = null, prevOrigMidi = null;
  // --no-fold 时跳过逐音折叠：折叠会把每个音拉回"音源的自然音区"，
// 从而**覆盖掉全局八度选择**（实测 --octave 0 与默认版逐位相同就是这个原因）。
const foldEnabled = opts.octaveFold !== false;
for (let idx = 0; idx < targets.length; idx += 1) {
  if (!foldEnabled) { folded.push({ hz: targets[idx].hz, durSec: targets[idx].durSec }); continue; }
    const t = targets[idx];
    const origMidi = notes[idx]?.midi ?? (69 + 12 * Math.log2(t.hz / 440));
    const curShift = medianF0 > 0 ? Math.abs(12 * Math.log2(t.hz / medianF0)) : 0;
    const baseCount = countFeasible(t.hz, t.durSec);
    let bestHz = t.hz, bestCount = baseCount, shift = 0;

    // 候选足够且移调不大时，直接用全局八度的结果
    // 注意：**每个音都要参与选择**。只在"候选太少/移调太大"时才选，会让中间那些音
    // 脱离链条，前后音各自折叠后音程就被切断（实测 72/135 个音程失真、最大 32 半音）。
    {
      let bestScore = -Infinity;
      for (const s of [0, 12, -12, 24, -24]) {
        const hz2 = t.hz * 2 ** (s / 12);
        if (hz2 < 70 || hz2 > 1200) continue;
        const c2 = countFeasible(hz2, t.durSec);
        if (c2 < 4) continue;
        // 权重可调：置 0 时折叠不再往音源音区拉，只按音程与候选数决定，
        // 这样全局八度选择才真正生效（否则 --octave 会被折叠覆盖，实测逐位相同）。
        const foldDevWeight = opts.foldSourceDeviationWeight ?? 0.5;
        const sh2 = medianF0 > 0 ? foldDevWeight * Math.abs(12 * Math.log2(hz2 / medianF0)) : 0;
        // **音程保持优先**：逐音独立选"移调最小"的八度会把旋律切成一段段八度跳进。
        let intervalErr = 0;
        if (prevOutMidi !== null) {
          const outMidi2 = 69 + 12 * Math.log2(hz2 / 440);
          intervalErr = Math.abs((outMidi2 - prevOutMidi) - (origMidi - prevOrigMidi));
        }
        // 音程误差权重最大（10），其次移调要小（音色更近），最后候选多略加分
        const score = -intervalErr * 10 - sh2 * 0.5 + c2 * 0.005;
        if (score > bestScore) { bestScore = score; bestCount = c2; bestHz = hz2; shift = s; }
      }
    }
    const item = { hz: bestHz, durSec: t.durSec };
    if (shift) item.octaveFold = shift;
    folded.push(item);
    prevOutMidi = 69 + 12 * Math.log2(bestHz / 440);
    prevOrigMidi = origMidi;
  }
  for (let i = 0; i < targets.length; i += 1) targets[i] = folded[i];
  const foldCount = folded.filter((f, i) => f.octaveFold !== undefined).length;
  if (foldCount) stats.octaveFolded = foldCount;

  // 两轮规划：先用**单字**音节（一个字 = 一个音，吐字才清楚），
  // 个别位置实在没有可行的单字时，才退到多字组合。多轮共用同一张"已用字数"表。
  const usedTexts = new Map();
  const singles = units.filter((u) => !u.chars || u.chars === 1);
  _t = Date.now();
  // 音源一致性代价：不同录音的整体谱差异很大时（实测六个音源里有一个与其他相差 3.6~3.9dB，
  // 其余两两只有 1.3~2.1dB），成品的相邻音节会"换人"——实测 61%~83% 的相邻音节来自不同音源。
  // 逐音节音色指标看不出这件事（每个音节对自己的源都是忠实的），但整串听起来不连续。
  // 这里按"该音源与其他音源的中位谱距离"给每个单元加惩罚，把选材往一致的那一簇压。
  const sourceDeviation = (() => {
    try {
      if (sources.length < 2) return null;
      const ltasOf = sources.map((s) => (s.samples && s.samples.length ? longTermLogSpectrum(s.samples, sampleRate) : null));
      const n = sources.length;
      const dev = new Float64Array(n);
      for (let i = 0; i < n; i += 1) {
        if (!ltasOf[i]) { dev[i] = 0; continue; }
        const ds = [];
        for (let j = 0; j < n; j += 1) {
          if (i === j || !ltasOf[j]) continue;
          const a = ltasOf[i], b = ltasOf[j];
          const m = Math.min(a.length, b.length);
          let ma = 0, mb = 0;
          for (let k = 0; k < m; k += 1) { ma += a[k]; mb += b[k]; }
          ma /= m; mb /= m;
          let s2 = 0;
          for (let k = 0; k < m; k += 1) { const d = (a[k] - ma) - (b[k] - mb); s2 += d * d; }
          ds.push(Math.sqrt(s2 / m) * 4.3429448); // 功率谱 → dB
        }
        if (ds.length) { ds.sort((x, y) => x - y); dev[i] = ds[ds.length >> 1]; }
      }
      return Array.from(dev);
    } catch { return null; }
  })();
  let ranked = planUnits(targets, singles.length ? singles : units, { ...opts, usedTexts, sourceDeviation });
  tPhase.plan += Date.now() - _t; _t = Date.now();
  let missing = ranked.filter((l) => !l.length).length;
  if (missing > 0) {
    const all = planUnits(targets, units, { ...opts, usedTexts, sourceDeviation });
    const before = missing;
    ranked = ranked.map((l, i) => (l.length ? l : all[i]));
    missing = ranked.filter((l) => !l.length).length;
    stats.multiCharFallback = before - missing;
  }
  if (missing > 0) {
    const base = opts.maxShiftSemitones ?? 9;
    for (const limit of [base + 3, base + 6]) {
      const r = planUnits(targets, units, { ...opts, maxShiftSemitones: limit, usedTexts, sourceDeviation });
      const m = r.filter((l) => !l.length).length;
      if (m < missing) {
        ranked = ranked.map((l, i) => (l.length ? l : r[i]));
        missing = m;
        stats.relaxedShiftLimit = limit;
        // 放宽轮一旦真正生效，渲染端的硬校验也要跟着放宽到这个值，否则"放宽"等于无效。
        shiftLimit = limit;
      }
      if (missing === 0) break;
    }
  }
  // 仍有个别位置没有候选——通常是该音高超出人声能力（全局八度下目标低到 30Hz 级）。
  // 对这些位置**单独再移一个八度**：保持全局音域一致，只救回够不着的个别音。
  const perNoteOctave = new Map();
  const holes = ranked.map((l, i) => (l.length ? -1 : i)).filter((i) => i >= 0);
  if (holes.length) {
    for (const i of holes) {
      for (const shift of [12, -12]) {
        const alt = { hz: targets[i].hz * 2 ** (shift / 12), durSec: targets[i].durSec };
        const r = planUnits([alt], units, { ...opts, usedTexts, sourceDeviation });
        if (r[0].length) { ranked[i] = r[0]; perNoteOctave.set(i, shift / 12); targets[i] = alt; break; }
      }
    }
    missing = ranked.filter((l) => !l.length).length;
    if (perNoteOctave.size) stats.perNoteOctave = perNoteOctave.size;
  }
  // 跨轮去重：多轮规划各自从完整池里挑，同一段源音频可能被两个位置都选上。
  // 这里按位置顺序限制**同一段源音频最多用 maxReusePerSpan 次**——
  // 完全不复用会丢掉一半位置（实测 112 → 60），放开又会变成同一段波形反复变调（实测 102/112 复用）。

  // 这里的"跨轮去重"只做**诊断**，不再改动候选列表。
  // 早先的版本会在这里把 key(use[0]) 计一次数，但真正渲染用的是列表里的某一项，
  // 两者一旦不一致，计数器就和实际脱节（实测复制率怎么调都卡在 38/137）。
  // 真正的去重交给渲染循环：按顺序优先取"还没被占用"的片段。
  {
    const seen = new Map();
    const countKey = (u) => `${u.sourceIndex ?? 0}:${u.startSample}-${u.endSample}`;
    for (const list of ranked) {
      if (!list.length) continue;
      const k = countKey(list[0]);
      seen.set(k, (seen.get(k) ?? 0) + 1);
    }
    let dupTops = 0;
    for (const c of seen.values()) if (c > 1) dupTops += c - 1;
    if (dupTops) stats.duplicatePlannedTops = dupTops;
  }
  // 个别位置找不到可行音节时**跳过**而不是整首失败——宁可少几个字，也不能不出成品。
  // 放宽移调上限（目标频率不变，只是音色保真下降）能救回一部分。
  const unfillable = ranked.map((l, i) => (l.length ? -1 : i)).filter((i) => i >= 0);
  if (unfillable.length) stats.unfillable = unfillable.length;
  // 候选池够不够：每个位置至少要有若干个可用候选才可能填满。
  // 池子太小时（实测单音源演唱干声只有 225 个候选，而一首歌有 136 个位置、
  // 音域跨 32 个半音）必然有大量位置无候选可用——这时要**明确告警**并指出缺多少，
  // 而不是让成品悄悄少掉三成字。
  {
    const need = notes.length;
    const have = units.length;
    const uncovered = unfillable.length;
    const perNoteMedian = (() => {
      const lens = ranked.map((l) => l.length).sort((a, b) => a - b);
      return lens.length ? lens[lens.length >> 1] : 0;
    })();
    if (uncovered > 0 || perNoteMedian < 4) {
      stats.poolShortage = {
        units: have, positions: need, uncovered,
        medianCandidatesPerNote: perNoteMedian,
        advice: `候选音节只有 ${have} 个，却有 ${need} 个位置要填；${uncovered} 个位置找不到任何可行候选。`
          + '人声源太少或太短，请增加音源数量/时长（建议每个音源 ≥60 秒有效人声、总量 ≥4 段）。',
      };
    }
  }
  // 每个位置实际有多少个候选可用——用来判断"复制率高"是因为候选不够，还是分配策略问题
  if (ranked.length) {
    const lens = ranked.map((l) => l.length).sort((a, b) => a - b);
    stats.feasiblePerNote = {
      min: lens[0], median: lens[lens.length >> 1], max: lens.at(-1),
      zero: lens.filter((v) => v === 0).length, below3: lens.filter((v) => v > 0 && v < 3).length,
    };
    // 计划阶段的"首选"有多少是互不相同的——用来判断重复是分配阶段造成的，
    // 还是渲染回退（首选渲染失败、退到备选）造成的
    const tops = new Set(ranked.map((l) => (l.length ? `${l[0].sourceIndex ?? 0}:${l[0].startSample}-${l[0].endSample}` : 'none')));
    stats.plannedDistinctSpans = tops.size;
  }
  ranked = ranked.map((l) => (l.length ? l : []));

  const vocal = new Float32Array(accompaniment.length);
  const usedSamples = [];
  const rows = [], errs = [];
  const skipReasons = [];
  const renderedSpans = new Set();
  const placements = [];
  const timbreDists = [];
  let totalAttempts = 0, renderMs = 0;
  const spanFails = new Map();
  let retried = 0, skipped = 0;
  let lastRenderedSource = null;
  let sameSourceApplied = 0;
  let sustainNotes = 0, sustainSec = 0;
  const sustainChecks = [];
  const pre = Math.round(0.01 * sampleRate);

  // 裁短 + 移调硬校验（所有渲染入口共用）。
  // trimUnit 会从保留窗重算 f0Median，早先只校验未裁剪的单元，
  // 实测因此放过一个 22.1 半音的单元（第三首第 56 音：目标 307.4Hz、裁后源 85.9Hz）。
  const trimFor = (unit, hz, durSec) => {
    const srcDur = (unit.endSample - unit.startSample) / sampleRate;
    const use = durSec / srcDur < 0.8 ? trimUnit(unit, durSec / 0.8, sampleRate) : unit;
    // ① 裁短后音高漂移过大：说明保留窗的代表性音高和整段不是一回事
    //    （实测第 56 音裁前 ~200Hz、裁后 85.9Hz，正是 YIN 在低音区的下限假值）。
    if (unit.f0Median > 0 && use.f0Median > 0) {
      const drift = 12 * Math.log2(use.f0Median / unit.f0Median);
      if (Math.abs(drift) > 3) return { ok: false, reason: `TRIM_PITCH_DRIFT ${drift.toFixed(1)}`, use };
    }
    // ② 移调硬校验：用**当前生效**的上限（兜底轮会放宽到 12/15），对裁后单元复核一次。
    if (use.f0Median > 0) {
      const shiftNow = 12 * Math.log2(hz / use.f0Median);
      if (Math.abs(shiftNow) > shiftLimit + 1e-6) {
        return { ok: false, reason: `SHIFT_LIMIT_AFTER_TRIM ${shiftNow.toFixed(1)}>${shiftLimit}`, use };
      }
    }
    return { ok: true, use };
  };

  for (let k = 0; k < notes.length; k += 1) {
    // 多人模式：只填"属于这个人"的音符。noteFilter 由多人编排层传入，
    // 它按"音符属于哪一句、那句分给了谁"判断。没有 filter 时行为与单人完全一致。
    if (opts.noteFilter && !opts.noteFilter(k)) continue;
    const n = notes[k];
    const { hz, durSec } = targets[k];
    // 没有可行候选也要留下原因：早先这里只 skipped++，报告里看不出"为什么少了一个字"。
    if (!ranked[k].length) {
      skipped += 1;
      skipReasons.push({ note: k, startSec: +n.startSec.toFixed(3), durSec: +durSec.toFixed(3), target: +hz.toFixed(1), candidates: 0, reason: 'NO_CANDIDATE' });
      continue;
    }
    let done = null, tried = 0, lastErr = null;
    // 渲染回退时优先用**还没被占用的片段**：计划阶段的 138 个首选本来互不相同，
    // 但首选渲染失败后回退到备选，备选里常常混着别的字已经用过的片段，
    // 于是成品里反复听到同一段音（实测 138 个位置只用到 97 个不同片段）。
    const spanOf = (u) => `${u.sourceIndex ?? 0}:${u.startSample}-${u.endSample}`;
    // 屡次渲染失败的片段降到最后：有些片段天生合成不出有效浊音，
    // 每次被排在前面都要白跑一次完整合成（87ms）。失败两次就降级。
    const badSpans = spanFails;
    const unusedFirst = [
      ...ranked[k].filter((u) => !renderedSpans.has(spanOf(u)) && (badSpans.get(spanOf(u)) ?? 0) < 2),
      ...ranked[k].filter((u) => !renderedSpans.has(spanOf(u)) && (badSpans.get(spanOf(u)) ?? 0) >= 2),
      ...ranked[k].filter((u) => renderedSpans.has(spanOf(u))),
    ];
    // 注：`unusedFirst` 已把"用过的片段"排在最后，所以字数不足时自然会复用；
    // 之前真正卡住的只是前面那句 NOT_ENOUGH_UNITS 早退（现在只在 0 个音节时才失败）。
    // 同源优先（第 3 轮）：相邻音节来自不同录音时，整串会"换人"——
    // 实测换源率 46/53/78%、相邻源谱跳变 0.71/0.82/1.08dB，而逐音节音色看不出这件事。
    // 只在**时值与音高都仍然合格**的候选里做偏好：间隔短、片段没用过、伸缩 0.8~1.2、移调 ≤ 上限。
    // 最多把两个这样的候选提到队首，失败就退回原来的顺序，所以不会影响可行性。
    const gapSec = k > 0 ? n.startSec - (notes[k - 1].startSec + notes[k - 1].durSec) : Infinity;
    let preferred = [];
    if (lastRenderedSource !== null && gapSec < (opts.sameSourceGapSec ?? 0.15)) {
      preferred = unusedFirst
        .filter((u) => (u.sourceIndex ?? 0) === lastRenderedSource)
        .filter((u) => {
          if (renderedSpans.has(spanOf(u))) return false;
          const srcDur = (u.endSample - u.startSample) / sampleRate;
          const st = durSec / srcDur;
          if (!(st >= 0.8 && st <= 1.2)) return false;
          if (!(u.f0Median > 0)) return false;
          return Math.abs(12 * Math.log2(hz / u.f0Median)) <= shiftLimit + 1e-6;
        })
        .slice(0, 2);
    }
    const candidatesToTry = preferred.length
      ? [...preferred, ...unusedFirst.filter((u) => !preferred.includes(u))]
      : unusedFirst;
    // 无原唱（回退分支）时多试几个候选并按音色距离择优；正常路径仍取第一个成功候选。
    // 无原唱（回退分支）时可选"多试几个候选、按音色距离择优"。
    // **默认关闭**：实测第三首音色中位 0.309→0.124 很好，但**复用 0→154**、
    // 耗时 16s→712s（每音多渲染 2 个候选并算谱距离）。按"禁复用"这条硬约束必须回退，
    // 保留为显式开关 `candidatePick: 'timbre'`，供有预算时再用。
    const pickN = opts.candidatePick === 'timbre' ? Math.max(1, opts.candidatePickN ?? 3) : 1;
    const picks = [];
    for (const unit of candidatesToTry) {
      tried += 1;
      // 目标比音节短很多时，先裁短元音尾部（不变速），而不是整体压缩
      const prep = trimFor(unit, hz, durSec);
      if (!prep.ok) { lastErr = prep.reason; continue; }
      const use = prep.use;
      // 预筛：裁短后浊音比例已经很低的候选必然渲染不出有效音高（PITCH_TRACK_FAILED），
      // 直接跳过。筛一次是 O(n) 的掩码平均，完整合成要 14ms——实测 137 个位置共试了 649 次候选，
      // 其中大部分是这类注定失败的重试。
      if (use.voicedMask && use.voicedMask.length) {
        let v = 0;
        for (let i = 0; i < use.voicedMask.length; i += 1) v += use.voicedMask[i] === 1 ? 1 : 0;
        if (v / use.voicedMask.length < (opts.renderMinVoicedRatio ?? 0.5)) { lastErr = 'VOICED_TOO_LOW（预筛）'; continue; }
      }
      totalAttempts += 1;
      const _t0 = Date.now();
      const res = renderSyllable(use, hz, durSec, sampleRate, { engine: opts.engine ?? 'vocoder2', envIters: opts.envIters });
      renderMs += Date.now() - _t0;
      if (res.ok === false) { lastErr = `${res.code} ${res.message}`; spanFails.set(spanOf(unit), (spanFails.get(spanOf(unit)) ?? 0) + 1); continue; }
      // 候选优选（GPT 第二轮建议）：无原唱的歌没有"参照"，取第一个能渲染的候选
      // 就等于把音色交给了排序。约束（音准/禁复用/移调）都已满足时，多试几个候选，
      // 取**端到端音色距离**最小的那个。只对回退分支启用，正常路径仍取第一个，不拖慢。
      if (pickN > 1) {
        let d = NaN;
        try {
          const s0 = use.analysisSamples ?? use.samples;
          if (s0 && res.coreSamples) d = formantDistance(s0, res.coreSamples, sampleRate);
        } catch { /* 度量失败按首个候选处理 */ }
        picks.push({ unit, use, res, d: Number.isFinite(d) ? d : Infinity });
        if (picks.length < pickN) continue;   // 还没攒够，继续看下一个候选
      } else {
        done = { unit, use, res };
        break;
      }
    }
    // 攒够（或候选用尽）后按音色距离择优
    if (!done && picks.length) {
      picks.sort((a, b) => a.d - b.d);
      done = { unit: picks[0].unit, use: picks[0].use, res: picks[0].res };
    }
    // 兜底：排名靠前的候选全都渲染失败时，从该位置的**全部可行候选**里再试一批。
    // （合并多音源后排名会变，前 5 名可能恰好都是渲染不出来的那种。）
    if (!done) {
      const extra = planUnits([{ hz, durSec }], units, { ...opts, keep: 40, sourceDeviation });
      for (const unit of extra[0] ?? []) {
        tried += 1;
        const prep = trimFor(unit, hz, durSec);
        if (!prep.ok) { lastErr = prep.reason; continue; }
        const use = prep.use;
        const res = renderSyllable(use, hz, durSec, sampleRate, { engine: opts.engine ?? 'vocoder2' });
        if (res.ok === false) { lastErr = `${res.code} ${res.message}`; continue; }
        done = { unit, use, res };
        break;
      }
    }
    // 再兜底：整段候选都渲染不出来时，换到相邻八度重试。
    // 典型情况是旋律掉到 70~85Hz 这种低于人声下限的地方，而且音符极短（67~152ms）——
    // 分析窗比音符本身还长，任何候选都测不出浊音。这时局部损失一次音程，
    // 也比整字丢掉好（实测第三首因此丢了 19 个字）。
    if (!done) {
      // 方向不能随便取：早先固定先试 +12 再试 -12，结果第三首有 11 处相邻音程
      // 偏差正好一个八度。这里按"与上一个已落位音符的音程误差"给两个方向排序，
      // 优先选音程更接近原曲的那个。
      const origMidiHere = notes[k]?.midi ?? (69 + 12 * Math.log2(hz / 440));
      const prevTarget = (() => {
        for (let j = k - 1; j >= 0; j -= 1) if (targets[j] && Number.isFinite(targets[j].hz)) return { hz: targets[j].hz, midi: notes[j]?.midi };
        return null;
      })();
      const dirs = [12, -12]
        .map((s) => {
          let err = 0;
          if (prevTarget) {
            const outMidi = 69 + 12 * Math.log2((hz * 2 ** (s / 12)) / 440);
            const prevOut = 69 + 12 * Math.log2(prevTarget.hz / 440);
            err = Math.abs((outMidi - prevOut) - (origMidiHere - (prevTarget.midi ?? prevOut)));
          }
          return { s, err };
        })
        .sort((a, b) => a.err - b.err);
      for (const { s } of dirs) {
        const hz2 = hz * 2 ** (s / 12);
        if (hz2 < 70 || hz2 > 1200) continue;
        const alt = planUnits([{ hz: hz2, durSec }], units, { ...opts, keep: 24, sourceDeviation });
        for (const unit of alt[0] ?? []) {
          tried += 1;
          const prep = trimFor(unit, hz2, durSec);
          if (!prep.ok) { lastErr = prep.reason; continue; }
          const use = prep.use;
          const res = renderSyllable(use, hz2, durSec, sampleRate, { engine: opts.engine ?? 'vocoder2' });
          if (res.ok === false) { lastErr = `${res.code} ${res.message}`; continue; }
          done = { unit, use, res, octaveRescue: s / 12 };
          targets[k] = { hz: hz2, durSec };
          break;
        }
        if (done) break;
      }
    }
    if (!done) { skipped += 1; skipReasons.push({ note: k, startSec: +n.startSec.toFixed(3), durSec: +durSec.toFixed(3), target: +hz.toFixed(1), candidates: ranked[k].length, reason: lastErr ?? '无候选' }); continue; } // 个别音符失败不阻塞整首，记入报告
    if (tried > 1) retried += 1;
    // 用**原始单元**做标识：trimUnit 会平移起点，用裁短后的坐标会和候选列表里的
    // 起点对不上，去重就永远失效。
    renderedSpans.add(`${done.unit.sourceIndex ?? 0}:${done.unit.startSample}-${done.unit.endSample}`);
    if (preferred.length && (done.unit.sourceIndex ?? 0) === lastRenderedSource) sameSourceApplied += 1;
    lastRenderedSource = done.unit.sourceIndex ?? 0;
    usedSamples.push(done.use.samples);

    // 元音起点对齐：新音节里第一段"非拷贝"（即重合成）的起点就是元音起点，
    // 要让它落在原曲音符的起点上——辅音自然落在音符之前。
    // 注意坐标：timeMap 的 outStart 是**核心坐标**（vocoder2 的输出从核心样本 0 开始），
    // 而 signal 前面还有 pre=10ms 的周期外推余量。早先直接把 outStart 当 signal 坐标，
    // 于是每个音节的元音都晚了 pre（实测 coreStartSample=441、timeMap=[{outStart:0}]）。
    const tm = done.res.timeMap;
    const coreOnset = tm && tm.length ? (tm.find((g) => !g.copied)?.outStart ?? 0) : 0;
    const vowelOnset = coreOnset + pre;   // 换算到 signal 坐标
    const at = Math.round(n.startSec * sampleRate) - vowelOnset;
    const sig = done.res.signal;
    // 先不写入，收集起来统一做响度归一化（见循环后的处理）
    const coreA = Math.max(0, Math.round(pre));
    const coreB = Math.min(sig.length, sig.length - Math.round(0.02 * sampleRate));
    let e0 = 0, n0 = 0;
    for (let i = coreA; i < coreB; i += 1) { e0 += sig[i] * sig[i]; n0 += 1; }
    const _placeRms = n0 ? Math.sqrt(e0 / n0) : 0;

    // ---- 局部延音：把元音尾巴延长到字间空隙里 ----
    // 为什么需要它：合成人声比原唱稀疏（138 音 × 0.22s 铺在 ~30s，原曲几乎连续唱），
    // "整曲占比"因此天然偏低；靠推电平去补会把字上推成"喊"。正确做法是提高**覆盖率**。
    // 只延长到下一个音符之前（留 20ms 余量），上限 100ms；用最后两个基音周期的波形循环，
    // 音高不变、音色不变；首尾各做淡入淡出，避免与下一字的起音打架。
    // 局部延音默认**关闭**：三首的客观验收（包络 40ms 自相关中位 0.92、最高 1.00；
    // 下一字起音前 20ms 残余最高 +1.6dB）说明它听起来会是"机械持续音 + 抢字头"。
    // 它在指标上确实能补能量，但达不到听感要求，所以留作实验开关 `--sustain`，不参与默认路径。
    let tail = null;
    if (opts.sustain === true) {
      const nextStart = notes[k + 1] ? notes[k + 1].startSec : Infinity;
      const ownEnd = n.startSec + durSec;
      const gapSec = Number.isFinite(nextStart) ? nextStart - ownEnd : 0;
      const maxSec = opts.sustainMaxSec ?? 0.1;
      const margin = 0.02;
      const wantSec = Math.min(maxSec, gapSec - margin);
      // 注意括号：`wantSec > opts.sustainMinSec ?? 0.03` 会被解析成
      // `(wantSec > opts.sustainMinSec) ?? 0.03`，未配置时前者是 false、整体就是 false，
      // 延音永远不生效（第一次实现就是这么静默失效的）。
      if (wantSec > (opts.sustainMinSec ?? 0.03)) {
        const hzNow = targets[k]?.hz ?? hz;
        const period = Math.max(1, Math.round(sampleRate / hzNow));
        const core = done.res.coreSamples;
        const nTail = Math.round(wantSec * sampleRate);
        if (core && core.length > period * 4 && nTail > period) {
          // 取样窗口必须落在**元音主干**上，且电平要接近该音节的**中位**而不是最大：
          //  - 早先取最后两个周期（元音衰减段），比主干低约 10dB，加 10 秒能量只涨 2.9%，等于白做；
          //  - 改成取能量最大窗口后，能量涨了 51%，但把延音推得比平均音节更响，字上被抬高；
          //  - 取中位能量的窗口，才做到"填空隙而不明显抬高字上电平"。
          //
          // 循环长度取 40ms（整数个基音周期）而不是 2 个周期（~9ms）：9ms 的循环会变成
          // 明显的机械嗡鸣；40ms 保留元音内部的自然微变化，接缝处 5ms 交叉淡化消除爆音。
          const wLen = Math.max(period * 2, Math.min(
            core.length - period,
            period * Math.max(2, Math.round((0.04 * sampleRate) / period)),
          ));
          const wins = [];
          for (let s = 0; s + wLen <= core.length; s += period) {
            let e = 0;
            for (let i = 0; i < wLen; i += 1) e += core[s + i] * core[s + i];
            wins.push({ s, e });
          }
          let src0 = 0;
          if (wins.length) {
            const sorted = wins.map((w) => w.e).sort((a, b) => a - b);
            const med = sorted[sorted.length >> 1];
            let bestD = Infinity;
            for (const w of wins) { const d = Math.abs(w.e - med); if (d < bestD) { bestD = d; src0 = w.s; } }
          }
          const seg = core.subarray(src0, src0 + wLen);
          const loop = Float32Array.from(seg);
          // 无缝化：把循环缓冲的前 5ms 与它自己的尾部混合，循环播放时接缝连续
          const xf = Math.min(Math.round(0.005 * sampleRate), Math.floor(wLen / 4));
          for (let i = 0; i < xf; i += 1) {
            const w = i / xf;
            loop[i] = seg[i] * w + seg[wLen - xf + i] * (1 - w);
          }
          const t = new Float32Array(nTail);
          for (let i = 0; i < nTail; i += 1) t[i] = loop[i % wLen];
          // 逐段验收（GPT 第 2 轮要求）：三个客观判据，用来代替"我听不到所以没法判断"。
          //   decaySec      从尾巴起点衰减到自身峰值 −20dB 用了多久（自然元音尾巴应当缓慢衰减，
          //                 太短说明是"突然掐断"，听觉上是顿挫）
          //   envAc40       包络在 40ms 滞后处的自相关（越接近 1 越像"机械循环"，
          //                 自然元音尾包络应当缓慢漂移、自相关低）
          //   onsetResidual 下一字起音前 20ms 的延音残余能量（相对尾巴 RMS，越低越不抢字头）
          {
            let peakT = 0;
            for (let i = 0; i < nTail; i += 1) peakT = Math.max(peakT, Math.abs(t[i]));
            let decayIdx = nTail;
            if (peakT > 0) {
              const thr = peakT * 0.1;   // −20dB
              for (let i = nTail - 1; i >= 0; i -= 1) if (Math.abs(t[i]) >= thr) { decayIdx = i; break; }
            }
            // 5ms 平滑包络
            const envWin = Math.max(1, Math.round(0.005 * sampleRate));
            const envLen = Math.max(1, Math.floor(nTail / envWin));
            const env = new Float32Array(envLen);
            for (let k = 0; k < envLen; k += 1) {
              let s = 0;
              for (let i = 0; i < envWin; i += 1) s += Math.abs(t[k * envWin + i] || 0);
              env[k] = s / envWin;
            }
            const lag = Math.max(1, Math.round(0.04 * sampleRate / envWin));
            let num = 0, d1 = 0, d2 = 0;
            let m1 = 0, m2 = 0;
            const n2 = envLen - lag;
            if (n2 > 2) {
              for (let k = 0; k < n2; k += 1) { m1 += env[k]; m2 += env[k + lag]; }
              m1 /= n2; m2 /= n2;
              for (let k = 0; k < n2; k += 1) {
                const a = env[k] - m1, b = env[k + lag] - m2;
                num += a * b; d1 += a * a; d2 += b * b;
              }
            }
            const ac = d1 > 0 && d2 > 0 ? num / Math.sqrt(d1 * d2) : 0;
            // 起音前残余：尾巴最后 20ms 的 RMS / 整条尾巴 RMS
            const tail20 = Math.max(1, Math.round(0.02 * sampleRate));
            let e20 = 0, eAll = 0;
            for (let i = 0; i < nTail; i += 1) eAll += t[i] * t[i];
            for (let i = Math.max(0, nTail - tail20); i < nTail; i += 1) e20 += t[i] * t[i];
            const residDb = eAll > 0 && e20 > 0 ? 10 * Math.log10((e20 / Math.min(tail20, nTail)) / (eAll / nTail)) : -99;
            sustainChecks.push({
              note: k,
              decaySec: +(decayIdx / sampleRate).toFixed(3),
              envAc40: +ac.toFixed(3),
              onsetResidualDb: +residDb.toFixed(1),
            });
          }
          // 淡入 8ms（接上原尾巴的衰减），末段 30% 淡出到 0（不抢下一字的起音）。
          // 早先把淡出铺满 60%，尾巴的平均电平只剩一半，实测整曲能量几乎没涨（增益只差 0.06dB），
          // 延音等于白做；缩短到 30% 才真正把能量补进空隙里。
          const fadeIn = Math.min(nTail, Math.round(0.008 * sampleRate));
          const fadeOut = Math.min(nTail, Math.round(0.3 * nTail));
          for (let i = 0; i < nTail; i += 1) {
            let w = 1;
            if (i < fadeIn) w *= i / fadeIn;
            const fromEnd = nTail - 1 - i;
            if (fromEnd < fadeOut) w *= fromEnd / fadeOut;
            t[i] *= w;
          }
          tail = t;
        }
      }
    }
    if (tail) sustainNotes += 1;
    sustainSec += tail ? tail.length / sampleRate : 0;
    placements.push({ at, sig, tail, rms: _placeRms });

    // 直接用合成器已测到的误差，避免再跑一次 unitFeatures（约 8ms/次，是渲染阶段的主要冗余）
    const e = Number.isFinite(done.res.pitchErrorCents) ? done.res.pitchErrorCents : NaN;
    if (Number.isFinite(e)) errs.push(Math.abs(e));
    const srcDur = (done.use.endSample - done.use.startSample) / sampleRate;
    // 端到端音色保真：拿**渲染出来的**音节和它自己的源音节比谱包络。
    // 这是本任务的直接度量——"变调之后还是不是同一个人的音色"。
    // 之前只量了变调引擎内部的 formantDist，但成品还要过电平归一化和 tuneStem（高通/压缩/混响），
    // 那一段到底改了多少音色，只有这个数能回答。
    let timbreDist = NaN;
    try {
      const s0 = done.use.analysisSamples ?? done.use.samples;
      const c0 = done.res.coreSamples;
      if (s0 && c0 && s0.length > 1024 && c0.length > 1024) {
        timbreDist = formantDistance(s0, c0, sampleRate);
        if (Number.isFinite(timbreDist)) timbreDists.push(timbreDist);
      }
    } catch { /* 度量失败不影响主流程 */ }
    rows.push({
      note: k, startSec: +n.startSec.toFixed(3), durSec: +durSec.toFixed(3),
      // 用**要求的目标频率**（不是 done.res.targetHz——那是校正后的指令，含估计偏差补偿）。
      // 八度救援会把 targets[k] 改写，所以要重新读一次，否则 contour 统计的是救援前的值。
      target: +(targets[k]?.hz ?? hz).toFixed(1),
      srcF0: +done.use.f0Median.toFixed(1), shift: +(12 * Math.log2((targets[k]?.hz ?? hz) / done.use.f0Median)).toFixed(1),
      srcDurSec: +srcDur.toFixed(3), stretch: +(durSec / srcDur).toFixed(2),
      srcStartSample: done.unit.startSample,
      srcEndSample: done.unit.endSample,
      sourceIndex: done.unit.sourceIndex ?? 0,
      trimmed: !!done.use.trimmed,
      vowelOnsetMs: +(vowelOnset / sampleRate * 1000).toFixed(1),
      errCents: Number.isFinite(e) ? +e.toFixed(1) : null, candidatesTried: tried,
      coreRms: +_placeRms.toFixed(5),
      timbreDist: Number.isFinite(timbreDist) ? +timbreDist.toFixed(3) : null,
      text: done.unit.text ?? null,
    });
  }

  tPhase.render += Date.now() - _t; _t = Date.now();

  // 全部落空必须显式失败：早先这里不做检查，于是 filled=0、人声总线全零、mix==伴奏，
  // 函数照样返回 ok:true 并写盘——报告显示"填了 0 个"，成品却是原曲，属于静默失败。
  if (!rows.length) {
    return {
      ok: false,
      code: 'ALL_POSITIONS_FAILED',
      message: `${notes.length} 个位置全部渲染失败（候选 ${units.length} 个）。首个原因：${skipReasons[0]?.reason ?? '未知'}`,
      reasons: skipReasons.slice(0, 10),
    };
  }

  // 逐音节响度归一化：不同源片段、不同移调量、不同伸缩比会让各音节的电平差得很远
  // （实测动态范围 50.5dB，最轻的几个几乎听不见）。把每个音节拉到同一个目标电平，
  // 但修正幅度限制在 ±10dB 以内——完整归一化会把说话人本来的轻重语气一起抹掉。
  let levelStats = null;
  if (placements.length) {
    const rs = placements.map((p) => p.rms).filter((v) => v > 1e-6).sort((a, b) => a - b);
    if (rs.length) {
      const target = rs[rs.length >> 1];
      const maxDb = opts.syllableLevelMaxDb ?? 10;
      const lo = 10 ** (-maxDb / 20), hi = 10 ** (maxDb / 20);
      const gains = [];
      for (const p of placements) {
        const g = p.rms > 1e-6 ? Math.min(hi, Math.max(lo, target / p.rms)) : 1;
        gains.push(20 * Math.log10(g));
        for (let i = 0; i < p.sig.length; i += 1) {
          const d2 = p.at + i;
          if (d2 >= 0 && d2 < vocal.length) vocal[d2] += p.sig[i] * g;
        }
        // 延音尾巴用同一个增益，直接接在核心之后
        if (p.tail) {
          const base = p.at + p.sig.length;
          for (let i = 0; i < p.tail.length; i += 1) {
            const d2 = base + i;
            if (d2 >= 0 && d2 < vocal.length) vocal[d2] += p.tail[i] * g;
          }
        }
      }
      gains.sort((a, b) => a - b);
      levelStats = {
        targetRms: +target.toFixed(5),
        gainMinDb: +gains[0].toFixed(1), gainMedianDb: +gains[gains.length >> 1].toFixed(1), gainMaxDb: +gains.at(-1).toFixed(1),
        maxDbLimit: maxDb,
      };
    }
  }
  if (!levelStats) {
    for (const p of placements) {
      for (let i = 0; i < p.sig.length; i += 1) {
        const d2 = p.at + i;
        if (d2 >= 0 && d2 < vocal.length) vocal[d2] += p.sig[i];
      }
      if (p.tail) {
        const base = p.at + p.sig.length;
        for (let i = 0; i < p.tail.length; i += 1) {
          const d2 = base + i;
          if (d2 >= 0 && d2 < vocal.length) vocal[d2] += p.tail[i];
        }
      }
    }
  }

  // 人声后处理只作用于人声总线。
  // 电平要**跟着伴奏走**，不能固定 -18dBFS：不同原曲的伴奏电平差很多
  // （实测第一首伴奏 RMS 0.0165、第二首 0.0759），固定值会让一首人声盖过伴奏、
  // 另一首人声听不见。
  //
  // 比例来源（本轮改动）：
  //   - 原曲有可靠原唱时，用**原曲干声的实测比**（run-song 算好传进来），不再是固定 +6dB；
  //   - 原曲本来没有人声时（实测第三首干声只占混音能量 0.00%），回退到 vocalOverAccompDb，
  //     并由 run-song 显式告警。
  // 这里给的是**开环初值**，润色链（压缩）会改变电平，闭环修正在下面。
  const activeRms = (x) => {
    const p = x.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    const thr = p * 0.01;
    let sum = 0, n = 0;
    for (let i = 0; i < x.length; i += 1) { const a = Math.abs(x[i]); if (a > thr) { sum += x[i] * x[i]; n += 1; } }
    return n ? Math.sqrt(sum / n) : 0;
  };
  const vRms = activeRms(vocal) || 1e-9;
  const accRms = activeRms(accompaniment) || 1e-4;
  const fallbackDb = opts.vocalOverAccompDb ?? 6;
  const balanceTargetDb = Number.isFinite(opts.balanceTargetDb) ? opts.balanceTargetDb : null;
  const shareTarget0 = Number.isFinite(opts.balanceTargetShare) ? opts.balanceTargetShare : null;
  const shareMode = shareTarget0 !== null && opts.balanceSource !== 'fallback' && Number.isFinite(balanceTargetDb);
  // share 模式下**不做**这道开环归一化：它用"峰值 1% 作门限"的有声段 RMS，
  // 只要素材里有一个尖峰就会被抬成很小的 vRms（实测第一首因此过冲 10.5dB），
  // 后面的闭环只能被护栏一路压回来。share 模式直接按能量公式求解，见下面。
  const useBalance = balanceTargetDb !== null && !shareMode;
  const targetRms = opts.vocalTargetDb !== undefined
    ? 10 ** (opts.vocalTargetDb / 20)
    : accRms * 10 ** ((useBalance ? balanceTargetDb : fallbackDb) / 20);
  const vGain = shareMode ? 1 : targetRms / vRms;
  if (vGain !== 1) for (let i = 0; i < vocal.length; i += 1) vocal[i] *= vGain;
  // 低切拐点按最低旋律音取 0.75 倍：默认的 200Hz 会把 E3~C4 的基频削掉一半
  const minTargetHz = Math.min(...targets.map((t) => t.hz));
  const highpassHz = Math.max(20, Math.min(600, minTargetHz * 0.75));
  const polished = tuneStem(vocal, sampleRate, {
    reverb: opts.reverb ?? true,
    highpassHz,
    compress: opts.compress,
    presenceDip: opts.presenceDip,
    // 第 2 轮：压缩 4:1→2:1、混响 0.88/0.12→0.92/0.08 且衰减 1.2s→0.9s（依据见 tune.mjs 注释）
    compressRatio: opts.compressRatio ?? 2,
    reverbDry: opts.reverbDry ?? 0.92,
    reverbWet: opts.reverbWet ?? 0.08,
    reverbDecaySec: opts.reverbDecaySec ?? 0.9,
  });
  const vOut0 = polished.ok ? polished.signal : vocal;
  // ---- 频响对齐（LTAS 匹配）----
  // 实测第一首成品人声谱质心 686Hz vs 原曲干声 2480Hz，逐带是"500Hz 以下多 12~24dB、1–5kHz 少 4~18dB"。
  // 这是**音色闷**的直接来源；变调链只负责音高，所以在这里做一次静态频响校正。
  // 只有拿到原曲干声的各带电平（opts.targetVocalLtas）时才启用，且增益由 ltaeq 保守限幅。
  let ltasEq = null;
  let vOut = vOut0;
  if (opts.targetVocalLtas && opts.ltasEq !== false) {
    try {
      const bands = bandsFor(sampleRate);
      const curDb = bandLevelsDb(vOut0, sampleRate, bands);
      const gains = planBandGains(curDb, opts.targetVocalLtas, bands, opts.ltasEqOpts ?? {});
      const applied = gains.filter((g) => Math.abs(g.gainDb) >= 0.05);
      if (applied.length) vOut = applyBandGains(vOut0, sampleRate, gains);
      // 125Hz 附近宽而缓的"低频偏多"用低架削，比 peaking 更贴合（实测第一首 +21dB）
      const i125 = bands.findIndex((b) => Math.abs(Math.log2(b.fc / 125)) < 0.26);
      const resid125 = i125 >= 0 && curDb[i125] !== null && opts.targetVocalLtas[i125] != null
        ? curDb[i125] - opts.targetVocalLtas[i125] : null;
      const shelf = planLowShelf(gains, resid125, opts.lowShelfOpts ?? {});
      if (Math.abs(shelf.gainDb) >= 0.05) vOut = applyLowShelf(vOut, sampleRate, shelf);
      ltasEq = {
        enabled: true,
        lowShelf: shelf,
        bands: gains.map((g) => ({ fc: g.fc, gainDb: g.gainDb, residualDb: g.residualDb })),
        appliedBands: applied.length,
        totalGainAbs: +gains.reduce((s, g) => s + Math.abs(g.gainDb), 0).toFixed(2),
      };
    } catch (e) {
      ltasEq = { enabled: false, error: String(e && e.message ? e.message : e) };
    }
  }
  // 润色层对音色改了多少：直接比"润色前的人声总线"和"润色后"。
  // 这一级在 `timbre` 指标里看不到（那一项量的是干声），但它是**送到听众耳朵里**的最后一道。
  // 实测开压缩时这一层的距离和干声本身的重合成代价同量级甚至更大。
  let polishDelta = null;
  let ltasEqDelta = null;
  let polishDeltaDb = null;
  try {
    // 不能要求两段等长：开混响时 `tuneStem` 会在尾部接一段混响尾音，长度就不等了，
    // 早前用 `vOut.length === vocal.length` 做前提，结果默认配置下这一项永远是 null
    // （GPT 代码审查指出）。这里改成只在**共同区间**上比——尾音那段本来也没有对应的干声可比。
    if (polished.ok && vocal.length > 2048) {
      const m = Math.min(vocal.length, vOut.length);
      polishDelta = +formantDistance(vocal.subarray(0, m), vOut0.subarray(0, m), sampleRate).toFixed(3);
      // 逐帧口径：`formantDistance` 只在各自活跃区中间取**一帧**，干湿声对齐稍差时
      // 两帧可能落在不同音节上。逐帧比再取中位数更稳，也能给出 P90。
      polishDeltaDb = frameWiseEnvelopeDelta(vocal.subarray(0, m), vOut0.subarray(0, m), sampleRate);
      // EQ 自身改了多少，单独报（同一口径），免得和润色链混在一起
      try {
        const me = Math.min(vOut0.length, vOut.length);
        if (vOut !== vOut0) ltasEqDelta = frameWiseEnvelopeDelta(vOut0.subarray(0, me), vOut.subarray(0, me), sampleRate);
      } catch { /* 度量失败不影响主流程 */ }
    }
  } catch { /* 度量失败不影响主流程 */ }
  // 峰值约束：逐样本求最大安全增益，**只降人声**。
  // 伴奏一个样本都不能动——这是本功能的硬要求（"伴奏不变，只换人声"）。
  // 所以这里不做任何"整体归一化到某个峰值"：那种做法会连伴奏一起缩放，
  // 保存出来的 -accomp.wav 就和分离得到的伴奏不是同一份了
  // （实测伴奏峰值被从 0.465 拉到 0.900，虽然自洽性检查仍然通过，但已经违约）。
  const limit = opts.peakLimit ?? 0.98;
  // 伴奏自己就已经超过限幅上限时，成品峰值只能跟着伴奏走——因为伴奏一个样本都不能动。
  // 这不是 bug，但必须写进报告，否则"峰值没压到 0.98"会被当成限幅失效。
  // 实测第二首分离出的伴奏峰值 0.9939，人声怎么压都不可能让成品降到 0.98 以下。
  const accompPeak = accompaniment.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
  const accompOverLimit = accompPeak > limit;

  // 把一路润色后人声装到伴奏长度上并过逐样本限幅，返回总线与增益统计。
  // 抽成函数是为了**闭环**：比例不达标时要换一个电平重做一次限幅，而不是重跑合成或润色。
  const buildBus = (sig) => {
    const bus = new Float32Array(accompaniment.length);
    for (let i = 0; i < Math.min(sig.length, accompaniment.length); i += 1) bus[i] = sig[i];
    // 逐样本平滑限幅，只降人声。**不能**用全曲单值增益：伴奏只要有一处接近满幅，
    // 那个单值就是 0，整首人声会被乘没（实测第二首伴奏峰值 0.9939，
    // 人声 5,272,244 个样本全是 0，而成品报告仍写着 136/136 已填充）。
    const gc = safeVocalGain(accompaniment, bus, sampleRate, limit, opts.limiterWindowMs ?? 30);
    let gMin = 1, gSum = 0, gN = 0;
    for (let i = 0; i < gc.length; i += 1) { bus[i] *= gc[i]; if (gc[i] < gMin) gMin = gc[i]; gSum += gc[i]; gN += 1; }
    return { bus, gMin, gAvg: gN ? gSum / gN : 1 };
  };

  let built = buildBus(vOut);
  let balance = null;
  const shareTarget = shareTarget0;
  if (shareMode) {
    // **整曲能量占比**为准（用户要求：人声与旋律的比例与原曲类似）。
    // 帧比（活跃帧中位）只看"有人声的那几帧"，天然把稀疏人声算得比整首听起来更响：
    // 实测第一首帧比已对齐 16.07dB，但整曲占比只有 79.2%（原曲 90.2%），听感就是"人声偏轻"。
    // 占比把密度算进去，所以用它当主判据。
    //
    // 但只按占比对齐会把"稀疏"翻译成"字上过响"：第一首需要 +3.82dB，字上帧比会从 16.07 推到 19.89。
    // 所以把帧比当**硬护栏**：允许字上比原曲响，但不超过 guardDb；
    // 到顶就停下并如实报告"占比没能完全对齐"，而不是偷偷推电平。
    const guardDb = Number.isFinite(opts.frameRatioGuardDb) ? opts.frameRatioGuardDb : 3;
    const scale = (x, g) => Float32Array.from(x, (v) => v * g);
    const hiDb = balanceTargetDb + guardDb, loDb = balanceTargetDb - guardDb;
    // 护栏用 **p90** 而不是 p50（中位）。依据是实测：原曲干声的逐帧比为
    // p50 = 16.07dB、p90 = 34.88dB、max = 46.88dB——起伏很大。而"空隙填满"这类**密度**改动
    // 必然把 p50 整体推高（空隙里伴奏更弱），但听感上真正难受的是**最响的那几个时刻**。
    // 实测同一占比下：不延音 p90 = +3.14dB / p50 = +3.77dB；延音 p90 = +2.50dB / p50 = +5.31dB。
    // 也就是说延音让"峰值时刻"更接近原曲、只把"典型帧"推高，用 p50 当护栏会把正确做法判死。
    const targetStats = opts.frameRatioTargetStats ?? null;
    const guardTargetDb = Number.isFinite(targetStats?.p90) ? targetStats.p90 : balanceTargetDb;
    const p90Of = (bus) => {
      const s = frameRatioStats(bus, accompaniment, sampleRate);
      return s.p90;
    };
    // 起点用**精确解**：占比 t 要求 Ev' = t/(1−t)·Ea ⇒ 增益 = sqrt(Ev'/Ev)。
    // 从润色后的原始电平算（此时还没过限幅），所以基本一步到位。
    let acc = 1;
    let sig = vOut;
    {
      const ev = energyShare(vOut, accompaniment);
      if (ev > 0 && ev < 1) { acc = gainForShare(shareTarget, ev); sig = scale(vOut, acc); }
    }
    // 迭代收敛：每轮都**把护栏当约束**算下一步增益，并且只接受"护栏内"的候选。
    // 只按占比迭代会在第一首上把字上推到 +3.78dB；只按护栏截断又会被限幅的非线性带到 1 个百分点外，
    // 所以两步都要，且以"护栏内误差最小"为唯一择优标准。
    //
    // 边界用**精确值**（只留浮点噪声量级容差）：早先写成 guardDb + 0.05，
    // 等于把 3dB 硬边界悄悄放宽到 3.05dB，报告却仍写着 ±3dB——口径必须和代码一致。
    const GUARD_EPS = 1e-6;
    // 二分补救从**进循环前的原始信号**重建（绝对增益），所以先留一份快照。
    const sig0 = sig, acc0 = acc;
    let best = null, fallback = null;
    for (let iter = 0; iter < 4; iter += 1) {
      const bus = buildBus(sig);
      const share = energyShare(bus.bus, accompaniment);
      const stats = frameRatioStats(bus.bus, accompaniment, sampleRate);
      const frameDb = stats.p90;
      const err = Math.abs(share - shareTarget);
      const cand = { bus, share, frameDb, acc, err, stats };
      if (!fallback || err < fallback.err) fallback = cand;
      const inGuard = frameDb === null || Math.abs(frameDb - guardTargetDb) <= guardDb + GUARD_EPS;
      if (inGuard && (!best || err < best.err)) best = cand;
      let g = gainForShare(shareTarget, share);
      if (frameDb !== null) {
        const wantDb = frameDb + 20 * Math.log10(g);
        const hi = guardTargetDb + guardDb, lo = guardTargetDb - guardDb;
        if (wantDb > hi) g = gainForFrameDb(hi, frameDb);
        else if (wantDb < lo) g = gainForFrameDb(lo, frameDb);
      }
      if (!Number.isFinite(g) || Math.abs(20 * Math.log10(g)) < 0.08) {
        // 早退只能是"已经在护栏内且占比也够准"；越界时提前退出会停在护栏外
        // （实测第一首停在 +3.04dB，报告却写成受限于占比）。
        if (frameDb === null || Math.abs(frameDb - guardTargetDb) <= guardDb) break;
      }
      sig = scale(sig, g);
      acc *= g;
    }
    // 若一个"护栏内"的解都没有，对**人声增益**做二分把它逼回边界（只动人声，不碰伴奏）。
    // 关键：每一步都从**同一份原始信号**按绝对增益重建，不在上一轮结果上累乘——
    // 累乘会让 sig/acc 与候选记录的 acc 错位，恢复出来的总线对不上（上一版正是这个错）。
    if (!best && fallback && fallback.frameDb !== null) {
      const hiBound = guardTargetDb + guardDb, loBound = guardTargetDb - guardDb;
      const baseSig = sig0;               // 进平衡块前的原始人声（已润色、已 EQ）
      const baseAcc = acc0;
      const evalAt = (gain) => {
        const s2 = scale(baseSig, gain);
        const b2 = buildBus(s2);
        const st = frameRatioStats(b2.bus, accompaniment, sampleRate);
        const sh = energyShare(b2.bus, accompaniment);
        return { bus: b2.bus, share: sh, frameDb: st.p90, acc: baseAcc * gain, err: Math.abs(sh - shareTarget), stats: st };
      };
      // 先找到"护栏内"的一侧：从失败解出发，按需要的方向逐步放大修正量
      let inSide = null, outSide = fallback;
      for (let it = 1; it <= 8 && !inSide; it += 1) {
        const dev = outSide.frameDb - guardTargetDb;
        const tgt = dev > 0 ? hiBound : loBound;
        // 让修正量随步数增大（阻尼迭代），直到跨进护栏内
        const g = gainForFrameDb(tgt, outSide.frameDb) ** Math.min(1, 0.5 + 0.1 * it);
        // 基准必须是**当前这一侧**（outSide），不是 fallback：
        // 修正量 g 是按 outSide.frameDb 算的，乘在 fallback.acc 上会带着两者的差值跑偏
        // （实测窄护栏下停在 +0.92dB、判成 no-feasible）。
        const cand = evalAt(outSide.acc * g / baseAcc);
        if (cand.frameDb === null) break;
        if (Math.abs(cand.frameDb - guardTargetDb) <= guardDb) inSide = cand;
        else outSide = cand;
      }
      // 再做 dB 域二分（8 次），保留"护栏内且占比误差最小"的解
      if (inSide) {
        let loG = Math.log10(outSide.acc), hiG = Math.log10(inSide.acc);
        best = inSide;
        for (let it = 0; it < 8; it += 1) {
          const mid = (loG + hiG) / 2;
          const cand = evalAt(10 ** mid / baseAcc);
          if (cand.frameDb === null) break;
          if (Math.abs(cand.frameDb - guardTargetDb) <= guardDb) {
            if (cand.err < best.err) best = cand;
            hiG = mid;
          } else {
            loG = mid;
          }
        }
      }
    }
    // 若一个"护栏内"的解都没有（极端素材），退回误差最小的那个并如实标注
    const picked = best ?? fallback;
    built = picked.bus;
    const frameDev = picked.frameDb !== null ? picked.frameDb - guardTargetDb : null;
    // 到底是哪条约束在起作用：贴着上界=护栏、占比已达标=share、
    // 无护栏内解=no-feasible（此时把超出量记下来，不假装达标）。
    const atHigh = frameDev !== null && Math.abs(frameDev - guardDb) <= 0.02;
    const atLow = frameDev !== null && Math.abs(frameDev + guardDb) <= 0.02;
    balance = {
      mode: 'share',
      targetSharePct: +(100 * shareTarget).toFixed(2),
      achievedSharePct: +(100 * picked.share).toFixed(2),
      errorPct: +(100 * (picked.share - shareTarget)).toFixed(2),
      // 三个分位都报：p50 说明"典型帧"，p90 是护栏口径，max 说明"最极端的一刀"
      frameRatioDb: picked.stats.p90 === null ? null : +picked.stats.p90.toFixed(2),
      frameRatioP50Db: picked.stats.p50 === null ? null : +picked.stats.p50.toFixed(2),
      frameRatioMaxDb: picked.stats.max === null ? null : +picked.stats.max.toFixed(2),
      frameRatioTargetDb: +guardTargetDb.toFixed(2),
      frameRatioTargetP50Db: +balanceTargetDb.toFixed(2),
      guardMetric: 'p90',
      frameDeviationDb: frameDev === null ? null : +frameDev.toFixed(2),
      guardDb,
      limitedBy: !best ? 'no-feasible' : atHigh ? 'guardrail-high' : atLow ? 'guardrail-low' : 'share',
      // 无护栏内解时，把越界量显式写出来（GPT 第 1 轮意见：不能静默返回护栏外结果）
      guardExcessDb: best || frameDev === null ? 0 : +(Math.abs(frameDev) - guardDb).toFixed(2),
      gainDb: +(20 * Math.log10(picked.acc)).toFixed(2),
      source: opts.balanceSource ?? 'original',
    };
  } else if (useBalance) {
    const m0 = frameRatioDb(built.bus, accompaniment, sampleRate).ratioDb;
    if (m0 !== null) {
      let best = { ratioDb: m0, gain: 1, built };
      // 润色链的压缩会改变电平，开环估不准；按实测比例再修一次，取误差更小的那一版。
      // 修正在**润色后、限幅前**做（线性缩放），所以不用重跑音节合成或润色。
      if (Math.abs(m0 - balanceTargetDb) > 0.25) {
        const gFix = gainForRatio(balanceTargetDb, m0);
        const alt = buildBus(Float32Array.from(vOut, (v) => v * gFix));
        const m1 = frameRatioDb(alt.bus, accompaniment, sampleRate).ratioDb;
        if (m1 !== null && Math.abs(m1 - balanceTargetDb) < Math.abs(m0 - balanceTargetDb)) {
          best = { ratioDb: m1, gain: gFix, built: alt };
        }
      }
      built = best.built;
      balance = {
        mode: 'ratio',
        targetDb: +balanceTargetDb.toFixed(2),
        achievedDb: +best.ratioDb.toFixed(2),
        errorDb: +(best.ratioDb - balanceTargetDb).toFixed(2),
        gainDb: +(20 * Math.log10(best.gain)).toFixed(2),
        closedLoop: best.gain !== 1,
        source: opts.balanceSource ?? 'original',
      };
    }
  }
  const vocalBus = built.bus;
  const gMin = built.gMin;
  const g = built.gAvg; // 报告里记平均增益；最小增益单独记

  // 无原唱回退场景再加一条**能量上限**：比例判据只保证"人声不高于伴奏 −6dB"，
  // 但伴奏本身很轻时（实测第三首源 −22.4dBFS），这个比例仍可能让人声在整曲能量里占到大头
  // （第 1 轮实测 75.3%，听感上已经不是"伴奏主导"）。这里把整曲人声占两轨能量压到 ≤20%。
  // 只做衰减，所以不会破坏峰值约束（限幅后的总线再降只会更安全）。
  let energyCap = null;
  if (opts.balanceSource === 'fallback') {
    const energyOf = (x) => { let s = 0; for (let i = 0; i < x.length; i += 1) s += x[i] * x[i]; return s; };
    const Ev = energyOf(vocalBus), Ea = energyOf(accompaniment);
    const cap = Number.isFinite(opts.fallbackMaxVocalShare) ? opts.fallbackMaxVocalShare : 0.2;
    const share = Ev + Ea > 0 ? Ev / (Ev + Ea) : 0;
    if (share > cap && Ev > 0 && Ea > 0) {
      const gCap = Math.sqrt((cap / (1 - cap)) * (Ea / Ev));
      for (let i = 0; i < vocalBus.length; i += 1) vocalBus[i] *= gCap;
      // 压完之后比例会变得更低（判据是"≤ −6dB"的不等式，不是等号），要把实测值更新掉，
      // 否则报告里写的还是压缩前的 −6.1dB，和落盘文件对不上。
      const m2 = frameRatioDb(vocalBus, accompaniment, sampleRate).ratioDb;
      energyCap = {
        shareBefore: +(100 * share).toFixed(2),
        shareAfter: +(100 * (Ev * gCap * gCap) / (Ev * gCap * gCap + Ea)).toFixed(2),
        gainDb: +(20 * Math.log10(gCap)).toFixed(2),
        limit: +(100 * cap).toFixed(0),
      };
      if (balance && m2 !== null) {
        balance.achievedDb = +m2.toFixed(2);
        balance.errorDb = +(m2 - balance.targetDb).toFixed(2);
        balance.criterion = 'atMost';
      }
    }
  }
  if (balance) balance.energyCap = energyCap;
  const overallScaled = false;
  const normScale = 1;

  const mix = new Float32Array(accompaniment.length);
  for (let i = 0; i < accompaniment.length; i += 1) mix[i] = accompaniment[i] + vocalBus[i];

  // 注意：这里**不做**整体归一化。成品电平就跟着伴奏走——
  // 想要更响只能在母带环节处理整首成品，不能在"换人声"这一步动伴奏。
  let maxDiff = 0;
  for (let i = 0; i < accompaniment.length; i += 1) maxDiff = Math.max(maxDiff, Math.abs((mix[i] - vocalBus[i]) - accompaniment[i]));

  // 旋律轮廓：相邻位置的输出音程与原曲音程的偏差。
  // 逐音独立折叠八度会把旋律切成一段段八度跳进，这个数会立刻爆掉——
  // 而且它必须在**原始音程**上算，不能先取模 12（取模会把八度跳进掩盖掉）。
  let contourBad = 0, contourWorst = 0, contourPairs = 0, contourOctave = 0;
  for (let i = 1; i < notes.length; i += 1) {
    const a = rows.find((x) => x.note === i), b = rows.find((x) => x.note === i - 1);
    if (!a || !b) continue;
    contourPairs += 1;
    const dOut = 12 * Math.log2(a.target / b.target);
    const dOrig = notes[i].midi - notes[i - 1].midi;
    const d = Math.abs(dOut - dOrig);
    // 最大值要**无条件**更新：只在 d>2 时更新会让"全部偏差都在 2 半音内"时报 worst=0，
    // 那是把"最好情况"和"没有测量"混为一谈。
    if (d > contourWorst) contourWorst = d;
    if (d > 2) {
      contourBad += 1;
      // 偏差接近 12 的整数倍的是**刻意的八度折叠**（原曲那个音超出人声音域，
      // 只能整体挪一个八度），不是算法把音程弄乱了。分开计数，报告才读得懂。
      if (Math.abs(d - 12) < 1.5 || Math.abs(d - 24) < 1.5) contourOctave += 1;
    }
  }
  // 口径修正：`distorted` 只统计**非整八度**的偏差（真的唱错了音程）；
  // 整八度的折叠是算法主动做的取舍，单独记在 `octaveJumps`。
  // 早先把两者都算进 `distorted`，导致"门禁要 0"这条永远不可能满足——
  // 而留出验证时正是用这个被污染的数判了硬失败。
  const contour = {
    pairs: contourPairs,
    distorted: contourBad - contourOctave,
    octaveJumps: contourOctave,
    octaveJumpRate: contourPairs > 0 ? +(contourOctave / contourPairs).toFixed(3) : 0,
    worstSemitones: +contourWorst.toFixed(1),
  };

  // 端到端音色保真汇总：成品音节相对其源音节的谱包络距离（越小越像同一个人）。
  // 分两组报：小移调（≤3 半音，基本只听得到"重合成"的代价）与大移调（>3 半音）。
  const timbreStats = (() => {
    if (!timbreDists.length) return null;
    const sorted = [...timbreDists].sort((a, b) => a - b);
    const q = (p) => +sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))].toFixed(3);
    const small = rows.filter((x) => Number.isFinite(x.timbreDist) && Math.abs(x.shift) <= 3).map((x) => x.timbreDist).sort((a, b) => a - b);
    const large = rows.filter((x) => Number.isFinite(x.timbreDist) && Math.abs(x.shift) > 3).map((x) => x.timbreDist).sort((a, b) => a - b);
    const med = (a) => (a.length ? +a[a.length >> 1].toFixed(3) : null);
    return {
      samples: timbreDists.length,
      median: q(0.5), p90: q(0.9), worst: q(1),
      medianSmallShift: med(small), nSmall: small.length,
      medianLargeShift: med(large), nLarge: large.length,
    };
  })();

  errs.sort((a, b) => a - b);

  // 整体音色：成品人声总线 vs **输入人声池** 的长时平均谱（LTAS）。
  // 逐音节的 `timbre` 看的是"每一刀切得像不像"，这一项看的是"整段听起来还是不是那个人"——
  // 两者互相独立：可以逐帧都对但整体偏亮/偏暗。用输入池（各音源最多取 20 秒拼接）当参考，
  // 因为成品本来就是把几个音源的声音混着用的。
  // 音源一致性：相邻两个音节来自**不同录音**时，整体谱特征的跳变有多大（dB）。
  // 逐音节的 `timbre` 看不出这件事——每个音节对自己的源都是忠实的，
  // 但整串听起来会"换人"。实测不开一致性惩罚时平均跳变 1.7~2.0dB、换源率 61%~83%；
  // 开了之后压到 1.0~1.2dB。这是"听起来还是不是同一个人"最直接的量。
  const sourceConsistency = (() => {
    try {
      if (!sourceDeviation || sources.length < 2 || !rows.length) return null;
      // 用各音源 LTAS 的成对距离（与惩罚用的是同一个量），按相邻行取平均
      const ltasOf = sources.map((s) => (s.samples && s.samples.length ? longTermLogSpectrum(s.samples, sampleRate) : null));
      const dist = (i, j) => {
        if (i === j) return 0;
        const a = ltasOf[i], b = ltasOf[j];
        if (!a || !b) return 0;
        const m = Math.min(a.length, b.length);
        let ma = 0, mb = 0;
        for (let k = 0; k < m; k += 1) { ma += a[k]; mb += b[k]; }
        ma /= m; mb /= m;
        let s2 = 0;
        for (let k = 0; k < m; k += 1) { const d = (a[k] - ma) - (b[k] - mb); s2 += d * d; }
        return Math.sqrt(s2 / m) * 4.3429448;
      };
      const sorted = [...rows].sort((a, b) => a.note - b.note);
      let sum = 0, n = 0, switches = 0;
      for (let i = 1; i < sorted.length; i += 1) {
        sum += dist(sorted[i].sourceIndex ?? 0, sorted[i - 1].sourceIndex ?? 0);
        if ((sorted[i].sourceIndex ?? 0) !== (sorted[i - 1].sourceIndex ?? 0)) switches += 1;
        n += 1;
      }
      return n ? {
        adjacentJumpDb: +(sum / n).toFixed(2),
        switchRatio: +(switches / n).toFixed(2),
        sourceDeviationDb: sourceDeviation.map((d) => +d.toFixed(2)),
      } : null;
    } catch { return null; }
  })();

  const ltasStats = (() => {
    try {
      const perSourceSec = 20;
      const pool = [];
      for (const s of sources) {
        if (!s.samples || !s.samples.length) continue;
        const take = Math.min(s.samples.length, Math.round(perSourceSec * sampleRate));
        // 从中间截，避开开头静音
        const from = Math.max(0, Math.floor((s.samples.length - take) / 2));
        for (let i = 0; i < take; i += 1) pool.push(s.samples[from + i]);
      }
      if (!pool.length) return null;
      const pooled = Float32Array.from(pool);
      // 与成品同长度上界无关，LTAS 只看谱形；这里用 5kHz 以内，和 formantDistance 口径一致
      // 用**润色后**的总线：这才是听众听到的信号。用润色前的会看不出 tuneStem 那一段（实测三组配置下 LTAS 完全相同）。
      return ltasDistance(pooled, vOut, sampleRate);
    } catch { return null; }
  })();
  // 复制音节统计：按**源音频区间**算——同一段源音频被多个位置复用（候选不够时的取舍）。
  // 注意不能用"起点"单独作键：1 字跨度与 2 字跨度起点相同但不是同一段音频。
  // 必须在报告里标出来，否则"音高误差很小"会被误读成"每个音节各自变调"而不是"同一段波形反复变调"。
  const srcKey = (r) => `${r.sourceIndex ?? 0}:${r.srcStartSample}-${r.srcEndSample}`;
  const srcCount = new Map();
  for (const r of rows) srcCount.set(srcKey(r), (srcCount.get(srcKey(r)) ?? 0) + 1);
  const duplicated = rows.filter((r) => srcCount.get(srcKey(r)) > 1).length;
  const sustained = rows.filter((r) => r.stretch > 1.2).length;
  const overCompressed = rows.filter((r) => r.stretch < 0.8).length;
  const gap = Math.round(0.05 * sampleRate);
  const baseline = new Float32Array(usedSamples.reduce((s, x) => s + x.length + gap, 0));
  let bo = 0;
  for (const x of usedSamples) { baseline.set(x, bo); bo += x.length + gap; }

  return {
    ok: true, mix, vocalBus, accompaniment, baseline,
    report: {
      timings: { scanMs: tPhase.scan, planMs: tPhase.plan, renderMs: tPhase.render, postMs: Date.now() - _t },
      contour,
      timbre: timbreStats,
      polishDelta,
      polishDeltaDb,
      ltasEqDelta,
      ltasEq,
      peakLimit: limit,
      accompanimentPeak: +accompPeak.toFixed(4),
      accompanimentOverLimit: accompOverLimit,
      ltas: ltasStats,
      beyondAccompaniment,
      sourceConsistency,
      syllableLevels: levelStats,
      renderAttempts: totalAttempts, renderSynthMs: renderMs,
      notes: notes.length, filled: rows.length, skipped, retried,
      sameSourcePreference: { applied: sameSourceApplied, gapSec: opts.sameSourceGapSec ?? 0.15 },
      // 局部延音：多少字被延长、总共延长了多少秒（提高覆盖率而不是推电平的唯一证据）
      // 以及逐段验收的三个客观判据的最差值（GPT 第 2 轮：定稿取决于局部片段是否过关）
      sustain: {
        notes: sustainNotes,
        totalSec: +sustainSec.toFixed(2),
        maxSec: opts.sustainMaxSec ?? 0.1,
        checks: sustainChecks.length ? {
          n: sustainChecks.length,
          decaySecMin: +Math.min(...sustainChecks.map((c) => c.decaySec)).toFixed(3),
          decaySecMedian: +sustainChecks.map((c) => c.decaySec).sort((a, b) => a - b)[sustainChecks.length >> 1].toFixed(3),
          envAc40Max: +Math.max(...sustainChecks.map((c) => Math.abs(c.envAc40))).toFixed(3),
          envAc40Median: +sustainChecks.map((c) => Math.abs(c.envAc40)).sort((a, b) => a - b)[sustainChecks.length >> 1].toFixed(3),
          onsetResidualDbWorst: +Math.max(...sustainChecks.map((c) => c.onsetResidualDb)).toFixed(1),
          worstEnvAc: sustainChecks.slice().sort((a, b) => Math.abs(b.envAc40) - Math.abs(a.envAc40)).slice(0, 3),
          worstOnset: sustainChecks.slice().sort((a, b) => b.onsetResidualDb - a.onsetResidualDb).slice(0, 3),
        } : null,
      },
      prePolish: {
        vocalRms: +activeRms(vocal).toFixed(5),
        vocalEnergy: +(vocal.reduce((s, v) => s + v * v, 0) / Math.max(1, vocal.length)).toExponential(3),
      },
      skipReasons: skipReasons.slice(0, 20),
      duplicatedSyllables: duplicated,
      highpassHz: +highpassHz.toFixed(1),
      voice: stats,
      vocalOctave: { shift: oct.octaveShift, coverage: oct.coverage, freshFill: oct.freshFill, predictedReuse: oct.reuse },
      stretch: { inRange: rows.length - sustained - overCompressed, sustained, overCompressed, total: rows.length },
      peakGain: +g.toFixed(4),
      gainFloor: +gMin.toFixed(4),
      overallScaled,
      normScale: +normScale.toFixed(4),
      // 人声/伴奏比：有原唱时是**闭环后实测**的比例，没有原唱时是回退的默认值
      balance,
      levels: {
        vocalRms: +activeRms(vocalBus).toFixed(4),
        accompRms: +accRms.toFixed(4),
        // 两种模式报告的"人声相对伴奏"：share 模式给帧比（供对比），ratio 模式给对齐后的实测比
        vocalOverAccompDb: balance
          ? (balance.mode === 'share' ? balance.frameRatioDb : balance.achievedDb)
          : +fallbackDb.toFixed(1),
        vocalSharePct: balance?.achievedSharePct ?? null,
        targetRatioDb: useBalance ? +balanceTargetDb.toFixed(2) : null,
        fallbackDb: useBalance ? null : +fallbackDb.toFixed(1),
      },
      peak: +mix.reduce((m, v) => Math.max(m, Math.abs(v)), 0).toFixed(3),
      accompanimentMaxSampleDiff: maxDiff,
      pitch: errs.length ? { medianCents: +errs[errs.length >> 1].toFixed(2), maxCents: +errs.at(-1).toFixed(2), measured: errs.length } : null,
      rows,
    },
  };
}

// 职责：把一首歌的四句歌词，切成"词"，再按人分配到时间轴上，尽量让每人唱得一样多。
//
// 设计取舍（写清楚，避免以后被当成随手写的）：
// 1. **分配单位是"词"，不是"句"**。句长差异很大（5 字 vs 9 字），按句分会让某人唱 5 秒、
//    某人唱 12 秒，听感上就是"一个人在唱"。切词后按音节数做连续分段，时间才可能平均。
// 2. **每人分到的是"连续一段"时间轴**（分段，不交错）。交错会让每个人的话被撕成碎片，
//    听不清是谁在唱，多人可辨度（验收 A4）直接崩掉。
// 3. 因此"顺序数"不来自分段本身，而来自**音节到音符的映射**：一个人说 N 个字，
//    要填 M 个音符，M≠N 时必然要重复/截断，映射就不再是恒等 —— 见 `symphony` 的说明。
// 4. 三人时要"缩小片段"：这里实现为**取整段里的连续三个分段**，不硬塞四句。

const SYL = (s) => Array.from(String(s ?? '')).filter((c) => /[\u4e00-\u9fffA-Za-z0-9]/.test(c)).length;

/**
 * 把词序列切成 nChunks 个连续分段，最小化"每段音节数的最大偏差"，
 * 同分时用时间偏差做次目标。
 *
 * @param {Array<{index:number,targetDur:number,syllables:number}>} words 按时间排序的词
 * @param {number} nChunks
 * @returns {Array<{from:number,to:number,syllables:number,durSec:number}>} 左闭右开区间
 */
export function splitContiguous(words, nChunks) {
  const n = words.length;
  if (!n || nChunks <= 0) return [];
  if (nChunks >= n) return words.map((_, i) => ({ from: i, to: i + 1, syllables: words[i].syllables, durSec: words[i].targetDur }));

  const preSyl = [0], preDur = [0];
  for (const w of words) { preSyl.push(preSyl.at(-1) + w.syllables); preDur.push(preDur.at(-1) + w.targetDur); }
  const totalSyl = preSyl[n], totalDur = preDur[n];
  const meanSyl = totalSyl / nChunks, meanDur = totalDur / nChunks;

  // 动态规划：dp[k][i] = 前 i 个词分成 k 段的最小代价
  const INF = Infinity;
  const dp = Array.from({ length: nChunks + 1 }, () => new Float64Array(n + 1).fill(INF));
  const cut = Array.from({ length: nChunks + 1 }, () => new Int32Array(n + 1).fill(-1));
  dp[0][0] = 0;
  for (let k = 1; k <= nChunks; k += 1) {
    for (let i = k; i <= n; i += 1) {
      // 上一段结束在 j，本段是 [j, i)
      for (let j = k - 1; j < i; j += 1) {
        if (dp[k - 1][j] === INF) continue;
        const syl = preSyl[i] - preSyl[j];
        const dur = preDur[i] - preDur[j];
        // 主目标：音节数偏差（平方，惩罚极值）；次目标：时间偏差
        const cost = dp[k - 1][j] + (syl - meanSyl) ** 2 + 0.25 * (dur - meanDur) ** 2;
        if (cost < dp[k][i]) { dp[k][i] = cost; cut[k][i] = j; }
      }
    }
  }
  const ranges = [];
  let i = n;
  for (let k = nChunks; k >= 1; k -= 1) {
    const j = cut[k][i];
    if (j < 0) return splitEvenly(words, nChunks);   // 理论上不会发生，兜底
    ranges.unshift({ from: j, to: i, syllables: preSyl[i] - preSyl[j], durSec: +(preDur[i] - preDur[j]).toFixed(3) });
    i = j;
  }
  return ranges;
}

/** 兜底：按词数平均切（DP 异常时用）。 */
function splitEvenly(words, nChunks) {
  const n = words.length;
  const out = [];
  for (let k = 0; k < nChunks; k += 1) {
    const from = Math.floor((k * n) / nChunks), to = Math.floor(((k + 1) * n) / nChunks);
    let syl = 0, dur = 0;
    for (let i = from; i < to; i += 1) { syl += words[i].syllables; dur += words[i].targetDur; }
    out.push({ from, to, syllables: syl, durSec: +dur.toFixed(3) });
  }
  return out;
}

/**
 * 给 nPersons 个人分配歌词分段。
 *
 * @param {object} p
 * @param {Array<{index:number,text:string,startSec:number,endSec:number}>} p.lines 歌词行
 * @param {Array<{lineIndex:number,index:number,text:string,syllables:number,startSec:number,endSec:number}>} p.words 词（按时间排序，必须连续覆盖）
 * @param {number} p.personCount 2..4
 * @returns {{persons:Array, words:Array, policy:object, warnings:string[]}}
 */
export function assignLines({ lines, words, personCount, capacities }) {
  const warnings = [];
  const n = Math.max(2, Math.min(4, personCount | 0));
  // 容量：每人实际录到的可用音节数。None = 未知（未录音阶段），按等分处理。
  // 产品逻辑：**先录后分**，谁说得少就少唱，剩下的分给说得多的人；
  // 只有在容量相近时才退化成"时长尽量平均"。
  const cap = Array.isArray(capacities) ? capacities.map((c) => Math.max(0, Math.floor(c))) : null;
  const usable = words.filter((w) => w.syllables > 0);
  if (!usable.length) throw new Error('没有可用歌词词条（words 为空）');

  // 三人且词数富余时，允许"缩小片段"：只取前 n 个分段的等长部分。
  // 这里先按 n 段切；若某些段音节数过少（<2），说明词太少，退回按句分。
  let ranges = splitContiguous(usable, n);
  if (ranges.some((r) => r.syllables < 2)) {
    warnings.push('词条过少，退化为按句分配');
    ranges = splitContiguous(lines.map((l) => ({ syllables: SYL(l.text), targetDur: l.endSec - l.startSec })), n);
  }

  // **按容量修正**：如果某人实际录到的音节数少于分给他的量，他根本填不满——
  // 实测 3 人时 A 只有 6 个音节却要填 14 个位置，algo 直接把他判成"没声音"。
  // 这里按容量把词条边界往回挪：说得多的人多唱，说得少的人少唱，仍保持**连续分段**。
  if (cap && cap.some((c) => Number.isFinite(c))) {
    const totalCap = cap.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
    if (totalCap > 0) {
      // 期望份额 = 容量占比（容量全 0 时跳过）
      let acc = 0;
      const bounds = [0];
      for (let i = 0; i < n - 1; i += 1) {
        acc += cap[i] / totalCap;
        bounds.push(Math.round(acc * usable.length));
      }
      bounds.push(usable.length);
      // 保证单调、且每段至少 1 个词
      for (let i = 1; i < bounds.length; i += 1) bounds[i] = Math.max(bounds[i], bounds[i - 1]);
      for (let i = 1; i < bounds.length - 1; i += 1) bounds[i] = Math.min(bounds[i], usable.length - (bounds.length - 1 - i));
      const next = [];
      for (let i = 0; i < n; i += 1) {
        const from = bounds[i], to = bounds[i + 1];
        const seg = usable.slice(from, to);
        let syl = 0, dur = 0;
        for (const w of seg) { syl += w.syllables; dur += w.targetDur; }
        next.push({ from, to, syllables: syl, durSec: dur });
      }
      if (next.every((r) => r.to > r.from)) {
        ranges = next;
        warnings.push('已按各人实际录到的音节数重新分配（说得多的人多唱）');
      }
    }
  }

  const persons = ranges.map((r, pid) => {
    const seg = usable.slice(r.from, r.to);
    const first = seg[0], last = seg.at(-1);
    return {
      id: pid,
      lines: [...new Set(seg.map((w) => w.lineIndex))],
      lyricText: seg.map((w) => w.text).join(''),
      syllables: r.syllables,
      startSec: first?.startSec ?? null,
      endSec: last?.endSec ?? null,
      // 时长按"首字起点 → 末字终点"算。早先是把每个词的 (end-start) 相加，
      // 而词时间来自对齐器，字间空隙不计，结果每人只有 1.9 秒（实际应约 8–10 秒）。
      durSec: first && last ? +(last.endSec - first.startSec).toFixed(3) : r.durSec,
      wordFrom: r.from,
      wordTo: r.to,
    };
  });

  const sylMean = persons.reduce((s, p) => s + p.syllables, 0) / persons.length;
  const durMean = persons.reduce((s, p) => s + p.durSec, 0) / persons.length;
  const sylDev = Math.max(...persons.map((p) => Math.abs(p.syllables - sylMean))) / Math.max(1, sylMean);
  const durDev = Math.max(...persons.map((p) => Math.abs(p.durSec - durMean))) / Math.max(1e-6, durMean);
  if (sylDev > 0.15) warnings.push(`音节数偏差 ${(sylDev * 100).toFixed(0)}%（目标 ≤15%）`);

  return {
    persons,
    words: usable,
    policy: {
      method: 'word-level contiguous split (DP)',
      personCount: n,
      syllableDeviation: +sylDev.toFixed(3),
      timeDeviation: +durDev.toFixed(3),
      clipTrimmed: usable.length !== words.length,
    },
    warnings,
  };
}

export { SYL };

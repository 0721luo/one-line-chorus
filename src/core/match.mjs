// 职责：按字序硬过滤、覆盖约束及分支限界；禁止用软代价掩盖不可行候选。
// 决策：次数惩罚使用选择前计数，期望次数=音数/可用人数；超时不返回未证明最优解。
import { midiToHz } from './voice/pitch.js';
export const CONTRACT_VERSION = 'v2';
const fail = message => ({ ok: false, code: 'NO_FEASIBLE_MATCH', message });

/**
 * unitsByTake: { [takeId]: Unit[] } 或 Map；每列只匹配 index===noteIndex 的同字。
 * notes: v2 旋律对象；数组形式必须通过 opts.bpm 提供速度。
 * opts: {bpm, sampleRate, maxShiftSemitones=9, timeoutMs=1000, maxNodes=200000, maxNotes=8}。
 * 成功返回 {ok,contractVersion,assignments,totalCost,stats}，cost 是含状态项的逐步代价。
 */
export function matchUnits(unitsByTake, notes, opts = {}) {
  const started = performance.now(), melody = Array.isArray(notes) ? { notes, bpm: opts.bpm, contractVersion: CONTRACT_VERSION } : notes;
  const maxNotes = opts.maxNotes ?? 8;
  if (!melody || melody.contractVersion !== CONTRACT_VERSION || !Number.isFinite(melody.bpm) || melody.bpm <= 0 || !Array.isArray(melody.notes) || !melody.notes.length || melody.notes.length > maxNotes)
    return fail(`需要 v2 旋律、正数 BPM，且音数为 1~${maxNotes}`);
  const entries = unitsByTake instanceof Map ? [...unitsByTake] : Object.entries(unitsByTake || {});
  if (!entries.length || entries.length > 6 || entries.some(([, u]) => !Array.isArray(u))) return fail('需要 1~6 人的音节数组');
  const limit = opts.maxShiftSemitones ?? 9, timeout = opts.timeoutMs ?? 1000, maxNodes = opts.maxNodes ?? 200000;
  if (!Number.isFinite(limit) || limit < 0 || !Number.isFinite(timeout) || timeout < 0 || !Number.isInteger(maxNodes) || maxNodes < 0) return fail('搜索参数无效');
  const columns = [];
  for (let k = 0; k < melody.notes.length; k++) {
    const note = melody.notes[k], hz = midiToHz(note?.midi);
    if (!Number.isFinite(hz) || hz < 70 || hz > 1200) return { ok: false, code: 'PITCH_TRACK_FAILED', message: `第 ${k} 音目标超出 70~1200Hz` };
    if (!Number.isFinite(note.startBeat) || note.startBeat < 0 || !Number.isFinite(note.durBeat) || note.durBeat <= 0) return fail(`第 ${k} 音时间无效`);
    const duration = note.durBeat * 60 / melody.bpm; // 拍 → 对外秒，不把拍误作秒。
    const candidates = [];
    for (let s = 0; s < entries.length; s++) for (const u of entries[s][1]) {
      if (u?.index !== k) continue;
      const sr = u.sampleRate ?? opts.sampleRate;
      const dur = (u.endSample - u.startSample) / sr; // 原始整数样本区间 → 秒。
      if (!Number.isInteger(u.startSample) || !Number.isInteger(u.endSample) || u.startSample < 0 || !Number.isFinite(dur) || dur <= 0 || !Number.isFinite(u.f0Median) || u.f0Median < 70 || u.f0Median > 1200) continue;
      if (!u.voicedMask?.length || u.f0Frames?.length !== u.voicedMask.length) continue;
      let voiced = 0;
      for (let i = 0; i < u.voicedMask.length; i++) if (u.voicedMask[i] === 1 && u.f0Frames[i] >= 70 && u.f0Frames[i] <= 1200) voiced++;
      const shift = 12 * Math.log2(hz / u.f0Median), stretch = duration / dur;
      if (voiced / u.voicedMask.length < 0.4 || stretch < 0.5 || stretch > 2 || Math.abs(shift) > limit + 1e-10) continue;
      // 逐帧跨度检查：原先"任意一帧超过 12 半音就废掉整个候选"太脆——
      // 嘈杂素材上持续性的八度误判会让整个音节被剔除。改为按**比例**判定：
      // 超过一半的浊音帧需要移调 12 半音以上，才认为这个音节的音高本身不稳定。
      // 个别离群帧由合成器在取细结构时回落到单元中位（见 vocoder2 的 f0Guess）。
      let outlier = 0;
      for (let i = 0; i < u.f0Frames.length; i += 1) {
        if (u.voicedMask[i] === 1 && u.f0Frames[i] > 0 && Math.abs(12 * Math.log2(hz / u.f0Frames[i])) > 12 + 1e-10) outlier += 1;
      }
      if (voiced > 0 && outlier / voiced > 0.5) continue;
      candidates.push({ s, noteIndex: k, takeId: entries[s][0], unitIndex: u.index, unit: u, hz, duration,
        cost: 3 * Math.abs(shift) + Math.abs(Math.log2(stretch)), shiftSemitones: shift, stretchRatio: stretch, feasible: true });
    }
    candidates.sort((a, b) => a.cost - b.cost || a.s - b.s);
    // 音色可行性：**全部候选都要过探针**。只探 topK 会让未探测的候选被标成 feasible
    // 而直接中选（漏验）；候选数很少（≤6 人），全探的代价可以接受。
    if (opts.timbreProbe) {
      const probed = [];
      for (const c of candidates) {
        const r = opts.timbreProbe(c.unit, c.hz, c.duration, k);
        // distance 为 null 表示"没有参考、无法测量"——放行但显式标记为未验证，
        // 与"测量通过"区分开。
        if (r.feasible) probed.push({ ...c, timbreDistanceDb: r.distance ?? null, timbreVerified: r.distance !== null && r.distance !== undefined });
      }
      columns.push(probed);
    } else {
      columns.push(candidates);
    }
  }
  const empty = columns.flatMap((c, i) => c.length ? [] : [i]);
  if (empty.length) return fail(`以下列无可行候选：${empty.join(',')}`);
  const usable = [...new Set(columns.flatMap(c => c.map(v => v.s)))], n = columns.length, coverage = usable.length <= n;
  const expected = n / usable.length, counts = new Array(entries.length).fill(0), suffix = new Array(n + 1).fill(0);
  for (let k = n - 1; k >= 0; k--) suffix[k] = suffix[k + 1] + columns[k][0].cost;
  let best = Infinity, solution = null, nodes = 0, pruned = 0, stopped = '';
  const memo = new Map(), path = [];
  function visit(k, prev, total) {
    if (stopped) return;
    if (++nodes > maxNodes) { stopped = '搜索节点上限'; return; }
    if (performance.now() - searchStart >= timeout) { stopped = '搜索超时'; return; }
    if (total + suffix[k] >= best) { pruned++; return; }
    if (coverage) {
      const missing = usable.filter(s => counts[s] === 0);
      if (missing.length > n - k || missing.some(s => !columns.slice(k).some(c => c.some(v => v.s === s)))) { pruned++; return; }
    }
    if (k === n) { best = total; solution = path.map(v => ({ ...v })); return; }
    const key = `${k}|${prev}|${counts.join(',')}`;
    if ((memo.get(key) ?? Infinity) <= total) { pruned++; return; }
    memo.set(key, total);
    for (const c of columns[k]) {
      const cost = c.cost + (c.s === prev ? 0.8 : 0) + 2 * Math.max(0, counts[c.s] - expected);
      counts[c.s]++; path.push({ ...c, cost }); visit(k + 1, c.s, total + cost); path.pop(); counts[c.s]--;
      if (stopped) break;
    }
  }
  // 计时只覆盖搜索本身：音色探针要真合成，耗时不应吃掉搜索预算。
  const searchStart = performance.now();
  visit(0, -1, 0);
  if (stopped) return fail(`${stopped}，未证明最优分配；nodes=${nodes}`);
  if (!solution) return fail(`覆盖约束冲突；各列候选=${columns.map(c => [...new Set(c.map(v => v.takeId))].join('/')).join(',')}`);
  return { ok: true, contractVersion: CONTRACT_VERSION, assignments: solution.map(({ s, unit, hz, duration, ...v }) => v), totalCost: best,
    stats: { nodes, pruned, elapsedMs: performance.now() - started, usableTakeIds: usable.map(s => entries[s][0]) } };
}

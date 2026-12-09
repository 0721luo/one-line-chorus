// 职责：按字序硬过滤、覆盖约束及分支限界；禁止用软代价掩盖不可行候选。
// 决策：次数惩罚使用选择前计数，期望次数=音数/可用人数；超时不返回未证明最优解。
import { midiToHz } from './voice/pitch.js';
export const CONTRACT_VERSION = 'v2';
const fail = message => ({ ok: false, code: 'NO_FEASIBLE_MATCH', message });

/**
 * unitsByTake: { [takeId]: Unit[] } 或 Map；每列只匹配 index===noteIndex 的同字。
 * notes: v2 旋律对象；数组形式必须通过 opts.bpm 提供速度。
 * opts: {bpm, sampleRate, maxShiftSemitones=9, timeoutMs=1000, maxNodes=200000}。
 * 成功返回 {ok,contractVersion,assignments,totalCost,stats}，cost 是含状态项的逐步代价。
 */
export function matchUnits(unitsByTake, notes, opts = {}) {
  const started = performance.now(), melody = Array.isArray(notes) ? { notes, bpm: opts.bpm, contractVersion: CONTRACT_VERSION } : notes;
  if (!melody || melody.contractVersion !== CONTRACT_VERSION || !Number.isFinite(melody.bpm) || melody.bpm <= 0 || !Array.isArray(melody.notes) || !melody.notes.length || melody.notes.length > 8)
    return fail('需要 v2 旋律、正数 BPM，且音数为 1~8');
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
      // 提前排除会在合成阶段触发 SHIFT_TOO_LARGE 的逐帧跨度，促使搜索换人。
      if (Array.from(u.f0Frames).some((f, i) => u.voicedMask[i] && f > 0 && Math.abs(12 * Math.log2(hz / f)) > 12 + 1e-10)) continue;
      candidates.push({ s, noteIndex: k, takeId: entries[s][0], unitIndex: u.index, unit: u, hz, duration,
        cost: 3 * Math.abs(shift) + Math.abs(Math.log2(stretch)), shiftSemitones: shift, stretchRatio: stretch, feasible: true });
    }
    candidates.sort((a, b) => a.cost - b.cost || a.s - b.s);
    // 音色可行性：只对代价最低的前 topK 个候选做探针（要真合成，代价高），
    // 过不了音色门禁的候选直接剔除，避免"指标不合格的单元被选中"。
    if (opts.timbreProbe) {
      const topK = opts.timbreTopK ?? 3;
      const probed = [];
      for (let i = 0; i < candidates.length; i += 1) {
        const c = candidates[i];
        if (i >= topK) { probed.push(c); continue; }
        const r = opts.timbreProbe(c.unit, c.hz, c.duration, k);
        if (r.feasible) probed.push({ ...c, timbreDistanceDb: r.distance ?? null });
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

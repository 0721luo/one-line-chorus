// 职责：TD-PSOLA（时域基音同步叠加）变调/变速，作为"参考成熟方案"的对照实现。
//
// 为什么要有这个文件：任务要求参考 GitHub 上成熟的音高变换方案（WORLD / PSOLA / phase vocoder）。
// 相位声码器路线已经实测并被否决（见 formantvoc.mjs 的对照数据），但经典的
// TD-PSOLA 一直没测过——它在歌唱合成里用得最多，而且**天生保音色**：
// 输出由源波形的短片段直接拼出来，共振峰根本没有被搬动过。
//
// 算法（标准 TD-PSOLA）：
//   1. 在源信号上按基音周期放置**分析标记**（每个周期一个）；
//   2. 在输出时间轴上按**目标**基音周期放置合成标记，并按时长比把输出时间映射回源时间；
//   3. 每个合成标记取最近的分析标记为中心、长 2 个源周期的 Hann 窗颗粒，叠加。
// 变速靠"重复/跳过"标记实现，所以它不做整体时间伸缩，音色不会被拉薄。
//
// 局限（也是它与本项目的区别）：它要求源基频轨迹可靠；颗粒边界若跨到清音段，
// 会出现"颗粒感"。所以上面的 vocoder2（源-滤波重合成）在清音/辅音段是 1:1 拷贝，
// 而这里只对浊音段做颗粒叠加。

import { unitFeatures } from '../analyze.mjs';

/** 线性时间映射：输出样本 → 源样本。 */
function linearMap(outIdx, srcLen, outLen) {
  if (outLen <= 1) return 0;
  return Math.min(srcLen - 1, (outIdx * (srcLen - 1)) / (outLen - 1));
}

/**
 * 在源信号上放置分析标记。
 * @returns {{pos:number, period:number}[]}
 */
function analysisMarks(x, sampleRate, f0Frames, hop, frame) {
  const marks = [];
  const n = f0Frames ? f0Frames.length : 0;
  if (!n) return marks;
  // 逐帧 f0 → 逐样本（就近取值）
  const f0At = (sample) => {
    const j = Math.max(0, Math.min(n - 1, Math.round((sample - frame / 2) / hop)));
    return f0Frames[j];
  };
  let pos = 0;
  let guard = 0;
  while (pos < x.length && guard < 200000) {
    const f = f0At(pos);
    if (!(f >= 70 && f <= 1200)) { pos += Math.max(1, Math.round(sampleRate / 200)); guard += 1; continue; }
    marks.push({ pos, period: sampleRate / f });
    pos += Math.max(2, Math.round(sampleRate / f));
    guard += 1;
  }
  return marks;
}

/**
 * TD-PSOLA 变调。
 * @param {object} unit 含 samples / f0Frames / voicedMask（与 vocoder2 同一套输入）
 * @param {number} targetHz 目标基频
 * @param {number} targetDurSec 目标时长
 * @param {number} sampleRate
 * @param {object} opts { frame, hop }
 * @returns {{ok:true, signal:Float32Array}|{ok:false, code:string, message:string}}
 */
export function psolaShift(unit, targetHz, targetDurSec, sampleRate, opts = {}) {
  const x = unit?.samples;
  if (!(x instanceof Float32Array) || !x.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少波形' };
  if (!Number.isFinite(targetHz) || targetHz < 70 || targetHz > 1200) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '目标音高越界' };
  if (!(targetDurSec > 0)) return { ok: false, code: 'NO_FEASIBLE_MATCH', message: '目标时长非法' };

  const frame = opts.frame ?? 1024;
  const hop = opts.hop ?? 256;
  const f0Frames = unit?.f0Frames;
  if (!f0Frames || !f0Frames.length) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '缺少逐帧基频' };

  const srcLen = x.length;
  const outLen = Math.max(1, Math.round(targetDurSec * sampleRate));
  const marks = analysisMarks(x, sampleRate, f0Frames, hop, frame);
  if (marks.length < 2) return { ok: false, code: 'PITCH_TRACK_FAILED', message: '可用分析标记不足' };

  // 合成标记：每 Pt 个样本一个（目标周期）
  const Pt = sampleRate / targetHz;
  const out = new Float32Array(outLen);
  const norm = new Float32Array(outLen);

  let mi = 0; // 分析标记游标（单调推进，避免每次都二分）
  for (let t = 0; ; t += 1) {
    const outPos = t * Pt;
    if (outPos >= outLen) break;
    const srcPos = linearMap(outPos, srcLen, outLen);
    // 找最近的分析标记
    while (mi + 1 < marks.length && Math.abs(marks[mi + 1].pos - srcPos) <= Math.abs(marks[mi].pos - srcPos)) mi += 1;
    const m = marks[mi];
    // 距离过远就不要这一颗：说明这里本来是清音/静音，附近没有可用颗粒。
    // 早期版本无条件取"最近的标记"，会从很远处搬一颗浊音颗粒过来，
    // 表现为恒等变调下距离从 0.09 跳到 0.99（同一份实现，不同片段）。
    if (Math.abs(m.pos - srcPos) > 2.5 * m.period) continue;
    const half = Math.max(2, Math.round(m.period)); // 半窗 1 个源周期
    const c = Math.round(m.pos);
    // Hann 窗颗粒 2*half+1
    for (let i = -half; i <= half; i += 1) {
      const s = c + i;
      if (s < 0 || s >= srcLen) continue;
      const o = Math.round(outPos) + i;
      if (o < 0 || o >= outLen) continue;
      const w = 0.5 + 0.5 * Math.cos((Math.PI * i) / (half + 1));
      out[o] += x[s] * w;
      norm[o] += w;
    }
  }
  // 归一化（避免重叠区被放大）
  for (let i = 0; i < outLen; i += 1) if (norm[i] > 1e-6) out[i] /= norm[i];
  return { ok: true, signal: out };
}

/** 便捷包装：从波形直接测特征再变调，便于基准脚本调用。 */
export function psolaFromSamples(samples, sampleRate, targetHz, targetDurSec, opts = {}) {
  const u = unitFeatures({ samples }, sampleRate);
  if (u.ok === false) return { ok: false, code: u.code ?? 'PITCH_TRACK_FAILED', message: u.message ?? '分析失败' };
  return psolaShift(u, targetHz, targetDurSec, sampleRate, opts);
}

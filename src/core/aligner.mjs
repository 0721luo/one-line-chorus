// 职责：可选的外部强制对齐器（FunASR Paraformer）封装。
// 零依赖管线本身不需要它；有了它，音节边界从"按固定时长切"升级为"按真实字边界切"，
// 并且可以对人声成品做 ASR 复听，客观度量吐字清晰度。
// 环境：需要 Python + funasr（见 tools/aligner）。不可用时返回 null，由调用方回退到启发式切分。

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const DEFAULT_PYTHON = process.env.ALIGNER_PYTHON || 'D:\\ds_work\\tools\\aligner\\.venv\\Scripts\\python.exe';
const DEFAULT_SCRIPT = process.env.ALIGNER_SCRIPT || 'D:\\ds_work\\tools\\aligner\\align.py';
const FFMPEG_BIN = process.env.ALIGNER_FFMPEG_DIR || 'D:\\ds_work\\tools\\ffmpeg-9.1-essentials_build\\bin';

/** 对齐器是否可用（脚本与解释器都在）。 */
export function alignerAvailable(opts = {}) {
  const py = opts.python ?? DEFAULT_PYTHON, sc = opts.script ?? DEFAULT_SCRIPT;
  return fs.existsSync(py) && fs.existsSync(sc);
}

/**
 * 对一个 WAV 做强制对齐，返回字级时间戳。
 * @param {string} wavPath
 * @param {object} opts { python, script, model, cachePath, timeoutMs }
 * @returns {{model:string, text:string, units:{text:string,start:number,end:number}[]}|null}
 */
export function runAligner(wavPath, opts = {}) {
  const py = opts.python ?? DEFAULT_PYTHON, sc = opts.script ?? DEFAULT_SCRIPT;
  if (!alignerAvailable(opts)) return null;
  const cache = opts.cachePath ?? path.join(os.tmpdir(), `align-${path.basename(wavPath)}.json`);
  if (!opts.force && fs.existsSync(cache) && fs.statSync(cache).mtimeMs >= fs.statSync(wavPath).mtimeMs) {
    try { return JSON.parse(fs.readFileSync(cache, 'utf8')); } catch { /* 缓存损坏则重跑 */ }
  }
  try {
    execFileSync(py, [sc, wavPath, cache, opts.model ?? 'paraformer-zh'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 1800000,
      env: { ...process.env, PATH: `${FFMPEG_BIN};${process.env.PATH}` },
    });
  } catch (e) {
    return null;
  }
  try { return JSON.parse(fs.readFileSync(cache, 'utf8')); } catch { return null; }
}

/**
 * 由对齐结果构造候选音节：单个字，以及连续 2~N 个字的组合（供长音使用）。
 * 组合只是"时长够长"的候选——旋律里的长音由它承担，听感上是拖长的连音。
 *
 * 14 分钟素材约 3500 字，全组合会产生 2 万多个候选，逐个做单元分析太慢；
 * 这里先按**时长范围**过滤（用不到的跨度直接丢掉），再按 stride 抽样。
 *
 * @returns {{text:string, start:number, end:number, chars:number}[]}
 */
export function unitsFromAlignment(aligned, opts = {}) {
  if (!aligned || !Array.isArray(aligned.units)) return [];
  const maxGroup = opts.maxGroup ?? 6;
  const minDur = opts.minDurSec ?? 0.06;
  const maxDur = opts.maxDurSec ?? 2.2;
  const stride = opts.stride ?? 1;
  const maxCandidates = opts.maxCandidates ?? 4000;
  const out = [];
  const u = aligned.units;
  for (let i = 0; i < u.length; i += stride) {
    for (let n = 1; n <= maxGroup && i + n <= u.length; n += 1) {
      const a = u[i].start, b = u[i + n - 1].end;
      const dur = b - a;
      if (!(dur > 0) || dur < minDur || dur > maxDur) continue;
      out.push({ text: u.slice(i, i + n).map((c) => c.text).join(''), start: a, end: b, chars: n });
    }
  }
  // 候选过多时均匀抽样，保证时长分布不变又不会让后续逐个分析爆炸
  if (out.length > maxCandidates) {
    const step = out.length / maxCandidates;
    const kept = [];
    for (let k = 0; k < maxCandidates; k += 1) kept.push(out[Math.floor(k * step)]);
    return kept;
  }
  return out;
}

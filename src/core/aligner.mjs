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
 * 缓存路径必须基于**完整绝对路径**的哈希，不能只用文件名：
 * 分离出来的多个干声都叫 vocal.wav，用文件名做键会让两首歌的对齐结果互相覆盖
 * （实测第二首的结果被第一首当成自己的，逐字时间线从 114 字变成 71 字）。
 */
function defaultCachePath(wavPath) {
  const abs = path.resolve(wavPath);
  let h = 2166136261;
  for (let i = 0; i < abs.length; i += 1) { h ^= abs.charCodeAt(i); h = Math.imul(h, 16777619); }
  return path.join(os.tmpdir(), `dsh-align-${(h >>> 0).toString(16)}.json`);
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
  const cache = opts.cachePath ?? defaultCachePath(wavPath);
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
  const singles = [], others = [];
  const u = aligned.units;
  for (let i = 0; i < u.length; i += stride) {
    for (let n = 1; n <= maxGroup && i + n <= u.length; n += 1) {
      const a = u[i].start, b = u[i + n - 1].end;
      const dur = b - a;
      if (!(dur > 0) || dur < minDur || dur > maxDur) continue;
      const span = { text: u.slice(i, i + n).map((c) => c.text).join(''), start: a, end: b, chars: n };
      // 单字跨度优先保留：一个音唱一个字才听得清，抽样时不能把它们和多字平摊掉
      if (n === 1) singles.push(span); else others.push(span);
    }
  }
  const out = singles.slice();
  const room = Math.max(0, maxCandidates - out.length);
  if (others.length > room && room > 0) {
    const step = others.length / room;
    for (let k = 0; k < room; k += 1) out.push(others[Math.floor(k * step)]);
  } else if (room > 0) out.push(...others);
  return out;
}

// 职责：Demucs 人声/伴奏分离的 Node 封装（带缓存）。
// 分离是整条流水线最慢的一步，缓存键包含文件、修改时间、模型与脚本版本。
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const DEFAULT_PYTHON = process.env.ALIGNER_PYTHON || 'D:\\ds_work\\tools\\aligner\\.venv\\Scripts\\python.exe';
const DEFAULT_SCRIPT = process.env.SEPARATE_SCRIPT || 'D:\\ds_work\\tools\\aligner\\separate.py';
const FFMPEG_BIN = process.env.ALIGNER_FFMPEG_DIR || 'D:\\ds_work\\tools\\ffmpeg-9.1-essentials_build\\bin';
const VERSION = 'v1';

export function separatorAvailable(opts = {}) {
  return fs.existsSync(opts.python ?? DEFAULT_PYTHON) && fs.existsSync(opts.script ?? DEFAULT_SCRIPT);
}

/**
 * @param {string} songPath 原曲
 * @param {object} opts { outDir, model, force, timeoutMs }
 * @returns {{ok:boolean, vocalPath?:string, accompPath?:string, cached?:boolean, message?:string}}
 */
export function separateSong(songPath, opts = {}) {
  const py = opts.python ?? DEFAULT_PYTHON, sc = opts.script ?? DEFAULT_SCRIPT;
  if (!separatorAvailable(opts)) return { ok: false, message: '分离器不可用（需要 tools/aligner 里的 Demucs）' };
  const model = opts.model ?? 'htdemucs';
  const st = fs.statSync(songPath);
  const key = `${songPath}|${st.size}|${st.mtimeMs}|${model}|${VERSION}`;
  let h = 2166136261;
  for (let i = 0; i < key.length; i += 1) { h ^= key.charCodeAt(i); h = Math.imul(h, 16777619); }
  const outDir = opts.outDir ?? path.join(path.dirname(songPath), `.stems-${(h >>> 0).toString(16)}`);
  const vocalPath = path.join(outDir, 'vocal.wav'), accompPath = path.join(outDir, 'accomp.wav');
  if (!opts.force && fs.existsSync(vocalPath) && fs.existsSync(accompPath)) {
    return { ok: true, vocalPath, accompPath, cached: true };
  }
  try {
    execFileSync(py, [sc, songPath, outDir, model], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 3600000,
      env: { ...process.env, PATH: `${FFMPEG_BIN};${process.env.PATH}` },
    });
  } catch (e) {
    return { ok: false, message: `分离失败：${String(e.message).slice(0, 200)}` };
  }
  if (!fs.existsSync(vocalPath) || !fs.existsSync(accompPath)) return { ok: false, message: '分离未产出 vocal/accomp' };
  return { ok: true, vocalPath, accompPath, cached: false };
}

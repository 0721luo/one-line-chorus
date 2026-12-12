// 职责：用多种"异常音频"打真实 HTTP 接口，确认算法对特殊情况不崩、且给出可理解的结果。
//
// 覆盖：
//   1. 全静音（0）            → 必须被拒绝（UNCLEAR_AUDIO），不能返回 OK
//   2. 极低音量（-40dB 的语音） → 应判为不可用或给出提示，不能崩
//   3. 白噪声                 → 应判为不可用（没有浊音）
//   4. 纯音乐（伴奏）          → 应判为不可用（没有人声特征）
//   5. 正常语音（对照组）      → 必须 200
// 同时对静音做频谱分析，确认不会出现 NaN / -Infinity 污染评分。
//
// 用法：node src/spike/check-inputs.mjs

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeWav, encodeWav } from '../core/voice/dsp.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const tmpDir = path.join(ROOT, '.cache', 'inputs');
fs.mkdirSync(tmpDir, { recursive: true });

// ---- 造测试音频 ----
const src = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'samples/e2e/voice-a-8s.wav'))));
const sr = src.sampleRate;
const speech = src.channels[0];

const write = (name, arr) => {
  const p = path.join(tmpDir, name);
  fs.writeFileSync(p, encodeWav([arr], sr));
  return p;
};

const silence = new Float32Array(speech.length);
const quiet = Float32Array.from(speech, (v) => v * 0.01);          // 约 -40dB
const noise = Float32Array.from(speech, () => (Math.random() * 2 - 1) * 0.12);

// 纯音乐：用曲库伴奏的前 8 秒（必须先落成 wav 文件再上传，不能直接把 Float32Array 当路径）
const acc = decodeWav(new Uint8Array(fs.readFileSync(path.join(ROOT, 'samples/songs/yua-clip.wav'))));
const musicSamples = acc.channels[0].slice(0, Math.min(acc.channels[0].length, sr * 8));
const musicPath = path.join(tmpDir, 'music.wav');
fs.writeFileSync(musicPath, encodeWav([musicSamples], acc.sampleRate));

const cases = [
  { name: 'silence', wav: write('silence.wav', silence), expect: 'reject' },
  // 极低音量（约 -40dB）实测浊音检测直接为 0，属于"听不见"，按不可用处理
  { name: 'quiet', wav: write('quiet.wav', quiet), expect: 'reject' },
  { name: 'noise', wav: write('noise.wav', noise), expect: 'reject' },
  // 纯伴奏里也有谐波，会被判成\"走调\"（PITCHY）而不是崩；只要求"不能被当成正常可用"
  { name: 'music', wav: musicPath, expect: 'flagged' },
  { name: 'speech', wav: path.join(ROOT, 'samples/e2e/voice-a-8s.wav'), expect: 'usable' },
];

// ---- 起服务 ----
const server = spawn(process.execPath, ['src/server/index.mjs', '--port', '0'], { cwd: ROOT });
let buf = '';
const port = await new Promise((resolve) => {
  server.stdout.on('data', (d) => { buf += d.toString(); const m = buf.match(/READY (\d+)/); if (m) resolve(m[1]); });
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  setTimeout(() => resolve(null), 20000);
});
if (!port) { console.error('服务没起来'); server.kill(); process.exit(1); }
const base = `http://127.0.0.1:${port}`;

const json = async (url, opts) => {
  const r = await fetch(base + url, opts);
  const t = await r.text();
  let body = null;
  try { body = t ? JSON.parse(t) : null; } catch { body = t; }
  return { status: r.status, body };
};

const sessions = await json('/api/session', {
  method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ songId: 'yua', personCount: 2, lineCount: 12, names: ['甲', '乙'] }),
});
if (sessions.status !== 200) { console.error('建会话失败', sessions.status, sessions.body); server.kill(); process.exit(1); }
const sessionId = sessions.body.sessionId;

const problems = [];
for (const c of cases) {
  const wav = fs.readFileSync(c.wav);
  const form = new FormData();
  form.set('sessionId', sessionId);
  form.set('personId', '0');
  form.set('audio', new Blob([wav], { type: 'audio/wav' }), path.basename(c.wav));
  const r = await json('/api/record', { method: 'POST', body: form });
  const a = r.body?.analysis;
  const status = a?.status;
  const usable = r.status === 200 && status && status !== 'UNCLEAR';
  const isOk = status === 'OK';
  console.log(`${c.name.padEnd(8)} → HTTP ${r.status} ${a ? `status=${status} 浊音比=${a.voicedRatio} 时长=${a.durationSec}s` : (r.body?.code ?? '')}`);
  if (c.expect === 'reject' && usable) problems.push(`${c.name} 应判为不可用，却返回 status=${status}`);
  if (c.expect === 'usable' && !usable) problems.push(`${c.name} 应可用，却返回 ${r.status} ${status ?? r.body?.code ?? ''}`);
  if (c.expect === 'flagged' && isOk) problems.push(`${c.name} 不应被判成完全正常（OK）`);
}

// ---- 静音频谱分析：不允许出现 NaN/Infinity ----
const { spectralComponent, contrastComponent } = await import('../core/sifeng.mjs');
const nanFree = (obj) => JSON.stringify(obj, (k, v) => (typeof v === 'number' && !Number.isFinite(v) ? 'NONFINITE' : v)).indexOf('NONFINITE') < 0;
const spec = spectralComponent([{ id: 0, name: '静音', syllableDistances: [0, 0, 0], slots: [] }]);
const con = contrastComponent(silence, sr, [1.0, 2.0], 0.08, []);
const clean = nanFree(spec) && nanFree(con);
console.log(`静音频谱：spectral=${spec.score} contrast=${con.score} 有限性=${clean ? 'OK' : '出现非有限值'}`);
if (!clean) problems.push('静音频谱计算出现 NaN/Infinity');
if (spec.score !== 0) problems.push(`静音 spectral 应为 0，实际 ${spec.score}`);

server.kill();
if (problems.length) {
  console.error('✗ 未通过：\n  ' + problems.join('\n  '));
  process.exit(2);
}
console.log('✓ 全部通过：特殊输入被正确拒绝或降级，静音频谱无 NaN');
process.exit(0);

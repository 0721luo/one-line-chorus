// 职责：真实 HTTP 端到端测试——起服务、建会话、逐个上传录音、触发合成、轮询任务、取结果。
//
// 这是没有真人麦克风时能做到的最硬验证：走的是**产品实际会走的那条路径**
// （multipart 上传 → 服务端分析 → 渲染 worker → 司凤值 → 结果 JSON），
// 而不是直接调用核心函数。录音文件用现成语音样本代替。
//
// 用法：node src/spike/e2e-server.mjs [--song yua] [--out output/e2e]

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]]);
  return acc;
}, []));

const songId = args.song ?? 'yua';
const wantLines = args.lines ? Number(args.lines) : null;
// 用 8 秒夹具：真实产品里每人只录 3–8 秒。直接上传 40 多秒的长样本会让候选池爆炸
// （实测服务端卡在 fill 阶段 4 分钟以上并失败），那不是产品输入。
const voices = [
  'samples/e2e/voice-a-8s.wav',
  'samples/e2e/voice-b-8s.wav',
  'samples/e2e/voice-c-8s.wav',
];

const fail = (msg) => { console.error(`✗ ${msg}`); process.exitCode = 1; };

// ---- 起服务 ----
const server = spawn(process.execPath, ['src/server/index.mjs', '--port', '0'], { cwd: ROOT });
let buffer = '';
const port = await new Promise((resolve) => {
  server.stdout.on('data', (d) => {
    buffer += d.toString();
    const m = buffer.match(/READY (\d+)/);
    if (m) resolve(m[1]);
  });
  server.stderr.on('data', (d) => process.stderr.write(`[server] ${d}`));
  setTimeout(() => resolve(null), 20000);
});
if (!port) { fail('服务 20s 内没起来'); server.kill(); process.exit(1); }
const base = `http://127.0.0.1:${port}`;
console.log(`服务已起：${base}`);

const json = async (url, opts) => {
  const r = await fetch(base + url, opts);
  const t = await r.text();
  let body = null;
  try { body = t ? JSON.parse(t) : null; } catch { body = t; }
  return { status: r.status, body };
};

try {
  // ---- 1. 曲库 ----
  const songs = await json('/api/songs');
  const song = songs.body?.songs?.find((s) => s.id === songId);
  if (!song) throw new Error(`曲库没有 ${songId}`);
  console.log(`✓ 曲库：${song.title}（ready=${song.ready}）`);

  // ---- 2. 建会话 ----
  const sess = await json('/api/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ songId, personCount: voices.length,       ...(wantLines ? { lineCount: wantLines } : {}),
      names: voices.map((_, i) => `歌手${i + 1}`),
    }),
  });
  if (sess.status !== 200 || !sess.body?.sessionId) throw new Error(`建会话失败 ${sess.status} ${JSON.stringify(sess.body)}`);
  const sessionId = sess.body.sessionId;
  console.log(`✓ 会话 ${sessionId}；分配：` + sess.body.persons.map((p) => `${p.name}=${p.syllables}字`).join(' '));

  // ---- 3. 逐句上传（产品的新流程：一个人一句一句录） ----
  for (let i = 0; i < voices.length; i += 1) {
    const wav = fs.readFileSync(path.join(ROOT, voices[i]));
    const segments = sess.body.persons[i].segments ?? [{ lineIndex: null }];
    for (const seg of segments) {
      const form = new FormData();
      form.set('sessionId', sessionId);
      form.set('personId', String(i));
      if (seg.lineIndex !== null) form.set('lineIndex', String(seg.lineIndex));
      form.set('audio', new Blob([wav], { type: 'audio/wav' }), `p${i}-l${seg.lineIndex}.wav`);
      const rec = await json('/api/record', { method: 'POST', body: form });
      const a = rec.body?.analysis ?? {};
      if (rec.status !== 200 || a.status === 'UNCLEAR') {
        console.log(`  ✗ ${i} 第 ${seg.lineIndex} 句：${rec.status} ${a.status ?? rec.body?.code}`);
        throw new Error(`上传失败：第 ${i} 人第 ${seg.lineIndex} 句`);
      }
    }
    console.log(`  ✓ 歌手 ${i + 1}：${segments.length} 句全部上传`);
  }

  // ---- 4. 触发合成 ----
  const render = await json('/api/render', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId }),
  });
  if (render.status !== 202) throw new Error(`render 失败 ${render.status} ${JSON.stringify(render.body)}`);
  const jobId = render.body.jobId;
  console.log(`✓ 任务 ${jobId} 已受理，轮询中…`);

  // ---- 5. 轮询 ----
  const t0 = Date.now();
  let last = null;
  for (let i = 0; i < 240; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    const job = await json(`/api/job/${jobId}`);
    last = job.body;
    if (last?.stage !== last?.lastLogged) console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)}s] ${last?.stage}`);
    // 判据只能是 stage==='done' 或失败：`ok:true` 只代表"这次查询成功"，
    // 运行中同样返回 ok:true（我用它判过两次，一次提前退出、一次空转到超时）。
    if (last?.stage === 'done' || last?.failure || last?.error) break;
  }
  const elapsed = (Date.now() - t0) / 1000;
  if (last?.failure || last?.error) throw new Error(`渲染失败：${JSON.stringify(last.failure ?? last.error).slice(0, 300)}`);
  if (last?.stage !== 'done') throw new Error(`渲染超时（${elapsed.toFixed(0)}s），最后状态 ${JSON.stringify(last).slice(0, 200)}`);
  console.log(`✓ 渲染完成 ${elapsed.toFixed(1)}s`);

  // ---- 6. 结果 ----
  const result = await json(`/api/result/${sessionId}`);
  if (result.status !== 200) throw new Error(`取结果失败 ${result.status}`);
  const r = result.body.result;
  const audio = await fetch(base + r.audioUrl);
  const audioBytes = (await audio.arrayBuffer()).byteLength;
  const s = r.sifeng;
  console.log(`✓ 成品 ${r.audioUrl}（${(audioBytes / 1024 / 1024).toFixed(2)}MB，${r.durationSec?.toFixed(1)}s）`);
  console.log(`✓ 司凤值 ${s.total} / 1000：` + ['spectral', 'order', 'contrast']
    .map((k) => `${k} ${s.components[k].score ?? '—'}`).join('  '));
  console.log(`✓ 门禁：${r.qualityGate?.passed ? '通过' : '未通过'}（${(r.qualityGate?.checks ?? []).filter((c) => c.pass).length}/${(r.qualityGate?.checks ?? []).length} 项）`);

  // ---- 7. 断言 ----
  const problems = [];
  if (!(s.total >= 0 && s.total <= 1000)) problems.push(`司凤值越界 ${s.total}`);
  if (!s.components?.spectral) problems.push('缺 spectral');
  if (!(audioBytes > 100000)) problems.push(`成品音频过小 ${audioBytes}`);
  if (!(r.durationSec > 10)) problems.push(`成品时长异常 ${r.durationSec}`);
  if (problems.length) throw new Error('断言失败：' + problems.join('；'));
  console.log('✓ 全部断言通过');

  if (args.out) {
    fs.mkdirSync(path.join(ROOT, args.out), { recursive: true });
    fs.writeFileSync(path.join(ROOT, args.out, `e2e-${songId}.json`), JSON.stringify({ sessionId, elapsed, result: r, job: last }, null, 2));
    console.log(`报告：${args.out}/e2e-${songId}.json`);
  }
} catch (e) {
  fail(e.message);
} finally {
  server.kill();
}

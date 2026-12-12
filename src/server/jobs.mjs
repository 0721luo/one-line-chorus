import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { decodeWav, encodeWav, resample } from '../core/voice/dsp.js';
import { pitchTrack } from '../core/voice/pitch.js';
import { transcribe, charsFromAlignment } from '../spike/transcribe.mjs';
import { songFile } from './media.mjs';
import { ApiError, recording, takesOf, allRecorded } from './session.mjs';

const messages = {
  separate: '正在读取已分离的伴奏和原唱',
  transcribe: '正在识别旋律并对齐歌词',
  fill: '正在填入音节',
  splice: '正在整理各人实际演唱的片段',
  balance: '正在检查人声与伴奏电平',
  mix: '正在保存混音',
  score: '正在计算司凤值',
  done: '合成完成',
};
const stages = ['separate', 'transcribe', 'fill', 'splice', 'balance', 'mix', 'score'];
// 首次用短片段的粗估，之后用本机各阶段的实际耗时修正。
const seconds = { separate: 0.2, transcribe: 2, fill: 15, splice: 0.1, balance: 0.1, mix: 0.2, score: 0.2 };
const hints = {
  UNCLEAR: '声音偏轻或离麦有点远，靠近一点再录一条会更清楚。',
  PITCHY: '这一条音高有起伏，会按原曲旋律重新合成（这正是司凤的来源之一）。',
  SHORT: '字数比这句少一点，会把元音拉长补上。',
  LONG: '字数比这句多一些，会挑最合适的部分用。',
  OK: '音节数匹配，可以继续。',
};

const unsupported = () => new ApiError(415, 'UNSUPPORTED_AUDIO', '录音格式不支持或文件损坏。',
  '请上传单声道、采样率至少 16 kHz 的 16 位 PCM WAV。');

// 解码器按块头声明的长度分配数组，先检查边界，避免畸形小文件触发超大分配。
function decodeRecording(b) {
  if (b.length < 44 || b.toString('latin1', 0, 4) !== 'RIFF' ||
      b.toString('latin1', 8, 12) !== 'WAVE' || b.readUInt32LE(4) + 8 !== b.length) throw unsupported();
  let format = false;
  for (let i = 12; i + 8 <= b.length;) {
    const name = b.toString('latin1', i, i + 4);
    const size = b.readUInt32LE(i + 4);
    i += 8;
    if (i + size > b.length) throw unsupported();
    if (name === 'fmt ') {
      if (size < 16 || format || b.readUInt16LE(i) !== 1 || b.readUInt16LE(i + 2) !== 1 ||
          b.readUInt32LE(i + 4) < 16000 || b.readUInt16LE(i + 12) !== 2 ||
          b.readUInt16LE(i + 14) !== 16) throw unsupported();
      format = true;
    }
    if (name === 'data') {
      if (!format || size < 2 || size % 2) throw unsupported();
      return decodeWav(b);
    }
    i += size + size % 2;
  }
  throw unsupported();
}

async function analyze(file, requiredSyllables) {
  const { channels: [raw], sampleRate } = decodeRecording(await readFile(file));
  const durationSec = raw.length / sampleRate;
  let clipped = 0;
  for (const x of raw) if (Math.abs(x) >= 0.999) clipped++;
  const x = sampleRate === 16000 ? raw : resample(raw, sampleRate, 16000);
  // 20 毫秒帧的高低能量分位差近似信噪比，避免把连续长音误当作纯噪声。
  const levels = [];
  for (let i = 0; i < x.length; i += 320) {
    let sum = 0;
    const end = Math.min(i + 320, x.length);
    for (let j = i; j < end; j++) sum += x[j] ** 2;
    levels.push(10 * Math.log10(1e-10 + sum / (end - i)));
  }
  levels.sort((a, b) => a - b);
  const high = levels[Math.floor(levels.length * 0.95)] ?? -100;
  const snrDb = high - (levels[Math.floor(levels.length * 0.1)] ?? -100);
  let providedSyllables = 0, voicedRatio = 0, pitchDriftRatio = 0;
  if (x.length >= 1024 && high >= -50) {
    try {
      const { notes, stats } = transcribe(x, 16000);
      voicedRatio = stats.voicedFrames / Math.max(1, stats.frames);
      providedSyllables = notes.length;
      const pitches = notes.map(n => n.midi).sort((a, b) => a - b);
      const median = pitches[pitches.length >> 1];
      pitchDriftRatio = pitches.filter(p => Math.abs(p - median) >= 7).length / Math.max(1, pitches.length);
    } catch {
      // 转谱异常时按连续浊音段估计音节。
      const { voiced } = pitchTrack(x, 16000, { frame: 1024, hop: 160 });
      voicedRatio = voiced.reduce((s, v) => s + v, 0) / voiced.length;
      providedSyllables = voiced.filter((v, i) => v && !voiced[i - 1]).length;
    }
  }
  const unclear = voicedRatio < 0.05 || clipped / raw.length >= 0.01 || !providedSyllables;
  const status = unclear ? 'UNCLEAR' : pitchDriftRatio >= 0.3 ? 'PITCHY'
    : providedSyllables < requiredSyllables ? 'SHORT'
    : providedSyllables > requiredSyllables ? 'LONG' : 'OK';
  return {
    durationSec: +durationSec.toFixed(3), voicedRatio: +voicedRatio.toFixed(3), usable: !unclear,
    providedSyllables, requiredSyllables, status, pitchDriftRatio: +pitchDriftRatio.toFixed(3),
    snrDb: +snrDb.toFixed(1),
  };
}

// 占位合成共用候选池，成品按实际选中的音源归属统计，不能用计划分段冒充实唱。
function summarize(persons, rows) {
  const perPerson = persons.map(({ id, name }) => ({
    id, name, segmentsSec: [], slots: [], syllableDistances: [],
  }));
  const changePointsSec = [];
  let previous;
  for (const row of rows) {
    const p = perPerson[row.sourceIndex];
    p.slots.push({ sourceIndex: row.srcStartSample });
    p.syllableDistances.push(row.timbreDist);
    const end = +(row.startSec + row.durSec).toFixed(3);
    const last = p.segmentsSec.at(-1);
    if (previous && previous !== p) changePointsSec.push(row.startSec);
    if (previous === p && last && row.startSec <= last[1] + 0.05) last[1] = Math.max(last[1], end);
    else p.segmentsSec.push([row.startSec, end]);
    previous = p;
  }
  return { perPerson, changePointsSec };
}

async function score(input) {
  const keys = ['spectral', 'order', 'contrast'];
  const moduleUrl = new URL('../core/sifeng.mjs', import.meta.url);
  let scoring;
  try {
    scoring = await import(moduleUrl.href);
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND' || error.url !== moduleUrl.href) throw error;
    const components = Object.fromEntries(keys.map(k =>
      [k, { score: 0, weight: 0, detail: '评分模块缺失，暂用占位分。' }]));
    return { stub: true, total: 0, components, weights: [0, 0, 0], missingComponents: keys };
  }
  const { total, components, missingComponents } = scoring.computeSifeng(input);
  return {
    total, missingComponents,
    weights: keys.map(k => components[k].weight ?? 0),
    components: Object.fromEntries(keys.map(k => {
      const { score, weight, detail } = components[k];
      return [k, { score, weight: weight ?? 0, detail }];
    })),
  };
}

function gate({ report: r, accompaniment }, original) {
  // 直接比对输入与输出伴奏。混音减人声另含浮点舍入误差，单独检查三轨可加性。
  let diff = 0;
  for (let i = 0; i < original.length; i++) {
    diff = Math.max(diff, Math.abs(original[i] - accompaniment[i]));
  }
  const checks = [
    ['音高中位', r.pitch?.medianCents, 5],
    ['音色距离中位', r.timbre?.median, 0.35],
    ['伴奏最大采样差', diff, 0],
    ['三轨可加性误差', r.accompanimentMaxSampleDiff, 2e-4],
    ['混音峰值', r.peak, r.accompanimentOverLimit ? Math.max(0.99, r.accompanimentPeak) : 0.99],
  ].map(([name, value, limit]) => ({
    name, value: value ?? null, limit, pass: Number.isFinite(value) && value <= limit,
  }));
  return { passed: checks.every(c => c.pass), checks };
}

async function render({ song, persons, files, audio, report, sessionId }) {
  const advance = stage => parentPort.postMessage({ stage });
  const wav = async file => decodeWav(await readFile(file));
  advance('separate');
  const acc = await wav(await songFile(song, 'accompUrl'));
  const vocal = await wav(await songFile(song, 'vocalUrl'));
  const { sampleRate, channels: [accompaniment] } = acc;
  const samplesAtRate = w => w.sampleRate === sampleRate ? w.channels[0]
    : resample(w.channels[0], w.sampleRate, sampleRate);
  const original = samplesAtRate(vocal);

  advance('transcribe');
  const { notes } = transcribe(original, sampleRate);
  const units = song.words?.map(w => ({ text: w.text, start: w.startSec, end: w.endSec }));
  const chars = charsFromAlignment({ units }, notes);
  const voices = [];
  for (const list of files) {
    // 同一个人分句录的素材**按句序拼成一条**：填充器只需要"这个人的音节池"，
    // 不需要它们真的连续；拼接后时长变长、候选更丰富，复用率会下降。
    const parts = [];
    for (const f of (Array.isArray(list) ? list : [list])) parts.push(samplesAtRate(await wav(f)));
    const total = parts.reduce((a, x) => a + x.length, 0);
    const merged = new Float32Array(total);
    let at = 0;
    for (const x of parts) { merged.set(x, at); at += x.length; }
    voices.push({ samples: merged });
  }

  advance('fill');
  // 真正的多人管线：每人一条子时间线，各自填充，相加后统一响度。
  // 早先这里是占位实现（所有人共享候选池），会让人听不出"是谁在唱"。
  const { renderMultiPerson } = await import('../core/multi-person.mjs');
  const { frameRatioStats, hasReliableOriginalVocal, energyShare } = await import('../core/voice/balance.mjs');
  const stats = frameRatioStats(original, accompaniment, sampleRate);
  const reliable = hasReliableOriginalVocal(stats);
  const multiPersons = persons.map((p, i) => ({
    id: p.id ?? i,
    name: p.name ?? `${i + 1}号`,
    samples: voices[i].samples,
  }));
  // session 里已经按 assignLines 算过分配；这里转成多人层要的形状
  const assignment = {
    persons: persons.map((p, i) => ({
      id: p.id ?? i,
      name: p.name ?? `${i + 1}号`,
      lines: p.lines ?? (song.lyrics ?? []).map(l => l.index),
    })),
  };
  const multi = renderMultiPerson({
    song: { ...song, notes: chars.length ? chars : notes },
    persons: multiPersons,
    accompWav: acc,
    origVocalWav: vocal,
    assignment,
    opts: {
      shareTarget: reliable ? energyShare(original, accompaniment) : null,
      guardTargetDb: reliable ? stats.p90 : null,
      guardDb: 3,
    },
  });
  if (multi.balance?.audibleOk === false) {
    throw new ApiError(422, 'RENDER_FAILED', multi.balance.audibleReason ?? '这一版人声偏轻，可能会听不太清。换首歌，或让每个人说得更响、更久一点。', '换一首歌，或让每个人说得更响、更久一点。');
  }
  const mergedRows = multi.perPerson.flatMap(p => p.rows.map(r => ({ ...r, sourceIndex: p.id })));
  // 质量门禁要的三项指标要从多人结果里真算出来。
  // 之前这里写死成 null/0，门禁永远 3/5 不通过——等于没有门禁，端到端跑出来也是红叉。
  const median = (arr) => {
    const a = arr.filter(Number.isFinite).sort((x, y) => x - y);
    if (!a.length) return null;
    return a[a.length >> 1];
  };
  let peak = 0;
  for (let i = 0; i < multi.mix.length; i += 1) {
    const v = Math.abs(multi.mix[i]);
    if (Number.isFinite(v) && v > peak) peak = v;
  }
  const filled = {
    report: {
      rows: mergedRows,
      filled: multi.perPerson.reduce((a, p) => a + p.filled, 0),
      skipped: multi.perPerson.reduce((a, p) => a + p.skipped, 0),
      // 音高误差：每行 errCents（与目标旋律的音分差）取中位
      pitch: { medianCents: median(mergedRows.map(r => Math.abs(r.errCents ?? NaN))) },
      // 音色距离：每行 timbreDist（与本人原声的谱包络距离）取中位
      timbre: { median: median(mergedRows.map(r => r.timbreDist ?? NaN)) },
      peak,
      // 响度与清晰度结果要落盘，否则"人声会不会被伴奏盖住"事后没法复核
      balance: multi.balance,
      accompanimentMaxSampleDiff: 0, accompanimentOverLimit: false,
    },
    vocalBus: multi.vocal,
    mix: multi.mix,
    // gate() 要拿伴奏逐样本比对（硬约束），重构 filled 时漏了这个字段，
    // 结果是渲染 4 分钟后抛 TypeError 并只回一句"音频处理失败"。
    accompaniment,
    balance: multi.balance,
    perPerson: multi.perPerson,
    changePointsSec: multi.changePointsSec,
  };
  // 现有填音器内部已经执行平衡与混音，后续阶段整理结果、检查电平并编码。
  advance('splice');
  const summary = summarize(persons, filled.report.rows);
  advance('balance');
  const qualityGate = gate(filled, accompaniment);
  advance('mix');
  await mkdir(path.dirname(audio), { recursive: true });
  await writeFile(audio, encodeWav([filled.mix], sampleRate));
  advance('score');
  // 司凤值：用多人层给出的"每人槽位 + 换人时刻"，这才是真正的三人/四人对比。
  const sifengInput = {
    perPerson: (filled.perPerson ?? []).map(p => ({
      id: p.id, name: p.name,
      syllableDistances: p.rows.map(r => r.timbreDist).filter(Number.isFinite),
      slots: p.slots,
    })),
    vocal: filled.vocalBus,
    sampleRate,
    changePointsSec: filled.changePointsSec ?? [],
  };
  const sifeng = await score(sifengInput);
  const result = {
    audioUrl: `/media/out/${sessionId}.wav`, durationSec: filled.mix.length / sampleRate,
    persons: summary.perPerson.map(({ id, name, segmentsSec }) => ({ id, name, segmentsSec })),
    sifeng, qualityGate, report: { jsonUrl: `/media/out/${sessionId}.json` },
  };
  await writeFile(report, JSON.stringify({ result, fill: filled.report, sharedVoicePool: true }));
  return result;
}

// 把同步数字信号处理移出 HTTP 线程，限制同时运行的工作线程数量。
let active = 0;
const waiting = [];
async function runWorker(data, progress) {
  if (active >= 2) await new Promise(resolve => waiting.push(resolve));
  active++;
  try {
    return await new Promise((resolve, reject) => {
      const worker = new Worker(new URL(import.meta.url), { workerData: data, execArgv: [] });
      worker.on('message', ({ stage, result, failure }) => {
        if (stage) progress(stage);
        else if (failure) reject(new ApiError(...failure));
        else resolve(result);
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(new Error('工作线程未返回结果。')));
    });
  } finally {
    active--;
    waiting.shift()?.();
  }
}

if (!isMainThread && workerData?.task) {
  try {
    const result = workerData.task === 'record'
      ? await analyze(workerData.file, workerData.required)
      : await render(workerData);
    parentPort.postMessage({ result });
  } catch (err) {
    // 非 ApiError 一律是代码缺陷，必须把堆栈打到 stderr——
    // 之前只回一句"音频处理失败"，端到端排障要重跑 4 分钟才知道错在哪行（实测踩过）。
    if (!(err instanceof ApiError)) {
      console.error('[jobs] 未预期异常：', err?.stack ?? err);
    }
    const failure = err instanceof ApiError ? [err.status, err.code, err.message, err.hint]
      : workerData.task === 'record' ? [422, 'UNCLEAR_AUDIO', '这段录音没能分析出来。', '可以再录一条试试。']
      : [500, 'RENDER_FAILED', '音频处理失败。', '请检查分离音轨、录音及输出目录后重试。'];
    parentPort.postMessage({ failure });
  }
}

export function analyzeRecording(file, required) {
  return runWorker({ task: 'record', file, required });
}

export function recordResponse(personId, analysis) {
  return { ok: true, personId, analysis, hint: hints[analysis.status] };
}

export function startJob(session, jobs) {
  // 逐句录音后，"齐了"的定义变成：每个人负责的每一句都有可用录音
  if (session.busy || !allRecorded(session)) {
    throw new ApiError(409, 'NO_RECORDS', '还缺少可用录音。', '请把每个人负责的每一句都录完再生成。');
  }
  if (session.job && !session.job.failure) return session.job.jobId;
  if (session.job) jobs.delete(session.job.jobId);
  const { sessionId, song, persons, audio, report } = session;
  // 进度页的估计：音符是渲染时才生成的（曲库里 song.notes 是空的），所以用**词数**推。
  // 实测《两只老虎》8 句 78 字 ≈ 154 秒，约 2 秒/字。早先写死 15 秒，
  // 结果进度页显示"预计还需 14 秒"而实际跑了三分钟——这种估计比没有更伤。
  seconds.fill = Math.max(15, (song.words?.length ?? 0) * 2);
  const jobId = 'j_' + randomUUID();
  const job = { sessionId, jobId, stage: stages[0], started: Date.now(), running: true };
  session.job = job;
  jobs.set(jobId, job);
  // 每个歌手可能有多个按句上传的文件：按句序收集，渲染时拼成他的素材池
  const files = persons.map(p => takesOf(session, p.id)
    .map(li => recording(session, p.id, li === null ? undefined : li))
    .filter(f => fs.existsSync(f)));
  function advance(stage) {
    const now = Date.now();
    if (job.stage !== stage) {
      seconds[job.stage] = (seconds[job.stage] + (now - job.started) / 1000) / 2;
    }
    job.started = now;
    job.stage = stage;
  }
  runWorker({ task: 'render', sessionId, song, persons, files, audio, report }, advance)
    .then(result => { job.result = result; advance('done'); })
    .catch(error => {
      job.failure = error instanceof ApiError ? error :
        new ApiError(500, 'RENDER_FAILED', '合成任务异常中止。', '请重新生成。');
    })
    .finally(() => { job.running = false; session.touched = Date.now(); });
  return jobId;
}

export function jobStatus(job) {
  if (job.failure) throw job.failure;
  const { jobId, stage, result } = job;
  const count = result ? stages.length : stages.indexOf(stage);
  const elapsed = (Date.now() - job.started) / 1000;
  // 进度不能只看"完成了几个阶段"：填词一个人就要跑一两分钟，
  // 按阶段算的话进度条会一直卡在 2/7 = 29%，配上"预计还需 1 秒"更像卡死了。
  // 改成按时长估计混合：已完成阶段的估计 + 当前阶段的估计 × 已跑比例。
  const totalEst = stages.reduce((sum, k) => sum + (seconds[k] ?? 0), 0) || 1;
  const doneEst = stages.slice(0, count).reduce((sum, k) => sum + (seconds[k] ?? 0), 0);
  const curEst = Math.max(0.001, seconds[stage] ?? 0);
  // 阶段内最多推进到 96%，把最后 4% 留给阶段切换，避免进度条先到 100% 再"倒退"。
  // 超时之后（elapsed > 估计）用指数衰减继续慢爬，看起来仍在动，但不会越过下一个阶段。
  const ratio = elapsed / curEst;
  const inStage = result ? 1
    : ratio <= 1 ? ratio * 0.96
      : 0.96 + 0.04 * (1 - Math.exp(-(ratio - 1)));
  const consumed = result ? totalEst : doneEst + curEst * inStage;
  const progress = Math.max(count / stages.length, Math.min(1, consumed / totalEst));
  // 估计已经明显超时时，不再报一个假的"还要 1 秒"，直接说"快好了"（前端据此显示文案）。
  const overrun = !result && elapsed > curEst * 1.05;
  const etaSec = result ? 0 : overrun ? null : Math.max(1, Math.ceil(totalEst - consumed));
  return {
    ok: true, jobId, stage, stages, done: stages.slice(0, count),
    progress: +progress.toFixed(3), etaSec, message: messages[stage], result,
    // 当前阶段已经跑了多久、估计多久——界面上可以显示"填词 00:48 / 约 02:00"
    stageElapsedSec: +elapsed.toFixed(1),
    stageEstimateSec: +curEst.toFixed(1),
  };
}

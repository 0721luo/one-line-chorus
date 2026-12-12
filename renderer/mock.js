import { encodeWav } from './recorder.js';

export const simulation = { status: 'OK', failGate: false, failUpload: false };

function song(id, title, artist, lines, durationSec) {
  const url = '/media/songs/' + id;
  const step = durationSec / lines.length;
  // 时间一律**相对整首片段**（audioUrl 从 0 秒开始），逐句录音与 KTV 高亮
  // 直接拿 audio.currentTime 比 startSec，不需要再减偏移。
  return {
    id, title, artist, durationSec, clipStartSec: 0, clipEndSec: durationSec,
    lyrics: lines.map((text, index) => ({
      index, text, startSec: +(index * step).toFixed(3),
      endSec: +((index + 1) * step).toFixed(3), syllables: text.length
    })),
    audioUrl: url + '-clip.wav', accompUrl: url + '-accomp.wav', vocalUrl: url + '-vocal.wav',
    ready: lines.length > 0
  };
}

// 歌单刻意给了不同句数（12 / 8 / 4），方便验证“唱几句”里哪些选项会被置灰。
const songs = [
  song('yua', '雨爱', '杨丞琳', [
    '窗外的天气', '就像是你多变的表情', '下雨了', '雨陪我哭泣',
    '看不清', '我也不想', '你的心', '慢慢靠近',
    '我听见', '雨落下的声音', '一直很安静', '陪着我的心情'
  ], 29),
  song('tiger', '两只老虎', '经典儿歌', ['两只老虎', '两只老虎', '跑得快', '跑得快'], 20),
  song('miracle', '奇迹再现', '毛华锋', [
    '就像阳光穿过黑夜', '黎明悄悄划过天边', '谁的身影穿梭轮回间', '未来的路就在脚下',
    '不要悲伤不要害怕', '充满信心期盼明天', '新的风暴已经出现', '怎么能够停滞不前'
  ], 29),
  song('happy', '我想知道你对幸福的定义', '准备中', [], 29)
];

const hints = {
  OK: '声音清晰，录音完成。',
  SHORT: '字数稍少，会延长元音补齐，录音可用。',
  LONG: '字数稍多，会择优截取合适的音节。',
  PITCHY: '检测到明显变调，会按目标旋律重新合成。',
  UNCLEAR: '声音不清晰，请靠近麦克风大声说清楚，重新录音。'
};
const stages = ['separate', 'transcribe', 'fill', 'splice', 'balance', 'mix', 'score'];
const messages = ['正在分离人声和伴奏', '正在转写并对齐人声', '正在按人填入音节', '正在拼接大家的声音', '正在平衡人声音量', '正在混合伴奏', '正在计算司凤值'];
const sessions = new Map();
let sequence = 0;

// 生成带包络的示例音频，可离线试听，时长与返回数据一致。
function example(seconds, mute = false) {
  const data = new Float32Array(Math.ceil(44100 * seconds));
  const notes = [0, 7, 12, 14, 16, 12, 7, 4, 5, 12, 16, 19, 14, 9, 7, 2];
  if (!mute) {
    for (let i = 0; i < data.length; i++) {
      const t = i / 44100;
      const n = Math.floor(t * 3);
      const u = t * 3 - n;
      const phase = 2 * Math.PI * 220 * 2 ** (notes[n % notes.length] / 12) * u / 3;
      const env = Math.min(1, u * 30, (seconds - t) * 4) * (1 - u) ** 2;
      data[i] = env * (0.3 * Math.sin(phase) + 0.08 * Math.sin(phase * 2));
    }
  }
  return encodeWav(data);
}

export function simulateMic(source) {
  if (source === 'deny') throw new Error('麦克风权限被拒绝，请切换录音来源后重试。');
  const start = performance.now();
  const mute = source === 'mute';
  return {
    level: () => mute ? -120 : -22 + 10 * Math.sin(performance.now() / 95),
    stop: () => example(Math.max(.1, (performance.now() - start) / 1000), mute),
    release() {}
  };
}

// 按下标均分若干句，保证顺序不乱；句数不少于人数时每人至少一句。
function splitLines(lines, count) {
  return Array.from({ length: count }, (_, id) => lines.slice(
    Math.round(id * lines.length / count),
    Math.round((id + 1) * lines.length / count)
  ));
}

// mock 没有逐词时间戳，按字数把整句平均切开，够前端演示 KTV 逐字高亮。
function wordTimeline(line) {
  const chars = [...line.text];
  const span = (line.endSec - line.startSec) / Math.max(1, chars.length);
  return chars.map((text, index) => ({
    text,
    startSec: +(line.startSec + index * span).toFixed(3),
    endSec: +(line.startSec + (index + 1) * span).toFixed(3)
  }));
}

// lineCount 缺失时退回全部可用句数；人数多于句数返回 null，由调用方报错。
function allocate(track, names, lineCount) {
  const available = track.lyrics.length;
  const wanted = Number.isInteger(lineCount) && lineCount > 0
    ? Math.min(lineCount, available) : available;
  if (wanted < names.length) return null;
  const selected = track.lyrics.slice(0, wanted);
  const groups = splitLines(selected, names.length);
  const persons = groups.map((part, id) => {
    // 逐句录音要的就是这个：每位歌手一句一条，lineIndex 与后端口径一致
    // （整段里的第几行，不是"这个人的第几句"），上传时原样带回。
    const segments = part.map(line => ({
      lineIndex: line.index,
      text: line.text,
      startSec: line.startSec,
      endSec: line.endSec,
      words: wordTimeline(line)
    }));
    // 兼容字段：整段所有字，句首带换行符，前端旧代码还能按行显示。
    const lyricWords = segments.flatMap((segment, i) => {
      const words = segment.words.map(word => ({ ...word }));
      if (i) words[0].text = '\n' + words[0].text;
      return words;
    });
    return {
      id, name: names[id], lines: part.map(line => line.index),
      lyricText: part.map(line => line.text).join('\n'),
      segments,
      lyricWords,
      syllables: part.reduce((sum, line) => sum + line.syllables, 0),
      durSec: part.at(-1).endSec - part[0].startSec
    };
  });
  const data = {
    sessionId: 's_' + ++sequence, songId: track.id, persons, lineCount: wanted,
    availableLines: available,
    assignmentPolicy: { method: 'syllable+time balanced', maxDeviation: 0.12 }, warnings: []
  };
  sessions.set(data.sessionId, { ...data, recorded: new Set() });
  return data;
}

function buildResult(session, passed) {
  let durationSec = 0;
  const persons = session.persons.map(({ id, name, durSec }) => {
    const start = durationSec;
    durationSec += durSec;
    return { id, name, segmentsSec: [[start, durationSec]] };
  });
  const url = '/media/out/' + session.sessionId;
  return {
    audioUrl: url + '.wav', durationSec, persons,
    sifeng: {
      total: 73.4,
      components: {
        spectral: { score: 82.1, weight: 0.4, detail: '逐音节与本人原声的谱包络距离中位 0.31' },
        order: { score: 66.7, weight: 0.3, detail: '逆序对 12 / 最大 18' },
        contrast: { score: 68.5, weight: 0.3, detail: '换人点前后 80 毫秒谱包络余弦距离中位 0.24' }
      },
      weights: [0.4, 0.3, 0.3], missingComponents: []
    },
    qualityGate: { passed, checks: [{ name: '音高中位', value: passed ? 1.2 : 7, limit: 5, pass: passed }] },
    report: { jsonUrl: url + '.json' }
  };
}

const ok = (data, status = 200) => Response.json({ ok: true, ...data }, { status });
const fail = (code, hint) => Response.json({ ok: false, code, message: hint, hint }, { status: 400 });
const expired = () => fail('INVALID_SESSION', '会话已失效，请重新选曲。');

function upload(session, person, body, lineIndex) {
  if (simulation.failUpload) {
    simulation.failUpload = false;
    throw new TypeError('模拟网络中断');
  }
  const audio = body.get('audio');
  if (audio?.type !== 'audio/wav' || audio.size <= 44) return fail('UNSUPPORTED_AUDIO', '录音格式异常，请重录。');
  const status = simulation.status;
  if (status.startsWith('UNCLEAR')) simulation.status = 'OK';
  if (status === 'UNCLEAR_AUDIO') return fail(status, hints.UNCLEAR);
  const usable = status !== 'UNCLEAR';
  if (usable) session.recorded.add(person.id + ':' + lineIndex);
  const requiredSyllables = person.syllables;
  return ok({
    personId: person.id, lineIndex, hint: hints[status],
    analysis: {
      durationSec: (audio.size - 44) / 88200, voicedRatio: usable ? 0.71 : 0,
      usable, requiredSyllables,
      providedSyllables: usable ? requiredSyllables + ({ SHORT: -2, LONG: 2 }[status] || 0) : 0,
      status, pitchDriftRatio: status === 'PITCHY' ? 0.55 : 0.08, snrDb: usable ? 22.4 : 0
    }
  });
}

// 逐句上传：整场需要"每位歌手 × 每一句"都到位才允许合成。
function requiredUploads(session) {
  return session.persons.reduce((sum, person) => sum + person.segments.length, 0);
}

export async function mockRequest(method, path, body, signal) {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, 160);
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason);
    }, { once: true });
  });
  if (method === 'GET') {
    if (path === '/api/songs') return ok({ songs });
    if (path.startsWith('/media/')) {
      const track = songs.find(s => [s.audioUrl, s.accompUrl, s.vocalUrl].includes(path));
      const work = [...sessions.values()].find(s => s.result?.audioUrl === path)?.result;
      if (!track && !work) return fail('RENDER_FAILED', '找不到示例音频。');
      return new Response(example((track || work).durationSec));
    }
    if (path.startsWith('/api/result/')) {
      const session = sessions.get(path.split('/').pop());
      if (!session) return expired();
      return session.result ? ok({ result: session.result }) : fail('RENDER_FAILED', '作品还没有生成。');
    }
    if (path.startsWith('/api/job/')) {
      const session = [...sessions.values()].find(s => s.jobId && path === '/api/job/' + s.jobId);
      if (!session) return expired();
      const index = Math.min(session.step++, stages.length);
      const done = stages.slice(0, index);
      const finished = index === stages.length;
      if (finished) session.result ??= buildResult(session, session.passed);
      return ok({
        jobId: session.jobId, stages, done, stage: stages[index] || 'done',
        progress: finished ? 1 : (index + 0.5) / stages.length,
        etaSec: stages.length - index, message: messages[index] || '合成完成',
        result: session.result
      });
    }
    return expired();
  }
  if (path === '/api/session') {
    const track = songs.find(s => s.id === body.songId);
    if (!track?.ready) return fail('SONG_NOT_READY', '歌曲尚未准备好，请重新选曲。');
    const data = allocate(track, body.names, body.lineCount);
    return data ? ok(data) : fail('SONG_NOT_READY', '可用歌词不足，请减少人数或句数。');
  }
  const fields = body instanceof FormData ? Object.fromEntries(body) : body;
  const session = sessions.get(fields.sessionId);
  if (!session) return expired();
  if (path === '/api/render') {
    if (session.recorded.size !== requiredUploads(session)) return fail('NO_RECORDS', '还有人未完成录音。');
    Object.assign(session, { jobId: 'j_' + ++sequence, step: 0, passed: !simulation.failGate, result: undefined });
    return ok({ jobId: session.jobId }, 202);
  }
  const person = session.persons.find(p => p.id === Number(fields.personId));
  if (!person) return expired();
  if (path === '/api/record') {
    // lineIndex 可选：缺省时按这位歌手的第一句算，保证老调用也能跑。
    const raw = fields.lineIndex;
    const lineIndex = raw === undefined || raw === '' ? person.segments[0].lineIndex : Number(raw);
    if (!person.segments.some(segment => segment.lineIndex === lineIndex)) {
      return fail('INVALID_REQUEST', '这句编号不属于这位歌手，请重新分配。');
    }
    return upload(session, person, body, lineIndex);
  }
  if (path === '/api/retry') {
    // 整人重置：逐句流程下前端只在"重来这位歌手"时才该调它。
    for (const key of [...session.recorded]) {
      if (key.startsWith(person.id + ':')) session.recorded.delete(key);
    }
    delete session.jobId;
    delete session.result;
    return ok({});
  }
  return expired();
}

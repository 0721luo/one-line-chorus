import { randomUUID } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assignLines } from '../core/assign.mjs';

export class ApiError extends Error {
  constructor(status, code, message, hint) {
    super(message);
    Object.assign(this, { status, code, hint });
  }
}

export function invalid(message) {
  return new ApiError(400, 'INVALID_REQUEST', message, '请检查请求参数后重试。');
}

function assign(song, personCount, names = []) {
  if (!Number.isInteger(personCount) || personCount < 2 || personCount > 4) {
    throw invalid('请选择 2 至 4 位参与者。');
  }
  if (!Array.isArray(names) || names.length > personCount ||
      names.some(n => n != null && typeof n !== 'string')) {
    throw invalid('姓名应按参与顺序填写，每人一个名字。');
  }
  // 曲库提供起止时间，分配器另需每个词的时长作为平衡依据。
  const lines = song.lyrics;
  const words = (song.words?.length ? song.words :
    lines.map(line => ({ ...line, lineIndex: line.index })))
    .map((w, index) => ({ ...w, index, targetDur: w.endSec - w.startSec }));
  if (words.filter(w => w.syllables > 0).length < personCount) {
    throw new ApiError(409, 'SONG_NOT_READY', '可用歌词不足。', '请减少人数或换一首歌。');
  }
  const { persons, policy, warnings } = assignLines({ lines, words, personCount });
  if (persons.length !== personCount || persons.some(p => !p.lyricText || !Number.isFinite(p.durSec))) {
    throw new ApiError(409, 'SONG_NOT_READY', '歌词分配不完整。', '请重新预处理该曲目。');
  }
  return {
    persons: persons.map(({ id, lines, lyricText, syllables, durSec }) => ({
      id, name: names[id]?.trim() || `${id + 1}号`, lines, lyricText, syllables, durSec,
    })),
    assignmentPolicy: {
      method: 'syllable+time balanced',
      maxDeviation: Math.max(policy.syllableDeviation, policy.timeDeviation),
    },
    warnings,
  };
}

export function checkPerson(session, id) {
  if (!Number.isInteger(id) || !session.persons[id]) throw invalid('参与者编号无效。');
  if (session.busy || session.job?.running) {
    throw new ApiError(409, 'SESSION_BUSY', '当前会话正在处理录音。', '请等待处理完成后重试。');
  }
}

export function recording(session, id) {
  return path.join(session.dir, `p${id}.wav`);
}

// 同一会话串行提交。分析失败保留旧录音，明确判为不可用时撤销旧录音资格。
export async function changeRecord(session, id, upload) {
  checkPerson(session, id);
  session.busy = true;
  const file = recording(session, id);
  try {
    let analysis;
    if (upload) {
      await mkdir(session.dir, { recursive: true });
      const tmp = file + '.tmp';
      try {
        await writeFile(tmp, upload.bytes);
        analysis = await upload.analyze(tmp, session.persons[id].syllables);
        await rename(tmp, file);
      } finally {
        await rm(tmp, { force: true });
      }
    } else {
      await rm(file, { force: true });
    }
    if (analysis?.usable) session.records.add(id);
    else session.records.delete(id);
    await session.invalidate();
    return analysis;
  } finally {
    session.busy = false;
    session.touched = Date.now();
  }
}

export function createSessions(cache, ttl = 60 * 60 * 1000) {
  const sessions = new Map();
  const jobs = new Map();

  function create(song, { personCount, names }) {
    const sessionId = 's_' + randomUUID();
    const data = { sessionId, songId: song.id, ...assign(song, personCount, names) };
    const base = path.join(cache, 'out', sessionId);
    const session = {
      ...data, song, touched: Date.now(), records: new Set(),
      dir: path.join(cache, 'sessions', sessionId),
      audio: base + '.wav', report: base + '.json',
      async invalidate() {
        if (!session.job) return;
        jobs.delete(session.job.jobId);
        session.job = null;
        await Promise.all([session.audio, session.report].map(f => rm(f, { force: true })));
      },
    };
    sessions.set(sessionId, session);
    return data;
  }

  function expired(session) {
    if (session.busy || session.job?.running || Date.now() - session.touched < ttl) return false;
    sessions.delete(session.sessionId);
    Promise.all([session.invalidate(), rm(session.dir, { recursive: true, force: true })])
      .catch(() => console.error('清理过期会话文件失败。'));
    return true;
  }

  function get(id) {
    const session = sessions.get(id);
    if (!session || expired(session)) {
      throw new ApiError(404, 'INVALID_SESSION', '会话不存在或已过期。', '请重新选曲。');
    }
    session.touched = Date.now();
    return session;
  }

  const timer = setInterval(() => {
    for (const session of sessions.values()) expired(session);
  }, Math.min(ttl, 60_000));
  timer.unref();
  return { create, get, jobs, close: () => clearInterval(timer) };
}

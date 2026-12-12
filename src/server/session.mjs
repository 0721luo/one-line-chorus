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


/** 把逐字文本拼成可读的句子：字间时间空隙超过 0.3 秒就补逗号。 */
function joinWithPauses(ws) {
  return ws.reduce((out, w, i) => {
    if (i === 0) return w.text;
    const gap = (w.startSec ?? 0) - (ws[i - 1].endSec ?? 0);
    return out + (gap > 0.3 ? '，' : '') + w.text;
  }, '');
}

function assign(song, personCount, names = [], options = {}) {
  if (!Number.isInteger(personCount) || personCount < 2 || personCount > 4) {
    throw invalid('请选择 2 至 4 位参与者。');
  }
  if (!Array.isArray(names) || names.length > personCount ||
      names.some(n => n != null && typeof n !== 'string')) {
    throw invalid('姓名应按参与顺序填写，每人一个名字。');
  }
  // 曲库提供起止时间，分配器另需每个词的时长作为平衡依据。
  // **句数可选**：用户要能选唱几句（4/6/8/12）。只取前 lineCount 句参与本次会话。
  const allLines = song.lyrics;
  const lineCount = Number.isFinite(options?.lineCount)
    ? Math.max(1, Math.min(allLines.length, Math.floor(options.lineCount)))
    : allLines.length;
  // **单句至少 5 秒**：短句要合并，不能把「两只老虎 / 两只老虎」拆成两句去唱。
  // 合并规则：从前往后，只要"当前这句"还不足 5 秒，就把下一句并进来，直到够 5 秒为止；
  // 末尾若仍然不足，就并进上一句。合并后句号重排，词的 lineIndex 同步改写。
  const raw = allLines.slice(0, lineCount).map((l, i) => ({ ...l, index: i }));
  const merged = [];
  for (const line of raw) {
    const last = merged[merged.length - 1];
    const lastDur = last ? last.endSec - last.startSec : Infinity;
    if (last && lastDur < 5) {
      last.endSec = line.endSec;
      last.text += '，' + line.text;
      last.srcLines.push(line.index);
    } else {
      merged.push({ ...line, srcLines: [line.index] });
    }
  }
  if (merged.length > 1) {
    const tail = merged[merged.length - 1];
    if (tail.endSec - tail.startSec < 5) {
      const prev = merged[merged.length - 2];
      prev.endSec = tail.endSec;
      prev.text += '，' + tail.text;
      prev.srcLines.push(...tail.srcLines);
      merged.pop();
    }
  }
  const lines = merged.map((l, i) => ({ ...l, index: i }));
  // 原行号 → 新行号
  const lineMap = new Map();
  merged.forEach((l, i) => l.srcLines.forEach((src) => lineMap.set(src, i)));
  const words = (song.words?.length ? song.words :
    lines.map(line => ({ ...line, lineIndex: line.index })))
    .filter(w => lineMap.has(w.lineIndex))
    .map((w, index) => ({ ...w, lineIndex: lineMap.get(w.lineIndex), index, targetDur: w.endSec - w.startSec }));
  if (words.filter(w => w.syllables > 0).length < personCount) {
    throw new ApiError(409, 'SONG_NOT_READY', '可用歌词不足。', '请减少人数或换一首歌。');
  }
  const { persons, policy, warnings } = assignLines({ lines, words, personCount });
  if (persons.length !== personCount || persons.some(p => !p.lyricText || !Number.isFinite(p.durSec))) {
    throw new ApiError(409, 'SONG_NOT_READY', '歌词分配不完整。', '请重新预处理该曲目。');
  }
  // **每人至少唱 5 秒**（用户要求）。做不到就明确拒绝，并给出两条可行改法，
  // 而不是悄悄分出一段 2 秒的活儿让用户在现场懵住。
  const MIN_SEC = 5;
  const short = persons.filter(p => p.durSec < MIN_SEC);
  if (short.length) {
    const totalSec = persons.reduce((a, p) => a + p.durSec, 0);
    throw new ApiError(409, 'SEGMENT_TOO_SHORT',
      `每人至少唱 ${MIN_SEC} 秒，当前 ${personCount} 人共 ${totalSec.toFixed(1)} 秒不够分。`,
      `请把"唱几句"调多（当前 ${lineCount} 句），或把人数改少。`);
  }
  const mergedLines = lines;
  return {
    persons: persons.map(({ id, lines, lyricText, syllables, durSec, wordFrom, wordTo }) => {
      const mine = words.slice(wordFrom ?? 0, wordTo ?? words.length);
      // **逐句录音**要用：把这个人负责的词按句分组，每句给出起止时间与逐字时间
      const segments = [];
      for (const lineIndex of lines ?? []) {
        const ws = mine.filter((w) => w.lineIndex === lineIndex);
        if (!ws.length) continue;
        segments.push({
          lineIndex,
          // 合并句以 lines[..].text 为准（里面有逗号）
          text: mergedLines[lineIndex]?.text ?? joinWithPauses(ws),
          startSec: +ws[0].startSec.toFixed(3),
          endSec: +ws[ws.length - 1].endSec.toFixed(3),
          words: ws.map((w) => ({ text: w.text, startSec: +w.startSec.toFixed(3), endSec: +w.endSec.toFixed(3) })),
        });
      }
      return {
      id, name: names[id]?.trim() || `${id + 1}号`, lines, lyricText, syllables, durSec,
      segments,
      // KTV 逐字高亮要用到每个字的起止时间（相对片段起点）
      lyricWords: words.slice(wordFrom ?? 0, wordTo ?? words.length)
        .map(w => ({ text: w.text, startSec: +w.startSec.toFixed(3), endSec: +w.endSec.toFixed(3) })),
      minRecordSec: MIN_SEC,
      };
    }),
    lineCount,
    availableLines: allLines.length,
    assignmentPolicy: {
      method: 'syllable+time balanced',
      maxDeviation: Math.max(policy.syllableDeviation, policy.timeDeviation),
      minSegmentSec: MIN_SEC,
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

export function recording(session, id, lineIndex) {
  // 逐句录音：同一个人每句一个文件，渲染时按句序拼接成他的素材池。
  return Number.isInteger(lineIndex)
    ? path.join(session.dir, `p${id}-l${lineIndex}.wav`)
    : path.join(session.dir, `p${id}.wav`);
}

/** 某个人已经录好的句子编号（升序）。 */
export function takesOf(session, id) {
  const set = session.takes?.get(id);
  if (set) return [...set].sort((a, b) => a - b);
  // 兼容旧流程：整段录音
  return session.records.has(id) ? [null] : [];
}

/** 全员是否都已经把各自每一句录完。 */
export function allRecorded(session) {
  return session.persons.every((person) => {
    const need = (person.segments ?? []).map((x) => x.lineIndex);
    if (!need.length) return session.records.has(person.id);
    const have = new Set(takesOf(session, person.id).filter((x) => x !== null));
    return need.every((li) => have.has(li));
  });
}

// 同一会话串行提交。分析失败保留旧录音，明确判为不可用时撤销旧录音资格。
export async function changeRecord(session, id, upload, lineIndex) {
  checkPerson(session, id);
  session.busy = true;
  const file = recording(session, id, lineIndex);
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
    if (analysis?.usable) {
      session.records.add(id);
      if (Number.isInteger(lineIndex)) {
        if (!session.takes) session.takes = new Map();
        if (!session.takes.has(id)) session.takes.set(id, new Set());
        session.takes.get(id).add(lineIndex);
      }
    } else if (Number.isInteger(lineIndex) && session.takes?.has(id)) {
      session.takes.get(id).delete(lineIndex);
    } else {
      session.records.delete(id);
    }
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

  function create(song, { personCount, names, lineCount }) {
    const sessionId = 's_' + randomUUID();
    const data = { sessionId, songId: song.id, lineCount, ...assign(song, personCount, names, { lineCount }) };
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

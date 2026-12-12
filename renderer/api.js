import { mockRequest } from './mock.js';

const messages = {
  SONG_NOT_READY: '歌曲尚未准备好，请重新选曲。',
  INVALID_SESSION: '本次会话已过期，请重新选曲。',
  UNCLEAR_AUDIO: '这一段声音有点淡，可以再录一条更好的。',
  NO_RECORDS: '还有人没有录音，请返回检查。',
  RENDER_FAILED: '这次没合成出来，再点一次试试。',
  UNSUPPORTED_AUDIO: '录音格式不受支持，请重新录音。'
};

export async function request(path, body, { timeout = 60000, media = false } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  const method = body === undefined ? 'GET' : 'POST';
  try {
    const multipart = body instanceof FormData;
    const response = window.__MOCK__ === true
      ? await mockRequest(method, path, body, controller.signal)
      : await fetch(new URL(path, window.__API_BASE__ || location.href), {
          method,
          signal: controller.signal,
          headers: multipart || !body ? {} : { 'Content-Type': 'application/json' },
          body: multipart ? body : JSON.stringify(body)
        });
    if (media && response.ok && !response.headers.get('Content-Type')?.includes('json')) {
      return await response.blob();
    }
    const data = response.status === 204 ? { ok: true } : await response.json();
    if (!response.ok || data?.ok !== true || media) {
      // message 说明“为什么失败”，hint 说明“怎么办”。两者都有时拼起来给用户，
      // 只取 hint 会把“每人至少唱 5 秒”这类关键原因丢掉。
      const detail = data?.message && data.message !== data?.hint ? data.message : '';
      const advice = data?.hint || messages[data?.code] || '';
      const reason = [detail, advice].filter(Boolean).join(' ') || '服务暂时没响应，等一下再试。';
      throw Object.assign(new Error(reason), { code: data?.code || 'REQUEST_FAILED' });
    }
    return data;
  } catch (error) {
    if (controller.signal.aborted) throw new Error('请求超时，请重试。');
    if (typeof error.code === 'string') throw error;
    if (error instanceof SyntaxError) throw new Error('返回的数据无法解析，请检查本地服务或切换到模拟模式。');
    throw new Error('无法连接到本地服务，请检查连接后重试。');
  } finally {
    clearTimeout(timer);
  }
}

export const api = {
  songs: () => request('/api/songs'),
  // lineCount 是“唱几句”，由分组页选择后随会话一起提交，后端按它返回人数与分配。
  session: (songId, names, lineCount) => request('/api/session', {
    songId, personCount: names.length, lineCount, names
  }),
  // 逐句上传：lineIndex 取会话里 segments[].lineIndex（后端用它认这是第几句），
  // 同一个人分多次、每次一句；同一个人同一句再传一次就是覆盖重录。
  record(sessionId, personId, audio, lineIndex) {
    const form = new FormData();
    form.append('sessionId', sessionId);
    form.append('personId', String(personId));
    form.append('audio', audio, 'record.wav');
    if (Number.isInteger(lineIndex)) form.append('lineIndex', String(lineIndex));
    return request('/api/record', form);
  },
  retry: (sessionId, personId) => request('/api/retry', { sessionId, personId }),
  render: sessionId => request('/api/render', { sessionId }),
  job: jobId => request('/api/job/' + encodeURIComponent(jobId)),
  result: sessionId => request('/api/result/' + encodeURIComponent(sessionId)),
  media: path => request(path, undefined, { media: true })
};

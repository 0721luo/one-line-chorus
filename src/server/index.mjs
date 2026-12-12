import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import os from 'node:os';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { ApiError, changeRecord, createSessions, invalid } from './session.mjs';
import { analyzeRecording, jobStatus, recordResponse, startJob } from './jobs.mjs';
import { missing, root, serveFile } from './media.mjs';

const maxAudio = 20 * 1024 * 1024;
const maxJson = 64 * 1024;

async function catalog() {
  const { songs } = JSON.parse(await readFile(path.resolve(root, 'product/songs.json'), 'utf8'));
  return songs;
}

function publicSong({ id, title, artist, clipStartSec = 0, clipEndSec, durationSec,
  lyrics, audioUrl, accompUrl, vocalUrl, ready }) {
  return {
    id, title, artist, clipStartSec, clipEndSec: clipEndSec ?? +(clipStartSec + durationSec).toFixed(3),
    durationSec, lyrics, audioUrl, accompUrl, vocalUrl, ready,
    // 前端要据此决定"唱几句"的选项哪些可选（每首歌能提供多少句）
    availableLines: lyrics?.length ?? 0,
    lineChoices: [4, 6, 8, 12].filter(n => n <= (lyrics?.length ?? 0)),
  };
}

function json(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function tooLarge() {
  return new ApiError(413, 'PAYLOAD_TOO_LARGE', '上传内容超过大小限制。', '请缩短录音，音频最大为 20 MB。');
}

async function readBody(req, limit) {
  if (Number(req.headers['content-length']) > limit) throw tooLarge();
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

async function readJson(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'])) throw invalid('请使用 JSON 提交数据。');
  const bytes = await readBody(req, maxJson);
  let value;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    throw invalid('请求正文不是有效的 JSON。');
  }
  if (!value || Array.isArray(value) || typeof value !== 'object') throw invalid('请求正文应为对象。');
  return value;
}

async function record(req, sessions) {
  const type = req.headers['content-type'];
  if (!/^multipart\/form-data\s*;/i.test(type)) throw invalid('请使用表单上传录音。');
  // 给边界和字段头预留少量空间，另对音频本身严格限长。
  const bytes = await readBody(req, maxAudio + maxJson);
  let form;
  try {
    form = await new Response(bytes, { headers: { 'Content-Type': type } }).formData();
  } catch {
    throw invalid('录音表单格式错误。');
  }
  // lineIndex 可选：逐句录音时带上，表示这次录的是这个人的第几句。
  const required = ['sessionId', 'personId', 'audio'];
  if (required.some(k => !form.has(k))) {
    throw invalid('请提交会话编号、参与者编号和录音。');
  }
  const unknown = [...form.keys()].filter(k => !required.includes(k) && k !== 'lineIndex');
  if (unknown.length) throw invalid('表单包含未知字段。');
  const session = sessions.get(form.get('sessionId'));
  const id = form.get('personId');
  const audio = form.get('audio');
  if (typeof id !== 'string' || !/^[0-3]$/.test(id)) throw invalid('参与者编号无效。');
  if (audio.type !== 'audio/wav') {
    throw new ApiError(415, 'UNSUPPORTED_AUDIO', '仅接受 audio/wav。', '请上传 WAV 格式的录音。');
  }
  if (audio.size > maxAudio) throw tooLarge();
  const rawLine = form.get('lineIndex');
  const lineIndex = rawLine === null ? undefined : Number(rawLine);
  if (lineIndex !== undefined && (!Number.isInteger(lineIndex) || lineIndex < 0)) {
    throw invalid('lineIndex 无效。');
  }
  const analysis = await changeRecord(session, Number(id), {
    bytes: new Uint8Array(await audio.arrayBuffer()), analyze: analyzeRecording,
  }, lineIndex);
  return { ...recordResponse(Number(id), analysis), lineIndex: lineIndex ?? null };
}

async function route(req, res, sessions) {
  // 绑定 0.0.0.0 时 Host 会是局域网 IP；只放行"端口对得上"的请求，仍然拒绝外部域名。
  const localPort = req.socket.localPort;
  const host = req.headers.host ?? '';
  const lanMode = req.socket.localAddress && req.socket.localAddress !== '127.0.0.1';
  const hostOk = lanMode ? host.endsWith(':' + localPort) : host === '127.0.0.1:' + localPort;
  const origin = req.headers.origin;
  if (!hostOk || (origin && !origin.endsWith(':' + localPort))) {
    throw new ApiError(403, 'FORBIDDEN', '请求来源不受信任。', '请从本地服务页面操作。');
  }
  // 先检查原始路径，避免网址解析器提前折叠父目录。
  let url;
  let query = '';
  try {
    const raw = req.url ?? '/';
    const qAt = raw.indexOf('?');
    if (qAt >= 0) query = raw.slice(qAt + 1);
    url = decodeURIComponent(raw.split('?')[0]);
  } catch {
    throw invalid('请求路径编码错误。');
  }
  if (!url.startsWith('/') || url.includes('..') || /[\\%\x00-\x1f]/.test(url)) {
    throw invalid('请求路径无效。');
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (url === '/api/songs') return json(res, { ok: true, songs: (await catalog()).map(publicSong) });
    if (url.startsWith('/api/job/')) {
      const job = sessions.jobs.get(url.slice('/api/job/'.length));
      if (!job) throw new ApiError(404, 'INVALID_SESSION', '任务不存在或已过期。', '请重新生成。');
      sessions.get(job.sessionId);
      return json(res, jobStatus(job));
    }
    if (url.startsWith('/api/result/')) {
      const { job } = sessions.get(url.slice('/api/result/'.length));
      if (job?.failure) throw job.failure;
      if (!job?.result) throw new ApiError(409, 'RESULT_NOT_READY', '尚无成品。', '请先生成并等待完成。');
      return json(res, { ok: true, result: job.result });
    }
    // 开发模式下浏览器直接访问前端；Electron 里也可以用 file:// 打开同一份文件。
    // 注意保留查询串：Electron 用 `/?mock=0` 指定"走真实接口"，
    // 早先这里直接跳 /renderer/index.html 把 ?mock=0 丢了，页面于是回落到模拟模式——
    // 打包后的软件会拿假数据演示，属于最致命的一类 bug。
    if (url === '/') {
      res.writeHead(302, { Location: '/renderer/index.html' + (query ? `?${query}` : '') });
      return res.end();
    }
    if (url.startsWith('/renderer/')) return serveRenderer(req, res, url);
    return serveFile(req, res, url, catalog, sessions);
  }

  if (req.method !== 'POST') throw missing();
  if (url === '/api/record') return json(res, await record(req, sessions));
  const body = await readJson(req);
  if (url === '/api/session') {
    const song = (await catalog()).find(s => s.id === body.songId);
    if (!song?.ready) throw new ApiError(409, 'SONG_NOT_READY', '歌曲不存在或尚未准备好。', '请选择已准备好的歌曲。');
    return json(res, { ok: true, ...sessions.create(song, body) });
  }
  if (url === '/api/render') {
    const jobId = startJob(sessions.get(body.sessionId), sessions.jobs);
    return json(res, { ok: true, jobId }, 202);
  }
  if (url === '/api/retry') {
    await changeRecord(sessions.get(body.sessionId), body.personId);
    return json(res, { ok: true });
  }
  throw missing();
}

// renderer 静态服务：只允许 renderer/ 目录下的已知类型，防路径穿越。
const RENDERER_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
function serveRenderer(req, res, url) {
  const rel = decodeURIComponent(url.slice('/renderer/'.length));
  const base = path.resolve(root, 'renderer');
  const full = path.resolve(base, rel);
  if (!full.startsWith(base + path.sep)) throw missing();
  const ext = path.extname(full).toLowerCase();
  const type = RENDERER_TYPES[ext];
  if (!type) throw missing();
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw missing();
  res.writeHead(200, { 'content-type': type });
  if (req.method === 'HEAD') return res.end();
  return res.end(fs.readFileSync(full));
}

export function createServer(cache = path.resolve(root, process.env.JAMROOM_CACHE_DIR || '.cache')) {
  const sessions = createSessions(cache);
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'");
    try {
      await route(req, res, sessions);
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!req.complete) {
        res.setHeader('Connection', 'close');
        req.resume();
      }
      const error = err instanceof ApiError ? err : err.code === 'ENOENT' ? missing() :
        new ApiError(500, 'INTERNAL_ERROR', '本地服务处理失败。', '请检查曲库和缓存目录后重试。');
      const { status, code, message, hint } = error;
      json(res, { ok: false, code, message, hint }, status);
    }
  });
  server.once('close', sessions.close);
  return server;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const pos = process.argv.indexOf('--port');
  const port = pos < 0 ? 0 : Number(process.argv[pos + 1]);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('端口必须是 0 至 65535 的整数。');
    process.exitCode = 1;
  } else {
    const server = createServer();
    server.on('error', () => {
      console.error('本地服务监听失败，请检查端口是否被占用。');
      process.exitCode = 1;
    });
    // --host 0.0.0.0 时手机可以访问（同 Wi-Fi）。
    // 这是**无鉴权**的本地服务，只在可信网络里用；默认仍然只绑本机。
    const bindHost = process.argv.includes('--host')
      ? process.argv[process.argv.indexOf('--host') + 1] ?? '0.0.0.0'
      : '127.0.0.1';
    server.listen(port, bindHost, () => {
      console.log(`READY ${server.address().port}`);
      if (bindHost !== '127.0.0.1') {
        const nets = Object.values(os.networkInterfaces()).flat()
          .filter((n) => n && n.family === 'IPv4' && !n.internal).map((n) => n.address);
        console.log(`局域网可访问：${nets.map((a) => `http://${a}:${server.address().port}/`).join('  ')}`);
        console.log('⚠ 该模式下服务无鉴权，仅限可信 Wi-Fi。');
      }
    });
    if (process.connected) process.once('disconnect', () => process.exit(0));
  }
}

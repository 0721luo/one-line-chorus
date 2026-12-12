import { realpath, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { ApiError } from './session.mjs';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const ui = path.resolve(root, 'renderer');
const songs = path.resolve(root, 'samples/songs');
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.wav': 'audio/wav',
  '.json': 'application/json; charset=utf-8',
};

export function missing() {
  return new ApiError(404, 'NOT_FOUND', '没有找到请求的资源。', '请检查地址或重新选曲。');
}

// 既校验逻辑路径，也校验符号链接解析后的文件位置。
async function confined(base, file) {
  const actual = await realpath(file);
  const relative = path.relative(await realpath(base), actual);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw missing();
  return actual;
}

export async function songFile(song, key) {
  let file;
  if (key === 'audioUrl' && song.sourceSong) {
    file = path.resolve(root, song.sourceSong);
  } else if (key !== 'audioUrl' && song.stemDir) {
    file = path.resolve(root, song.stemDir, key === 'accompUrl' ? 'accomp.wav' : 'vocal.wav');
  } else {
    file = path.resolve(songs, path.basename(song[key]));
  }
  if (path.extname(file).toLowerCase() !== '.wav') throw missing();
  return confined(songs, file);
}

async function resolveFile(url, catalog, sessions) {
  if (url === '/') url = '/index.html';
  // 不暴露前端目录里的测试脚本、隐藏文件和浏览器配置。
  if (/^\/[a-zA-Z0-9_-]+\.(html|js|css)$/.test(url)) {
    return confined(ui, path.resolve(ui, url.slice(1)));
  }
  if (/^\/media\/songs\/[^/]+\.wav$/.test(url)) {
    for (const song of await catalog()) {
      for (const key of ['audioUrl', 'accompUrl', 'vocalUrl']) {
        if (song[key] === url) return songFile(song, key);
      }
    }
  }
  const match = /^\/media\/out\/(s_[a-f0-9-]+)\.(wav|json)$/.exec(url);
  if (match) {
    const session = sessions.get(match[1]);
    if (!session.job?.result) throw missing();
    const file = match[2] === 'wav' ? session.audio : session.report;
    return confined(path.dirname(file), file);
  }
  throw missing();
}

export async function serveFile(req, res, url, catalog, sessions) {
  const file = await resolveFile(url, catalog, sessions);
  const info = await stat(file);
  if (!info.isFile()) throw missing();
  const { size } = info;
  let start = 0, end = size - 1;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (m) {
      start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
      if (m[1] && m[2]) end = Math.min(end, Number(m[2]));
    }
    if (!m || start > end) {
      res.setHeader('Content-Range', `bytes */${size}`);
      throw new ApiError(416, 'INVALID_RANGE', '文件范围无效。', '请重新加载文件。');
    }
    res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  res.writeHead(range ? 206 : 200, {
    'Content-Type': types[path.extname(file)], 'Accept-Ranges': 'bytes',
    'Content-Length': end - start + 1,
  });
  if (req.method === 'HEAD' || !size) return res.end();
  await pipeline(createReadStream(file, { start, end }), res);
}

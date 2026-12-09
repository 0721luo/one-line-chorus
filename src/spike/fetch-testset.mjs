// 职责：下载并整理测试音源（B 站为主），转成 22050Hz 单声道，产出可复现的标准测试集。
// 用法：node src/spike/fetch-testset.mjs [--skip-download]

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const RAW = path.join(ROOT, 'samples', 'web2');
const SR = 22050;
fs.mkdirSync(RAW, { recursive: true });

const TOOLS = 'D:\\ds_work\\tools';
const YTDLP = path.join(TOOLS, 'yt-dlp.exe');
const FFMPEG = path.join(TOOLS, 'ffmpeg-9.1-essentials_build', 'bin', 'ffmpeg.exe');

// 站点可达性探测结果（2026-12-09 实测），用于说明来源多样性边界。
export const SITE_PROBE = [
  { site: '哔哩哔哩', ok: true, note: 'yt-dlp 可直接下载音频' },
  { site: '喜马拉雅', ok: false, note: '移动端 API 返回 ret=929（需登录），yt-dlp album 提取器 KeyError' },
  { site: '网易云音乐', ok: false, note: 'weapi 需加密参数，直连 API 返回 400' },
  { site: '蜻蜓FM', ok: false, note: '页面为 JS 渲染，HTML 内无音频直链' },
  { site: '维基共享资源', ok: false, note: 'upload.wikimedia.org 持续 429（bot-traffic 限流）' },
];

// 测试集定义：id、来源、类型、目标片段（秒）
export const SOURCES = [
  { id: 'clean-interview', bvid: 'BV1tsCFzMEqc', kind: 'clean', label: '演播室访谈（干净人声）', clip: [112, 124] },
  { id: 'clean-interview2', bvid: 'BV1XtChziEJY', kind: 'clean', label: '演播室访谈 2（干净人声）', clip: [1050, 1062] },
  { id: 'street-noisy', bvid: 'BV13FCvzGEHW', kind: 'noisy', label: '街头采访（环境噪声）', clip: [0, 30] },
  { id: 'street-loud', bvid: 'BV1Q8CbztEiR', kind: 'noisy', label: '街头采访 2（高电平、含配乐）', clip: [0, 12] },
  { id: 'street-noisy2', bvid: 'BV1Q8CbztEiR', kind: 'noisy', label: '街头采访 3（后段、环境噪声）', clip: [200, 230] },
  { id: 'song-accomp', bvid: 'BV1RGkDzsEt7', kind: 'music', label: '演唱片段（含伴奏）', clip: [48, 54] },
];

const skipDownload = process.argv.includes('--skip-download');
const manifest = [];

for (const s of SOURCES) {
  const raw = path.join(RAW, `${s.bvid}.wav`);
  if (!skipDownload && !fs.existsSync(raw)) {
    try {
      execFileSync(YTDLP, ['-f', 'bestaudio', '-x', '--audio-format', 'wav', '--ffmpeg-location', path.dirname(FFMPEG),
        '--no-warnings', '-o', path.join(RAW, `${s.bvid}.%(ext)s`), `https://www.bilibili.com/video/${s.bvid}`], { stdio: 'pipe' });
    } catch (e) { console.log(`  ${s.bvid} 下载失败：${String(e.message).slice(0, 80)}`); continue; }
  }
  if (!fs.existsSync(raw)) { console.log(`  ${s.id} 缺原始文件，跳过`); continue; }

  const full = path.join(RAW, `${s.bvid}-22k.wav`);
  if (!fs.existsSync(full)) {
    execFileSync(FFMPEG, ['-i', raw, '-ac', '1', '-ar', String(SR), '-y', full], { stdio: 'pipe' });
  }
  // 按 clip 切出测试片段（无 clip 则整段）
  const clipPath = path.join(RAW, `${s.id}.wav`);
  if (s.clip) {
    execFileSync(FFMPEG, ['-ss', String(s.clip[0]), '-t', String(s.clip[1] - s.clip[0]), '-i', full, '-ac', '1', '-ar', String(SR), '-y', clipPath], { stdio: 'pipe' });
  } else {
    fs.copyFileSync(full, clipPath);
  }
  const sizeKb = Math.round(fs.statSync(clipPath).size / 1024);
  const sha256 = createHash('sha256').update(fs.readFileSync(clipPath)).digest('hex');
  manifest.push({
    id: s.id, bvid: s.bvid, kind: s.kind, label: s.label, clip: s.clip,
    file: path.relative(ROOT, clipPath), sizeKb, sha256,
    source: `https://www.bilibili.com/video/${s.bvid}`,
    license: '哔哩哔哩用户上传内容；版权归原作者，仅用于本地算法测试，不随仓库分发原始文件',
    sampleRate: SR, channels: 1, format: 'PCM16 WAV',
  });
  console.log(`  ${s.id.padEnd(18)} ${s.kind.padEnd(6)} ${sizeKb} KB  sha256 ${sha256.slice(0, 12)}…  ${s.label}`);
}

fs.writeFileSync(path.join(ROOT, 'docs', '测试数据清单.json'), JSON.stringify({ generatedAt: new Date().toISOString(), sampleRate: SR, siteProbe: SITE_PROBE, sources: manifest }, null, 2), 'utf8');
console.log(`\n清单：docs/测试数据清单.json（${manifest.length} 条）`);

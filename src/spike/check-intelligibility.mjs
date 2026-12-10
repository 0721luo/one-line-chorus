// 职责：用 ASR 复听人声成品，客观度量"吐字是否还清晰"。
// 做法：把每个音实际用到的源文本（报告里的 rows[].text）拼成期望文本，
// 再对合成出来的人声总线跑一遍强制对齐/识别，算字错误率（CER）。
// 依赖：tools/aligner（FunASR）。不可用时明确报"未验证"，不假装通过。
// 用法：node src/spike/check-intelligibility.mjs [报告.json]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { alignerAvailable, runAligner } from '../core/aligner.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');

const reportPath = process.argv[2] ?? path.join(ROOT, 'output/replace/tigers.json');
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
const vocalPath = path.join(path.dirname(reportPath), `${path.basename(reportPath, '.json')}-vocal.wav`);

const expected = report.rows.map((r) => r.text ?? '').join('');
console.log('=== 吐字清晰度（ASR 复听） ===');
console.log(`  报告：${path.relative(ROOT, reportPath)}`);
console.log(`  人声总线：${path.relative(ROOT, vocalPath)}`);
console.log(`  期望文本（${expected.length} 字）：${expected}`);

if (!alignerAvailable()) {
  console.log('\n  [未验证] 强制对齐器不可用（需要 tools/aligner 里的 FunASR），无法度量吐字清晰度。');
  process.exit(2);
}
if (!expected.length) {
  console.log('\n  [未验证] 报告里没有源文本（rows[].text 为空），说明音节不是由强制对齐切出来的。');
  process.exit(2);
}

const asr = runAligner(vocalPath, { force: true });
if (!asr) { console.log('\n  [未验证] 对齐器运行失败。'); process.exit(2); }
const got = asr.text;
console.log(`  识别文本（${got.length} 字）：${got}`);

/** 字错误率（编辑距离 / 期望长度）。 */
function cer(ref, hyp) {
  const m = ref.length, n = hyp.length;
  const d = Array.from({ length: m + 1 }, (_, i) => new Int32Array(n + 1).fill(0));
  for (let i = 0; i <= m; i += 1) d[i][0] = i;
  for (let j = 0; j <= n; j += 1) d[0][j] = j;
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      const cost = ref[i - 1] === hyp[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  return m ? d[m][n] / m : NaN;
}

const strip = (s) => s.replace(/[，。？！、；：,.?!;: 嗯啊呃]/g, '');
const e = strip(expected), h = strip(got);
const rate = cer(e, h);
console.log(`\n  去语气词后：期望 ${e.length} 字，识别 ${h.length} 字，字错误率 ${(rate * 100).toFixed(1)}%`);

// 基线：把同样这些字的**原始音频**直接拼起来（不做任何合成处理）再识别。
// ASR 对"唱出来的音"本就不可靠，没有这条基线就无法区分"合成器把字弄糊了"和"ASR 不认唱歌"。
if (report.baselinePath && fs.existsSync(report.baselinePath)) {
  const base = runAligner(report.baselinePath, { force: true });
  if (base) {
    const bh = strip(base.text);
    const brate = cer(e, bh);
    console.log(`  基线（原始音频直接拼接，未合成）：识别「${base.text}」`);
    console.log(`  基线字错误率 ${(brate * 100).toFixed(1)}%`);
    console.log(`  合成带来的额外损失：${((rate - brate) * 100).toFixed(1)} 个百分点`);
  }
}
console.log('  说明：CER 越低说明吐字越清晰；这是独立于合成器自身的客观指标。');
const out = { expected, recognized: got, cer: +rate.toFixed(4), chars: e.length };
fs.writeFileSync(path.join(path.dirname(reportPath), `${path.basename(reportPath, '.json')}-intelligibility.json`), JSON.stringify(out, null, 2), 'utf8');

// 职责：让 KIMI-K3.1-PRO 对一份简报做一次独立评审（单次调用，无工具）。
import fs from 'node:fs';
import { chat } from '../../../_orchestrator/lib/ppio.mjs';

const briefPath = process.argv[2];
const outPath = process.argv[3];
if (!briefPath || !outPath) {
  console.error('用法: node ask-kimi.mjs <简报> <输出>');
  process.exit(2);
}
const brief = fs.readFileSync(briefPath, 'utf8');
const r = await chat({
  model: 'moonshotai/kimi-k3.1-pro',
  messages: [
    {
      role: 'system',
      content: '你是独立算法评审员。只根据给定材料评审，不臆造事实、不修改文件。输出：结论（通过/有条件通过/打回）+ 逐条意见（P0/P1/P2，带理由与可执行建议），不超过 10 条，中文。',
    },
    { role: 'user', content: brief },
  ],
  max_tokens: 8000,
  temperature: 1,
  timeout_ms: 600000,
  retries: 1,
});
const text = r.message?.content ?? JSON.stringify(r.message);
fs.writeFileSync(outPath, text, 'utf8');
console.log('done', model, 'chars=', text.length);

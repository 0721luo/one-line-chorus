// 职责：调用 PPIO 的模型做评估/审核/测试/方案（替代原先的 codex/GPT 通道）。
//
// 凭据来源：`~/.dsh/.credentials.yaml` 里的 `PPIO_API_KEY`。**不在本文件、也不在仓库里写任何密钥**；
// 运行时读取，且任何输出都不打印密钥本身。
//
// 用法：
//   node tools/ppio.mjs --models                 # 列出可用模型
//   node tools/ppio.mjs --ask docs/brief.md      # 把简报发给模型，打印回复
//   node tools/ppio.mjs --ask docs/brief.md --model minimax-m4 --out output/review.txt

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.PPIO_BASE_URL ?? 'https://api.ppio.com/v3/openai/v1';

function readKey() {
  if (process.env.PPIO_API_KEY) return process.env.PPIO_API_KEY;
  const candidates = [
    path.join(os.homedir(), '.dsh', '.credentials.yaml'),
    path.join(os.homedir(), '.credentials.yaml'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const m = text.match(/^\s*PPIO_API_KEY\s*:\s*['"]?([^'"\s]+)['"]?\s*$/m);
    if (m) return m[1];
  }
  return null;
}

const args = Object.fromEntries(process.argv.slice(2).reduce((acc, cur, i, arr) => {
  if (cur.startsWith('--')) acc.push([cur.slice(2), arr[i + 1]?.startsWith('--') ? true : arr[i + 1] ?? true]);
  return acc;
}, []));

const key = readKey();
if (!key) {
  console.error('没有找到 PPIO_API_KEY（环境变量或 ~/.dsh/.credentials.yaml）');
  process.exit(1);
}

const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };

async function listModels() {
  const r = await fetch(`${BASE}/models`, { headers });
  if (!r.ok) throw new Error(`models ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const list = (j.data ?? []).map((m) => m.id).sort();
  console.log(`可用模型 ${list.length} 个：`);
  for (const id of list) console.log('  ' + id);
  const mini = list.filter((id) => /minimax/i.test(id));
  if (mini.length) console.log('\nMiniMax 系列：' + mini.join(', '));
}

async function ask(file, model, maxTokens) {
  const brief = fs.readFileSync(file, 'utf8');
  const body = {
    model,
    messages: [
      {
        role: 'system',
        content: [
          '你是一名严格的音频算法与产品评审。只依据用户给出的材料做判断，不要臆造数据。',
          '输出用简体中文；结论要可执行（给出文件、函数、公式或参数）。',
          '如果材料不足以判断，明确说"材料不足"，并列出你需要看到的具体信息。',
        ].join('\n'),
      },
      { role: 'user', content: brief },
    ],
    temperature: 0.3,
    max_tokens: maxTokens,
    // MiniMax M4 默认会先长篇推理，预算不足时正文为空（实测 16000 tokens 全被推理吃掉）。
    // 评审类任务要的是**结论**而不是思维链，所以默认关闭思考；需要时用 --think 打开。
    ...(args.think ? {} : { reasoning: { enabled: false } }),
  };
  const t0 = Date.now();
  const r = await fetch(`${BASE}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await r.text();
  if (!r.ok) throw new Error(`chat ${r.status}: ${text.slice(0, 400)}`);
  const j = JSON.parse(text);
  // MiniMax M4 是推理模型：3000 tokens 会全被 reasoning 吃掉、content 为空。
  // 这里两路都取：优先 content，为空则回退 reasoning_content 并标注。
  const msg = j.choices?.[0]?.message ?? {};
  let out = (msg.content ?? '').trim();
  if (!out && msg.reasoning_content) out = '[仅返回推理过程，正文被 max_tokens 截断]\n' + msg.reasoning_content;
  if (!out) out = '(空回复)';
  const usage = j.usage ? `tokens: ${j.usage.prompt_tokens}+${j.usage.completion_tokens}` : '';
  console.error(`[ppio] ${model} 用时 ${((Date.now() - t0) / 1000).toFixed(1)}s ${usage}`);
  return out;
}

if (args.models) {
  await listModels();
} else if (args.ask) {
  const model = args.model ?? 'minimax-m4';
  const out = await ask(args.ask, model, Number(args['max-tokens'] ?? 4000));
  if (args.out) {
    fs.mkdirSync(path.dirname(args.out), { recursive: true });
    fs.writeFileSync(args.out, out, 'utf8');
    console.log(`已写入 ${args.out}（${out.length} 字）`);
  } else {
    console.log(out);
  }
} else {
  console.log('用法: --models | --ask <file> [--model minimax-m4] [--out path]');
}

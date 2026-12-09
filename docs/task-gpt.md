# 任务书：实现 analyze / match / tune / psola2（GPT-6.1-SOL-HIGH）

## 先读

1. `docs/技术方案-匹配与调音.md`（**v2，按此实现**；第 2 节是数据契约，第 12 节是审核对照）
2. `docs/概念与方案.md`（背景）
3. `src/core/voice/dsp.js`、`pitch.js`、`psola.js`（复用，**不得修改**）

## 你负责的文件

| 文件 | 内容 |
|---|---|
| `src/core/voice/psola2.mjs` | 浊音/瞬态分开的变调与拉伸（浊音用 PSOLA 保共振峰；清辅音/瞬态用 WSOLA 保形伸缩；过渡区 15ms 交叉淡化；逐帧变调跨度检查） |
| `src/core/analyze.mjs` | `segmentTake(samples, sampleRate, opts)` → `{ ok, units, reason, code }`；`unitFeatures(unit, sampleRate)` |
| `src/core/match.mjs` | `matchUnits(unitsByTake, notes, opts)` → 分配结果或 `{ ok:false, code, message }`；硬过滤 + 分支限界 + 覆盖约束 |
| `src/core/tune.mjs` | `renderSyllable(unit, targetHz, targetDurSec, sampleRate)`、`tuneStem(...)`（含音准复核循环，最多 2 次） |
| `src/spike/check-contract.mjs` | 手工预期示例：3 个音、2 个歌手，手算代价与分配，断言实现结果一致；输出 PASS/FAIL |

## 契约（不得偏离）

- 返回结构、字段名、错误码严格按规格第 2 节；`CONTRACT_VERSION = 'v2'`。
- 错误一律 `{ ok:false, code, message }`，`code` 只用规格里列的枚举。
- 匹配结果必须含 `cost / shiftSemitones / stretchRatio / feasible`。
- 时间单位统一：对外用秒，内部样本以整数表示，换算处写注释。

## 硬约束

- Node ≥ 20，ESM，**零第三方依赖**；不联网。
- 不修改 `src/core/voice/{dsp,pitch,psola}.js`、不修改 `samples/`、不修改 `docs/`。
- 只新增上表文件；不写 `output/` 之外的其他产物。
- 单文件 ≤ 400 行，总 ≤ 1200 行；顶部中文注释写职责与关键决策；关键函数写 JSDoc。
- import 时不得有副作用（不读文件、不写文件、不跑计算）。
- 分析音域 70~1200Hz；YIN 参数按规格第 5 节。
- 匹配用分支限界：8 个音、≤6 人规模；必须有搜索上限与超时保护，超时返回明确错误。

## 自检（必须真的跑）

```bash
node --check src/core/voice/psola2.mjs
node --check src/core/analyze.mjs
node --check src/core/match.mjs
node --check src/core/tune.mjs
node src/spike/check-contract.mjs
```

全部通过后，在最终回复里列出：每个文件行数、check-contract 输出、你做的取舍、未解决的疑点（如果有）。

## 明确不做

- 不做渲染拼装与频谱指标（那是 KIMI 的部分）。
- 不做界面、不做采集。
- 不为了"跑通"而降低契约（例如省略错误码、省略掩码）。

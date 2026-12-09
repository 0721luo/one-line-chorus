# 任务书（第一刀）：只实现 render.mjs

你的任务很小，请一次做完。

## 先读

1. `docs/技术方案-匹配与调音.md` 的 §7.3（拼接时间契约）与 §7.4（调音链）
2. `src/core/tune.mjs`、`src/core/analyze.mjs`（已实现，签名以代码为准，不要修改）
3. `src/core/voice/dsp.js`（`encodeWav`、`softLimit`、`peak`）

## 只写这一个文件

`src/core/render.mjs`，导出：

```js
export function renderSong(placement, stems, song, opts = {}) -> { mix: Float32Array, score: object[] }
```

### 输入定义

```js
placement = [{ noteIndex, takeId, unitIndex, shiftSemitones, stretchRatio }]
stems     = [{ noteIndex, samples: Float32Array, durationSec }]   // 已由 tune.renderSyllable 渲染好、等长于目标时值
song      = { bpm: 90, notes: [{ midi, startBeat, durBeat }], totalBeats, sampleRate }
opts      = { sampleRate = 22050, droneGain = 0.08, voiceGain = 0.55 }
```

### 要求

1. 时间轴：`startSec = startBeat * 60 / bpm`、`durSec = durBeat * 60 / bpm`；
2. 每个音节按「前置余量 10ms + 核心段 + 后置余量 20ms」放置，核心段起点严格对齐 `startSec`；
3. 相邻音节只允许在余量区重叠，重叠区线性交叉淡化；核心段不得重叠；
4. 淡入 5ms、淡出 15ms 只作用于余量区；
5. 伴奏：A2(110) + E3(164.81) + A3(220) 正弦铺底（慢起慢收），每拍一个 55Hz 低频脉冲；
6. 总线先求和，再 `softLimit`，最后归一到峰值 0.9；
7. 返回的 `score` 每项含 `{ noteIndex, takeId, startSec, durSec, gain }`。

### 硬约束

- ESM、零依赖、Node ≥20；≤200 行；中文注释；关键函数 JSDoc。
- 不修改任何其他文件。
- 必须自检：`node --check src/core/render.mjs`，并写一个临时脚本（可以放在 `output/render-check.mjs`，跑完删掉）用 3 个假音节渲染 2 小节，断言：长度 = 总拍数 × 60/bpm × 采样率（±1 样本）、峰值 ≤0.95、无 NaN。

## 完成后回复

文件行数、自检输出、你对"余量区交叉淡化"的实现方式（一两句话）。

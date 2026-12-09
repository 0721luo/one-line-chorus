# 任务书：实现 render / spectral-check / build-test / run-match（KIMI-K3.1-PRO）

## 先读（按顺序）

1. `docs/技术方案-匹配与调音.md`（**v2，按此实现**；§2 契约、§7 变形与拼接、§8 频谱验证、§9 素材）
2. `src/core/analyze.mjs`、`src/core/match.mjs`、`src/core/tune.mjs`（GPT 已实现，**不要修改**；如发现契约 bug，在回复里报告而不是改）
3. `src/core/voice/dsp.js`（WAV 读写、STFT、重采样、限幅）

## 你负责的文件

| 文件 | 内容 |
|---|---|
| `src/core/render.mjs` | `renderSong(placement, stems, song, { sampleRate })`：按 §7.3 的「核心段 + 前后余量」把每个音节放到时间轴，配单音伴奏（A2/E3/A3 铺底 + 每拍脉冲），交叉淡化，返回 `{ mix, score }` |
| `src/spike/build-test.mjs` | 生成测试素材到 `samples/test/`：①加法合成的元音（指定 F1~F3 与噪声比，音高已知，**不经过 PSOLA**）；②4 个"歌手"（用 `samples/` 两条真实录音经**重采样**变调得到，独立于 PSOLA）；③5 组对照（恒等/正确变调/错 100 音分/移共振峰/插点击） |
| `src/spike/spectral-check.mjs` | 按 §8 计算 A 段（干声）与 B 段（成品）指标，输出 `metrics.json` + `report.md`，未达标退出码非 0 |
| `src/spike/run-match.mjs` | 端到端 CLI：读 `samples/test/` → analyze → match → tune → render → 写 `output/match-tune/{final.wav, stems/, report.json}` → 调 spectral-check |

## 接口（必须与既有模块对齐）

```js
// analyze.mjs（已存在）
segmentTake(samples, sampleRate, opts) -> { ok, units, reason, code }
unitFeatures(unit, sampleRate) -> { f0Median, f0Frames, voicedMask, rmsDb, formantsHz, ltas }

// match.mjs（已存在）
matchUnits(unitsByTake, melody, { bpm, maxShiftSemitones }) -> { ok, assignments, totalCost, stats } | { ok:false, code, message }

// tune.mjs（已存在）
renderSyllable(unit, targetHz, targetDurSec, sampleRate) -> { samples, warnings }
tuneStem(samples, sampleRate, targetHz) -> { samples, pitchErrorCents, hnrBefore, hnrAfter }

// render.mjs（你写）
renderSong(placement, stems, song, opts) -> { mix, score }
```

先读这三个文件的实际导出，确认签名再写；**以实际代码为准**，本文与代码冲突时以代码为准并报告差异。

## 频谱验证要求（§8，重点）

- A 段：音高误差（中位、p95、≤25 音分帧占比、八度错误率、有声覆盖率）、1/3 倍频程平滑的对数谱距离、F1~F3 偏移（估计不可靠不判定）、双向 HNR、分频带非周期能量、清浊比例；
- B 段：起音误差、边界处幅度跳变/一阶差分异常/短时能量凹陷、响度极差、削波与直流；
- **阈值必须由 5 组对照校准**：先跑对照，确认指标能把"恒等/正确变调"与"错音/移共振峰/插点击"分开，把校准结果写进 `metrics.json.calibration`；
- 校准不出来就如实报告"该指标不可用"，不要硬写阈值。

## 硬约束

- Node ≥ 20，ESM，零第三方依赖；不联网（除 `_orchestrator` 自身）。
- 不修改 `src/core/{analyze,match,tune}.mjs`、`src/core/voice/*`、`docs/`、`samples/说话样本*.wav`。
- 新增只放 `src/core/render.mjs`、`src/spike/*.mjs`、`samples/test/`、`output/match-tune/`。
- 单文件 ≤ 400 行；中文注释；关键函数 JSDoc。
- 必须真的跑：`node src/spike/build-test.mjs`、`node src/spike/run-match.mjs`、`node src/spike/spectral-check.mjs`，把输出贴在最终回复里。

## 最终回复要给出

1. 四个文件的行数；
2. build-test 生成了哪些素材（文件名 + 时长）；
3. run-match 的分配表（第 k 个字是谁唱）；
4. spectral-check 的指标表与通过/失败项；
5. 你判断"哪一项最可能不达标"，以及建议。

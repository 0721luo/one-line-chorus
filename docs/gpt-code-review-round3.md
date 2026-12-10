# 代码审查：最近一轮改动（只读）

仓库 `D:\timelydocument\hust_haikerson\jamroom-oneline`。请只看下面列出的改动，不需要通读全仓。

## 背景

后端做的事：把一条目标旋律的音，用导入人声的音节重新唱出来；**伴奏必须逐样本不变**。
核心指标是"只改音高、尽可能保持音色"，当前逐音节谱包络距离中位 0.30。

## 请审查的改动（按提交，从旧到新）

1. **采样率统一**（`src/spike/run-song.mjs`）：人声源是 22.05kHz、伴奏是 44.1kHz，
   入口现在先 `resample`，并把源采样率并入候选缓存键。
2. **分析窗按采样率缩放**（`src/core/voice/vocoder2.mjs` 的 `setFrameForRate`）：
   `FRAME0=1024/HOP0=256` 是 22.05k 的标定值，44.1k 时取 2048/512。
   实现用了模块级可变变量（沿用本文件已有的 `_sr` 写法）。
3. **分析网格换算**（同文件 `analysisIndex`）：`analyze.mjs` 的 `voicedMask`/`f0Frames`
   **固定**是 1024/256 网格，而合成网格已随采样率缩放，所以索引必须换算。
4. **WAV 编码**（`src/core/voice/dsp.js`）：编码改成 `round(v*32768)` 并钳到 int16 范围，
   使 16-bit 往返完全无损（原来正样本乘 0x7fff，会掉 1 LSB）。
5. **限幅器**（`src/core/voice/levels.mjs`）：`safeVocalGain` 前瞻窗口改成 `[i, i+win]`，
   倒序单调队列。只降人声，伴奏不动。
6. **新增指标**（`src/core/fill-notes.mjs` + `src/core/formant.mjs`）：
   `timbre`（逐音节）、`polishDelta`（润色层）、`ltas`（整体长时平均谱）、
   `accompanimentOverLimit`（伴奏峰值超限）。
7. **润色开关**（`src/core/tune.mjs`）：`compress` / `presenceDip` 可关，默认全开。

## 请回答

1. 第 2、3 条里，`setFrameForRate` 的选法有没有边界问题？
   例如采样率 8000、16000、48000、96000 时，`FRAME` 会取到 512/512/2048/4096 —— 这合理吗？
   `HOP = f >> 2` 与 `analyze.mjs` 的固定 256 帧移组合起来，`analysisIndex` 在所有采样率下都成立吗？
2. 第 5 条：`[i, i+win]` 的倒序单调队列，在 `vocal` 含 NaN、`accomp` 比 `vocal` 短、
   或 `limit` 小于伴奏峰值时，分别会怎样？会不会把 NaN 传播到整条人声总线？
3. 第 6 条：`ltas` 用"每个音源取中间 20 秒拼接"当参考，`polishDelta` 用 `formantDistance(vocal, vOut)`
   而 `vOut` 带 1.2 秒混响尾巴（长度不同）。这两个口径有没有问题？该怎么改才站得住？
4. 第 1 条：把源采样率并入缓存键之后，缓存文件里存的 `analysis`/`src` 是重采样**之后**的数据，
   而缓存读取时按"目标采样率"解读——有没有可能出现缓存与当前 `SR` 不匹配却被命中？
5. 这几条改动里，有没有哪一条实际上会破坏"伴奏逐样本不变"？

只给判断和具体行号。不确定的地方说"不确定"，不要为了完整而编。

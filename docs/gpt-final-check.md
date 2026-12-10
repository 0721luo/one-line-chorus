# 终检：采样率统一之后，还有没有同类不一致？

仓库 `D:\timelydocument\hust_haikerson\jamroom-oneline`，只读。

## 刚发生了什么

你上一轮指出"音源是 22.05kHz，缓存却按 44.1kHz 处理，入口没有重采样"——确认成立：

- 伴奏由 Demucs 分离得到，是 **44.1kHz**；`run-song` 把 `SR = accWav.sampleRate` 一路传下去；
- 人声源都是 **22.05kHz** 的 wav，之前**没有重采样**就按 44.1kHz 送进分析；
- 实测同一段 2 秒片段：按 44100 分析 22050 的样本 → f0 = 476.7Hz（真值 222.0Hz），视为时长 1.00s（真值 2.00s）。**基频虚高 2.15 倍、时长一半。**

已修：
1. `run-song.mjs` 音源入口先 `resample(样本, 真实采样率, 目标采样率)`；
2. 候选缓存键改为 `路径|mtime|源采样率->目标采样率|units-v2`（原来缓存键不含这个信息，改完仍然命中旧缓存，改动看起来无效）；
3. `vocoder2.mjs` 的分析窗按采样率等比缩放（`setFrameForRate`，44.1k → 2048/512），
   因为 `FRAME=1024/HOP=256` 是给 22.05k 定的，44.1k 下频率分辨率减半、帧数 4 倍。

修完后：音色 0.373→0.321、音高 3.35→2.15 音分、复用 2→0、耗时 59→48s。7 条回归 + 门禁全通过。

## 请只回答这几件事

1. **还有没有同类的"两端单位/采样率不一致"没被发现？** 请把整条链路上所有跨越
   "不同采样率 / 不同帧率 / 不同时间单位（秒 vs 样本 vs hop 索引）"的地方列出来，
   逐个判断是否一致。重点看：
   - `run-song.mjs`：`SR` 的来源与每个使用者；`transcribe()` 的 hop 与 `charNotes` 的秒数；
   - `fill-notes.mjs`：`noteDurRange`、`targets.durSec`、`srcDur`、`stretch` 的单位；
   - `replace-vocal.mjs`：`collectSyllables` 的 `spanMin/spanMax`（秒）与 `startSample/endSample`（样本）；
   - `vocoder2.mjs`：`setFrameForRate` 之后，`voicedMask`/`f0Frames` 的帧索引是否仍与 `FRAME/HOP` 匹配
     （这两个数组是 `analyze.mjs` 用 **1024/256** 固定尺寸算出来的！）。
2. **第 1 条里最后那个括号是我最担心的**：`unitFeatures()` 始终用 1024/256 出 `f0Frames` 和 `voicedMask`，
   而 `resynthesize2` 现在在 44.1k 下用 2048/512。这两个数组的索引是否还对得上？
   如果对不上，影响是什么、该怎么修？
3. `setFrameForRate` 用模块级可变变量（沿用文件里已有的 `_sr` 写法）有什么实际风险？
4. 就"只改音高、尽可能保持音色"，现在还剩哪**一处**最值得改？

只给判断和具体行号，不要复述背景。

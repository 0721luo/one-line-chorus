# 代码审查请求（第二轮迭代后）

## 背景

仓库 `D:\timelydocument\hust_haikerson\jamroom-oneline`，只读审查。
这是"只替换人声、伴奏逐样本不变"的后端。核心合成器是源-滤波重合成 `src/core/voice/vocoder2.mjs`。

## 这一轮改了哪些地方（请重点看这些）

1. **`src/core/voice/levels.mjs`（新增）**
   把限幅从 `fill-notes.mjs` 抽出来与 `replace-vocal.mjs` 共用。
   `safeVocalGain(accomp, vocal, sampleRate, limit, windowMs)` 返回逐样本增益：
   先算每样本允许的最大增益，再做滑动最小值（前瞻）+ 一阶回落（15ms）。
   起因：全曲单值增益在伴奏峰值 0.9939 > 上限 0.98 时把整首人声乘成 0。

2. **`src/core/voice/vocoder2.mjs`**
   - `planTimeline()` 的段长分配：原来"前几段各自四舍五入、最后一段吃掉全部误差"，
     前面向上取整累积会让最后一段拿到负长度，产生 `outStart > outEnd`。改成整数分配 + 从最长段加减。
   - 帧 F0 索引：`si = floor((srcCenter - FRAME/2) / HOP)`（原来少了 `-FRAME/2`，错位约两帧）。
   - 噪声支路加 `opts.noiseScale`（默认 1）。
   - 短输入保护：`x.length < FRAME + HOP` 直接拒绝（原来返回 ok:true 但输出 NaN）。

3. **`src/core/fill-notes.mjs`**
   - 改用 `voice/levels.mjs` 的限幅。
   - `contour` 指标写进报告（相邻音程与原曲的偏差）。
   - 八度选择：逐音在 {0,±12,±24} 里选，打分第一权重是音程保持。
   - 渲染救援按音程误差给 ±12 排序（原来固定先试 +12）。
   - 候选池不足时写 `poolShortage` 告警。

4. **`src/core/replace-vocal.mjs`**
   - 过载分支 `g = 0.95/pk` 改为 `safeVocalGain`。

5. **`src/spike/check-timbre-gate.mjs`（新增）**
   把三条回归合成超限量 `V = max(最大谐波距离/14−1, Y3中位/3−1, Y3单字/6−1, (max(25,输入HNR−7)−输出HNR)/7)`。
   要求四项**全部可测**否则判失败（早先过滤掉不可测项会误放行）。

6. **`src/spike/run-song.mjs`**
   拿不到歌词时，把相邻音符按"间隔<35ms 且音高差≤2 半音、合并后≤0.45s"合并成音节位置。

## 请重点回答

1. `safeVocalGain` 的实现有没有问题？特别是：
   - 滑动最小值的队列实现是否正确（`dq`/`head`/`tail` 的用法）；
   - 回落系数 `rel = exp(-1/(15ms×sr))` 的语义是否如注释所说；
   - 在 `vocal` 全零、`accomp` 含 NaN、长度不等的情况下会不会出错。
2. `planTimeline` 新的整数分配循环：`while (sum !== targetOut && guard < 100000)` 会不会死循环或过慢？
   极端情况下（段很多、`voicedOut` 很小时）行为如何？
3. 帧 F0 索引改成 `floor((srcCenter − FRAME/2)/HOP)` 后，与 `frameMag(xa, srcStart)` 实际取的窗
   是否真正对齐？`srcStart` 是 `round(srcCenter − FRAME/2)`，两者用了 `round` 和 `floor`，会不会错一帧？
4. `fill-notes.mjs` 里 `contour` 统计用 `rows.find(x => x.note === i)`，在 196 个位置上是 O(n²)，
   有没有更稳的写法？另外渲染救援后 `rows[].target` 用的是救援**前**的 `hz`，
   而音频用的是救援后的 `hz2`——这是否会让 `contour` 报告失真？
5. `check-timbre-gate.mjs` 的 V 公式：各项权重（14/3/6/7）是否合理？有没有更合适的合成方式？

只读审查，不要改文件。给出具体行号与理由，不要复述背景。

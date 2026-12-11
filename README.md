# one-line chorus（一句话合唱团）

把"同一句话"的人声切成音节，按音高重新匹配到一条目标旋律上，变调、拼接、调音，生成一首短歌。

零依赖 Node.js（≥20）音频后端，无前端。

## 它能做什么

- **匹配**：按字序把目标旋律的每个音分配到某个人的某个音节（硬过滤 + 分支限界 + 覆盖约束 + 音色可行性探针）。
- **变调**：Vocaloid 式源-滤波器重合成（真包络 + 谐波激励 + 逐样本连续相位），**清辅音原样拷贝、只重合成浊音**。
- **降噪**：MMSE-STSA 短时谱估计 + 判决引导先验 SNR + 直通判定。
- **分离**：相干稳态背景扣除 + f0 引导梳状掩码 + 伴奏证据闸门（干净输入直通）。
- **验证**：音高（YIN + 周期估计交叉核对 + 八度消歧）、HNR、拼接差分比、响度、峰值/直流、成品一致性、参考距离、起音谱形、字间谷、爆破定位。

## 目录

```
src/core/voice/   dsp.js pitch.js pitch2.mjs octave.mjs vocoder2.mjs synth.mjs
                  formants.mjs psola.mjs psola2.mjs formantvoc.mjs levels.mjs balance.mjs
                  denoise.mjs separate.mjs
src/core/         analyze.mjs fill-notes.mjs replace-vocal.mjs tune.mjs
                  formant.mjs aligner.mjs match.mjs render.mjs timbre.mjs
src/spike/        run-song.mjs              端到端成品（下面第 3 步）
                  audit-song.mjs            成品体检与成品级门禁
                  compare-engines.mjs       引擎对照（源-滤波 vs PSOLA）
                  check-timbre-gate.mjs     合并音色门禁
                  run-match / spectral-check / check-onset / check-denoise
                  check-denoise-d4 / check-separate / check-transcribe
                  bench-shift / sweep-vocoder / sweep-noise
docs/             各轮 GPT 审查简报与验收记录
task-logs/        每轮任务日志（含被否掉的方案与原因）
```

## 快速开始

### 1) 一键出成品（最常用）

```bash
node src/spike/run-song.mjs \
  --song  samples/tigers/BV1BUCwz8Ee6-22k.wav \
  --voice samples/tigers/voice-a.wav,samples/tigers/voice-b.wav \
  --out final
```

产物在 `output/song/`：`final.wav`（成品）、`-vocal.wav`（换上去的人声总线）、
`-accomp.wav`（伴奏总线）、`final.json`（全部指标）。

交付用的三条命令（人声源数量不同，音色与音量平衡都按原曲算）：

```bash
# 第一首：4 个音源
node src/spike/run-song.mjs --song samples/tigers/BV1BUCwz8Ee6-22k.wav \
  --voice samples/tigers/voice-a.wav,samples/tigers/voice-b.wav,samples/tigers/voice-c.wav,samples/tigers/voice-d.wav --out final
# 第二首：4 个音源
node src/spike/run-song.mjs --song samples/tigers/BV1df4y1R7uw-22k.wav \
  --voice samples/tigers/voice-a.wav,samples/tigers/voice-b.wav,samples/tigers/voice-c.wav,samples/tigers/voice-d.wav --out song2
# 第三首：6 个音源
node src/spike/run-song.mjs --song samples/tigers/BV1BndAYHEjg-22k.wav \
  --voice samples/tigers/voice-a.wav,samples/tigers/voice-b.wav,samples/tigers/voice-c.wav,samples/tigers/voice-d.wav,samples/tigers/voice-e.wav,samples/tigers/voice-f.wav --out song3
```

**伴奏总线与分离结果逐样本完全相同**——这是这个功能的硬约束，可以直接拿文件比对
（`audit-song` 会同时检查"伴奏与干声一致"和"人声+伴奏=成品"两条）。

**润色层的默认值**：整曲入口（`run-song` → `fill-notes`）显式传压缩 2:1、混响干湿 0.92/0.08、
衰减 0.9s；`tuneStem` 自身的缺省参数仍是 4:1 / 0.88/0.12 / 1.2s（向后兼容别人的直接调用），
所以**直接调 `tuneStem` 得到的音色会比整曲入口更"重"**，需要一致就显式传参。

常用开关（默认值保证与之前一致，只在你要"最大保真"或调试时用）：

| 开关 | 作用 |
|---|---|
| `--noalign` | 不用强制对齐，走启发式切分（音源少时可能凑不够候选） |
| `--noreverb` / `--nocompress` / `--nopresence` | 依次关掉润色链的混响 / 压缩 / 4.24kHz 凹陷 |
| `--stretchcost N` | 伸缩超出 0.8~1.2 的惩罚强度（越大越坚持天然时值，但音色会变差） |
| `--candidates N` | 每个音源的候选扫描上限（越大越少复用，但越慢） |
| `--srctimbre N` | 音源谱一致性惩罚（默认 8；设 0 退回旧行为：相邻跳变 1.7~2.0dB、换源率 61%~83%；15 能让跳变更低，但变速越界会从 22% 涨到 46%） |

### 2) 回归与验收

```bash
node src/spike/run-match.mjs          # 匹配 + 变调
node src/spike/spectral-check.mjs     # 谱形（同时生成 metrics.json）
node src/spike/check-onset.mjs        # 合成：起音谱形 / 字间谷 / 爆破定位
node src/spike/check-denoise.mjs      # 降噪：D1~D7
node src/spike/check-denoise-d4.mjs   # 降噪：辅音保留
node src/spike/check-separate.mjs     # 分离：S1~S4
node src/spike/check-transcribe.mjs   # 扒谱：±1 半音匹配率
node src/spike/check-timbre-gate.mjs  # 合并音色门禁（需要先跑 spectral-check）
```

### 2b) 成品体检（成品级门禁）

```bash
node src/spike/audit-song.mjs final song2 song3 --check
```

它直接读**落盘文件**（成品 / 人声总线 / 伴奏总线 / 分离干声），不信任 `run-song` 的内联自检，检查九项：
伴奏逐样本相同、**三轨可加性**（人声+伴奏=成品，防 PCM 削顶）、音量比（相对原曲）、音高中位、
音色中位、移调越界、润色增量、峰值、无原唱场景的双门限（比例 ≤−6dB 且人声占两轨能量 ≤20%）。
`--check` 不达标时退出码为 1。

> 成品级门禁与 `check-timbre-gate` 是两个不同的网：后者只覆盖 `run-match` 那条合成通路，
> 前者才覆盖三首成品的 `fill-notes` 通路（八度折叠、裁剪、电平、润色、逐样本限幅）。

### 3) 音色对照实验

```bash
node src/spike/compare-engines.mjs --n 5   # 本引擎 vs TD-PSOLA，同一批片段
```

## 音色指标怎么读

变形的目标只有一条：**只改音高，尽最大可能保持原音色**。所以有四层指标，互相不能替代：

| 指标 | 位置 | 看什么 |
|---|---|---|
| `timbre` | 报告 | **逐音节**：成品音节 vs 它自己的源音节的谱包络距离。中位 0.26 左右 |
| `balance` | 报告 | **人声/伴奏比**：逐 50ms 帧取比、活跃帧中位（dB）。目标值来自原曲干声的实测比，闭环修正后写到 `achievedDb` |
| `polishDeltaDb` | 报告 | 润色链（EQ/压缩/混响）逐帧改了多少（dB 中位/P90）。**其中混响与压缩占大头**；第 2 轮把压缩降到 2:1、混响干湿降到 0.92/0.08 后，三首中位是 0.84/1.84/0.91dB |
| `polishDelta` | 报告 | 旧的单帧口径，留作对照。干湿声对齐稍差时它会失真，**判断一律看 `polishDeltaDb`** |
| `ltas` | 报告 | **整体**：成品人声 vs 输入人声池的长时平均谱（RMSE/倾斜/相关）。受音高变化混淆，只看相关度 |
| `sourceConsistency` | 报告 | **跨音节**：相邻音节来自不同录音时谱特征的跳变（dB）与换源率。第 3 轮加同源优先后为 0.51/0.66/0.90dB、换源率 34%/43%/65% |
| 门禁 `V` | `output/timbre-gate.json` | 谐波距离 / Y3 元音中位 / Y3 单字 / HNR 降幅，四项必须全部可测，任一项超限即失败 |
| 成品门禁 | `audit-song --check` | 八项成品级断言（见上），覆盖 `check-timbre-gate` 结构上测不到的 `fill-notes` 通路 |

关键经验（都是实测踩出来的）：

- **`ratio=1` 那一档的距离 = "分析-重合成本身的代价"**，不是变调损伤，要先减掉它再看变调增量。
  当前这条恒等代价是 **0.266**；整条曲线（−12 到 +12 半音）落在 0.25~0.31，
  升降调已基本对称（最差 +0.046 vs +0.031；改前是 +0.138 vs +0.016）；
  这件事很反直觉：在一组较杂的 4 段素材上，变调 ×1.0→×1.5 只从 0.262 变到 0.261
  （看起来"变调无损"）；换到 6 段干净浊音素材上，恒等代价降到 0.076，
  变调增量立刻显形——×1.33/×1.5 涨到 0.168/0.150，**翻了一倍**。
  **换片段集能反转结论**，所以要判变调代价，必须在干净浊音片段上看增量；
- **"每个音节都对"不等于"整串像一个人"**。流水线从多个录音里挑片段，
  实测相邻音节有 61%~83% 来自不同音源；给谱上离群的音源加选材惩罚后，
  相邻源谱跳变从 1.7~2.0dB 压到 0.3~1.0dB、换源率降到 23%~72%，
  而逐音节音色基本持平、音高只 +0.5 音分；
- **这个惩罚的强度别取中间值**：系数 1 反而比 0 更差（音色和音高都退化），
  因为惩罚太弱只打乱选材、又不足以把选材压到一致的那一簇；15 才是全面占优的点；
- 比较引擎必须固定"浊音占比"：清音是 1:1 拷贝，占比越低整段距离越好看，数字不可比；
- 单段基准噪声约 ±10%，结论要跑多段；**片段长度也会反转结论**
  （1 秒窗和音节窗对同一个改动的判断相反），要按真实渲染尺度取片段；
- 判"整体保真"看 `ltas`，判"跨音节连续"看 `sourceConsistency`，
  判"这次变形对不对"看门禁，判"每一刀像不像"看 `timbre`。

> 设计与 WORLD / PSOLA / phase vocoder 的对应关系、以及为什么不用现成 WORLD：见 [docs/DESIGN-pitch-shift.md](docs/DESIGN-pitch-shift.md)。

## 当前结果（三首真实音源，同一套代码，默认参数）

| | 第一首 | 第二首 | 第三首（原曲无可替换人声） |
|---|---|---|---|
| 音符填入 | 138/138 | 136/136 | 190/190 |
| 复用同一段源音频 | 0 | 0 | 0 |
| 音高误差中位 | 1.20 音分 | 1.26 音分 | 2.76 音分 |
| 端到端音色中位 | 0.260 | 0.257 | 0.309 |
| 相邻源谱跳变 | 0.51dB | 0.66dB | 0.90dB |
| 换源率 | 34% | 43% | 65% |
| 伸缩越界（0.8~1.2 之外） | 45/138（33%） | 60/136（44%） | 4/190（2%） |
| 润色增量（逐帧 dB 中位） | 0.841 | 1.836 | 0.910 |
| 音量比 原曲 → 成品 | 16.07 → 16.07dB | 0.22 → 0.04dB | 回退：−13.4dB、占比 20% |
| 非预期轮廓失真 | 0 | 0 | 0 |
| 伴奏与分离结果 | 逐样本相同 | 逐样本相同 | 逐样本相同 |

既有 8 条回归（含音色门禁 V = −0.198）与成品门禁 `audit-song --check` 三首全部通过。
热缓存下单首 27~33 秒；冷缓存（`units` 缓存为空）约 4~5 分钟，时间基本都花在候选扫描上。

第二首的整体相关度偏低（0.86）是**音高**造成的、不是音色：它的目标旋律中位 369Hz，
另两首是 250 / 303Hz，所以成品在 80–300Hz 本来就不该有能量。这也是 `ltas` 只能当辅助判据的原因。

### 音量平衡怎么定

**目标不是拍一个固定倍数，而是"和原曲一个比例"**：把原曲分离出的 vocal / accomp 干声按 50ms 帧算比值，
取人声活跃帧的中位（dB），把这个值作为目标；渲染完人声总线、过完润色后**闭环修正一次**
（只做线性缩放并重做逐样本限幅，不重跑合成），三首实测偏差 0.00 / −0.17dB。

原曲本身没有可替换人声时（判据：人声干声占混音能量 <0.1% **且** 50ms 帧 P95 <−50dBFS），
按原曲比例会把成品人声压到听不见，于是回退到"人声比伴奏低 6dB"+ 整曲人声占两轨能量 ≤20%，
并在报告里写 `balanceWarning`。第三首就是这种情况：它的 Demucs 人声干声只占源能量 0.00%，
那 190 个音符是从分离残留里扒出来的——成品能听，但它不是"换原唱"，是"在没有原唱的歌里加唱"。

### 本次交付明确未验证的两项

- **盲听**：所有结论都来自客观指标（音高 / 音色 / 音量比 / 跨音节一致性 / 两道门禁），
  没有人耳试听记录。短音节接缝、辅音清晰度、局部抢伴奏这类问题只能靠听，指标覆盖不到；
- **第三首的旋律正确性**：它没有可靠原唱，190 个音符来自分离残留，
  "音高走向是否与原唱一致"无从校验，只能保证"可听、比例合理、指标达标"。

## 已知边界

- 整段都是连续噪声、找不到 3 个以上语音活跃段的素材仍然无解；
- **原曲没有人声时只能"加唱"**：判据是人声干声占混音能量 <0.1% 且 50ms 帧 P95 <−50dBFS，
  满足则回退到固定比例并告警。这时音符是从分离残留里扒的，成品不再是"换原唱"（第三首即此情况）；
- **伴奏本身峰值超过限幅上限时**，成品峰值只能跟着伴奏走（实测第二首伴奏 0.9939），
  报告里会写 `accompanimentOverLimit`，成品门禁对峰值项豁免；
- **音符时间线超出伴奏长度时**，越界的音会被显式丢弃并计入 `beyondAccompaniment`，
  全部越界则直接返回 `NOTHING_TO_FILL`；**所有位置都渲染失败时**返回 `ALL_POSITIONS_FAILED`
  且不写成品（不会出现"报告说填了、成品却是静音"）；
- 变速超出 0.8~1.2 倍的音节占 33% / 44% / 2%——这是"宁可变速也不换一段更差的音节"的结果，
  实测加严变速惩罚会让音色变差（见 task-log 第十八节），第 3 轮的同源优先反而把它降到了 45/60/4；
- **音源一致性有天花板，而且和上面的变速约束互相抢候选**：把一致性惩罚压到 15 能让
  相邻源谱跳变降到 0.34dB，但变速越界会从 22% 涨到 46%。现在改用"同源候选优先"
  （间隔 <0.15s、片段没用过、伸缩 0.8~1.2、移调 ≤ 上限、最多加试 2 个，失败即退回），
  跳变 0.51/0.66/0.90dB、换源率 34/43/65%，且**没有**牺牲音高与变速；
- f0 低于 125Hz 的低音人声不被跟踪；44.1kHz 素材上 YIN 的结构下限是 86.3Hz
  （`44100/511`）。低音目标靠"YIN 锁 2×f0 + 奇次谐波消歧折回"恢复，但精度会掉一个量级：
  第三首 20 个低于 86Hz 的音高误差中位 11 音分，全曲是 2.8；
- 门禁的四项素材是 22.05kHz，而 22.05kHz 下合成窗恰好等于分析网格，
  **凡"把合成网格当分析网格用"的错位 bug 它结构上测不出来**。现在补了一条
  "22.05kHz 必须取 1024/256"的不变量检查兜住窗长，但网格换算的正确性
  仍要靠整首成品指标把关；成品级门禁 `audit-song` 覆盖的是 `fill-notes` 那条通路，
  它与 `check-timbre-gate` 不能互相替代。

## 许可

仅供学习与实验使用；音源版权归原作者。
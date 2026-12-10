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
                  formants.mjs psola.mjs psola2.mjs formantvoc.mjs levels.mjs
                  denoise.mjs separate.mjs
src/core/         analyze.mjs fill-notes.mjs replace-vocal.mjs tune.mjs
                  formant.mjs aligner.mjs match.mjs render.mjs timbre.mjs
src/spike/        run-song.mjs              端到端成品（下面第 3 步）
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

**伴奏总线与分离结果逐样本完全相同**——这是这个功能的硬约束，可以直接拿文件比对。

常用开关（默认值保证与之前一致，只在你要"最大保真"或调试时用）：

| 开关 | 作用 |
|---|---|
| `--noalign` | 不用强制对齐，走启发式切分（音源少时可能凑不够候选） |
| `--noreverb` / `--nocompress` / `--nopresence` | 依次关掉润色链的混响 / 压缩 / 4.24kHz 凹陷 |
| `--stretchcost N` | 伸缩超出 0.8~1.2 的惩罚强度（越大越坚持天然时值，但音色会变差） |
| `--candidates N` | 每个音源的候选扫描上限（越大越少复用，但越慢） |
| `--srctimbre N` | 音源谱一致性惩罚（默认 15；设 0 退回旧行为：相邻跳变 1.7~2.0dB、换源率 61%~83%） |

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

### 3) 音色对照实验

```bash
node src/spike/compare-engines.mjs --n 5   # 本引擎 vs TD-PSOLA，同一批片段
```

## 音色指标怎么读

变形的目标只有一条：**只改音高，尽最大可能保持原音色**。所以有四层指标，互相不能替代：

| 指标 | 位置 | 看什么 |
|---|---|---|
| `timbre` | 报告 | **逐音节**：成品音节 vs 它自己的源音节的谱包络距离。中位 0.28 左右 |
| `polishDelta` | 报告 | 润色链（EQ/压缩/混响）又改了多少。非单调，别拿它做趋势判断 |
| `ltas` | 报告 | **整体**：成品人声 vs 输入人声池的长时平均谱（RMSE/倾斜/相关）。受音高变化混淆，只看相关度 |
| `sourceConsistency` | 报告 | **跨音节**：相邻音节来自不同录音时谱特征的跳变（dB）与换源率 |
| 门禁 `V` | `output/timbre-gate.json` | 谐波距离 / Y3 元音中位 / Y3 单字 / HNR 降幅，四项必须全部可测，任一项超限即失败 |

关键经验（都是实测踩出来的）：

- **`ratio=1` 那一档的距离 = "分析-重合成本身的代价"**，不是变调损伤。
  变调 ×1.0→×1.5 只从 0.263 变到 0.265，**变调本身几乎不损音色**；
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

## 当前结果（三首真实音源，同一套代码）

| | 第一首 | 第二首 | 第三首 |
|---|---|---|---|
| 音符填入 | 138/138 | 136/136 | 190/190 |
| 复用同一段源音频 | 0 | 0 | 0 |
| 音高误差中位 | 0.95 音分 | 1.00 音分 | 2.26 音分 |
| 端到端音色中位 | 0.266 | 0.286 | 0.319 |
| 相邻源谱跳变 | 0.70dB | 0.47dB | 1.06dB |
| 伸缩越界（0.8~1.2 之外） | 33% | 56% | 2% |
| 润色增量 | 0.456 | 0.978 | 0.306 |
| 非预期轮廓失真 | 0 | 0 | 0 |
| 伴奏与分离结果 | 逐样本相同 | 逐样本相同 | 逐样本相同 |

既有 7 条回归 + 门禁（V = −0.029）全部通过。

第二首的整体相关度偏低（0.85）是**音高**造成的、不是音色：它的目标旋律中位 369Hz，
另两首是 250 / 303Hz，所以成品在 80–300Hz 本来就不该有能量。这也是 `ltas` 只能当辅助判据的原因。

## 已知边界

- 整段都是连续噪声、找不到 3 个以上语音活跃段的素材仍然无解；
- **近乎纯伴奏的原曲**会被识别出来并告警（实测第四首可唱部分只占 1.1%，全曲只转出 6 个音）；
- **伴奏本身峰值超过限幅上限时**，成品峰值只能跟着伴奏走（实测第二首伴奏 0.9939），
  报告里会写 `accompanimentOverLimit`；
- **音符时间线超出伴奏长度时**，越界的音会被显式丢弃并计入 `beyondAccompaniment`，
  全部越界则直接返回 `NOTHING_TO_FILL`——不会出现"报告说填了、成品却是静音"；
- 变速超出 0.8~1.2 倍的音节约占 30~50%——这是"宁可变速也不换一段更差的音节"的结果，
  实测加严变速惩罚会让音色变差（见 task-log 第十八节）；
- **音源一致性有天花板，而且和上面的变速约束互相抢候选**：把一致性惩罚压到 15 能让
  相邻源谱跳变降到 0.34dB，但变速越界会从 22% 涨到 46%（可选音源变少，只能靠拉伸凑时值）。
  默认取 8 是折中。另外**只有两个音源时这个惩罚自动失效**（两源偏差必然相等），
  要真正改善一致性只能扩素材池；
- f0 低于 125Hz 的低音人声不被跟踪；48/96kHz 素材上 YIN 的固定 1024 点窗
  最低只能测到约 94/188Hz；
- 门禁的四项素材是 22.05kHz，而 22.05kHz 下合成窗恰好等于分析网格，
  **凡"把合成网格当分析网格用"的错位 bug 它结构上测不出来**。现在补了一条
  "22.05kHz 必须取 1024/256"的不变量检查兜住窗长，但网格换算的正确性
  仍要靠整首成品指标把关。

## 许可

仅供学习与实验使用；音源版权归原作者。
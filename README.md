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
                  formants.mjs psola.js psola2.mjs denoise.mjs separate.mjs
src/core/         analyze.mjs match.mjs tune.mjs render.mjs timbre.mjs
src/spike/        build-test / run-match / spectral-check / check-onset
                  check-denoise / check-separate / run-web / run-testset / fetch-testset
docs/             算法说明.md 验收标准-第3轮.md 算法日志-*.md 测试数据清单.json
task-logs/        任务日志
```

## 快速开始

```bash
# 1) 合成素材上的回归（音高/拼接/响度/成品一致性/音色）
node src/spike/build-test.mjs
node src/spike/run-match.mjs
node src/spike/spectral-check.mjs

# 2) 三类算法的专项验收
node src/spike/check-onset.mjs      # 合成：起音谱形 / 字间谷 / 爆破定位 / 音高补报
node src/spike/check-denoise.mjs    # 降噪：D1~D7
node src/spike/check-denoise-d4.mjs # 降噪：辅音保留（CVR + 擦音谱形）
node src/spike/check-separate-s2.mjs  # 分离：真实立体声素材 A/B
node src/spike/check-separate.mjs   # 分离：S1~S4

# 3) 真实音源端到端
node src/spike/fetch-testset.mjs    # 下载并切分测试集（需要 yt-dlp/ffmpeg）
node src/spike/run-testset.mjs      # 每条素材生成一首歌 → output/web2/
```

## 当前结果

| 类别 | 指标 | 结果 | 判据 |
|---|---|---|---|
| 合成 | 音高中位 / 八度错率 | 0.1~0.9 音分 / 0% | ≤10 音分 / ≤5% |
| 合成 | 元音段 2–6kHz 距源 | 中位 1.25dB / 最大 4.81dB | ≤3 / ≤6dB |
| 合成 | 字间能量谷 | 8 个界全部 ≥150ms 达标 | ≥15dB / ≥20ms |
| 合成 | 爆破定位 | 漏检 0、误检 0、最大 1.4ms | ≤10ms |
| 合成 | 参考距离 | 0.74~4.62dB | ≤11.8dB |
| 降噪 | 干净直通 SI-SDR | 58.31dB（零延迟、等长） | ≥30dB |
| 降噪 | 白噪 5/0/−5dB 提升 | +6.17 / +6.35 / +5.96dB | ≥+3/+2/+1 |
| 降噪 | 粉噪 5/0/−5dB 提升 | +3.60 / +3.28 / +1.23dB | ≥+2/+1/+0.5 |
| 分离 | 标准混合 SI-SDR | 8.19~11.35dB | ≥+3dB |
| 分离 | 干净人声误伤 | 4 条全部直通，辅音保留 0.0dB | ≥25dB |
| 分离 | 吞吐 | 60s 音频 5.88s（10.2× 实时） | ≤60s |

**端到端产物**：`output/web2/` 下 **6 首歌**（干净访谈 ×2、嘈杂街头 ×3、带伴奏演唱 ×1），音高误差中位 0.41~2.16 音分。嘈杂短句素材走「短语模式」（音节可来自不同短句）。

详细数学原理见 [docs/算法说明.md](docs/算法说明.md)，每轮优化过程见 `docs/算法日志-*.md`。

## 已知边界

- 整段都是连续噪声、找不到 3 个以上语音活跃段的素材仍然无解；
- 真实演唱素材上分离只部分生效（6/12 直通）；宽立体声街采 2/3 段 HNR 提升 ≥1dB，但 f0 连续性不改善；中置线索实测无增益；
- 现有立体声素材是双单声道，中置提取线索无效；
- f0 低于 125Hz 的低音人声不被跟踪；
- 辅音段样本量不足（8 个字里只有 1 个有可测的清音起音）。

## 许可

仅供学习与实验使用；音源版权归原作者。
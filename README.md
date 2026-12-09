# one-line chorus（一句话合唱团）

把多条"同一句话"的录音，按音高拆成音节单元，重新匹配到一条目标旋律上，变调、拼接、调音，生成一首短歌。

零依赖 Node.js（≥20）音频后端，无前端。

## 它能做什么

- **匹配**：按字序把目标旋律的每个音，分配到某个人的某个音节（硬过滤 + 分支限界 + 覆盖约束）。
- **变调**：Vocaloid 式源-滤波器重合成（倒谱包络 + 谐波激励 + 逐样本连续相位），保留共振峰。
- **拼装**：核心段 + 前后余量的时间契约，字间留出真实停顿。
- **验证**：音高（YIN + 周期估计交叉核对）、HNR、拼接差分比、响度、峰值/直流、成品一致性、参考距离。

## 目录

```
src/core/voice/   dsp.js pitch.js psola.js psola2.mjs vocoder.mjs vocoder2.mjs synth.mjs formants.mjs
src/core/         analyze.mjs match.mjs tune.mjs render.mjs
src/spike/        build-test / run-match / spectral-check / verify-web / run-web / run-web-auto / check-*
docs/             方案、验收报告、审计记录
task-logs/        任务日志
```

## 快速开始

```bash
# 1) 合成素材上的回归（音高/拼接/响度/成品一致性）
node src/spike/build-test.mjs
node src/spike/run-match.mjs
node src/spike/spectral-check.mjs

# 2) 真实人声（B 站音源切段）
node src/spike/run-web.mjs

# 3) 任意访谈录音自动生成一首
node src/spike/run-web-auto.mjs <名字> samples/web/<名字>-22k.wav
```

需要音源时可用 `yt-dlp` + `ffmpeg` 下载并转成 22050Hz 单声道。

## 当前结果

- 合成素材：音高 ≤0.7 音分、HNR 下降 ≤6.3dB、拼接 1.75、响度极差 0.00dB、成品一致性 1.6~1.8。
- 真实人声（B 站 BV1RGkDzsEt7）：8 音节音高误差 0~0.7 音分、零校正。
- 访谈音源 ×2：各生成一首，音高误差中位 0.2~0.3 音分。

## 已知限制

- 音源含伴奏时无法分离，结果是"对含伴奏片段的重合成"。
- 吐字清晰度仍在改进：清辅音支路电平已标定（43.9dB → 0.1dB），但起音谱形与源仍有差距。
- 自动切分对连续语音不稳定，真实验证用手工边界。

## 许可

仅供学习与实验使用；音源版权归原作者。

## 嘈杂环境

- 噪声门：`src/core/voice/denoise.mjs`（20ms 包络 + 分位噪声底 + 平滑衰减），用于压字间噪声；
- 5dB 白噪下合成仍稳定（音高 0.4 音分），HNR 18.3→15.7dB；
- 频谱减法实验在 0~5dB 下反而损害 SI-SDR，已回退，详见 `docs/嘈杂环境-测试.md`。

## 产物

| 文件 | 说明 |
|---|---|
| output/web/final-real.wav | 真实人声成品（B 站演唱片段） |
| output/web/song-BV1tsCFzMEqc.wav | 访谈音源 A |
| output/web/song-BV1XtChziEJY.wav | 访谈音源 B |
| output/web/final-noisy.wav | 5dB 白噪输入，不降噪 |
| output/web/final-noisy-gate.wav | 5dB 白噪输入 + 噪声门 |
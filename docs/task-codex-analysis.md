# 数据分析任务：匹配与调音链路的指标诊断（GPT-6.1-SOL-HIGH）

你是独立数据分析员。**只读**：可以读文件、可以用 `node` 跑只读分析脚本；不得修改任何文件、不得写输出。

## 项目与背景

目录：`D:\timelydocument\hust_haikerson\jamroom-oneline`

零依赖 Node 音频项目。目标：把"同一句话"的多条录音按音高匹配到旋律每个音，变调后拼接，并用频谱指标证明"调准且不改变音色"。

当前链路（已跑通）：
- `src/core/analyze.mjs`：切分 + 单元特征（YIN 逐帧 f0、LPC 共振峰、LTAS）
- `src/core/match.mjs`：按字序硬过滤 + 分支限界匹配
- `src/core/voice/vocoder.mjs`：Vocaloid 式重合成（倒谱包络 + 谐波激励 + 相位累积 + 电平对齐）
- `src/core/tune.mjs`：逐音节变调 + 最多 2 次音准校正
- `src/core/render.mjs`：时间轴拼装 + 伴奏 + 限幅
- `src/spike/build-test.mjs`：合成测试素材（加法合成元音、4 条移调 take、5 组对照）
- `src/spike/run-match.mjs`：端到端 CLI
- `src/spike/spectral-check.mjs`：A/B 两段指标 + 对照校准

## 现有数据

- `output/match-tune/report.json`、`output/match-tune/metrics.json`、`output/match-tune/{final.wav, stems/*.wav}`
- `samples/test/{truth.json, controls.json, takes/*.wav, controls/*.wav}`

当前结果摘要：
- 音高：全部 ≤7 音分（YIN 主测），交叉核对 ≤25 音分 → 通过
- 谐波包络距离：成品音节 6.5~13.2dB；对照 correct 4.7dB、formant-shift 15.8dB、wrong-pitch 19.7dB
- HNR：源 33dB → 输出 12~26dB（下降 13~19dB）
- 响度极差 9.3dB（代码里每个音节 RMS 归一到 -18dBFS，理论上应 ≈0dB）
- 边界差分比 121（阈值 41）

## 请回答（要数值证据，不要泛泛而谈）

1. **包络指标是否成立**：`spectral-check.mjs` 的 `harmonicEnvelope` 用"第 h 次谐波附近峰值"插值成 200~3200Hz 的 24 点网格，去均值后比 RMS。这个估计对 f0 误差、谐波稀疏、插值方式有多敏感？为什么 correct 对照只有 4.7dB，而成品音节有 6.5~13.2dB——是合成真的改了声学，还是估计/对齐的问题？请用源与输出的谐波包络直接算一遍给我看。
2. **共振峰到底有没有保持**：对同一源单元，比较源、vocoder 输出（+2 / +5 半音）的 F1~F3（LPC 或谐波包络峰值），给出数值；判断 vocoder 是否真的保持共振峰。
3. **HNR 下降 13~19dB 是真是假**：是合成产生了幅度调制/相位问题，还是 HNR 的测量窗口不合适？请分别在稳定浊音段、去掉首尾 30ms、单帧级别复算。
4. **响度极差 9.3dB**：`tune.mjs` 的 `normalize` 按 RMS 归一到 -18dBFS，为什么成品 core 的 RMS 仍有 9.3dB 差异？请读 `tune.mjs`/`run-match.mjs`/`wave` 写出具体原因。
5. **下一步最小改动清单**：按优先级给出（≤10 条），明确哪些指标该弃用、哪些该替换、哪些该改合成器；每条给出可执行的验证方式。

## 输出格式

- 结论（一段话）
- 证据（每问 1~3 条，带具体数值与文件/行号）
- 建议清单（P0/P1/P2，每条一句可执行动作 + 验证方式）
- 不要复述项目背景，只给分析

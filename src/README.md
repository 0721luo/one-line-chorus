# src/README.md —— 实现说明

> 仓库根 `README.md` 是"怎么跑起来"；本文是"里面怎么实现的"。
> 产品文档在 `product/`，实施计划在 `plan.md`。

## 一、整体数据流

```
歌曲片段（44.1k 单声道）
  ├─ S1 分离     Demucs → vocal / accomp（伴奏逐样本不变，这是硬约束）
  ├─ S2 扒谱     人声 → 音符序列（YIN，44.1k 下结构下限 86.3Hz）
  ├─ S2b 逐字    原曲人声 + 歌词 → 每个字的起止时间（FunASR 强制对齐）
  ├─ 分配        assign.mjs：词级连续分段，按音节数 + 时长双目标 DP 均分给 2–4 人
  ├─ S3 分词     每个人自己的录音 → 音节单元（f0、时长、浊音掩码）
  ├─ S4 填入     multi-person.mjs：每人一条子时间线跑 fill-notes，得到一条"只有自己在说"的总线
  ├─ S5 平衡     相加后统一做响度对齐（整曲能量占比 + p90 护栏，一步解析解）
  ├─ S6 评分     sifeng.mjs：spectral / order / contrast → 千分制司凤值
  └─ S7 落盘     mix.wav + vocal.wav + accomp.wav + report.json
```

## 二、目录

```
src/core/            算法核心（零 npm 依赖）
├── separator.mjs      Demucs 分离（带内容指纹缓存）
├── transcribe.mjs     YIN 扒谱 + 对齐结果→音符
├── replace-vocal.mjs  音节规划（候选排序、限制、去重）
├── fill-notes.mjs     把音节填进时间线（八度折叠、逐字电平、响度闭环、延音开关）
├── assign.mjs         多人分配（词级 DP）
├── multi-person.mjs   多人编排（每人子时间线 + 相加 + 统一平衡）
├── sifeng.mjs         司凤值（千分制）
├── formant.mjs        谱包络 / LTAS 距离
├── tune.mjs           润色链（高通、去齿音、压缩、混响）
└── voice/
    ├── dsp.mjs        WAV 编解码、FFT、重采样
    ├── balance.mjs    能量占比、p90 分位、增益求解
    ├── ltaeq.mjs      LTAS 匹配 EQ（7 段 + 低架）
    ├── levels.mjs     逐样本限幅增益曲线
    └── vocoder2.mjs   源-滤波重合成（保音色的关键）

src/server/          本地 HTTP 服务（接口契约见 API.md）
src/spike/           命令行入口与体检工具
electron/            桌面外壳
renderer/            前端（四视图，原生 JS）
```

## 三、几个关键决定的理由

### 1. 为什么伴奏必须逐样本不变

产品承诺是"只换人声"。一旦对人声做整轨归一化或对混音做母带处理，伴奏就会被一起缩放，
"只换人声"就不成立了。所以所有电平处理**只作用在人声总线上**，伴奏永远原样相加。

### 2. 为什么响度用"整曲能量占比 + p90 护栏"

- 占比 `Ev/(Ev+Ea)` 回答"整首歌听起来人声占多少"，把**人声密度**也算进去了；
- 但合成人声比原唱稀疏，只对齐占比会把字上电平推高到刺耳，所以用 **p90（最响的时刻）** 设 ±3dB 护栏；
- 不用 p50：p50 会被"填空隙"这类密度改动整体推高，而听感上难受的是峰值时刻。

### 3. 为什么多人要"各自填充再相加"

一个人说 N 个字要填 M 个音符，M≠N 时必然重复/截断。多人时若共享候选池，
系统会拿别人的音节去填你的位置——听不出谁是谁。所以每人只看得到自己的候选。

### 4. 为什么平衡要一步算而不是迭代

占比目标单一，`sqrt((t/(1−t))/(s/(1−s)))` 一步到位。早先写成多轮迭代，
在极端占比下会"放大增益 → 限幅器逼近 → 再放大"地卡死（实测 CPU 打满不返回）。

### 5. 司凤值为什么必须与质量门禁解耦

司凤值衡量"猎奇"，不是"好听"。如果拿难听当高分，产品方向就崩了。
所以门禁（音准/音色/爆音/伴奏不变）独立判，不过就标"质量异常"，分数照给但**不参与排名**。

## 四、验收与回归

```bash
node src/spike/run-match.mjs          # ABA 一致性
node src/spike/spectral-check.mjs     # 频谱契约
node src/spike/check-onset.mjs        # 起始对齐
node src/spike/check-denoise.mjs      # 降噪
node src/spike/check-separate.mjs     # 分离
node src/spike/check-transcribe.mjs   # 扒谱
node src/spike/check-timbre-gate.mjs  # 音色门禁
node src/spike/check-contract.mjs     # 接口契约
node src/spike/audit-song.mjs final song2 song3 --check   # 成品门禁
node src/spike/spectral-audit.mjs     # 频谱体检
```

### 本轮新增的验收脚本

```bash
node src/spike/check-sifeng-identity.mjs --song yua   # 同一段原曲自比 → 司凤值必须 0
node src/spike/check-inputs.mjs                       # 静音/-40dB/白噪/纯伴奏/正常语音
node src/spike/make-clip.mjs --in <全曲> --out <片段> --len 62   # 自动选高潮起点
node src/spike/check-original.mjs --song yua          # 原曲整段输入（当前 845，遗留）
```

**司凤值的口径已经改成"相对原曲"**：`spectral` 比较的是"成品人声 vs 原曲人声"在同一时间窗上的谱包络，
同片段自比得到 0；`contrast` 在缺少同人基线时改用全部边界中位作基线，不再轻松打满。

多人链路的冒烟测试：

```bash
node src/spike/render-multi.mjs --song yua --out multi1 \
  --voices samples/tigers/voice-a.wav,samples/tigers/voice-b.wav
```

**真实 HTTP 端到端**（走产品实际路径：建会话 → multipart 上传 → 渲染任务 → 轮询 → 取结果）：

```bash
npm run e2e                 # 默认 3 人《雨爱》，录音用 samples/e2e/*-8s.wav 夹具
node src/spike/e2e-server.mjs --song happy --out output/e2e
```

四首实测（3 人，每人 8 秒）：

| 曲目 | 渲染耗时 | 司凤值 | 质量门禁 |
|---|---|---|---|
| 雨爱 | 42.6s | 602.8 | 5/5 通过 |
| 两只老虎 | 25.2s | 596.8 | 5/5 通过 |
| 奇迹再现 | 43.4s | 600.9 | 5/5 通过 |
| 我想知道你对于幸福的定义 | 51.5s | 619.8 | 5/5 通过 |

> 注意：司凤值在这四首上集中在 596–620，说明当前映射区间对这几首先验样本缺乏区分度。
> 这是**未调参**的真实结果，没有为了好看去改阈值（改阈值会变成"对着样本打分"）。

### 原曲测试为什么必须为 0

用户要求"原曲同片段评分为 0"。两层保证：

1. **指标层**：`spectral` 比较的是"成品人声 vs 原曲人声"在同一时间窗上的谱包络，同一段音频与自己比恒为 0
   （`src/spike/check-sifeng-identity.mjs`，六首全部 0 分）。
2. **管线层**：`renderMultiPerson` 里有**身份直通**分支——如果某人的录音时长与整首片段相差 <2%、
   且与原曲人声归一化相关 >0.9（说明他输入的就是这段原唱），就跳过填充器、原样铺进总线。
   真人只哼 5–8 秒，长度对不上、相关也过不了阈值，分支不会触发。
   实测《雨爱》3 人全部命中直通：spectral 0、order/contrast 缺失、**总分 0**。

### 性能实测（重要）

| 配置 | 渲染耗时 |
|---|---|
| 29 秒片段 / 4 句 / 3 人 | 约 40 秒 |
| 62 秒片段 / 8 句 / 3 人 | 约 60–90 秒 |
| 62 秒片段 / 12 句 / 3 人 | **约 150–200 秒** |

12 句时每个歌手要填 40+ 个音，逐音渲染是主要开销。候选数量收紧只省了 5 秒，说明瓶颈在渲染本身，
不在挑选。**现场演示建议用 8 句**。

### 司凤值当前的已知失真

1. **`contrast` 会顶到满分**：3 人唱 4 句时结构上只有 2 处换人点，
   2 个点的中位数落在映射区间上限附近，四首里有三首直接 1000。
   代码会标 `lowConfidence: true`，但**分数仍然计入总分**——这是欠妥的折中，
   因为判空会让 3 人场景永远缺一项。要根治得让换人点变多（例如允许段落交错），
   或给该项一个更宽的映射区间；两者都会改变分数口径，需要重新标定，所以没在本期动。
2. **`order` 依赖音节复用**：覆盖率低于 90% 时逆序对结论不稳（报告里有 `pairCoverage`）。
3. 权重 `0.4/0.3/0.3` 未经实证标定，只作相对参考。

## 五、已知边界（诚实清单）

| 边界 | 现状 |
|---|---|
| 原曲无原唱 | 自动回退"人声比伴奏低 6dB + 占比 ≤20%"，标为"加唱" |
| 分离失败（人声占 ≥98%） | 判为不可信，走回退，不把错误的谱当目标 |
| 旋律跨度过大 | 逐音八度折叠，报告里与"真失真"分开计 |
| 超低音（<86.3Hz） | 靠 2×f0 锁定 + 奇次谐波消歧，精度约差 10 倍 |
| 通用性 | **仅 1 首有效留出曲目验证**，跨曲目泛化未证实 |
| 盲听 | 未做，只有客观指标 |

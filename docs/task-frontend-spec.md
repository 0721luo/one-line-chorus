# 任务：实现桌面软件的**前端**（你主责，我辅助）

你在一个已存在的 Node 音频项目里工作。仓库根：当前目录。
你的产出是**一个纯前端渲染层**，用模拟数据先把交互跑通；后端接口由我并行实现。

## 硬约束（违反即打回）

1. **只创建/修改 `renderer/` 目录下的文件**。不要碰 `src/`、`package.json`、根 `README.md`、`plan.md`、`product/`。
2. **不引入框架**（不用 React/Vue/Svelte），不用打包器。原生 HTML + CSS + 原生 JS（ES module）。
3. 不引入任何 npm 依赖；不联网；不写构建脚本。
4. 所有中文文案；代码注释也用中文。
5. 不写凭据、不写死绝对路径。

## 必读

- `src/server/API.md` —— **接口契约（已冻结）**，你的所有数据结构以它为准。
- `plan.md` 第三节（技术栈）、第五节阶段 3（你的任务 T3.1–T3.4）。
- `product/README.md` 第 6 节（三段提示文案是产品硬要求）。

## 要交付的文件

```
renderer/
├── index.html          # 单页，含四个视图容器
├── app.js              # 视图切换 + 状态机 + 调 API（含 mock 开关）
├── api.js              # fetch 封装；window.__MOCK__ 为 true 时用 mock 数据
├── mock.js             # 覆盖契约里全部端点与全部 status 枚举的模拟数据
├── recorder.js         # getUserMedia + MediaRecorder → 重采样 44.1k 单声道 WAV
├── styles.css          # 深色主题，投影演示可读（大字号、高对比）
└── README.md           # 你实现了什么、如何运行、mock 怎么切
```

## 四个视图（状态机）

`home`（选曲）→ `setup`（人数/姓名）→ `record`（轮流录音）→ `rendering`（进度）→ `result`（播放 + 司凤值）

- `home`：曲库卡片网格，未 `ready` 的置灰；点击进入 setup。
- `setup`：2–4 人，默认 3；显示"每人将分到的歌词"预览（来自 `POST /api/session` 的返回）。
- `record`：**一次只显示一个人**。
  - 顶部大标题：**你的声音会被合成进这首歌里**
  - 歌词区：该人 `lyricText`（大号字体）
  - 副文案：**可以随便说，和歌词不相关也行——只要大声说清楚**
  - 录音按钮 + 实时电平条 + 计时
  - 录完显示 `analysis.status` 对应提示（见 API 第 3 节表），`UNCLEAR` 必须红色且强制重录
  - "下一位"按钮；已录完的人可点"重录"（`POST /api/retry`）
- `rendering`：七阶段进度条（`stages`），显示 `message` 与 `etaSec`。
- `result`：`<audio>` 播放器 + 司凤值（总分大号 + 三项分项，每项显示 `detail`）+ `qualityGate` 徽标。
  **门禁不过时**：顶部红色横幅"质量异常"，司凤值仍然显示，但**不显示任何排名/称号**。

## 必须处理好的边界

1. 麦克风权限被拒 → 明确文案 + 重试按钮。
2. 录音期间无输入（电平持续 -60dB 以下 2s）→ 提示"没听到声音"。
3. 上传失败/网络错误 → 可重试，不丢已录的人。
4. `UNCLEAR` 之后必须能重录并继续。
5. 所有 fetch 有超时（默认 60s）与错误兜底，不能白屏。
6. 不使用 `alert/confirm`，用页面内提示。

## 录音格式

`getUserMedia` 拿到的流 → `AudioContext` 重采样到 44100Hz 单声道 → 编码 16-bit PCM WAV →
`multipart/form-data` 以字段名 `audio` 上传。**不要假设 MediaRecorder 的 mimeType**，优先 WAV；
拿不到就用 `decodeAudioData` 再编码。

## 验收方式

1. `node src/spike/serve-renderer.mjs`（我会提供，只管静态文件）→ 打开 `http://127.0.0.1:<port>/renderer/index.html`
2. `window.__MOCK__ = true` 时：不发真实请求，把 mock.js 的数据喂给同一套渲染逻辑，
   四个视图、全部 `status` 枚举、门禁不过的分支都要能走通。
3. 我在 review 时会逐条对照 API 契约检查字段名。

## 输出

1. 你创建/修改的文件清单（相对路径）。
2. 每个文件一句话说明。
3. 你**没有**做或做不了的部分（例如真实录音需要 https/localhost 权限），如实列出。
4. 你在契约里发现的歧义或错误。

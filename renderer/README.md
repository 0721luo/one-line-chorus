# 司凤合唱团 · 渲染层

使用原生 HTML、CSS 和浏览器 ES 模块，无需安装依赖、构建或访问外网。四个容器对应选曲、分组、录音、作品，作品容器内有生成中和结果两个状态。

## 运行

在仓库根目录运行本地后端。

```powershell
node src/server/index.mjs --port 0
```

看到 `READY <端口>` 后，将端口代入 `http://127.0.0.1:<端口>/?mock=1` 可进行模拟演示。打开同一地址的 `/?mock=0` 可对接本地曲库与实际合成接口。后端根路径默认使用真实模式，后端和页面需同源。

若只运行静态服务，使用项目提供的 `node src/spike/serve-renderer.mjs`（脚本就绪后），打开 `http://127.0.0.1:<端口>/renderer/index.html`。也可以用已有的本机静态服务托管仓库根目录。直接双击 HTML 可能因模块加载限制而失败。

## 模拟开关与验收

- 可在入口模块执行前注入布尔值 `window.__MOCK__`，优先级高于查询参数。未注入时 `?mock=1` 开启，`?mock=0` 关闭。无参数时 `/renderer/` 下默认开启。切换模式请重新打开相应地址，避免混用不同会话。
- 模拟模式在内存中处理所有接口和媒体，不向后端发请求。右上角的“模拟模式”菜单可选择模拟发声、真实麦克风、持续静音、拒绝权限。真实麦克风只用于测试采集和转码，模拟分析由菜单控制，播放器播放本地生成的示例旋律。
- 选择可用歌曲，切换 2–4 人，检查分句和时长。默认 3 人，留空时使用“歌手 1”等名称。人数改变时向服务端重新请求分配，编辑姓名后在开始录音时提交新会话。分组页把每个人的分配结果**一句一行**列出（每句前标“第 N 句”）。
- **逐句录音**：录音页一次只显示当前这一句（大字），顶部进度是“歌手 2/3 · 第 1/4 句”。每句四种状态：待录（开始录音）、录音中（停止录音）、已录好（这句好了 / 重录这句 / 下一句）、不可用（重录这句）。录完一句并上传成功才进入这个人的下一句；这个人所有句子都录完，才出现“下一位”；全员录完才出现“生成合唱”。结果页的重录按钮也精确到句（“重录 · A · 第 2 句”）。
- “唱几句”可选 4 / 6 / 8 / 12 句，默认 4 句。选项按当前歌曲的可用句数置灰（`title` 与下方提示都写明“这首歌只有 N 句”），值随 `POST /api/session` 以 `lineCount` 提交；模拟曲库分别有 12 / 8 / 4 句，便于同时看到可用和置灰两种状态。
- “分析结果”前五项依次对应 `OK`、`SHORT`、`LONG`、`PITCHY`、`UNCLEAR`，最后一项模拟 `UNCLEAR_AUDIO`。后两项仅触发一次，必须重录。持续静音超过两秒会提示“没听到声音”。拒绝权限后可切换来源，再点重试。
- 勾选“下次上传失败”，停止录音后点“重试上传”复用原 WAV。生成前勾选“质量门禁不通过”，结果顶部显示“质量异常”，保留总分和三项详情。可在结果页重录任意一人后再次生成。
- 进度按接口返回的七个阶段展示。网络中断后可继续查询同一任务。优先读取完成任务内联的结果，缺失时请求结果接口。所有显式网络请求默认超时 60 秒，媒体也通过相同封装获取。

## 录音页：逐句录音与 KTV 式逐字高亮

后端在会话响应里给每人下发 `segments = [{ lineIndex, text, startSec, endSec, words: [{ text, startSec, endSec }] }]`（一位歌手一句或多句，时间**相对整首片段**）。兼容字段 `lyricWords`（整段所有字）仍会返回，但前端只用 `segments`；缺失时用 `lyricWords`/`lyricText` 合成“一整段”兜底，逐句流程退化为一句录完。

- **高亮由 `audio.currentTime` 驱动**：点“开始录音”时用 `<audio>` 播放这首歌的 `audioUrl`（整首片段），并 `currentTime = segment.startSec`；`requestAnimationFrame` 每帧读 `audio.currentTime`，把 `startSec <= currentTime` 的字标成 `sung`（变色 + text-shadow 描边）。播放快慢就是高亮快慢，不另算时间。
- **到句末自动停**：位置到达 `segment.endSec` 时自动停止录音并 `audio.pause()`。句长来自 `endSec - startSec`，计时器不足句长时转警示色。
- **跟唱开关**：默认开。关掉时**不是暂停**，而是 `audio.volume = 0` 继续播放，高亮仍由 `currentTime` 驱动，节奏与开着完全一致。
- **降级**：原曲加载失败、`play()` 被浏览器策略拒绝或播放被中断时，从最后一次位置改用 `performance.now()` 按原速推进，页面给一行小字说明，不阻塞录音，也不卡住“自动停止”。
- **上传**：每次一句，`multipart` 字段为 `sessionId`、`personId`、`audio` 与 `lineIndex`；`lineIndex` 取 `segments[].lineIndex` 原值（整个片段里的第几行，不是“这个人的第几句”）。同一句重录就是同 `lineIndex` 再传一次，由后端覆盖；**不再调用 `/api/retry`**，因为它会把这位歌手其他句子一起作废。
- **为什么用 text-shadow 加粗**：改 `font-weight` 会让整行重新排版，逐字点亮时后面的字会左右跳；描边只影响绘制，位置不动。

## 录音页的时长提示

标题下有三句提示（你的声音会被合成进这首歌里 / 当前这一句的歌词 / 可以随便说…），另加一句“按原曲的调子唱，越跑调越贴近原曲；越不跑调越像你自己。”，再显示当前这句的大致秒数（“这一句大约 2.4 秒，唱到句末会自动停止。”）。录音中与重录回显共用同一判断：不足句长时计时器变金色警示；还没开始录音时的 00:00 不提示。

## 手机适配与安装

- `viewport` 为 `width=device-width, initial-scale=1, viewport-fit=cover`，`body` 用 `env(safe-area-inset-*)` 留出刘海/圆角安全区。
- 字号用 `clamp()`，布局用 `flex/grid`；窄屏（≤540px）把人数与句数选择器改成等分网格，触摸目标不小于 44px，375×667 下不出现横向滚动。
- 动效只用 CSS：`transition` + `:active` + `::after` 光晕，150–220ms；`@media (hover: hover)` 保证触屏不卡在悬停态，`prefers-reduced-motion` 下关闭位移与光晕。
- `manifest.webmanifest` 声明 standalone、深色主题与 192/512 两个 SVG 图标（`icon-192.svg`、`icon-512.svg`，自绘声波标志）；没有 service worker，避免离线缓存干扰调试。
- **后端注意**：`src/server/index.mjs` 的 `RENDERER_TYPES` 目前只放行 `.html/.js/.css/.svg/.json/.png`，`manifest.webmanifest` 会被 404。需要后端（非本目录）补一条 `'.webmanifest': 'application/manifest+json'`，否则清单只在静态托管下生效。

## 真实录音与接口约定

需使用支持媒体录制与 Web Audio 的浏览器，通过本机回环地址或 HTTPS 打开并允许麦克风访问。优先请求可用的 WAV 录制格式，否则使用浏览器默认格式。停止后统一解码，离线重采样并混为单声道，写入 44.1 千赫、16 位 PCM WAV。以表单字段 `sessionId`、`personId`、`audio`、`lineIndex` 上传（`lineIndex` 可选，逐句上传时必带）。未上传成功的录音仅保存在当前页面内存中，刷新或重新选曲将丢失。

按 `src/server/API.md` 使用 `POST /api/record`、分项 `contrast` 和强制重录规则。`POST /api/session` 除 `songId`、`personCount`、`names` 外还会带 `lineCount`（4/6/8/12），人数以响应里的 `persons` 为准；逐句录音用响应里的 `persons[i].segments`。重录清除接口未列出成功响应体，当前兼容 `{ "ok": true }` 和无正文的 204。模拟分配与评分仅用于展示，正式结果由服务端提供。桌面主进程、打包和音频算法不在本目录内。

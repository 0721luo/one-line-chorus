# 任务：实现本地 HTTP 服务 + Electron 外壳（后端接口层）

仓库根 = 当前目录。你只负责 **`src/server/`** 与 **`electron/`** 两个目录，不要碰其它文件。

## 硬约束

1. 只创建/修改 `src/server/**` 与 `electron/**`。不要改 `src/core/**`、`renderer/**`、`package.json`、根 `README.md`、`plan.md`、`product/**`。
2. 后端**零 npm 依赖**（只用 Node 内置模块 + 现有 `src/core` 里的 ESM）。
3. 所有中文注释与中文错误文案。
4. 不联网、不写凭据、不写死绝对路径（用 `path.resolve` 基于模块位置）。

## 必读

- `src/server/API.md` —— 接口契约（已冻结），字段名必须逐字一致。
- `src/spike/prepare-song.mjs` —— 曲库条目是怎么产出的（`product/songs.json` 的结构）。
- `src/spike/run-song.mjs` —— 现有端到端脚本，了解 `separateSong` / `transcribe` / `aligner` / `fillNotes` 怎么被调用。

## 要交付

```
src/server/
├── index.mjs      # http 服务器：路由、静态文件、错误处理、端口 0 自选
├── session.mjs    # 会话状态（内存 Map，含 TTL 清理）
├── jobs.mjs       # 长任务：阶段推进 + 进度查询（给 GET /api/job/:id）
├── media.mjs      # /media/ 静态服务，只允许 songs/ 与 out/ 前缀，防路径穿越
└── README.md      # 启动方式、端口、目录约定
electron/
├── main.js        # 主进程：拉起后端（child_process fork），等端口就绪后开窗口
├── preload.js     # 最小 preload（contextIsolation: true，不暴露 Node）
└── README.md      # 如何开发运行 / 如何打包
```

## 实现要求

1. **端口**：`node src/server/index.mjs --port 0` 时由内核分配，**把实际端口打印成一行 `READY <port>`**，
   Electron 主进程解析这一行。
2. **曲库**：读 `product/songs.json`；`ready=false` 的照常返回但不允许开会话（`SONG_NOT_READY`）。
3. **会话**：`POST /api/session` 用 `src/core/assign.mjs` 的 `assignLines` 算分配，返回契约里的结构。
   人名校验：2–4 人，名字缺省用"1号/2号…"。
4. **录音**：`POST /api/record` 收 `multipart/form-data`，把 WAV 落到 `.cache/sessions/<sid>/p<id>.wav`，
   然后算 `analysis`（时长、浊音占比、音节数、status、pitchDriftRatio、snrDb）。
   - **音节数**用 `src/spike/transcribe.mjs` 的 `transcribe` 得到音符数近似，或用对齐器；失败要兜底不崩。
   - `status` 判定按 API 第 3 节表：`OK/SHORT/LONG/PITCHY/UNCLEAR`。
   - `UNCLEAR` 必须 `usable:false`。
5. **渲染**：`POST /api/render` 立即返回 `jobId`，后台跑七阶段
   `separate → transcribe → fill → splice → balance → mix → score`，`GET /api/job/:id` 返回进度。
   **本任务只要求把阶段机与进度推进做对**：`fill` 之后暂时调用一个占位实现
   （调用 `src/spike/run-song.mjs` 同款 fillNotes，尚未做多人拼接），`score` 阶段调用
   `src/core/sifeng.mjs`（我并行在写，若文件不存在则用占位分数并写 `stub:true`）。
6. **错误**：统一 `{ok:false, code, message, hint}`；所有 handler 包 try/catch，不让进程退出。
7. **安全**：`/media/` 拒绝 `..`；上传大小上限 20MB；只接受 `audio/wav`。

## 验收

- `node src/server/index.mjs --port 0` 能起，打印 `READY <port>`。
- `curl` 能打通 `/api/songs`、`/api/session`、`/api/job/:id`。
- `electron/main.js` 在 `npx electron .` 下能开窗口（若 electron 未安装，只写代码并在 README 说明）。

## 输出

1. 文件清单 + 每个文件一句话。
2. 没做到/做不了的部分，如实列出。
3. 你在 API.md 里发现的矛盾。

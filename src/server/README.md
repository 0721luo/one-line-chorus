# 本地 HTTP 服务

在仓库根目录使用 Node.js 20 或更高版本运行，无需安装 npm 包。

```sh
node src/server/index.mjs --port 0
```

服务只监听 `127.0.0.1`。省略端口或指定 `0` 时由系统选端口，监听成功后标准输出打印一行 `READY <port>`。也可指定空闲端口，例如 `--port 3210`。浏览器打开 `http://127.0.0.1:3210/?mock=0`，把示例端口换成实际值。前端和接口使用同一来源。按 Ctrl+C 停止服务。

## 接口自测

以下示例使用 Bash 和 curl，在仓库根目录执行。接口字段见 [API.md](./API.md)。按实际响应替换端口、会话编号和任务编号。

```sh
base=http://127.0.0.1:3210
curl "$base/api/songs"
curl -H 'Content-Type: application/json' -d '{"songId":"yua","personCount":2}' "$base/api/session"

sid=s_替换为实际编号
curl -F "sessionId=$sid" -F personId=0 -F 'audio=@samples/说话样本A.wav;type=audio/wav' "$base/api/record"
curl -F "sessionId=$sid" -F personId=1 -F 'audio=@samples/说话样本B.wav;type=audio/wav' "$base/api/record"
curl -H 'Content-Type: application/json' -d "{\"sessionId\":\"$sid\"}" "$base/api/render"

job=j_替换为实际编号
curl "$base/api/job/$job"
curl "$base/api/result/$sid"
```

`render` 返回 HTTP 202。轮询任务直到 `stage="done"`，此时响应内含 `result`。短阶段可能在两次轮询之间完成，`done` 按顺序保留所有已完成阶段。失败时返回 `ok:false` 和中文提示。重复提交同一组可用录音会复用任务。重新上传或调用 `POST /api/retry` 会撤销旧任务和成品，重录接口还会删除指定人的录音，成功返回 `{"ok":true}`。合成期间不可更换录音。

## 目录与生命周期

| 位置 | 用途 |
| --- | --- |
| `renderer/` | 首页及同目录下的页面、脚本和样式 |
| `product/songs.json` | 每次选曲时读取，由 `src/spike/prepare-song.mjs` 生成 |
| `samples/songs/` | 曲库登记的 `sourceSong` 和 `stemDir` 下的 `accomp.wav`、`vocal.wav`，对外使用曲库的三个媒体地址 |
| `.cache/sessions/<sessionId>/p<personId>.wav` | 原始录音，仅供本地处理 |
| `.cache/out/<sessionId>.wav`、`.cache/out/<sessionId>.json` | 混音和报告，仅在任务完成后通过 `/media/out/` 提供 |

路径相对仓库根目录解析。可用 `JAMROOM_CACHE_DIR` 指定缓存根目录。会话和任务索引在内存中，空闲 1 小时过期，每分钟清理一次过期文件，正在处理的会话保留。退出后会话失效，未过期文件可能留在磁盘上，重新启动不会恢复这些会话。

## 接口补充约定

- `clipEndSec` 缺省时取原曲片段起点加时长。歌词和演唱片段时间相对片段起点。分配器按连续词分配，可能多人涉及同一行，展示用 `lyricText`。最大偏差取音节和时长相对偏差中较大者。
- 每次上传一个 `audio/wav` 文件，最大 20 MiB。现有解码器支持单声道、至少 16 kHz、16 位 PCM。音符数近似音节数。浊音占比低于 5%、没有可用音节、20 毫秒帧电平第 95 百分位低于 −50 dBFS 或至少 1% 的采样接近满幅时，判为 `UNCLEAR` 并返回 `usable:false`。分析异常且兜底失败返回 `UNCLEAR_AUDIO`。
- 音高偏离中位数至少 7 个半音的音符占比达到 30% 时优先提示 `PITCHY`，其余按音节数量判定。`snrDb` 是帧电平第 95 与第 10 百分位之差，单位 dB。上述阈值是当前实现的估计值。
- `separate` 读取已有分离轨道，`transcribe` 复用逐字时间。服务不启动外部模型。`fillNotes` 共享所有录音的候选池，内部完成平衡与混音。`splice` 统计实际选中的人声片段，暂未按分配结果做多人拼接。`balance` 检查音准、音色、伴奏、可加性和峰值，`mix` 编码成品。这五项检查未覆盖完整的离线审计。
- `score` 独立调用 `computeSifeng`，权重按频谱、顺序、对比度排列。仅缺少评分模块本身时返回 `stub:true` 的占位分。质量门禁未通过时仍返回分数，前端应标记质量异常并排除排名。

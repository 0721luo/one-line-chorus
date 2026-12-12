# API 契约 v1（冻结）

> 前端、后端、Electron 三方共用的唯一接口定义。改动需同时改本文件与 `docs/CHANGELOG-api.md`。
> 基址：`http://127.0.0.1:<port>`，端口由 Electron 主进程启动后端时随机分配并注入。
> 所有请求/响应 `Content-Type: application/json`（上传录音除外）。

## 0. 通用约定

- 单次会话 = 一次"选曲 → 多人录 → 生成"。`sessionId` 由服务端生成。
- 所有时间单位：秒（浮点）。所有分贝单位：dBFS。
- 失败统一返回 `{ ok:false, code, message, hint }`，**不允许静默失败**，`hint` 给用户可读的中文提示。
- 生成中的长时间任务用 `202 + jobId`，前端轮询 `GET /api/job/:jobId`。

## 1. GET /api/songs

曲库清单。

```json
{
  "ok": true,
  "songs": [
    {
      "id": "yua",
      "title": "雨爱",
      "artist": "杨丞琳",
      "clipStartSec": 20.0,
      "clipEndSec": 49.0,
      "durationSec": 29.0,
      "lyrics": [
        { "index": 0, "text": "窗外的天气", "startSec": 16.1, "endSec": 20.5, "syllables": 5 },
        { "index": 1, "text": "就像是你多变的表情", "startSec": 20.5, "endSec": 26.2, "syllables": 9 }
      ],
      "audioUrl": "/media/songs/yua-clip.wav",
      "accompUrl": "/media/songs/yua-accomp.wav",
      "vocalUrl": "/media/songs/yua-vocal.wav",
      "ready": true
    }
  ]
}
```

`ready=false` 表示该曲的预售（分离/对齐）尚未完成，前端置灰。

## 2. POST /api/session

```json
{ "songId": "yua", "personCount": 3, "names": ["A", "B", "C"] }
```

响应：分配结果（**句子到人的映射由后端算，前端只展示**）。

```json
{
  "ok": true,
  "sessionId": "s_7f3a",
  "songId": "yua",
  "persons": [
    { "id": 0, "name": "A", "lines": [0], "lyricText": "窗外的天气", "syllables": 5, "durSec": 4.4 },
    { "id": 1, "name": "B", "lines": [1], "lyricText": "就像是你多变的表情", "syllables": 9, "durSec": 5.7 }
  ],
  "assignmentPolicy": { "method": "syllable+time balanced", "maxDeviation": 0.12 },
  "warnings": []
}
```

## 3. POST /api/record

`multipart/form-data`：`sessionId`、`personId`、`audio`（WAV，单声道，≥16kHz）。

成功（单人录音已分析完，可以进入下一人）：

```json
{
  "ok": true,
  "personId": 1,
  "analysis": {
    "durationSec": 6.2,
    "voicedRatio": 0.71,
    "usable": true,
    "providedSyllables": 7,
    "requiredSyllables": 9,
    "status": "SHORT",
    "pitchDriftRatio": 0.08,
    "snrDb": 22.4
  },
  "hint": "这句话比需要的歌词短一点，会把你的元音延长来补齐，效果依然可用。"
}
```

`status` 枚举（与 PRD 第 8 节一一对应）：

| status | 含义 | 前端表现 |
|---|---|---|
| `OK` | 音节数匹配 | 正常 |
| `SHORT` | 字数不足 | 黄色提示，说明会延长元音补齐 |
| `LONG` | 字数超出 | 黄色提示，说明会择优截取 |
| `PITCHY` | 检测到明显变调 | 灰色提示，说明会按目标旋律重合成 |
| `UNCLEAR` | 无浊音/过静/削波 | **红色**，`usable:false`，必须重录 |

失败：`{ ok:false, code:"UNCLEAR_AUDIO", message, hint }`。

## 4. POST /api/render

```json
{ "sessionId": "s_7f3a" }
```

`202 → { ok:true, jobId:"j_91" }`

## 5. GET /api/job/:jobId

```json
{
  "ok": true,
  "jobId": "j_91",
  "stage": "fill",
  "stages": ["separate", "transcribe", "fill", "splice", "balance", "mix", "score"],
  "done": ["separate", "transcribe"],
  "progress": 0.42,
  "etaSec": 18,
  "message": "正在按人填入音节"
}
```

阶段固定七步，前端按 `stages` 画进度条。完成时 `stage="done"` 且 `result` 内联。

## 6. GET /api/result/:sessionId

```json
{
  "ok": true,
  "result": {
    "audioUrl": "/media/out/s_7f3a.wav",
    "durationSec": 29.0,
    "persons": [{ "id": 0, "name": "A", "segmentsSec": [[0.0, 4.4]] }],
    "sifeng": {
      "total": 734.0,
      "components": {
        "spectral": { "score": 821, "weight": 0.4, "detail": "逐音节与本人原声的谱包络距离中位 0.31" },
        "order": { "score": 667, "weight": 0.3, "detail": "逆序对 12 / 最大 18" },
        "contrast": { "score": 610, "weight": 0.3, "detail": "换人点前后 80ms 谱包络余弦距离中位 0.24" }
      },
      "weights": [0.4, 0.3, 0.3],
      "missingComponents": []
    },
    "qualityGate": { "passed": true, "checks": [{ "name": "音高中位", "value": 1.2, "limit": 5, "pass": true }] },
    "report": { "jsonUrl": "/media/out/s_7f3a.json" }
  }
}
```

**关键**：`qualityGate` 与 `sifeng` 相互独立——门禁不过时 `sifeng` 仍然给出，但 UI 必须显示"质量异常"且不展示排名。

## 7. POST /api/retry

```json
{ "sessionId": "s_7f3a", "personId": 1 }
```

清空该人录音与派生产物，回到录音页。

## 8. GET /media/:path

静态音频。仅允许 `songs/` 与 `out/` 前缀，防路径穿越。

## 9. 前端必须出现的三段提示文案（PRD 第 6 节）

1. 录音页标题区：**「你的声音会被合成进这首歌里」**
2. 歌词区：显示 `persons[i].lyricText`
3. 副文案：**「可以随便说，和歌词不相关也行——只要大声说清楚」**

## 10. 错误码总表

| code | 场景 |
|---|---|
| `SONG_NOT_READY` | 选曲未预处理完 |
| `INVALID_SESSION` | sessionId 不存在/过期 |
| `UNCLEAR_AUDIO` | 声音不明确，需重录 |
| `NO_RECORDS` | 还有人没录就点生成 |
| `RENDER_FAILED` | 合成失败（附 `message`） |
| `UNSUPPORTED_AUDIO` | 上传格式不支持 |

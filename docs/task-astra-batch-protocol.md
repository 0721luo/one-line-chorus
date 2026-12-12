# 批量留出验证：请你定验收口径（先定后跑，避免我边看边调）

只读。≤600 字。

## 一、背景

用户要求"避免针对特定音频优化"，并要求批量留出。
我**已经启动**批量跑（4 首没参与调参的歌，端到端），原始报告全部落盘 `output/batch/*.json`，
跑完再用你的口径统一判定——**先定口径再看结果**，防止我看着数字改参数。

参与调参的歌（**不进批量**）：`BV1BUCwz8Ee6`、`BV1df4y1R7uw`、`BV1BndAYHEjg`。
已用过一次的留出：`BV1TL411h7iy`（几乎无唱）、`BV1RGkDzsEt7`（分离失败，人声占 100%）。
批量池：`BV13FCvzGEHW`、`web-22k`、`BV1tsCFzMEqc`、`BV1RGkDzsEt7-22k`（后者是前者的短版，可能重复）。

## 二、我已采集的字段（每首一条）

`filled/notes/skipped/reuse`、`pitchMedianCents/pitchMaxCents`、`timbreMedian/timbreP90`、
`shiftMax`、`contourDistorted`、`origSharePct/balanceSource`、`outSharePct/shareTargetPct`、
`balanceLimitedBy/p90DevDb`、`polishDeltaDb/eqDeltaDb`、`peak`、`accompMaxDiff`、`sec`。

## 三、请你回答

1. **哪些字段能作为"通过/不通过"的硬判据**，阈值多少？
   注意：只有前 3 首参与过调参，所以阈值若恰好贴着它们的当前值（如占比误差 0.1pp），就是过拟合；
   请给**留出样本上应当成立**的阈值，并说明依据。
2. **`balanceSource` 分布怎么处理**：若 4 首里有 2 首分离失败走回退，是算"通过（优雅降级）"，
   还是算"该输入的算法分支未被覆盖"？
3. **我应该统计哪些分布**（中位/p90/max？跨歌的一致性？失败率？），
   以及"通用性成立"的最低样本量是多少。
4. **如果留出结果明显差于调参的三首，正确处置是什么**：回退参数、还是把差异归因并记录？
   给一个不会变成"用留出集继续调参"的处置规则。

## 四、输出

1. 硬判据表（字段 / 阈值 / 依据）。
2. 三问结论。
3. 一句：这批结果出来后，我该看什么、不该看什么。

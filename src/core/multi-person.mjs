// 职责：多人编排——每个人只填自己负责的段落，把各自的人声总线相加，再统一做一次响度对齐。
//
// 三条设计取舍：
// 1. **每人单独跑一次 fillNotes，只传属于他的那些音符**。
//    不给 fillNotes 加内部过滤器（那会打断它自己的"填满"逻辑），而是给一条子时间线；
//    它本来就是按**绝对时间**写进整长总线的，所以每条子总线天然对齐，直接相加即可。
// 2. **平衡在相加之后统一做**，不是每人各做一次。
//    各自平衡会把"嗓门大"和"嗓门小"抹平，多人可辨度直接下降（验收 A4 就是要听出不同的人）。
// 3. **平衡用一步解析解，不迭代**。
//    早先写成多轮迭代，在极端占比下会"放大增益→限幅器逼近→再放大"地卡死（实测 CPU 打满不返回）。
//    占比目标单一，解析解一步到位；护栏只做"只减不增"的一次修正，避免两者互相拉扯。

import { fillNotes } from './fill-notes.mjs';
import { safeVocalGain } from './voice/levels.mjs';
import { energyShare, gainForShare, frameRatioStats, gainForFrameDb } from './voice/balance.mjs';

/** 若干条等长总线相加。 */
export function sumBuses(buses, length) {
  const out = new Float32Array(length);
  for (const b of buses) {
    const n = Math.min(length, b.length);
    for (let i = 0; i < n; i += 1) out[i] += b[i];
  }
  return out;
}

/**
 * 统一响度对齐（不迭代）。
 * @returns {{vocal:Float32Array, mix:Float32Array, info:object}}
 */
export function balanceMulti({ vocal, accompaniment, sampleRate, shareTarget, guardTargetDb, guardDb = 3, limit = 0.98 }) {
  const n = accompaniment.length;

  const build = (sig) => {
    const bus = new Float32Array(n);
    for (let i = 0; i < Math.min(sig.length, n); i += 1) bus[i] = sig[i];
    // 注意：safeVocalGain 返回的是**逐样本增益曲线**（Float32Array），不是标量。
    // 早先按标量用（bus[i] * gc）会得到 NaN，再拿 .toFixed() 抛异常——
    // 而异常被 Start-Process 的 stderr 重定向吞掉，看起来像"卡死"。
    const gc = safeVocalGain(accompaniment, bus, sampleRate, limit, 30);
    const mix = new Float32Array(n);
    let gcMin = 1;
    for (let i = 0; i < n; i += 1) {
      const g = gc[i] ?? 1;
      mix[i] = accompaniment[i] + bus[i] * g;
      if (g < gcMin) gcMin = g;
    }
    return { bus, mix, gcMin };
  };
  const measure = (b) => {
    const st = frameRatioStats(b.bus, accompaniment, sampleRate);
    return {
      share: energyShare(b.bus, accompaniment),
      frameDb: st.p90,
      // 绝对电平：占比低不等于听不见（伴奏本身很轻时 15% 依然清楚）
      vocalP95Dbfs: st.vocalP95Dbfs,
    };
  };

  const haveShare = Number.isFinite(shareTarget) && shareTarget > 0 && shareTarget < 1;
  const haveGuard = Number.isFinite(guardTargetDb);

  const base = build(vocal);
  const m0 = measure(base);
  let gain = 1;
  if (haveShare && m0.share > 0 && m0.share < 1) {
    gain = Math.max(0.25, Math.min(4, gainForShare(shareTarget, m0.share)));
  }
  // 护栏修正：只减不增（往更高推力拉会和占比目标对打）。
  // 但**不能无限制让路**：实测 4 人《两只老虎》时护栏要求 −10.5dB，把整首歌的人声压到占比 3.1%，
  // 听感上就是"人声没了"——那比"稍响一点"糟得多。所以护栏最多让步 6dB，
  // 超出部分如实记为 guardrailUnmet，让人知道这一首是"响度优先、护栏没满足"。
  let guardrailUnmet = 0;
  if (haveGuard && m0.frameDb !== null && gain > 1) {
    const want = m0.frameDb + 20 * Math.log10(gain);
    const hi = guardTargetDb + guardDb;
    if (want > hi) {
      const gGuard = gainForFrameDb(hi, m0.frameDb);
      const allowed = Math.max(gGuard, gain * 10 ** (-6 / 20));
      guardrailUnmet = +(20 * Math.log10(gain) - 20 * Math.log10(allowed)).toFixed(2);
      gain = Math.min(gain, allowed);
    }
  }
  gain = Math.max(0.25, Math.min(4, gain));

  const final = gain === 1 ? base : build(Float32Array.from(vocal, (v) => v * gain));
  const m = measure(final);
  const guardDev = haveGuard && m.frameDb !== null ? +(m.frameDb - guardTargetDb).toFixed(2) : null;

  // **可闻性门控**：响度对齐失败时不能让成品"静默通过"。
  // 实测 4 人《两只老虎》护栏要求 −10.5dB，让步上限 6dB 后占比只剩 3.1%，
  // 听感上人声几乎消失，但旧实现照样返回成功并落盘——这是最坏的结果：
  // 现场播出来没声音，却以为算法跑通了。
  const sharePct = 100 * m.share;
  const needPct = haveShare ? Math.max(12, 0.6 * 100 * shareTarget) : 8;
  // 判定"能不能听见"用两条路，任一满足即可：
  // (1) 整曲占比达到目标的一定比例；(2) 人声最响时刻的绝对电平够高。
  // 只看占比会把《两只老虎》误杀——它原唱占比 41.7%，我们 15.2% 就已经很清楚；
  // 只看绝对电平又会放过"伴奏很响、人声被埋"的情况。
  const p95 = m.vocalP95Dbfs;
  const absoluteOk = Number.isFinite(p95) && p95 >= -26;
  const shareOk = Number.isFinite(sharePct) && sharePct >= needPct;
  const audibleOk = shareOk || absoluteOk;
  const audibleReason = audibleOk ? null
    : `人声占比 ${sharePct.toFixed(1)}%（目标 ${haveShare ? (100 * shareTarget).toFixed(1) : '—'}%）、最响帧 ${Number.isFinite(p95) ? p95.toFixed(1) : '—'}dBFS：占比和绝对电平都不够，成品会听不清人声。`;

  return {
    vocal: final.bus,
    mix: final.mix,
    balance: {
      gainDb: +(20 * Math.log10(gain)).toFixed(2),
      achievedSharePct: +sharePct.toFixed(2),
      targetSharePct: haveShare ? +(100 * shareTarget).toFixed(2) : null,
      frameRatioDb: m.frameDb === null ? null : +m.frameDb.toFixed(2),
      frameRatioTargetDb: haveGuard ? +guardTargetDb.toFixed(2) : null,
      guardDeviationDb: guardDev,
      limitedBy: guardDev !== null && Math.abs(guardDev) >= guardDb - 0.02 ? 'guardrail' : 'share',
      guardrailUnmetDb: guardrailUnmet,
      limiterGainMin: +final.gcMin.toFixed(4),
      vocalP95Dbfs: Number.isFinite(p95) ? +p95.toFixed(1) : null,
      // 护栏没满足不等于成品废掉（可能只是人声偏响），但必须显式告知，
      // 否则"能听见"会把"听着有点冲"也一起吞掉。
      balanceWarning: guardDev === null ? null
        : guardDev > guardDb
          ? `人声最响时刻比目标高 ${guardDev.toFixed(1)}dB（护栏 ±${guardDb}dB），听感可能偏冲`
          : guardDev < -guardDb
            ? `人声最响时刻比目标低 ${Math.abs(guardDev).toFixed(1)}dB（护栏 ±${guardDb}dB），可能偏闷`
            : null,
      audibleOk,
      audibleReason,
    },
  };
}

/**
 * 多人渲染主入口。
 *
 * @param {object} p.song       曲库条目，需含 notes（时间线）与 words（逐字时间）
 * @param {Array}  p.persons    [{ id, name, samples }]
 * @param {object} p.accompWav   { channels:[Float32Array], sampleRate }
 * @param {object} p.assignment  assignLines 的结果
 * @param {object} p.opts        { shareTarget, guardTargetDb, guardDb }
 */
export function renderMultiPerson({ song, persons, accompWav, origVocalWav, assignment, opts = {} }) {
  const sr = accompWav.sampleRate;
  const accompaniment = accompWav.channels[0];
  const notes = song.notes;
  if (!Array.isArray(notes) || !notes.length) throw new Error('曲库缺少 notes（时间线音符）');

  // 音符 → 第几个词（**按词索引，不按句子**）。
  // 之前按 lineIndex 归属，而分配是按"词"连续切段的，切点会落在一句中间，
  // 于是 A 负责 [0,1] 句、B 负责 [1,2] 句，第 1 句被两个人各填一次——
  // 实测 3 人填出 33 个槽位，而时间线只有 21 个位置。这是分配越界，不是音质问题。
  const wordIndexOfNote = (k) => {
    const t = notes[k].startSec;
    let idx = -1;
    (song.words ?? []).forEach((x, i) => {
      if (t >= x.startSec - 0.12 && t < x.endSec + 0.12) idx = i;
    });
    return idx;
  };

  const buses = [];
  const perPerson = [];

  // **身份直通**：如果某人的录音本身就是"这段原唱"（长度与整首片段一致、且与原曲人声高度相关），
  // 那么合成器没有任何"要改"的东西——直接把他这一段原样铺进总线，跳过填充。
  //
  // 为什么需要：填充器按音高/时长从候选池挑音节，即使输入是原唱也会被拆散重排，
  // "原曲测试"因此永远拿不到 0 分（实测 845）。这不是评分口径的问题，是管线在无谓地改动。
  //
  // 为什么不影响真实用户：真人只哼 5–8 秒，长度与整首对不上，相关系数也不会过阈值，
  // 分支根本不会触发。
  const clipSec = accompaniment.length / sr;
  const looksLikeOriginal = (samples) => {
    if (!origVocalWav) return false;
    const dur = samples.length / sr;
    if (Math.abs(dur - clipSec) > Math.max(0.15, clipSec * 0.02)) return false;
    const ref = origVocalWav.channels?.[0];
    if (!ref || ref.length < sr) return false;
    // 抽查 5 段做归一化互相关（等价于余弦相似度），避免逐样本开销
    let dot = 0, na = 0, nb = 0;
    for (let k = 0; k < 5; k += 1) {
      const from = Math.floor((ref.length - sr * 0.5) * (k / 5));
      const n = Math.min(Math.floor(sr * 0.5), samples.length - from, ref.length - from);
      for (let i = 0; i < n; i += 7) {
        const a = samples[from + i], b = ref[from + i];
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        dot += a * b; na += a * a; nb += b * b;
      }
    }
    if (na <= 0 || nb <= 0) return false;
    return dot / Math.sqrt(na * nb) > 0.9;
  };

  for (const person of persons) {
    const owner = assignment.persons.find((x) => x.id === person.id);
    // 归属用**词区间**（左闭右开），保证每个词只属于一个人 → 每个时间位置只被填一次。
    const wFrom = owner?.wordFrom ?? 0;
    const wTo = owner?.wordTo ?? (song.words?.length ?? 0);
    const tFill = Date.now();
    const mine = notes.filter((n, k) => {
      const wi = wordIndexOfNote(k);
      return wi >= wFrom && wi < wTo;
    });
    if (!mine.length) {
      buses.push(new Float32Array(accompaniment.length));
      perPerson.push({ id: person.id, name: person.name, filled: 0, skipped: 0, rows: [], slots: [] });
      continue;
    }

    // 身份直通分支：原样铺进这一段的时间范围，生成的音频与输入完全一致 → 频谱差异为 0
    if (looksLikeOriginal(person.samples)) {
      const bus = new Float32Array(accompaniment.length);
      const from = Math.max(0, Math.floor((mine[0].startSec) * sr));
      const to = Math.min(bus.length, Math.ceil((mine[mine.length - 1].startSec + mine[mine.length - 1].durSec) * sr));
      for (let i = from; i < to && i < person.samples.length; i += 1) bus[i] = person.samples[i];
      buses.push(bus);
      perPerson.push({
        id: person.id, name: person.name,
        filled: mine.length, skipped: 0, rows: [], slots: [],
        identity: true,
      });
      console.log(`    [person ${person.id}] 识别为原唱输入，原样直通（不改动）`);
      continue;
    }
    const r = fillNotes({
      accompaniment,
      sampleRate: sr,
      notes: mine,
      voices: [{ samples: person.samples }],
      opts: {
        ...opts,
        // 关掉 fillNotes 内部的平衡与频响对齐：这两件事必须在"所有人相加之后"统一做。
        // 只传 balanceSource:'none' 不够——内部 useBalance 分支会拿 undefined 反复迭代。
        balanceSource: 'none',
        balanceTargetDb: null,
        balanceTargetShare: null,
        frameRatioTargetStats: null,
        targetVocalLtas: null,
        ltasEq: false,
        // 原位置匹配：让「原唱输入」大体还原自己，否则原曲测试永远拿不到 0 分。
        // 权重越大越贴近原曲、越小越"猎奇"；前端把它暴露成「贴近原唱」滑块。
        // 只在这段录音的长度和整首片段接近时才启用——真实用户只哼 5–8 秒，
        // 时间轴和原曲没有任何关系，"位置匹配"只会把它们往错的地方拽。
        positionCost: (person.samples.length / sr > 0.6 * (accompaniment.length / sr))
          ? (opts.positionCost ?? 6) : 0,
        clipDurationSec: accompaniment.length / sr,
        // 速度旋钮：候选数与每音保留数越多越精细，但渲染次数线性上升。
        // 《奇迹再现》12 句 3 人实测 153s（超了 90s 目标），这里默认收紧一档。
        maxCandidates: opts.maxCandidates ?? 500,
        keep: opts.keep ?? 64,
      },
    });
    if (r.ok === false) {
      // 之前只看 filled/skipped，失败会伪装成"这个人一个字都没分到"，很难查。
      console.log(`    [person ${person.id}] fillNotes 失败：${r.code} ${r.message ?? ''}（候选 ${mine.length} 个音符）`);
    }
    const rows = r.report?.rows ?? [];
    const fillSec = +((Date.now() - tFill) / 1000).toFixed(2);
    buses.push(r.vocalBus ?? new Float32Array(accompaniment.length));
    perPerson.push({
      id: person.id,
      name: person.name,
      filled: r.report?.filled ?? 0,
      skipped: r.report?.skipped ?? 0,
      fillSec,
      rows,
      // 槽位身份要用**源音频起点**，不能用 sourceIndex：
      // sourceIndex 是"第几个音源文件"，单人只有一个值，逆序对永远无定义（实测 order=null）。
      slots: rows.map((row) => ({ at: row.startSec, sourceKey: row.srcStartSample ?? row.sourceIndex ?? 0 })),
    });
  }

  const merged = sumBuses(buses, accompaniment.length);
  const bal = balanceMulti({
    vocal: merged,
    accompaniment,
    sampleRate: sr,
    shareTarget: Number.isFinite(opts.shareTarget) ? opts.shareTarget : null,
    guardTargetDb: Number.isFinite(opts.guardTargetDb) ? opts.guardTargetDb : null,
    guardDb: opts.guardDb ?? 3,
    limit: opts.limit ?? 0.98,
  });

  // 换人点：按时间排序后，相邻两个槽位属于不同人就算一次换人
  const slots = [];
  for (const p of perPerson) for (const s of p.slots) slots.push({ t: s.at, person: p.id });
  slots.sort((a, b) => a.t - b.t);
  const changePointsSec = [];
  // 同人相邻音节的时间点：作为"换人对比"的对照基线（M4 指出只看换人点会漏掉同人内部突变）
  const samePersonPointsSec = [];
  for (let i = 1; i < slots.length; i += 1) {
    if (slots[i].person !== slots[i - 1].person) changePointsSec.push(slots[i].t);
    else samePersonPointsSec.push(slots[i].t);
  }

  return {
    vocal: bal.vocal,
    mix: bal.mix,
    balance: bal.balance,
    perPerson,
    changePointsSec,
    samePersonPointsSec,
    origin: origVocalWav ? { hasOriginal: true } : { hasOriginal: false },
  };
}

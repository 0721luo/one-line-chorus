// 纯 JS 数字信号处理基础：FFT、窗函数、STFT/ISTFT、重采样、WAV 读写。
// 不依赖任何第三方库，浏览器与 Node 都能直接跑。

export function nextPow2(n) {
  let p = 1;
  while (p < n) p <<= 1;
  return p;
}

/** 原地基 2 FFT。inverse=true 时做逆变换并归一化。 */
export function fft(re, im, inverse = false) {
  const n = re.length;
  // 位反转重排
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr;
      const ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (inverse ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr; im[b] = im[a] - xi;
        re[a] += xr; im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (inverse) {
    for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
  }
}

export function hann(n) {
  const w = new Float32Array(n);
  for (let i = 0; i < n; i++) w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (n - 1));
  return w;
}

/**
 * 短时傅里叶变换。
 * 返回 { frames: [{re, im}] 或 mag 数组, frame, hop, window }
 */
export function stft(x, { frame = 2048, hop = 512 } = {}) {
  const win = hann(frame);
  const n = Math.max(1, Math.floor((x.length - frame) / hop) + 1);
  const frames = [];
  for (let t = 0; t < n; t++) {
    const re = new Float32Array(frame);
    const im = new Float32Array(frame);
    const off = t * hop;
    for (let i = 0; i < frame; i++) {
      const s = off + i < x.length ? x[off + i] : 0;
      re[i] = s * win[i];
    }
    fft(re, im, false);
    frames.push({ re, im });
  }
  return { frames, frame, hop, window: win };
}

/** 逆短时傅里叶变换（重叠相加 + 窗平方归一化）。 */
export function istft(st, { frame, hop, window }) {
  const n = st.frames.length * hop + frame;
  const out = new Float32Array(n);
  const norm = new Float32Array(n);
  for (let t = 0; t < st.frames.length; t++) {
    const { re, im } = st.frames[t];
    const re2 = Float32Array.from(re);
    const im2 = Float32Array.from(im);
    fft(re2, im2, true);
    const off = t * hop;
    for (let i = 0; i < frame; i++) {
      out[off + i] += re2[i] * window[i];
      norm[off + i] += window[i] * window[i];
    }
  }
  for (let i = 0; i < n; i++) if (norm[i] > 1e-6) out[i] /= norm[i];
  return out;
}

/** 线性插值重采样（够用且快；需要高质量时先低通再插值）。 */
export function resample(x, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(x);
  const ratio = fromRate / toRate;
  const n = Math.floor(x.length / ratio);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const a = x[i0] ?? 0;
    const b = x[i0 + 1] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export function rms(x) {
  let s = 0;
  for (let i = 0; i < x.length; i++) s += x[i] * x[i];
  return Math.sqrt(s / Math.max(1, x.length));
}

export function peak(x) {
  let p = 0;
  for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > p) p = a; }
  return p;
}

/** 一阶巴特沃斯带通（双二阶），用于把人声频段单独拎出来做音高检测。 */
export function bandpass(x, sampleRate, lowHz, highHz) {
  const out = new Float32Array(x.length);
  const apply = (type, freq, Q) => {
    const w0 = (2 * Math.PI * freq) / sampleRate;
    const alpha = Math.sin(w0) / (2 * Q);
    const cosw = Math.cos(w0);
    let b0, b1, b2;
    if (type === 'low') {
      b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2;
    } else {
      b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
    }
    const a0 = 1 + alpha;
    const a1 = -2 * cosw;
    const a2 = 1 - alpha;
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < x.length; i++) {
      const xi = x[i];
      const y = (b0 * xi + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
      x2 = x1; x1 = xi; y2 = y1; y1 = y;
      out[i] = y;
    }
  };
  // 先低通再高通，Q 取 0.707 保持平坦
  const tmp = Float32Array.from(x);
  apply('low', highHz, 0.707);
  const lowpassed = Float32Array.from(out);
  apply('high', lowHz, 0.707);
  return Float32Array.from(out);
}

// ---------------- WAV 读写（16-bit PCM） ----------------

export function encodeWav(channels, sampleRate) {
  const numCh = channels.length;
  const numFrames = channels[0].length;
  const bytesPerSample = 2;
  const dataSize = numFrames * numCh * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buf);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, numCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * numCh * bytesPerSample, true);
  view.setUint16(32, numCh * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataSize, true);
  let off = 44;
  for (let i = 0; i < numFrames; i++) {
    for (let c = 0; c < numCh; c++) {
      let v = channels[c][i];
      v = Math.max(-1, Math.min(1, v));
      // 解码是 s/32768，编码必须用**同一个尺度**取整，否则 16-bit 素材经过
    // "读→写"一轮就不再逐样本相同（正样本会掉 1 个 LSB）。
    // 这直接关系到"伴奏逐样本不变"这条硬约束能否在落盘文件上复核，
    // 所以这里不用 0x7fff，而是 round(v*32768) 再钳到 int16 合法范围。
    const q = Math.max(-32768, Math.min(32767, Math.round(v * 32768)));
    view.setInt16(off, q, true);
      off += 2;
    }
  }
  return new Uint8Array(buf);
}

export function decodeWav(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const readStr = (off, len) => {
    let s = '';
    for (let i = 0; i < len; i++) s += String.fromCharCode(view.getUint8(off + i));
    return s;
  };
  if (readStr(0, 4) !== 'RIFF') throw new Error('不是 WAV 文件');
  let off = 12;
  let fmt = null;
  let dataOff = -1;
  let dataLen = 0;
  while (off + 8 <= view.byteLength) {
    const id = readStr(off, 4);
    const size = view.getUint32(off + 4, true);
    if (id === 'fmt ') {
      fmt = {
        format: view.getUint16(off + 8, true),
        channels: view.getUint16(off + 10, true),
        sampleRate: view.getUint32(off + 12, true),
        bits: view.getUint16(off + 22, true),
      };
    } else if (id === 'data') {
      dataOff = off + 8;
      dataLen = size;
      break;
    }
    off += 8 + size + (size % 2);
  }
  if (!fmt || dataOff < 0) throw new Error('WAV 结构不完整');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error(`仅支持 16-bit PCM，实际 format=${fmt.format} bits=${fmt.bits}`);
  const frames = Math.floor(dataLen / (fmt.channels * 2));
  const channels = Array.from({ length: fmt.channels }, () => new Float32Array(frames));
  let p = dataOff;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < fmt.channels; c++) {
      channels[c][i] = view.getInt16(p, true) / 32768;
      p += 2;
    }
  }
  return { sampleRate: fmt.sampleRate, channels };
}

/** 软限幅，避免叠加后爆音。 */
export function softLimit(x, threshold = 0.85) {
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    const v = x[i];
    const a = Math.abs(v);
    if (a <= threshold) out[i] = v;
    else out[i] = Math.sign(v) * (threshold + (1 - threshold) * Math.tanh((a - threshold) / (1 - threshold)));
  }
  return out;
}

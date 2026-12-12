const rate = 44100;

// 写入单声道、小端序的 16 位线性 PCM。
export function encodeWav(samples) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  function tag(offset, value) {
    for (let i = 0; i < value.length; i++) view.setUint8(offset + i, value.charCodeAt(i));
  }
  tag(0, 'RIFF');
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, 'data');
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(44 + i * 2, Math.round(s * (s < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}

export async function convertAudio(blob) {
  // 解码会按上下文采样率重采样，离线渲染再按扬声器规则混为单声道。
  const decoder = new OfflineAudioContext(1, 1, rate);
  const decoded = await decoder.decodeAudioData(await blob.arrayBuffer());
  if (!decoded.length) throw new Error('录音为空');
  const output = new OfflineAudioContext(1, decoded.length, rate);
  const source = output.createBufferSource();
  source.buffer = decoded;
  source.connect(output.destination);
  source.start();
  const mono = await output.startRendering();
  return encodeWav(mono.getChannelData(0));
}

function createRecorder(stream) {
  for (const mimeType of ['audio/wav;codecs=1', 'audio/wav', 'audio/x-wav']) {
    if (MediaRecorder.isTypeSupported?.(mimeType)) {
      try {
        return new MediaRecorder(stream, { mimeType });
      } catch {
        // 部分设备虽然报告支持，实例化时仍会拒绝该格式。
      }
    }
  }
  return new MediaRecorder(stream);
}

export async function startMic(onInterrupt) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder ||
      !window.AudioContext || !window.OfflineAudioContext) {
    throw new Error('请使用支持录音的浏览器，通过本机地址或安全连接打开页面。');
  }
  let stream, context, recorder;
  let finished = false;
  const chunks = [];
  function release() {
    finished = true;
    if (recorder?.state === 'recording') recorder.stop();
    stream?.getTracks().forEach(track => track.stop());
    context?.close().catch(() => {});
  }
  function interrupt() {
    if (finished) return;
    release();
    onInterrupt();
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: { ideal: 1 } } });
    context = new AudioContext();
    await context.resume();
    const analyser = context.createAnalyser();
    analyser.fftSize = 2048;
    context.createMediaStreamSource(stream).connect(analyser);
    const frame = new Float32Array(analyser.fftSize);
    recorder = createRecorder(stream);
    recorder.ondataavailable = event => {
      if (event.data.size) chunks.push(event.data);
    };
    recorder.onerror = interrupt;
    recorder.onstop = interrupt;
    stream.getAudioTracks()[0].onended = interrupt;
    recorder.start();
    return {
      release,
      level() {
        analyser.getFloatTimeDomainData(frame);
        let sum = 0;
        for (const sample of frame) sum += sample * sample;
        return 10 * Math.log10(sum / frame.length || 1e-12);
      },
      async stop() {
        finished = true;
        try {
          await new Promise((resolve, reject) => {
            recorder.onstop = resolve;
            recorder.onerror = reject;
            recorder.stop();
          });
        } finally {
          release();
        }
        return convertAudio(new Blob(chunks, { type: chunks[0]?.type || recorder.mimeType }));
      }
    };
  } catch (error) {
    release();
    if (['NotAllowedError', 'SecurityError'].includes(error.name)) {
      throw new Error('麦克风权限被拒绝，请在系统和浏览器中允许访问麦克风后重试。');
    }
    throw new Error('无法打开麦克风，请检查设备连接及占用情况后重试。');
  }
}

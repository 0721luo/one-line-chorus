import { api } from './api.js';
import { simulation, simulateMic } from './mock.js';
import { startMic } from './recorder.js';

// 优先沿用桌面端的注入值，静态演示默认离线。
// 默认走**真实接口**；只有显式 `?mock=1` 才进模拟模式。
// 早先按"路径里含 /renderer/ 就是模拟"来判，打包后的软件一定会拿假数据演示——
// 这是最危险的一类默认值错误。
const mode = new URLSearchParams(location.search).get('mock');
window.__MOCK__ ??= mode !== null && mode !== '0';

const $ = selector => document.querySelector(selector);
const all = selector => [...document.querySelectorAll(selector)];
const views = ['home', 'setup', 'record', 'work'];
const stageNames = {
  separate: '分离', transcribe: '转写', fill: '填词', splice: '拼接',
  balance: '均衡', mix: '混音', score: '评分'
};
const analyses = {
  OK: ['good', '录音完成，声音清晰。'],
  SHORT: ['warn', '字数稍少，会延长元音补齐。'],
  LONG: ['warn', '字数稍多，会择优截取。'],
  PITCHY: ['muted', '检测到明显变调，会按目标旋律重新合成。'],
  UNCLEAR: ['bad', '声音不清晰，请重录。']
};
const scores = { spectral: '频谱差异', order: '顺序数', contrast: '换人反差' };
const player = $('audio');
const recordings = new Map();
let song, session, index, jobId, mic, frame, mediaUrl;
let busy = false;
let count = 3;
// 默认唱满：现在曲库每首 12 句、单句 5 秒下限，默认 4 句会被后端拒绝
// （3 人 × 5 秒 = 15 秒，4 句通常只有 12–16 秒）。默认取最多的那一档。
let lineCount = 12;
let names = [];
let state = 'home';
// 可选句数：4 句是默认值，句数越多每人分到的歌词越多、成品越长。
const lineOptions = [4, 6, 8, 12];
// KTV 逐字高亮只用到两个状态：当前这位歌手的词元素，以及朗读动画的句柄。
let lyricFrame = 0;
let lyricWords = [];

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function time(seconds) {
  const whole = Math.floor(seconds);
  return [Math.floor(whole / 60), whole % 60].map(n => String(n).padStart(2, '0')).join(':');
}

// 计时器同时承担两个职责：显示时长，并在录音不足 5 秒时变成警示色。
// active 用来区分“还没开始录音的 00:00”和“真的录短了”，避免一进页面就是警告色。
function setTimer(seconds, active = true) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  $('#timer').textContent = time(safe);
  $('#timer').classList.toggle('warn', active && safe < 5);
}

// 一首歌能唱几句：优先后端若下发了可用句数字段，否则按曲库歌词条数算。
function availableLines(track) {
  for (const key of ['lineCount', 'availableLines']) {
    if (Number.isInteger(track?.[key]) && track[key] > 0) return track[key];
  }
  return Array.isArray(track?.lyrics) ? track.lyrics.length : 0;
}

// ---- KTV 式逐字高亮 ----
// 后端下发 person.lyricWords = [{ text, startSec, endSec }] 时按时间点亮；
// 字段缺失或格式不对就退化成整句静态文本，不抛错、不阻塞录音。
function lyricTimeline(person) {
  const source = Array.isArray(person?.lyricWords) ? person.lyricWords : [];
  const words = source
    .filter(word => word && typeof word.text === 'string' && word.text.length > 0)
    .map(word => ({
      text: word.text,
      startSec: Number.isFinite(Number(word.startSec)) ? Number(word.startSec) : 0
    }));
  if (!words.length) return null;
  // 契约里时间是“相对歌曲片段起点”，而高亮以本人按下录音为 0 秒。
  // 这里减去本人第一个词的起点（后端若显式给出 lyricStartSec 就用它），
  // 两种时间口径都能对上，且相对本人的时间几乎不受影响。
  const offset = Number.isFinite(Number(person?.lyricStartSec))
    ? Number(person.lyricStartSec)
    : words.reduce((min, word) => Math.min(min, word.startSec), Infinity);
  return words.map(word => ({ ...word, startSec: Math.max(0, word.startSec - offset) }));
}

function buildLyric(person) {
  stopLyric();
  lyricWords = [];
  const host = $('#lyric');
  const timeline = lyricTimeline(person);
  if (!timeline) {
    // 优雅降级：没有逐字时间就整句静态显示，完全没有高亮逻辑参与。
    host.textContent = person?.lyricText ?? '';
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const word of timeline) {
    // 词里带换行时换行显示（后端可用它保持分行），其余原样输出。
    String(word.text).split('\n').forEach((chunk, i) => {
      if (i) fragment.append(document.createElement('br'));
      if (!chunk) return;
      const node = document.createElement('span');
      node.className = 'word';
      node.textContent = chunk;
      fragment.append(node);
      lyricWords.push({ node, startSec: word.startSec, sung: false });
    });
  }
  host.replaceChildren(fragment);
}

function startLyric(startedAt) {
  stopLyric();
  // 同一个人重录时先清掉上一轮的点亮状态。
  for (const word of lyricWords) {
    word.sung = false;
    word.node.classList.remove('sung');
  }
  if (!lyricWords.length) return;
  const step = () => {
    const elapsed = (performance.now() - startedAt) / 1000;
    for (const word of lyricWords) {
      if (!word.sung && word.startSec <= elapsed) {
        word.sung = true;
        word.node.classList.add('sung');
      }
    }
    lyricFrame = requestAnimationFrame(step);
  };
  lyricFrame = requestAnimationFrame(step);
}

function stopLyric() {
  if (lyricFrame) cancelAnimationFrame(lyricFrame);
  lyricFrame = 0;
}

function show(view) {
  state = view;
  const active = ['rendering', 'result'].includes(view) ? 'work' : view;
  views.forEach(id => { $('#' + id).hidden = id !== active; });
  $('#rendering').hidden = view !== 'rendering';
  $('#result').hidden = view !== 'result';
  all('#steps li').forEach((step, i) => {
    step.classList.toggle('past', i < views.indexOf(active));
    if (views[i] === active) step.setAttribute('aria-current', 'step');
    else step.removeAttribute('aria-current');
  });
  $('#demo').open = false;
  $('#error').hidden = true;
  window.scrollTo(0, 0);
}

function failure(message, retry, label = '重试') {
  $('#error span').textContent = message;
  $('#retry').textContent = label;
  $('#retry').onclick = () => run(retry);
  $('#error').hidden = false;
  $('#review').hidden = state !== 'rendering';
  $('#error').scrollIntoView({ block: 'nearest' });
}

// 串行处理请求，避免重复创建会话、重复上传或同时发起多个合成任务。
async function run(action) {
  if (busy) return;
  busy = true;
  $('main').inert = true;
  $('#error').hidden = true;
  try {
    await action();
  } catch (error) {
    const message = error instanceof TypeError ? '返回的数据不完整，请重试。' : error.message;
    if (['INVALID_SESSION', 'SONG_NOT_READY'].includes(error.code)) {
      failure(message, home, '重新选曲');
    } else if (error.code === 'NO_RECORDS') {
      failure(message, () => showPerson(count - 1), '检查录音');
    } else if (state === 'rendering' && error.code === 'RENDER_FAILED') {
      failure(message, render, '重新合成');
    } else {
      failure(message || '操作失败，请重试。', action);
    }
  } finally {
    busy = false;
    $('main').inert = false;
  }
}

$('#demo').hidden = !window.__MOCK__;
$('#live').hidden = window.__MOCK__;
$('#status').onchange = e => { simulation.status = e.target.value; };
for (const option of ['failGate', 'failUpload']) {
  $('#' + option).onchange = e => { simulation[option] = e.target.checked; };
}
document.addEventListener('click', e => {
  if (!$('#demo').contains(e.target)) $('#demo').open = false;
});
document.addEventListener('keydown', e => {
  if (e.key === 'Escape') $('#demo').open = false;
});

function clearPlayer() {
  player.onerror = null;
  player.pause();
  player.removeAttribute('src');
  player.load();
  if (mediaUrl) URL.revokeObjectURL(mediaUrl);
  mediaUrl = null;
}

function songCard(container, track, selectable = false) {
  // 仅插入内置图标，所有接口文案用文本节点展示。
  const art = ['yua', 'tiger', 'miracle', 'happy'].includes(track.id) ? track.id : 'happy';
  const icon = track.ready ? 'arrow' : 'lock';
  container.innerHTML = `
    <span class="cover">
      <svg aria-hidden="true" viewBox="0 0 320 260"><use href="#${art}"/></svg>
      <span class="duration"><svg class="icon"><use href="#clock"/></svg>${time(track.durationSec)}</span>
    </span>
    <span class="songInfo"><span><b></b><small></small></span>
      ${selectable ? '<span class="circle"><svg class="icon"><use href="#' + icon + '"/></svg></span>' : ''}
    </span>`;
  container.querySelector('b').textContent = track.title;
  container.querySelector('small').textContent = track.ready ? track.artist : '准备中';
  container.title = track.title;
}

async function home() {
  clearPlayer();
  recordings.clear();
  names = [];
  count = 3;
  // 回到首页时重置为"尽量唱满"：现在的曲子每首 12 句，默认 4 句会和
  // "每人至少 5 秒"冲突（3 人 × 5 秒 = 15 秒，4 句通常只有 12–16 秒）。
  lineCount = 12;
  show('home');
  $('#songs').textContent = '正在载入曲库…';
  $('#count').textContent = '';
  const { songs } = await api.songs();
  $('#songs').replaceChildren(...songs.map(track => {
    const card = element('button', null, 'song');
    songCard(card, track, true);
    card.disabled = !track.ready;
    card.onclick = () => {
      song = track;
      run(setup);
    };
    return card;
  }));
  $('#count').textContent = songs.length;
  if (!songs.length) $('#songs').textContent = '曲库暂时为空。';
}

for (const id of ['grid', 'list']) {
  $('#' + id).onclick = () => {
    $('#songs').classList.toggle('list', id === 'list');
    $('#grid').setAttribute('aria-pressed', id === 'grid');
    $('#list').setAttribute('aria-pressed', id === 'list');
  };
}
$('#changeSong').onclick = $('#again').onclick = () => run(home);
all('#people button').forEach((button, i) => {
  button.onclick = () => {
    const next = i + 2;
    // 换了人数就是另一份分配，按旧分配录的音不能继续算数。
    if (next !== count) recordings.clear();
    count = next;
    run(setup);
  };
});
// 句数选项只建一次，之后每次进分组页按这首歌的可用句数刷新置灰状态。
$('#lines').replaceChildren(...lineOptions.map(value => {
  const button = element('button', value + ' 句');
  button.onclick = () => {
    if (value === lineCount) return;
    // 句数变了会重新分配歌词，之前录的音也不再对应同一段词。
    recordings.clear();
    lineCount = value;
    run(setup);
  };
  return button;
}));

async function createSession() {
  const submitted = Array.from({ length: count }, (_, i) => names[i]?.trim() || '歌手 ' + (i + 1));
  // lineCount 由后端按句数重新分配；personCount 仍然一并提交，方便后端做上限校验。
  const data = await api.session(song.id, submitted, lineCount);
  if (!data.sessionId || !Array.isArray(data.persons) || !data.persons.length ||
      data.persons.some(p => p.id == null || typeof p.lyricText !== 'string')) {
    throw new Error('歌词分配不完整，请重新获取。');
  }
  // 以服务端返回的人数为准：句数约束下后端可能调整分配人数，界面跟着走。
  count = data.persons.length;
  session = data;
}

function syncPeople() {
  all('#people button').forEach((button, i) => button.setAttribute('aria-pressed', i + 2 === count));
}

// 句数选项的可用性由这首歌的歌词条数决定；不够的选项置灰并写明原因。
function syncLineOptions(available) {
  all('#lines button').forEach((button, i) => {
    const value = lineOptions[i];
    const short = value > available;
    button.disabled = short;
    button.setAttribute('aria-pressed', value === lineCount);
    // title 供鼠标悬停查看；触屏看不到 title，所以下面还有一行可见提示。
    button.title = short ? '这首歌只有 ' + available + ' 句' : '唱 ' + value + ' 句';
  });
  const limited = available > 0 && lineOptions.some(value => value > available);
  $('#lineNote').textContent = limited ? '这首歌只有 ' + available + ' 句' : '';
}

async function setup() {
  show('setup');
  songCard($('#chosen'), song);
  const available = availableLines(song);
  // 换歌或换句数后，把选择收敛到这首歌支持的范围，避免提交一个不可能的值。
  const allowed = lineOptions.filter(value => value <= available);
  // 收敛时优先选**最大**的可行句数：句数越少，越可能撞上"每人不足 5 秒"。
  if (!allowed.includes(lineCount)) lineCount = allowed[allowed.length - 1] ?? lineOptions[0];
  syncLineOptions(available);
  $('#start').disabled = true;
  $('#warnings').textContent = '';
  $('#assign').textContent = '正在分配歌词…';
  try {
    await createSession();
  } catch (error) {
    // 后端可能因为“每人至少 5 秒”拒绝这次组合。
    // 清空占位文案（.panel:empty 会隐藏空面板），让错误条上的建议成为唯一提示。
    $('#assign').textContent = '';
    throw error;
  }
  syncPeople();
  $('#assign').replaceChildren(...session.persons.map((person, i) => {
    const row = element('div', null, 'assignment');
    const input = element('input');
    input.setAttribute('aria-label', '第 ' + (i + 1) + ' 位姓名');
    input.placeholder = '歌手 ' + (i + 1);
    input.value = names[i] || '';
    input.oninput = () => { names[i] = input.value; };
    row.append(element('b', '0' + (i + 1)), input, element('span', person.lyricText),
      element('small', person.durSec.toFixed(1) + ' 秒'));
    return row;
  }));
  $('#warnings').textContent = session.warnings?.join('　') || '';
  $('#start').disabled = false;
}

$('#group').onsubmit = e => {
  e.preventDefault();
  run(begin);
};
async function begin() {
  // 姓名只在提交时同步，避免每次键入都创建新会话。
  if (session.persons.some((p, i) => p.name !== (names[i]?.trim() || '歌手 ' + (i + 1)))) {
    await createSession();
    // 改名会建一份新会话，之前的录音不在新会话里，本地也不能再当作已完成。
    recordings.clear();
  }
  showPerson(0);
}

function current() { return session.persons[index]; }
function usable(person) { return recordings.get(person.id)?.usable === true; }
function hint(text, color = 'muted') {
  $('#hint').textContent = text;
  $('#hint').className = color;
}

function showPerson(i) {
  index = i;
  show('record');
  const person = current();
  const take = recordings.get(person.id);
  $('#turn').textContent = song.title + '　·　第 ' + (i + 1) + ' / ' + count + ' 位';
  $('#who').textContent = person.name + ' 的歌词';
  // 歌词区自己处理 lyricWords 有/无两种情况，这里不再直接写 textContent。
  buildLyric(person);
  // 只有已经录过才判断“是否不足 5 秒”，刚进录音页的 00:00 不算警告。
  setTimer(take?.duration || 0, Boolean(take));
  $('#meter').value = -60;
  $('#previous').hidden = !i && recordings.size > 0;
  $('#previous').textContent = i ? '上一位' : '返回分组';
  $('#previous').disabled = false;
  $('#capture').className = usable(person) ? 'secondary' : 'primary';
  $('#capture').textContent = take ? '重录' : '开始录音';
  $('#next').hidden = !usable(person);
  $('#next').textContent = session.persons.every(usable) ? '生成合唱' : '下一位';
  hint(take?.hint || '准备好后点击开始录音', take?.color);
  if (take?.uploadError) {
    hint('上传未完成，已保留本次录音。', 'warn');
    failure(take.uploadError, upload, '重试上传');
  }
}

$('#review').onclick = () => showPerson(count - 1);
$('#previous').onclick = () => run(() => index ? showPerson(index - 1) : setup());
$('#next').onclick = () => run(() => {
  if (!usable(current())) return;
  if (session.persons.every(usable)) return render();
  const next = session.persons.findIndex((p, i) => i > index && !usable(p));
  showPerson(next < 0 ? session.persons.findIndex(p => !usable(p)) : next);
});

async function retake(i) {
  const person = session.persons[i];
  player.pause();
  if (recordings.get(person.id)?.submitted) await api.retry(session.sessionId, person.id);
  recordings.delete(person.id);
  clearPlayer();
  showPerson(i);
}

$('#capture').onclick = () => {
  if (mic) return run(stop);
  if (recordings.has(current().id)) {
    const i = index;
    return run(async () => {
      await retake(i);
      await record();
    });
  }
  run(record);
};

async function record() {
  const source = $('#source').value;
  hint('正在准备录音…');
  try {
    mic = window.__MOCK__ && source !== 'mic' ? simulateMic(source) : await startMic(() => {
      resetMic();
      failure('录音中断，请检查麦克风后重试。', record);
    });
  } catch (error) {
    hint('未开始录音');
    failure(error.message, record);
    return;
  }
  $('#previous').disabled = true;
  $('#capture').textContent = '停止录音';
  $('#capture').className = 'primary recording';
  const start = performance.now();
  // 录音真正开始后再启动高亮：t0 与计时器同一时刻，逐字进度才和秒数一致。
  startLyric(start);
  let quietSince = null;
  let silent = null;
  function measure() {
    const now = performance.now();
    const db = mic.level();
    $('#meter').value = Math.max(-60, db);
    setTimer((now - start) / 1000);
    if (db < -60) quietSince ??= now;
    else quietSince = null;
    const quiet = quietSince !== null && now - quietSince >= 2000;
    if (silent !== quiet) {
      silent = quiet;
      if (quiet) hint('没听到声音，请检查麦克风或靠近一点。', 'warn');
      else hint('录音中，说完请点击停止录音');
    }
    frame = requestAnimationFrame(measure);
  }
  measure();
}

function resetMic() {
  cancelAnimationFrame(frame);
  stopLyric();
  mic = null;
  showPerson(index);
}

async function stop() {
  cancelAnimationFrame(frame);
  stopLyric();
  hint('正在处理录音…');
  let audio;
  try {
    audio = await mic.stop();
  } catch {
    resetMic();
    failure('录音无法解码，请检查设备并多说几秒后重试。', record, '重新录音');
    return;
  }
  mic = null;
  recordings.set(current().id, { audio, duration: (audio.size - 44) / 88200 });
  await upload();
}

async function upload() {
  const person = current();
  const take = recordings.get(person.id);
  delete take.uploadError;
  showPerson(index);
  hint('正在上传并分析声音…');
  try {
    const data = await api.record(session.sessionId, person.id, take.audio);
    const a = data.analysis;
    if (data.personId !== person.id || !Object.hasOwn(analyses, a.status)) {
      throw new Error('录音分析结果与当前录音不匹配。');
    }
    const [color, fallback] = analyses[a.status];
    take.submitted = true;
    take.usable = a.status !== 'UNCLEAR' && a.usable === true;
    take.hint = data.hint || fallback;
    take.duration = a.durationSec;
    take.color = take.usable ? color : 'bad';
    delete take.audio;
    showPerson(index);
  } catch (error) {
    if (['UNCLEAR_AUDIO', 'UNSUPPORTED_AUDIO', 'PAYLOAD_TOO_LARGE'].includes(error.code)) {
      Object.assign(take, { usable: false, hint: error.message, color: 'bad' });
      showPerson(index);
    } else {
      if (error.code === 'INVALID_SESSION') throw error;
      take.uploadError = error instanceof TypeError ? '录音分析结果不完整。' : error.message;
      showPerson(index);
    }
  } finally {
    $('#status').value = simulation.status;
    $('#failUpload').checked = simulation.failUpload;
  }
}

async function render() {
  show('rendering');
  $('#message').textContent = '正在提交录音…';
  $('#percent').textContent = '';
  $('#stages').replaceChildren();
  $('#eta').textContent = '正在估算时间';
  const data = await api.render(session.sessionId);
  if (!data.jobId) throw new Error('没有收到合成任务编号。');
  jobId = data.jobId;
  await poll();
}

function progress(job) {
  const ratio = Math.max(0, Math.min(1, job.progress));
  $('#message').textContent = job.message;
  $('#percent').textContent = Math.round(ratio * 100) + '%';
  $('#eta').textContent = '预计还需 ' + Math.ceil(job.etaSec) + ' 秒';
  $('#stages').replaceChildren(...job.stages.map(stage => {
    const item = element('li', stageNames[stage]);
    const active = stage === job.stage;
    const fraction = Math.max(.08, Math.min(1, ratio * job.stages.length - job.done.length));
    const filled = job.done.includes(stage) ? 1 : active ? fraction : 0;
    if (active) item.setAttribute('aria-current', 'step');
    item.style.setProperty('--filled', filled * 100 + '%');
    return item;
  }));
}

async function poll() {
  try {
    while (state === 'rendering') {
      const job = await api.job(jobId);
      if (job.stage === 'done') {
        const result = job.result ?? (await api.result(session.sessionId)).result;
        showResult(result);
        await loadAudio(result.audioUrl);
        return;
      }
      if (!Object.hasOwn(stageNames, job.stage)) {
        throw Object.assign(new Error(job.message || '合成任务异常。'), { code: 'RENDER_FAILED' });
      }
      progress(job);
      await new Promise(resolve => setTimeout(resolve, 750));
    }
  } catch (error) {
    if (error.code === 'RENDER_FAILED' || error.code === 'INVALID_SESSION') throw error;
    failure(error.message || '无法查询合成进度。', poll, '继续查询');
  }
}

function showResult({ sifeng, qualityGate }) {
  const passed = qualityGate.passed === true;
  $('#banner').hidden = passed;
  $('#gate').textContent = passed ? '质量通过' : '质量异常';
  $('#gate').className = passed ? 'good' : 'bad';
  $('#gate').title = qualityGate.checks.map(c => c.name + '：' + (c.pass ? '通过' : '未通过')).join('，');
  $('#score').textContent = sifeng.total ?? '—';
  $('#components').replaceChildren(...Object.entries(scores).map(([key, label]) => {
    const part = sifeng.components[key];
    const row = element('div');
    const heading = element('div', null, 'row');
    heading.append(element('strong', label), element('b', part?.score ?? '—'));
    row.append(heading, element('p', part?.detail || '暂无该项数据'));
    return row;
  }));
  songCard($('#track'), song);
  $('#retakes').replaceChildren(...session.persons.map((person, i) => {
    const button = element('button', '重录 · ' + person.name, 'secondary');
    button.onclick = () => run(() => retake(i));
    return button;
  }));
  show('result');
}

async function loadAudio(path) {
  clearPlayer();
  const retry = () => loadAudio(path);
  try {
    const blob = await api.media(path);
    mediaUrl = URL.createObjectURL(blob);
    player.onerror = () => failure('音频无法播放，请重新加载。', retry, '重载音频');
    player.src = mediaUrl;
  } catch (error) {
    failure(error.message, retry, '重载音频');
  }
}

window.addEventListener('pagehide', () => {
  cancelAnimationFrame(frame);
  stopLyric();
  mic?.release();
  clearPlayer();
});
run(home);

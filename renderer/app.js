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
let names = [];
let state = 'home';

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
    count = i + 2;
    run(setup);
  };
});

async function createSession() {
  const submitted = Array.from({ length: count }, (_, i) => names[i]?.trim() || '歌手 ' + (i + 1));
  const data = await api.session(song.id, submitted);
  if (!data.sessionId || data.persons?.length !== count ||
      data.persons.some(p => p.id == null || typeof p.lyricText !== 'string')) {
    throw new Error('歌词分配不完整，请重新获取。');
  }
  session = data;
}

async function setup() {
  show('setup');
  songCard($('#chosen'), song);
  all('#people button').forEach((btn, i) => btn.setAttribute('aria-pressed', i + 2 === count));
  $('#start').disabled = true;
  $('#assign').textContent = '正在分配歌词…';
  $('#warnings').textContent = '';
  await createSession();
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
  $('#lyric').textContent = person.lyricText;
  $('#timer').textContent = time(take?.duration || 0);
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
  let quietSince = null;
  let silent = null;
  function measure() {
    const now = performance.now();
    const db = mic.level();
    $('#meter').value = Math.max(-60, db);
    $('#timer').textContent = time((now - start) / 1000);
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
  mic = null;
  showPerson(index);
}

async function stop() {
  cancelAnimationFrame(frame);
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
  mic?.release();
  clearPlayer();
});
run(home);

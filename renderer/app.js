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
// 结果页的作品播放器与录音页的"跟唱原曲"是两个元素，别用 $('audio') 混指。
const player = $('#player');
const guide = $('#guide');
// 逐句录音：每人一张「第几句 -> 这次录音」的表，上传成功后仍能回看每一句的状态。
const recordings = new Map();
let song, session, index, lineIndex, jobId, mic, frame, mediaUrl;
let busy = false;
let count = 3;
// 默认唱满：曲库每首 12 句、单句 5 秒下限，默认 4 句容易被后端拒绝。
let lineCount = 8;
let names = [];
let state = 'home';
// 可选句数：4 句是默认值，句数越多每人分到的歌词越多、成品越长。
const lineOptions = [4, 6, 8, 12];
// KTV 逐字高亮只绑定当前这一句的字元素；lyricIndex 是"正在唱的那个字"的下标。
let lyricWords = [];
let lyricIndex = -1;
// 逐帧循环：跟唱时间轴 + 高亮 + 电平 + 计时。页面不可见时换成低频定时器接力。
let tickFn = null;
let timerFrame = false;
// 跟唱时间轴：mode 为 audio 时读 <audio>.currentTime，否则用 performance.now() 补时。
let tracking = null;
// 自动到句尾时防止重复停录（rAF 与按钮可能前后脚触发）。
let ending = false;
let guideUrl = null;
let guideSongId = null;
let guidePromise = null;
let guideToken = 0;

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

// 计时器同时承担两个职责：显示这一句录了多久，并在没唱够句长时变成警示色。
// active 用来区分"还没开始录音的 00:00"和"真的录短了"，避免一进页面就是警告色。
function setTimer(seconds, minSeconds = 0, active = false) {
  const safe = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  $('#timer').textContent = time(safe);
  $('#timer').classList.toggle('warn', active && minSeconds > 0 && safe < minSeconds);
}

const number = value => (Number.isFinite(Number(value)) ? Number(value) : 0);

function segmentLength(segment) {
  return segment ? Math.max(0, segment.endSec - segment.startSec) : 0;
}

// 一首歌能唱几句：优先后端下发的可用句数字段，否则按曲库歌词条数算。
function availableLines(track) {
  for (const key of ['lineCount', 'availableLines']) {
    if (Number.isInteger(track?.[key]) && track[key] > 0) return track[key];
  }
  return Array.isArray(track?.lyrics) ? track.lyrics.length : 0;
}

const integer = value => (value !== null && value !== '' && Number.isInteger(Number(value)) ? Number(value) : null);

// ---- 逐句数据 ----
// 后端 `persons[i].segments = [{ lineIndex, text, startSec, endSec, words }]`，
// 时间是**相对整首片段**的绝对时间，正好与 audioUrl 的 currentTime 同一把尺子。
// 字段缺失或格式不对时尽量补齐，不让一句坏数据把整条流程卡死。
function normalizeSegment(segment, fallbackIndex) {
  if (!segment || typeof segment !== 'object') return null;
  const words = (Array.isArray(segment.words) ? segment.words : [])
    .filter(word => word && typeof word.text === 'string' && word.text.length > 0)
    .map(word => ({ text: word.text, startSec: number(word.startSec), endSec: number(word.endSec) }));
  const text = typeof segment.text === 'string' ? segment.text : words.map(word => word.text).join('');
  if (!text && !words.length) return null;
  const startSec = Number.isFinite(Number(segment.startSec)) ? Number(segment.startSec)
    : words.length ? words[0].startSec : 0;
  const endSec = Number.isFinite(Number(segment.endSec)) ? Number(segment.endSec)
    : words.length ? words[words.length - 1].endSec : startSec;
  return {
    // lineIndex 是后端给这一句的编号（整个片段里的第几行），上传时原样带回。
    lineIndex: integer(segment.lineIndex) ?? fallbackIndex,
    text: text || words.map(word => word.text).join(''),
    startSec,
    endSec: Math.max(startSec, endSec),
    words
  };
}

function segmentsOf(person) {
  const segments = (Array.isArray(person?.segments) ? person.segments : [])
    .map((segment, i) => normalizeSegment(segment, i))
    .filter(Boolean);
  if (segments.length) return segments;
  // 兼容旧后端（只有 lyricWords / lyricText）：合成"一整段"，逐句流程退化为一句录完。
  const words = (Array.isArray(person?.lyricWords) ? person.lyricWords : [])
    .filter(word => word && typeof word.text === 'string' && word.text.length > 0)
    .map(word => ({ text: word.text, startSec: number(word.startSec), endSec: number(word.endSec) }));
  const text = typeof person?.lyricText === 'string' ? person.lyricText : words.map(word => word.text).join('');
  if (!text && !words.length) return [];
  return [{
    lineIndex: 0,
    text: text || words.map(word => word.text).join(''),
    startSec: words.length ? words[0].startSec : 0,
    endSec: words.length ? words[words.length - 1].endSec : 0,
    words
  }];
}

function takeAt(person, n) { return recordings.get(person.id)?.get(n) ?? null; }
function setTake(person, n, take) {
  let map = recordings.get(person.id);
  if (!map) { map = new Map(); recordings.set(person.id, map); }
  map.set(n, take);
}
function usableAt(person, n) { return takeAt(person, n)?.usable === true; }
function personUsable(person) {
  return Boolean(person?.segments?.length) && person.segments.every((_, n) => usableAt(person, n));
}

function current() { return session.persons[index]; }
function hint(text, color = 'muted') {
  $('#hint').textContent = text;
  $('#hint').className = color;
}

// ---- KTV 式逐字高亮（由 audio.currentTime 驱动） ----
// 每个字自己一段进度：--p 从 0%（线在字左）走到 100%（线在字右），
// 已唱部分用高亮色填充，交界处是一根竖向分界线（样式见 styles.css）。
function buildLyric(segment) {
  resetLyric();
  const host = $('#lyric');
  if (!segment) { host.textContent = ''; return; }
  if (!segment.words.length) {
    // 没有逐字时间就整句静态显示，纯粹不参与高亮，不抛错。
    host.textContent = segment.text;
    return;
  }
  const fragment = document.createDocumentFragment();
  // KTV 是按字渲染的，直接拼会把文本里的标点丢掉（"听雨的声音一滴滴清晰，你的呼吸…" 会连成一串）。
  // 这里按 segment.text 里的标点，为每个字补一个"边界标记"：遇到标点就把它插在该字前面。
  // 标点不参与高亮、不占时间，只是让句子读起来正常。
  const PUNCT = new Set(['，', '。', '、', '？', '！', '；', '：', '…', '—', '·', ',', '.', '?', '!']);
  const text = String(segment.text ?? '');
  // 把 text 拆成"字/标点"序列，再和逐字时间按顺序对齐
  const marks = [];
  for (const ch of text) {
    if (PUNCT.has(ch)) marks.push({ kind: 'punct', ch });
    else marks.push({ kind: 'char', ch });
  }
  let wordIndex = 0;
  for (const mark of marks) {
    if (mark.kind === 'punct') {
      const node = document.createElement('span');
      node.className = 'punct';
      node.textContent = mark.ch;
      fragment.append(node);
      continue;
    }
    // 找到与这个字对应的词（词可能是多字，按顺序整体输出）
    const word = segment.words[wordIndex];
    if (!word) continue;
    wordIndex += 1;
    String(word.text).split('\n').forEach((chunk, i) => {
      if (i) fragment.append(document.createElement('br'));
      if (!chunk) return;
      const node = document.createElement('span');
      node.className = 'word';
      node.textContent = chunk;
      fragment.append(node);
      lyricWords.push({ node, startSec: word.startSec, endSec: word.endSec, p: -1 });
    });
  }
  host.replaceChildren(fragment);
}

function resetLyric() {
  for (const word of lyricWords) {
    word.node.classList.remove('lit', 'full');
    word.node.style.removeProperty('--p');
  }
  lyricWords = [];
  lyricIndex = -1;
}

// 每帧只推进"正在唱的那一个字"：指针只往前走，越过一个字时把上一个定稿成 100%，
// 其余字一律不碰样式（CSS 默认 --p:0% 就是"还没唱"），所以每帧最多写 2 个字。
function paintLyric(at) {
  while (lyricIndex + 1 < lyricWords.length && at >= lyricWords[lyricIndex + 1].startSec) {
    finishLyricWord(lyricIndex);
    lyricIndex += 1;
    lyricWords[lyricIndex].node.classList.add('lit');
  }
  const word = lyricWords[lyricIndex];
  if (!word) return;
  const span = Math.max(0.05, word.endSec - word.startSec);
  const p = Math.min(1, Math.max(0, (at - word.startSec) / span));
  if (p === word.p) return;
  word.p = p;
  word.node.style.setProperty('--p', (p * 100).toFixed(2) + '%');
}

// 一个字唱完：线停在它右边（p=100%），下一种状态不再显示分界线。
function finishLyricWord(index) {
  const word = lyricWords[index];
  if (!word) return;
  word.node.classList.remove('lit');
  word.node.classList.add('full');
  if (word.p === 1) return;
  word.p = 1;
  word.node.style.setProperty('--p', '100%');
}

function startTracking(segment, playing) {
  tracking = {
    segment,
    mode: playing ? 'audio' : 'clock',
    base: segment.startSec,
    startedAt: performance.now(),
    last: segment.startSec
  };
}

// 当前唱到哪一秒（片段内的绝对秒数）。播放可用时**只信 audio.currentTime**；
// 播放不可用/被系统打断时从最后一次位置接着用 performance.now() 等速推进，
// 两条路径输出同一个时间单位，下面是同一份比较逻辑。
function position() {
  if (!tracking) return 0;
  if (tracking.mode === 'audio') {
    const at = guide.currentTime;
    if (!guide.paused && !guide.ended && Number.isFinite(at)) {
      tracking.last = at;
      return at;
    }
    fallbackClock();
  }
  const at = tracking.base + (performance.now() - tracking.startedAt) / 1000;
  tracking.last = at;
  return at;
}

function fallbackClock() {
  if (!tracking || tracking.mode !== 'audio') return;
  tracking.mode = 'clock';
  tracking.base = tracking.last;
  tracking.startedAt = performance.now();
  // 原曲已经不可用，别让它继续出声却又不参与计时。
  guide.pause();
  noteGuide('原曲播放中断，已改用计时驱动高亮，录音不受影响。');
}

function noteGuide(text) {
  const node = $('#guideNote');
  node.textContent = text || '';
  node.hidden = !text;
}

function seekGuide(seconds) {
  try {
    // 元数据还没到时定位会被忽略甚至抛错，等 play() 之后再对一次就够了。
    if (guide.readyState > 0) guide.currentTime = Math.max(0, number(seconds));
  } catch {
    // 定位失败不影响录音，播放本身仍会把时间轴带起来。
  }
}

function stopGuide() {
  try { guide.pause(); } catch { /* 元素还没加载时暂停是空操作 */ }
}

// 跟唱原曲：加载 → 定位到本句起点 → 播放。
// 关掉"跟唱"时把音量设 0 而不是暂停，这样高亮节奏与开着的完全一致。
async function startGuide(segment) {
  if (!song?.audioUrl) return false;
  guide.volume = $('#follow').checked ? 1 : 0;
  const loaded = await Promise.race([
    loadGuide(),
    new Promise(resolve => setTimeout(() => resolve(false), 4000))
  ]);
  if (!loaded) return false;
  seekGuide(segment.startSec);
  const play = guide.play();
  play.catch(() => {});
  const started = await Promise.race([
    play.then(() => true, () => false),
    new Promise(resolve => setTimeout(() => resolve(false), 2500))
  ]);
  // 超时之后原曲可能才真正起播：立刻停掉，避免"听得见声音但不参与计时"的错位。
  if (!started) play.then(() => guide.pause(), () => {});
  return started;
}

// 整首片段只取一次；音频走同一套 request 封装，模拟模式下拿到的是本地生成的示例旋律。
function loadGuide() {
  if (!song?.audioUrl) return Promise.resolve(false);
  if (guideSongId === song.id && guidePromise) return guidePromise;
  guideSongId = song.id;
  const token = ++guideToken;
  guidePromise = (async () => {
    try {
      const blob = await api.media(song.audioUrl);
      if (token !== guideToken) return false;
      guideUrl = URL.createObjectURL(blob);
      guide.src = guideUrl;
      return true;
    } catch {
      // 文件缺失/接口失败：返回 false，走计时降级，不阻塞录音。
      return false;
    }
  })();
  return guidePromise;
}

function clearGuide() {
  guideToken++;                 // 作废还在路上的加载
  stopGuide();
  guide.removeAttribute('src');
  guide.load();
  if (guideUrl) URL.revokeObjectURL(guideUrl);
  guideUrl = null;
  guideSongId = null;
  guidePromise = null;
  noteGuide('');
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
      failure(message, () => showPerson(firstPendingPerson()), '检查录音');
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

// 关掉跟唱不是暂停：仍然播放，只把音量降到 0，高亮速度保持完全一致。
$('#follow').onchange = e => { guide.volume = e.target.checked ? 1 : 0; };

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
  clearGuide();
  recordings.clear();
  names = [];
  count = 3;
  index = 0;
  lineIndex = 0;
  tracking = null;
  ending = false;
  // 回到首页时重置为"尽量唱满"：现在的曲子每首 12 句，默认 4 句会和
  // "每人至少 5 秒"冲突（3 人 × 5 秒 = 15 秒，4 句通常只有 12–16 秒）。
  lineCount = 8;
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
      data.persons.some(person => person.id == null)) {
    throw new Error('歌词分配不完整，请重新获取。');
  }
  // 统一成内部结构：优先 segments，缺失时用 lyricWords/lyricText 兜底。
  for (const person of data.persons) person.segments = segmentsOf(person);
  if (data.persons.some(person => !person.segments.length)) {
    throw new Error('歌词分配不完整，请重新获取。');
  }
  // 换了会话就是另一份分配：服务端已经没有旧录音，本地也不能继续算完成。
  if (session?.sessionId !== data.sessionId) recordings.clear();
  session = data;
  // 以服务端返回的人数为准：句数约束下后端可能调整分配人数，界面跟着走。
  count = data.persons.length;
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
    // 后端可能因为"每人至少 5 秒"拒绝这次组合。
    // 清空占位文案（.panel:empty 会隐藏空面板），让错误条上的建议成为唯一提示。
    $('#assign').textContent = '';
    throw error;
  }
  syncPeople();
  // 分配结果一句一行列出：逐句录音时用户要能一眼看到"第几句唱什么"。
  $('#assign').replaceChildren(...session.persons.map((person, i) => {
    const row = element('div', null, 'assignment');
    const input = element('input');
    input.setAttribute('aria-label', '第 ' + (i + 1) + ' 位姓名');
    input.placeholder = '歌手 ' + (i + 1);
    input.value = names[i] || '';
    input.oninput = () => { names[i] = input.value; };
    const list = element('div', null, 'segments');
    person.segments.forEach((segment, n) => {
      const item = element('div', null, 'segLine');
      item.append(element('i', '第 ' + (n + 1) + ' 句'), element('span', segment.text));
      list.append(item);
    });
    const spot = element('small', Number.isFinite(person.durSec) ? person.durSec.toFixed(1) + ' 秒' : '');
    row.append(element('b', '0' + (i + 1)), input, list, spot);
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
    // 改名会建一份新会话，之前的录音不在新会话里（createSession 会清空本地记录）。
    await createSession();
  }
  showPerson(0);
}

// ---- 逐句录音的状态机 ----
// 顺序固定：同一位歌手的第 1 句 → 第 N 句，全部录完才允许切到下一位。
// 每一句有四种状态：待录（无 take）、录音中（mic 存在）、已录好（usable）、
// 录了但不能用（UNCLEAR / 上传失败），界面与按钮都按状态推出来。
function showPerson(i) {
  const person = session.persons[i];
  const pending = person.segments.findIndex((_, n) => !usableAt(person, n));
  // 有没收的句子就从那一句开始；全录完了就停在最后一句方便回看重录。
  showLine(i, pending >= 0 ? pending : person.segments.length - 1);
}

function showLine(i, n) {
  index = i;
  lineIndex = n;
  ending = false;
  show('record');
  const person = session.persons[i];
  const segment = person.segments[n];
  const take = takeAt(person, n);
  const length = segmentLength(segment);
  const done = take?.usable === true;
  // 顶部进度：歌手 2/3 · 第 1/4 句
  $('#turn').textContent = song.title + '　·　歌手 ' + (i + 1) + '/' + count +
    ' · 第 ' + (n + 1) + '/' + person.segments.length + ' 句';
  $('#who').textContent = person.segments.length > 1
    ? person.name + ' · 第 ' + (n + 1) + ' 句'
    : person.name;
  buildLyric(segment);
  // 只有真的录过才判断"够不够长"，刚进录音页的 00:00 不算警告。
  setTimer(take?.duration || 0, length, Boolean(take));
  $('#meter').value = -60;
  $('#note').textContent = done && take.hint
    ? take.hint
    : '这一句大约 ' + length.toFixed(1) + ' 秒，唱到句末会自动停止。';
  $('#previous').hidden = false;
  $('#previous').textContent = i ? '上一位' : '返回分组';
  $('#previous').disabled = false;
  const step = done ? nextStep() : null;
  $('#next').hidden = !step;
  $('#next').textContent = step?.label || '下一句';
  if (mic) {
    $('#capture').className = 'primary recording';
    $('#capture').textContent = '停止录音';
    $('#previous').disabled = true;
    hint('录音中，唱到句末会自动停止。', 'muted');
  } else if (done) {
    $('#capture').className = 'secondary';
    $('#capture').textContent = '重录这句';
    hint('这句好了', 'good');
  } else if (take) {
    $('#capture').className = 'secondary';
    $('#capture').textContent = '重录这句';
    hint(take.hint || '这句还不能用，请重录。', take.color || 'bad');
  } else {
    $('#capture').className = 'primary';
    $('#capture').textContent = '开始录音';
    hint('准备好后点击开始录音', 'muted');
  }
  if (take?.uploadError) {
    hint('上传未完成，已保留本次录音。', 'warn');
    failure(take.uploadError, () => upload(person.id, n), '重试上传');
  }
}

// "下一句"的去向：本句必须已录好；同一位还有没收的句子就继续，
// 全部收完才换人，全员收完才允许生成。
function nextStep() {
  const person = current();
  const pending = person.segments.findIndex((_, n) => !usableAt(person, n));
  if (pending >= 0) {
    if (pending === lineIndex) return null;
    return { label: '下一句', go: () => showLine(index, pending) };
  }
  if (session.persons.every(personUsable)) return { label: '生成合唱', go: render };
  return { label: '下一位', go: nextPerson };
}

function nextPerson() {
  const later = session.persons.findIndex((person, i) => i > index && !personUsable(person));
  const target = later >= 0 ? later : session.persons.findIndex(person => !personUsable(person));
  if (target >= 0) showPerson(target);
}

function firstPendingPerson() {
  if (!session?.persons?.length) return 0;
  const i = session.persons.findIndex(person => !personUsable(person));
  return i >= 0 ? i : session.persons.length - 1;
}

$('#review').onclick = () => run(() => showPerson(firstPendingPerson()));
$('#previous').onclick = () => run(() => {
  if (index) return showPerson(index - 1);
  return setup();
});
$('#next').onclick = () => run(() => nextStep()?.go());

// 重录一句：本地作废这一条，服务端按同一 lineIndex 再传一次就是覆盖。
// 不调用 /api/retry —— 它会把这_位_歌手其他句子一起清掉，逐句流程下反而更危险。
function retake(i, n) {
  const person = session.persons[i];
  stopGuide();
  recordings.get(person.id)?.delete(n);
  showLine(i, n);
}

$('#capture').onclick = () => {
  if (mic) return run(stop);
  const person = current();
  const n = lineIndex;
  if (takeAt(person, n)) {
    return run(async () => {
      retake(index, n);
      await record();
    });
  }
  return run(record);
};

async function record() {
  const person = current();
  const segment = person.segments[lineIndex];
  // 没有可用时间轴的极端数据（start=end）就别自动停，交给用户手动停。
  const limit = segmentLength(segment) > 0.2 ? segment.endSec : Infinity;
  ending = false;
  hint('正在准备录音…');
  // 原曲与麦克风都在这一拍发起：两者都依赖用户手势，先发起更容易被浏览器放行。
  const playback = startGuide(segment);
  let handle;
  try {
    const source = $('#source').value;
    handle = window.__MOCK__ && source !== 'mic' ? simulateMic(source) : await startMic(() => {
      resetMic();
      failure('录音中断，请检查麦克风后重试。', record);
    });
  } catch (error) {
    // 原曲可能还在加载/起播：录音没开始就别让它出声。
    playback.then(() => stopGuide(), () => {});
    stopGuide();
    hint('未开始录音');
    failure(error.message, record);
    return;
  }
  mic = handle;
  $('#previous').disabled = true;
  $('#next').hidden = true;
  $('#capture').textContent = '停止录音';
  $('#capture').className = 'primary recording';
  const playing = await playback;
  if (playing) {
    // 等麦克风这会儿原曲已经往前走了一点，拉回句首让两边同一刻起步。
    seekGuide(segment.startSec);
    noteGuide('');
  } else {
    noteGuide('原曲没能播放（文件缺失或浏览器限制），已改用计时驱动高亮，录音不受影响。');
  }
  startTracking(segment, playing);
  startTick(segment, limit);
}

// 一个 rAF 循环同时做四件事：推进高亮、刷新电平、走计时、到句尾自动停。
// 高亮位置来自 position()，不是"按下录音后过了多久"，所以播放快慢 = 高亮快慢。
function startTick(segment, limit) {
  unschedule();
  let quietSince = null;
  let silent = null;
  const tick = () => {
    const at = position();
    paintLyric(at);
    const db = mic?.level?.() ?? -60;
    $('#meter').value = Math.max(-60, db);
    setTimer(Math.max(0, at - segment.startSec), segmentLength(segment), true);
    if (db < -60) quietSince ??= performance.now();
    else quietSince = null;
    const quiet = quietSince !== null && performance.now() - quietSince >= 2000;
    if (quiet !== silent) {
      silent = quiet;
      if (quiet) hint('没听到声音，请检查麦克风或靠近一点。', 'warn');
      else hint('录音中，唱到句末会自动停止。', 'muted');
    }
    if (at >= limit) {
      finishAutomatically();
      return;
    }
    scheduleNext(tick);
  };
  tickFn = tick;
  tick();
}

// 页面不可见时浏览器会冻结 rAF：这时改用低频定时器接力，
// 保证高亮不空转、到句末仍然会自动停止；回到前台再换回逐帧。
function scheduleNext(tick) {
  if (document.hidden) {
    timerFrame = true;
    frame = setTimeout(tick, 300);
  } else {
    timerFrame = false;
    frame = requestAnimationFrame(tick);
  }
}

function unschedule() {
  if (!frame) return;
  if (timerFrame) clearTimeout(frame);
  else cancelAnimationFrame(frame);
  frame = 0;
}

document.addEventListener('visibilitychange', () => {
  if (!tickFn) return;
  unschedule();
  scheduleNext(tickFn);
});

function finishAutomatically() {
  if (ending) return;
  ending = true;
  run(stop);
}

function resetMic() {
  unschedule();
  tickFn = null;
  tracking = null;
  mic = null;
  ending = false;
  showLine(index, lineIndex);
}

async function stop() {
  if (!mic) return;
  unschedule();
  tickFn = null;
  tracking = null;
  stopGuide();
  const person = current();
  const n = lineIndex;
  hint('正在处理录音…');
  let audio;
  try {
    audio = await mic.stop();
  } catch {
    mic = null;
    resetMic();
    failure('录音无法解码，请检查设备并多说几秒后重试。', record, '重新录音');
    return;
  }
  mic = null;
  setTake(person, n, { audio, duration: (audio.size - 44) / 88200 });
  await upload(person.id, n);
}

async function upload(personId, n) {
  const at = session.persons.findIndex(person => person.id === personId);
  if (at < 0) throw new Error('录音数据与本次会话不匹配，请重新选曲。');
  const person = session.persons[at];
  const take = takeAt(person, n);
  if (!take?.audio) { showLine(at, n); return; }
  delete take.uploadError;
  hint('正在上传并分析声音…');
  try {
    // lineIndex 原样回传：它就是 segments[].lineIndex，后端靠它认这是第几句。
    const data = await api.record(session.sessionId, person.id, take.audio, person.segments[n].lineIndex);
    const analysis = data.analysis;
    if (!analysis || data.personId !== person.id || !Object.hasOwn(analyses, analysis.status)) {
      throw new Error('录音分析结果与当前录音不匹配。');
    }
    const [color, fallback] = analyses[analysis.status];
    take.submitted = true;
    take.usable = analysis.status !== 'UNCLEAR' && analysis.usable === true;
    take.hint = data.hint || fallback;
    take.duration = analysis.durationSec;
    take.color = take.usable ? color : 'bad';
    delete take.audio;
  } catch (error) {
    if (['UNCLEAR_AUDIO', 'UNSUPPORTED_AUDIO', 'PAYLOAD_TOO_LARGE'].includes(error.code)) {
      Object.assign(take, { usable: false, hint: error.message, color: 'bad' });
      delete take.audio;
    } else if (error.code === 'INVALID_SESSION') {
      throw error;
    } else {
      // 保留本次录音，错误条上的"重试上传"直接复用它。
      take.uploadError = error instanceof TypeError ? '录音分析结果不完整。' : error.message;
    }
  } finally {
    $('#status').value = simulation.status;
    $('#failUpload').checked = simulation.failUpload;
  }
  showLine(at, n);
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
  // 分三档：全过=绿；只有一项且轻微超标=黄（提示）；其余=红（异常）。
  // 为什么：音色距离这种指标常常是 0.358 对上限 0.35，只差一点点。
  // 一律标红会让人以为成品坏了，其实只是"这一版音色偏了一点点"。
  const failed = qualityGate.checks.filter((c) => !c.pass);
  const nearMiss = !passed && failed.length === 1 && (() => {
    const c = failed[0];
    return Number.isFinite(c.value) && Number.isFinite(c.limit) && c.value <= c.limit * 1.12;
  })();
  $('#banner').hidden = passed || nearMiss;
  $('#gate').textContent = passed ? '质量通过' : nearMiss ? '音色略偏' : '质量异常';
  $('#gate').className = passed ? 'good' : nearMiss ? 'warn' : 'bad';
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
  // 逐句之后重录也要精确到句：一位歌手可能只想重唱其中一句。
  $('#retakes').replaceChildren(...session.persons.flatMap((person, i) =>
    person.segments.map((segment, n) => {
      const label = person.name + ' · 第 ' + (n + 1) + ' 句';
      const button = element('button', '重录 · ' + label, 'secondary');
      button.onclick = () => run(() => retake(i, n));
      return button;
    })));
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
  unschedule();
  tickFn = null;
  tracking = null;
  mic?.release();
  clearPlayer();
  clearGuide();
});
run(home);

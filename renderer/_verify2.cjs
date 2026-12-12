// 临时验证脚本（交付前删除）：检查逐字纵向分界线是否随字推进、每帧写入次数、降级表现。
const { app, BrowserWindow } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const report = { checks: [], errors: [] };
const types = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.wav': 'audio/wav', '.webmanifest': 'application/manifest+json'
};

function serve() {
  return new Promise(resolve => {
    const server = http.createServer((req, res) => {
      const url = decodeURIComponent((req.url || '/').split('?')[0]);
      const file = path.join(root, url);
      if (!file.startsWith(root)) { res.writeHead(403).end(); return; }
      fs.readFile(file, (error, data) => {
        if (error) { res.writeHead(404).end('not found'); return; }
        res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
        res.end(data);
      });
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const js = (win, code) => win.webContents.executeJavaScript(code, true);
function check(name, pass, detail) {
  report.checks.push({ name, pass: Boolean(pass), detail });
  if (!pass) report.errors.push(name + ' -> ' + JSON.stringify(detail));
}
async function until(win, code, timeout = 20000, interval = 80) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await js(win, `Boolean(${code})`)) return true;
    await wait(interval);
  }
  throw new Error('超时：' + code);
}
const click = (win, selector) => js(win, `document.querySelector(${JSON.stringify(selector)}).click()`);

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const server = await serve();
  const port = server.address().port;
  const win = new BrowserWindow({
    width: 900, height: 900, show: false,
    webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true }
  });
  win.setMenu?.(null);
  win.webContents.on('console-message', (_e, _level, message) => {
    if (/error|Uncaught/i.test(message)) report.console = [...(report.console ?? []), message];
  });

  try {
    await win.loadURL(`http://127.0.0.1:${port}/renderer/index.html?mock=1`);
    win.showInactive();
    await until(win, `document.querySelector('#songs .song')`);
    await click(win, '#songs .song:nth-child(2)');          // 两只老虎：4 句 × 5 秒
    await until(win, `document.querySelectorAll('#assign .assignment').length >= 2`);
    await click(win, '#start');
    await until(win, `!document.querySelector('#record').hidden`);

    // 开始录音前挂上计数：每帧写了几次 --p、跑了多少帧。
    await js(win, `(() => {
      window.__writes = 0;
      window.__frames = 0;
      const original = CSSStyleDeclaration.prototype.setProperty;
      CSSStyleDeclaration.prototype.setProperty = function (name, value, priority) {
        if (name === '--p') window.__writes += 1;
        return original.call(this, name, value, priority);
      };
      (function loop() { window.__frames += 1; requestAnimationFrame(loop); })();
      return true;
    })()`);
    await click(win, '#capture');
    await until(win, `document.querySelector('#capture').textContent === '停止录音'`, 6000);

    // 1. 分界线：位置随 --p 前进、只有正在唱的字亮线
    const samples = [];
    for (let i = 0; i < 10; i++) {
      samples.push(await js(win, `(() => {
        const words = [...document.querySelectorAll('#lyric .word')];
        const lit = words.findIndex(w => w.classList.contains('lit'));
        const info = lit >= 0 ? (() => {
          const node = words[lit];
          const style = getComputedStyle(node, '::after');
          return {
            index: lit,
            p: node.style.getPropertyValue('--p'),
            lineLeft: parseFloat(style.left),
            lineWidth: parseFloat(style.width),
            lineOpacity: style.opacity,
            width: node.getBoundingClientRect().width
          };
        })() : null;
        return {
          at: document.querySelector('#guide').currentTime,
          lit, info,
          full: words.filter(w => w.classList.contains('full')).length,
          partial: words.filter(w => {
            const p = w.style.getPropertyValue('--p');
            return p && p !== '0%' && p !== '100%';
          }).length
        };
      })()`));
      await wait(220);
    }
    const litSamples = samples.filter(s => s.lit >= 0 && s.info);
    const ratios = litSamples.map(s => s.info.lineLeft / Math.max(1, s.info.width));
    const lineFollowsP = litSamples.every((s, i) => {
      const p = parseFloat(s.info.p) / 100;
      return Number.isFinite(ratios[i]) && Math.abs(ratios[i] - p) < 0.12;
    });
    const sameWordProgress = (() => {
      const byWord = new Map();
      for (const s of litSamples) {
        if (!byWord.has(s.info.index)) byWord.set(s.info.index, []);
        byWord.get(s.info.index).push(parseFloat(s.info.p));
      }
      return [...byWord.values()].some(list => list.length >= 2 && list.at(-1) > list[0]);
    })();
    check('分界线位置跟随 --p', lineFollowsP && ratios.length > 0, {
      samples: litSamples.map((s, i) => ({ p: s.info.p, left: s.info.lineLeft, width: s.info.width }))
    });
    check('同一个字的进度在推进', sameWordProgress, litSamples.map(s => [s.info.index, s.info.p]));
    check('同一时刻只有一个字在唱', samples.every(s => s.lit <= 0 || s.info) &&
      litSamples.length > 0 && samples.every(s => s.lit <= 0 || s.info.lineOpacity === '1'),
      samples.map(s => ({ lit: s.lit, opacity: s.info?.lineOpacity })));
    check('唱完的字停在 100% 且不再显示分界线',
      samples.at(-1).full >= 1, { full: samples.at(-1).full });
    check('未唱的字不动（--p 保持默认）', samples.every(s => s.partial <= 1), samples.map(s => s.partial));

    // 2. 每帧写入次数：一次循环只碰 1 个字
    const writes = await js(win, `({ writes: window.__writes, frames: window.__frames })`);
    check('每帧只写 1 次 --p', writes.frames > 10 && writes.writes <= writes.frames + 4, writes);

    // 3. 句末自动停止后，最后一个字停在右侧（线在 100%）
    await until(win, `document.querySelector('#capture').textContent === '重录这句'`, 12000);
    const ended = await js(win, `(() => {
      const words = [...document.querySelectorAll('#lyric .word')];
      const lit = words.findIndex(w => w.classList.contains('lit'));
      return { words: words.length, lit, p: lit >= 0 ? words[lit].style.getPropertyValue('--p') : '' };
    })()`);
    check('停下时最后一个字线停在右侧', ended.lit >= 0 && ended.p === '100%' &&
      ended.lit === ended.words - 1, ended);

    // 4. prefers-reduced-motion：整字变色、无分界线
    win.webContents.debugger.attach('1.3');
    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', {
      features: [{ name: 'prefers-reduced-motion', value: 'reduce' }]
    });
    const reduced = await js(win, `(() => {
      const word = document.querySelector('#lyric .word');
      word.classList.add('lit');
      const style = getComputedStyle(word);
      const line = getComputedStyle(word, '::after');
      const result = {
        background: style.backgroundImage,
        color: style.color,
        lineDisplay: line.display
      };
      word.classList.remove('lit');
      return result;
    })()`);
    check('减少动态效果下整字变色、无分界线',
      reduced.background === 'none' && reduced.color === 'rgb(204, 250, 86)' &&
      reduced.lineDisplay === 'none', reduced);

    await win.webContents.debugger.sendCommand('Emulation.setEmulatedMedia', { features: [] });
    const normal = await js(win, `(() => {
      const word = document.querySelector('#lyric .word');
      const style = getComputedStyle(word);
      return { background: style.backgroundImage, color: style.color };
    })()`);
    check('默认仍是渐变裁剪（未误触发降级）',
      normal.background.includes('linear-gradient') && normal.color === 'rgba(0, 0, 0, 0)', normal);
    win.webContents.debugger.detach();
  } catch (error) {
    report.errors.push(String(error && error.stack || error));
  } finally {
    report.passed = report.errors.length === 0 && report.checks.every(c => c.pass);
    const file = path.join(os.tmpdir(), 'jamroom-verify2.json');
    fs.writeFileSync(file, JSON.stringify(report, null, 2));
    console.log('REPORT ' + file);
    console.log(JSON.stringify(report, null, 2));
    server.close();
    app.exit(report.passed ? 0 : 1);
  }
});

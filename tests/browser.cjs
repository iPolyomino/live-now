const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');

const run = promisify(execFile);
const chrome = process.env.CHROME_BIN || (process.platform === 'darwin'
  ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  : 'chromium');
const staticDir = path.join(__dirname, '..', 'static');

const setup = `<script>
let now = 0, wallTime = 1700000000000, timerTick, countTick, source;
// Run the real page with a deterministic timer and no external WebSocket connection.
Object.defineProperty(performance, 'now', {value: () => now});
Date.now = () => wallTime;
window.setInterval = (callback, delay) => {
  if (delay === 1000) { countTick = callback; return 2; }
  timerTick = callback;
  return 1;
};
window.clearInterval = () => { timerTick = null; };
window.EventSource = class {
  static CLOSED = 2;
  constructor() { source = this; }
  addEventListener(name, callback) { this[name] = callback; }
};
const fake = (id) => ({id: String(id), screen_id: 'demo_' + id, title: 'Live ' + id, broadcaster_name: 'Demo', created: 1700000000, subtitle: id === 1 ? 'Test subtitle' : '', current_view_count: 0, tags: id === 1 ? ['Test tag'] : [],
  thumbnail: 'https://imagegw03.twitcasting.tv/fake.png', avatar: id === 42 ? null : 'https://imagegw02.twitcasting.tv/fake.png'});
localStorage.setItem('live-now:saved', JSON.stringify([fake(900)]));
</script>`;

const testScript = `<script>
window.addEventListener('load', () => {
  const id = name => document.getElementById(name);
  const require = (condition, label) => { if (!condition) throw Error(label); };
  const send = (...items) => source.history({data: JSON.stringify(items.map(fake))});
  const title = () => id('live-title').textContent;
  const tick = (value) => { now = value; timerTick?.(); };
  try {
    require(id('saved-count').textContent === '1件', 'restore from storage');
    require(id('mute-player').disabled && !id('waiting').hidden && id('playback-help').hidden, 'waiting for first live');
    const controls = id('interval').closest('[role="group"]');
    require(controls?.getAttribute('aria-label') === '切替設定', 'named switch controls group');
    for (const control of ['auto-switch', 'interval', 'progress']) {
      require(id(control).labels[0]?.textContent.trim(), 'label for ' + control);
    }
    source.onopen();
    require(id('connection-status').textContent === '接続済み', 'connected');
    source.onerror();
    require(id('connection-status').textContent === '再接続中', 'reconnecting');
    source.readyState = EventSource.CLOSED;
    source.onerror();
    require(id('connection-status').textContent === '切断', 'closed');
    source.onopen();
    send(1);
    require(title() === 'Live 1', 'initial live');
    require(id('incoming-count').textContent === '直近1分：1件', 'count recent start in initial history');
    wallTime += 60000;
    countTick();
    require(id('incoming-count').textContent === '直近1分：0件', 'expire count without an SSE update');
    require(id('incoming-list').children.length === 1, 'keep expired live in history');
    require(id('live-subtitle').textContent === 'Test subtitle' && !id('live-subtitle').hidden, 'subtitle');
    require(id('live-viewers').textContent === '0 人' && !id('live-viewers').parentElement.hidden, 'zero viewers');
    require(id('live-tags').children.length === 1 && !id('live-tags').hidden, 'tags');
    require(id('broadcaster').textContent === 'Demo' && id('broadcaster-avatar').querySelector('img')?.src.endsWith('/fake.png'), 'watch avatar by name');
    const embed = new URL(id('player').src);
    require(embed.searchParams.get('auto_play') === 'true' && embed.searchParams.get('default_mute') === 'true', 'initial muted autoplay');
    require(id('player').allow.includes('autoplay'), 'autoplay permission');
    const isIOS = /iPhone|iPad/.test(navigator.userAgent);
    const mute = id('mute-player');
    require(mute.hidden === isIOS && mute.disabled === isIOS, 'app mute button visibility by platform');
    require(id('playback-help').hidden === !isIOS, 'playback hint visibility by platform');
    if (isIOS) {
      require(getComputedStyle(mute).display === 'none', 'app mute button is hidden');
      require(id('playback-help').textContent.includes('プレイヤー内のミュート解除ボタン'), 'embedded unmute hint');
    } else {
      for (const icon of mute.querySelectorAll('img')) {
        require(icon.complete && icon.naturalWidth === 24 && icon.naturalHeight === 24, 'SVG image decoded');
      }
      const isShown = (selector) => getComputedStyle(mute.querySelector(selector)).display !== 'none';
      require(!isShown('.sound-waves') && isShown('.muted-mark'), 'muted icon');
      require(mute.getAttribute('aria-pressed') === 'true', 'initial mute button state');
      mute.click();
      require(isShown('.sound-waves') && !isShown('.muted-mark'), 'sound icon');
      require(mute.getAttribute('aria-pressed') === 'false' && new URL(id('player').src).searchParams.get('default_mute') === 'false', 'unmute current');
      mute.click();
      require(mute.getAttribute('aria-pressed') === 'true' && new URL(id('player').src).searchParams.get('default_mute') === 'true', 'mute current');
    }
    send(...Array.from({length: 40}, (_, i) => 41 - i));
    require(title() === 'Live 1', 'hold current video');
    const list = id('incoming-list');
    require(list.children.length === 40 && list.children[0].dataset.id === '41', 'history order');
    for (const card of [list.firstElementChild, id('saved-list').firstElementChild]) {
      const box = card.getBoundingClientRect();
      const star = card.querySelector('.save-live').getBoundingClientRect();
      require(star.left > box.left && star.right < box.right && star.top > box.top && star.bottom < box.bottom, 'star inside card');
    }
    require(list.scrollHeight > list.clientHeight, 'scrollable list');
    list.scrollTop = 240;
    const visibleCard = Array.from(list.children).find(card => card.getBoundingClientRect().bottom > list.getBoundingClientRect().top);
    const offset = visibleCard.getBoundingClientRect().top;
    send(...Array.from({length: 41}, (_, i) => 42 - i));
    require(Math.abs(visibleCard.getBoundingClientRect().top - offset) < 2, 'scroll position');
    tick(15000);
    require(id('progress').value === 15, 'progress at midpoint');
    tick(30000);
    require(id('progress').value === id('progress').max && title() === 'Live 42', 'progress at max switches to newest');
    require(new URL(id('player').src).searchParams.get('default_mute') === 'true', 'mute carries over to next live');
    require(!id('broadcaster-avatar').querySelector('img'), 'hide missing watch avatar');
    require(id('live-subtitle').hidden && id('live-tags').hidden, 'clear previous details after switch');
    id('save-current').click();
    require(id('saved-count').textContent === '2件' && JSON.parse(localStorage.getItem('live-now:saved'))[0].id === '42', 'save current');
    id('saved-list').querySelector('.save-live').click();
    require(id('save-current').getAttribute('aria-pressed') === 'false', 'remove saved');
    id('auto-switch').click();
    require(timerTick === null && id('countdown').textContent === '自動切替オフ', 'stop automatic switching');
    send(43, 42, 41);
    const next = id('next');
    next.focus({ preventScroll: true });
    require(document.activeElement === next && next.matches(':focus-visible'), 'latest live button can receive visible focus');
    require(getComputedStyle(next).outlineStyle === 'solid', 'latest live button focus outline');
    require(getComputedStyle(next.parentElement).backgroundColor === 'rgba(0, 0, 0, 0)', 'transparent button wrapper');
    id('next').click();
    require(title() === 'Live 43', 'manual switch');
    list.querySelectorAll('.open-live')[1].click();
    require(title() === 'Live 42', 'select a history item');
    id('auto-switch').click();
    id('next').click();
    tick(60000);
    require(title() === 'Live 42', 'auto steps back once');
    tick(90000);
    require(title() === 'Live 41', 'auto steps back again');
    const lastPlayer = id('player').src;
    tick(120000);
    require(title() === 'Live 41' && id('player').src === lastPlayer, 'stay at oldest');
    send(44, 43, 42, 41);
    tick(150000);
    require(title() === 'Live 44', 'new live takes priority');
    id('interval').value = '10';
    id('interval').dispatchEvent(new Event('change'));
    tick(159999);
    require(title() === 'Live 44', 'wait for new interval');
    tick(160000);
    require(title() === 'Live 43', 'switch at new interval');
    const areas = getComputedStyle(document.querySelector('.workspace')).gridTemplateAreas;
    require(innerWidth > 900 ? areas.includes('saved watch incoming') : areas.includes('"watch" "incoming" "saved"'), 'responsive layout');
    document.body.dataset.result = 'pass';
  } catch (error) {
    document.body.dataset.result = error.stack;
  }
});
</script>`;

test('Live Now in Chrome', async (t) => {
  const routes = new Map([
    ['/', ['index.html', 'text/html']],
    ['/app.js', ['app.js', 'text/javascript']],
    ['/style.css', ['style.css', 'text/css']],
    ['/vendor/beercss-5.0.3.css', ['vendor/beercss/beer.scoped.min.css', 'text/css']],
  ]);
  const assets = new Map();
  for (const [url, [file, type]] of routes) {
    const content = await fs.readFile(path.join(staticDir, file), 'utf8');
    assets.set(url, [type, url === '/' ? content.replace('</head>', setup + testScript + '</head>') : content]);
  }

  const server = http.createServer((request, response) => {
    const asset = assets.get(request.url);
    if (!asset) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': asset[0] + '; charset=utf-8' }).end(asset[1]);
  });
  t.after(() => server.close());
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  const devices = [
    { name: 'desktop', width: 1440 },
    { name: 'Android', width: 500, userAgent: 'Mozilla/5.0 (Linux; Android 15) Mobile' },
    { name: 'iPad', width: 1000, userAgent: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) Mobile' },
    { name: 'iPhone', width: 500, userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile' },
  ];
  for (const { name, width, userAgent } of devices) {
    await t.test(`${name} viewport ${width}px`, async (subtest) => {
      const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'live-now-chrome-'));
      subtest.after(() => fs.rm(profile, { recursive: true, force: true }));
      const { stdout } = await run(chrome, [
        '--headless', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
        '--host-resolver-rules=MAP *.twitcasting.tv ~NOTFOUND, MAP twitcasting.tv ~NOTFOUND',
        '--user-data-dir=' + profile, '--window-size=' + width + ',850', '--dump-dom',
        ...(userAgent ? ['--user-agent=' + userAgent] : []),
        'http://127.0.0.1:' + server.address().port,
      ], { timeout: 30_000, maxBuffer: 2 * 1024 * 1024 });
      const result = stdout.match(/<body data-result="([^"]+)"/)?.[1];
      assert.equal(result, 'pass', result || 'The browser did not complete the assertions');
    });
  }
});

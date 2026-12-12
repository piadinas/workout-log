import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Runs inside a disposable browser profile. These checks use real versionchange
// transactions, the production HTML loader, DOM events and a second app window.
async function exerciseDiary() {
  const check = (condition, message) => { if (!condition) throw new Error(message); };
  function openLegacy() {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('workout_log_v1', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => resolve(req.result);
    });
  }
  async function seed(db, data) {
    const tx = db.transaction('kv', 'readwrite');
    for (const [key, value] of Object.entries(data)) tx.objectStore('kv').put(value, key);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
    db.close();
  }
  const date = '2026-02-28';
  const record = { date, raw: 'BP 8@60', bodyWeight: null };
  let legacy = await openLegacy();
  await seed(legacy, { sessions_v1: [record, record] });
  let rejected = false;
  try { await DB.open(); } catch { rejected = true; }
  check(rejected, 'duplicate legacy dates must abort the upgrade');
  legacy = await openLegacy();
  const original = legacy.transaction('kv').objectStore('kv').get('sessions_v1');
  await new Promise(resolve => { original.onsuccess = resolve; });
  check(original.result.length === 2, 'rollback must preserve both source records');
  await seed(legacy, { sessions_v1: [record], draft_v1: { '2026-02-27': 'SQ 3x' }, glossary_v1: { BP:'Panca' } });

  async function launch() {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    frame.src = '/index.html';
    const end = Date.now() + 15000;
    while (Date.now() < end) {
      const win = frame.contentWindow;
      if (win?.initApp && win.eval('_hydrationState === "ready"')) {
        win.todayStr = () => '2026-12-04';
        return win;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error('editor did not finish hydration');
  }

  const app = await launch();
  const second = await launch();
  const id = name => app.document.getElementById(name);
  function chooseDay(day) {
    id('logDateInput').value = day;
    id('logDateInput').dispatchEvent(new app.Event('change', { bubbles: true }));
  }
  chooseDay(date);
  check(id('logInput').value === record.raw, 'legacy session did not reach the editor');
  id('dayPrev').click();
  check(id('logInput').value === 'SQ 3x', 'previous-day button did not restore the draft');
  id('dayNext').click();
  check(id('logInput').value === record.raw, 'next-day button did not restore the workout');
  check(app.eval('State.glossary.BP') === 'Panca', 'migration lost the glossary');

  chooseDay('2026-03-01');
  for (const [reps, weight] of [['9', ''], ['6', '2.5']]) {
    id('qaAbbr').value = 'DIPS';
    id('qaReps').value = reps;
    id('qaWeight').value = weight;
    id('btnQaAdd').click();
  }
  const visible = id('logInput').value;
  let shared;
  Object.defineProperties(app.navigator, {
    canShare: {value: () => true}, share: {value: ({files}) => { shared = files[0]; return Promise.resolve(); }},
  });
  id('btnFileMenu').click();
  app.document.querySelector('[data-fm="export"]').click();
  check(!!shared, 'share was not called during the click');
  const copy = app.txtToSessions(await shared.text());
  check(copy.sessions.find(s => s.date === '2026-03-01')?.exercises[0].volume === 15, 'immediate export lost the zavorra');
  check(copy.drafts['2026-02-27'] === 'SQ 3x', 'immediate export lost another draft');
  check(await app.autosaveCommit(), 'first edit failed');

  const otherInput = second.document.getElementById('logInput');
  const otherDate = second.document.getElementById('logDateInput');
  otherDate.value = '2026-03-02';
  otherDate.dispatchEvent(new second.Event('change'));
  otherInput.value = 'LM 8@50';
  otherInput.dispatchEvent(new second.Event('input'));
  check(await second.autosaveCommit(), 'second window edit failed');
  check(second.eval("getSessByDate().get('2026-03-01')?.raw") === visible, 'second window missed first window commit');

  const reopened = await launch();
  check(reopened.eval('State.sessions.length') === 3, 'reopening lost an independent date');
  check(reopened.eval("State.pendingDrafts['2026-02-27']") === 'SQ 3x', 'reopening lost a draft');
  await app.navigator.serviceWorker.ready;
  await fetch('/offline', {method:'POST'});
  const offline = await launch();
  check(!!offline.navigator.serviceWorker.controller, 'offline shell must be controlled by the worker');
  check(offline.eval("getSessByDate().get('2026-03-01')?.raw") === visible, 'offline reopening lost the workout');
  const manifest = await (await offline.fetch('manifest.json')).json();
  for (const icon of manifest.icons) {
    const response = await offline.fetch(icon.src);
    check(response.ok, 'missing offline icon ' + icon.src);
    const bitmap = await offline.createImageBitmap(await response.blob());
    check(bitmap.width + 'x' + bitmap.height === icon.sizes, 'incorrect dimensions for ' + icon.src);
    bitmap.close();
  }

  // Use only the temporary offline profile for the workout flows.
  const doc = offline.document;
  const get = name => doc.getElementById(name);
  for (const [id, family] of [['pickDate', 'Source Serif 4'], ['heroStats', 'Geist'], ['logInput', 'Geist Mono']]) {
    const style = offline.getComputedStyle(get(id));
    check(style.fontFamily.split(',')[0].replaceAll('"', '') === family, 'incorrect font on ' + id);
    const loaded = await doc.fonts.load(style.fontWeight + ' ' + style.fontSize + ' "' + family + '"');
    check(loaded.length && loaded[0].status === 'loaded', 'font unavailable offline: ' + family);
  }
  const click = selector => {
    const node = doc.querySelector(selector);
    check(node && node.getClientRects().length && !node.disabled, 'unavailable control ' + selector);
    node.click();
  };
  const tab = name => click('[data-tab="' + name + '"]');
  click('#pickDate');
  click('#goToday');
  const field = get('logInput');
  const initial = field.value;
  tab('scheda');
  click('[data-view="3"]');
  click('[data-prepare="1"]');
  check(field.value === initial && get('qaAbbr').value === 'LC', 'picking a different row must only prepare it');
  check(get('planLabel').textContent === 'Post B', 'the selected plan was lost');
  get('qaWeight').value = '27,5';
  get('qaReps').value = '12';
  click('#btnQaAdd');
  const once = field.value;
  check(once.includes('LC 12@27.5'), 'comma load was not parsed');
  click('#btnQaAddBang');
  check(field.value.includes('LC 2x12@27.5!'), 'repeating a set did not carry over the fields');
  click('#undoLog');
  check(field.value === once, 'undo did not restore the previous text');
  check(get('restTimer').querySelector('.rc-time').textContent, 'recovery clock missing');
  click('#restTimer');
  click('#summary');
  check(get('sheet').open && get('preview').querySelector('.entry'), 'missing session sheet');
  click('#closeSheet');
  click('#planPick');
  click('[data-plan="-1"]');
  check(get('planLabel').textContent === 'Libera' && field.value === once, 'free mode changed the diary');
  check(await offline.autosaveCommit(), 'offline workout did not save');
  tab('storico');
  click('.arc-row[data-date="2026-02-28"]');
  click('.arc-detail [data-reuse]');
  check(get('qaAbbr').value === 'BP' && get('qaWeight').value === '60' && field.value === once, 'recall changed the workout');
  offline.eval('State.muscleGroups.LC = {femorali: 1}');
  tab('trend');
  check(doc.querySelectorAll('.muscle .ribbon').length === 9, 'the SFA band is incomplete');
  get('sfaRangeSel').value = '30g';
  get('sfaRangeSel').dispatchEvent(new offline.Event('change',{bubbles:true}));
  check(get('sfaRangeSel').value === '30g', 'weekly average selection lost');
  click('[data-group="posteriore"]');
  click('.contrib');
  click('.back-group');
  check(get('sheetTitle').textContent === 'Femorali e glutei', 'SFA detail navigation lost its origin');
  click('#closeSheet');
  tab('log');
  check(field.value === once, 'tab navigation changed the diary');
}

const enabled = Boolean(process.env.LEDGER_TEST_CHROME || process.env.GITHUB_ACTIONS);
test('Chromium migrates or rolls back a v1 diary, navigates, exports and reopens it offline', {
  skip: enabled ? false : 'Set LEDGER_TEST_CHROME to a Chrome executable, or run on GitHub Actions',
  timeout: 60000,
}, async t => {
  const profile = await mkdtemp(join(tmpdir(), 'ledger-browser-'));
  const root = new URL('../', import.meta.url);
  const files = new Map([
    ['/index.html','text/html'], ['/app.js','text/javascript'], ['/sw.js','text/javascript'],
    ['/icon.png','image/png'], ['/icon-192.png','image/png'], ['/manifest.json','application/json'],
    ['/fonts/source-serif-4.woff2','font/woff2'], ['/fonts/geist.woff2','font/woff2'], ['/fonts/geist-mono.woff2','font/woff2'],
  ]);
  let finish;
  const result = new Promise(resolve => { finish = resolve; });
  let offline = false;
  const server = createServer(async (req, res) => {
    if (req.url === '/offline' && req.method === 'POST') {
      offline = true; res.end(); return;
    }
    if (req.url === '/result' && req.method === 'POST') {
      let body = '';
      for await (const chunk of req) body += chunk;
      res.end(); finish(body); return;
    }
    if (req.url === '/check') {
      res.writeHead(200, {'Content-Type':'text/html'});
      res.end('<body><script src="/app.js"></script><script>(' + exerciseDiary.toString() +
        ')().then(() => "ok", e => e.stack || String(e)).then(body => fetch("/result", {method:"POST", body}));</script></body>');
      return;
    }
    if (offline) { res.writeHead(503); res.end(); return; }
    if (!files.has(req.url)) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, {'Content-Type':files.get(req.url)});
    res.end(await readFile(new URL(req.url.slice(1), root)));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const browser = spawn(process.env.LEDGER_TEST_CHROME || 'google-chrome', [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--disable-background-timer-throttling', '--disable-renderer-backgrounding',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--user-data-dir=' + profile, 'http://127.0.0.1:' + port + '/check',
  ], {stdio: 'ignore'});
  const stopped = once(browser, 'exit');
  const timeout = setTimeout(() => finish('browser did not report a result'), 45000);
  t.after(async () => {
    clearTimeout(timeout);
    if (browser.pid && browser.exitCode === null && browser.signalCode === null) {
      browser.kill(); await stopped.catch(() => {});
    }
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(profile, {recursive:true, force:true, maxRetries:3});
  });
  const outcome = await Promise.race([result, stopped.then(([code]) => 'browser exited with ' + code)]);
  assert.equal(outcome, 'ok');
});

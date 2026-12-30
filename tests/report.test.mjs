import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import { APP_SLUG, testOrigin } from '../electron/publik.mjs';
import { noDeviceIds } from '../src/report-text.js';

// "Report a Bug" (electron/electron-report.cjs, electron/publik-report.js). The report goes to a
// server on this computer, with a pretended Electron. Nothing here talks to publikhq.com.
const read = name => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');

test('the report goes out with the slug, the version and the install key, and an unsent text goes with the person to the next window', async t => {
  const ipcMain = Object.assign(new EventEmitter(), { handle: (_name, run) => { ipcMain.send = run; } });
  const app = Object.assign(new EventEmitter(), { getName: () => 'Ghost', getVersion: () => '9.9.9', whenReady: () => new Promise(() => {}) });
  const load = Module._load;
  Module._load = (name, ...more) => name === 'electron' ? { app, ipcMain, net: { fetch }, Menu: class { static setApplicationMenu() {} } } : load(name, ...more);
  process.getSystemVersion ??= () => '15.6';
  const { setupReport } = createRequire(import.meta.url)('../electron/electron-report.cjs');
  Module._load = load;

  let got;
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': request.headers['content-type'] } }).formData();
    got = { url: request.url, key: request.headers.authorization, slug: form.get('appSlug'), version: form.get('appVersion'), surface: form.get('surface') };
    response.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  setupReport({ slug: APP_SLUG, key: () => 'pk_test', url: `http://127.0.0.1:${server.address().port}/api/report` });
  const answer = await ipcMain.send({ senderFrame: {} }, { description: 'The map does not load.', screenshots: [] });
  assert.equal(answer.ok, true);
  assert.deepEqual(got, { url: '/api/report', key: 'Bearer pk_test', slug: 'ghost', version: '9.9.9', surface: 'in_app' });

  const info = () => { const event = {}; ipcMain.emit('publik-report:info', event); return event.returnValue; };
  ipcMain.emit('publik-report:draft', {}, { text: 'I cannot sign in.', email: '' });
  assert.equal(info().draft.text, 'I cannot sign in.');
  assert.equal(JSON.stringify(info()).includes('pk_'), false, 'the window never gets the key');
});

test('the slug of the button is the slug of the publik module, and both windows have the button', () => {
  assert.ok(read('electron/publik-report.js').includes(`const APP_SLUG = "${APP_SLUG}"`));
  assert.ok(read('electron/publik-report.js').includes("'https://publikhq.com/api/report'"));
  for (const [page, preload] of [['src/main.js', 'electron/preload.cjs'], ['electron/publik-gate.mjs', 'electron/publik-gate-preload.cjs']]) {
    assert.match(read(page), /PublikReport\.mount\(/);
    assert.match(read(preload), /exposeInMainWorld\('publikReportBridge'/);
  }
});

test('the serial number of an Android phone does not go into the report', async () => {
  await import('../electron/publik-report.js'); // sets the global PublikReport
  const { clean } = globalThis.PublikReport;
  for (const id of ['R5CT12ABCDE', 'adb-R5CT12ABCDE-x1Yz9Q._adb-tls-connect._tcp']) {
    for (const text of [`Android command failed: adb: device '${id}' not found`, `error: ${id} is offline`].slice(0, id.startsWith('adb-') ? 2 : 1)) {
      assert.equal(clean(noDeviceIds(text)).includes('R5CT12ABCDE'), false, text);
    }
  }
  assert.match(read('src/main.js'), /PublikReport\.note\(noDeviceIds\(message\)\)/);
});

test('the step "Found a bug? Have an idea?" is the last page of the first setup, and people who have Ghost already see it on the map', async () => {
  await import('../electron/publik-report.js');
  const { stepWords, mount } = globalThis.PublikReport;
  mount({ app: 'Ghost', target: null });
  const words = stepWords();
  assert.equal(words.title, 'Found a bug? Have an idea?');
  assert.equal(words.text, 'Press this button at the top right at any time. Tell us what is broken, what you miss, or what you think of Ghost.');
  assert.equal(words.reply, 'Leave your email, and we will respond to you within 24 hours.');
  const main = read('src/main.js');
  assert.match(main, /onboardingStep === 'feedback'\) PublikReport\.stepSeen\(\)/);
  assert.match(main, /PublikReport\.step\(\{ ready: .*onboardingComplete === true.*!state\.session/);
});

test('PUBLIK_ORIGIN counts only for a test server on this computer', () => {
  assert.equal(testOrigin('http://127.0.0.1:8812'), 'http://127.0.0.1:8812');
  for (const bad of [undefined, '', 'https://evil.example', 'http://127.0.0.1:1@evil.example', 'http://127.0.0.1:1.evil.example', 'http://localhost:8812']) {
    assert.equal(testOrigin(bad), undefined, String(bad));
  }
});

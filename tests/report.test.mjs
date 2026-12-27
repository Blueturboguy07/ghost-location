import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import Module, { createRequire } from 'node:module';
import { APP_SLUG } from '../electron/publik.mjs';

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

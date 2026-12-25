import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { MacBrowser, findBrowser } from '../backend/browser.mjs';

function harness({ attach = true } = {}) {
  const sent = []; let changes = 0, launched;
  const child = new EventEmitter();
  child.stdio = [null, null, null, new PassThrough(), new PassThrough()];
  child.kill = () => child.emit('exit', 0);
  const reply = message => child.stdio[4].write(`${JSON.stringify(message)}\0`);
  child.stdio[3].on('data', data => {
    for (const line of data.toString().split('\0').filter(Boolean)) {
      const message = JSON.parse(line); sent.push(message);
      reply({ id: message.id, result: {} });
      if (attach && message.method === 'Target.createTarget') reply({ method: 'Target.attachedToTarget', params: { sessionId: 'tab-1', targetInfo: { type: 'page' } } });
      if (message.method === 'Browser.close') setImmediate(() => child.emit('exit', 0));
    }
  });
  const browser = new MacBrowser({ profilePath: '/profile', platform: 'darwin', find: () => ({ name: 'Chrome', command: '/chrome' }),
    spawn: (command, args) => { launched = { command, args }; return child; }, onChange: () => { changes++; } });
  return { browser, sent, child, reply, launched: () => launched, changes: () => changes };
}
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
const overrides = sent => sent.filter(m => m.method === 'Emulation.setGeolocationOverride').map(m => [m.sessionId, m.params.latitude, m.params.longitude]);

test('opens a separate profile over a private pipe and places every tab before it runs', async () => {
  const h = harness();
  const status = await h.browser.setLocation({ latitude: 48.8584, longitude: 2.2945, label: 'Paris' });
  await settle();
  assert.equal(status.open, true); assert.equal(status.place.label, 'Paris');
  assert.ok(h.launched().args.includes('--remote-debugging-pipe') && h.launched().args.includes('--user-data-dir=/profile'));
  assert.ok(!h.launched().args.some(arg => arg.startsWith('--remote-debugging-port')));
  assert.deepEqual(overrides(h.sent), [['tab-1', 48.8584, 2.2945]]);
  const order = h.sent.filter(m => m.sessionId === 'tab-1').map(m => m.method);
  assert.ok(order.indexOf('Emulation.setGeolocationOverride') < order.indexOf('Runtime.runIfWaitingForDebugger'));
  await h.browser.close();
});

test('moving updates open tabs, new tabs use the new point, and closing the window resets state', async () => {
  const h = harness();
  await h.browser.setLocation({ latitude: 1, longitude: 2 }); await settle();
  await h.browser.setLocation({ latitude: 3, longitude: 4 });
  h.reply({ method: 'Target.attachedToTarget', params: { sessionId: 'tab-2', targetInfo: { type: 'page' } } }); await settle();
  assert.deepEqual(overrides(h.sent), [['tab-1', 1, 2], ['tab-1', 3, 4], ['tab-2', 3, 4]]);
  const before = h.changes();
  h.child.emit('exit', 0);
  assert.equal(h.browser.status().open, false); assert.equal(h.changes(), before + 1);
});

test('rejects invalid points, other platforms and a missing browser without launching', async () => {
  const h = harness();
  await assert.rejects(h.browser.setLocation({ latitude: 91, longitude: 0 }), /latitude/);
  h.browser.platform = 'win32';
  await assert.rejects(h.browser.setLocation({ latitude: 1, longitude: 0 }), /Mac/);
  h.browser.platform = 'darwin'; h.browser.find = () => null;
  await assert.rejects(h.browser.setLocation({ latitude: 1, longitude: 0 }), /Install Google Chrome/);
  assert.equal(h.launched(), undefined);
  assert.equal(findBrowser({ exists: () => false }), null);
  assert.equal(findBrowser({ exists: p => p.includes('Brave') }).name, 'Brave Browser');
});

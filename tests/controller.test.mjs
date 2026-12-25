import test from 'node:test';
import assert from 'node:assert/strict';
import { Controller } from '../backend/controller.mjs';
import { defaults } from '../backend/store.mjs';

const phone = { id: 'android:USB123', serial: 'USB123', name: 'Test phone', platform: 'android', connection: 'usb', state: 'ready' };
const secondPhone = { ...phone, id: 'android:SECOND', serial: 'SECOND', name: 'Second phone' };
const point = { latitude: 0, longitude: 0, label: 'Equator', deviceId: phone.id };
async function fixture(initial = {}) {
  const calls = []; let devices = [structuredClone(phone)];
  let timestamp = Date.parse('2026-09-13T12:00:00Z');
  const data = { ...defaults(), ...initial };
  const store = { data, load: async () => structuredClone(data), save: async value => { store.data = structuredClone(value); calls.push('persist'); } };
  const adapter = { status: async () => ({ available: true, message: 'Ready' }), list: async () => devices,
    prepare: async () => calls.push('prepare'), set: async () => calls.push('set'), clear: async () => calls.push('clear'),
    reset: async device => calls.push(`reset:${device.id}`), dispose: async () => {} };
  const c = new Controller({ adapters: { android: adapter }, store, now: () => timestamp }); await c.init();
  const initCalls = [...calls]; calls.length = 0;
  return { c, adapter, store, calls, initCalls, advance: ms => { timestamp += ms; }, disconnect: () => { devices = []; },
    reconnect: () => { devices = [structuredClone(phone)]; }, setDevices: value => { devices = structuredClone(value); } };
}

test('stores a valid onboarding configuration and rejects unknown platforms', async () => {
  const { c, store } = await fixture();
  const result = await c.updatePreferences({ onboardingComplete: true, hostPlatform: 'windows', phonePlatform: 'ios' });
  assert.deepEqual(result.preferences, {
    ...defaults().preferences,
    onboardingComplete: true,
    hostPlatform: 'windows',
    phonePlatform: 'ios',
  });
  assert.deepEqual(store.data.preferences, result.preferences);
  await assert.rejects(c.updatePreferences({ hostPlatform: 'linux' }), /computer platform/);
  await assert.rejects(c.updatePreferences({ phonePlatform: 'blackberry' }), /phone platform/);
  await assert.rejects(c.updatePreferences({ onboardingComplete: 'yes' }), /onboarding preference/);
});

test('journals the exact device before sending coordinates, including zero', async () => {
  const { c, calls, store } = await fixture(); const result = await c.applyLocation(point);
  assert.equal(result.busy, false);
  assert.deepEqual(calls, ['persist', 'set', 'persist']);
  assert.equal(c.state.session.status, 'active'); assert.equal(store.data.session.latitude, 0);
});
test('invalid or non-finite coordinates never reach a phone', async () => {
  const { c, calls } = await fixture();
  for (const latitude of [NaN, Infinity, 91, -91, '40', null]) await assert.rejects(c.applyLocation({ ...point, latitude }));
  assert.deepEqual(calls, []);
});
test('unknown, unauthorized and network devices cannot be targeted', async () => {
  const { c, calls } = await fixture();
  await assert.rejects(c.applyLocation({ ...point, deviceId: 'android:other' }));
  c.state.devices[0].connection = 'wifi'; await assert.rejects(c.applyLocation(point));
  c.state.devices[0].connection = 'usb'; c.state.devices[0].state = 'unauthorized'; await assert.rejects(c.applyLocation(point));
  assert.deepEqual(calls, []);
});
test('failed set is unresolved but can retry on the same phone without Restore', async () => {
  const { c, adapter, store } = await fixture(); adapter.set = async () => { throw new Error('USB lost'); };
  await assert.rejects(c.applyLocation(point), /USB lost/);
  assert.equal(c.state.session.status, 'unknown'); assert.equal(store.data.session.status, 'unknown');
  adapter.set = async () => ({ ok: true });
  await c.applyLocation({ ...point, latitude: 25 });
  assert.equal(c.state.session.status, 'active'); assert.equal(c.state.session.latitude, 25);
});
test('a different ready USB phone removes a stale prior-phone journal during startup', async () => {
  const stale = { id: 'stale-session', deviceId: 'android:OLD', serial: 'OLD', deviceName: 'Old phone',
    platform: 'android', latitude: 1, longitude: 2, label: 'Old target', status: 'active', autoReconnect: true };
  const { c, store, initCalls } = await fixture({ session: stale });
  assert.equal(c.state.session, null);
  assert.equal(store.data.session, null);
  assert.ok(initCalls.includes('reset:android:OLD'), 'the stale adapter transport should be discarded with the journal');
  assert.ok(!initCalls.includes('clear'), 'the newly connected phone must never receive a restore command for the old phone');
});
test('a different USB phone that needs setup also removes a stale prior-phone journal', async () => {
  const { c, store, setDevices } = await fixture();
  await c.applyLocation(point);
  c.state.session.status = 'unknown';
  await c.persist();
  setDevices([{ ...secondPhone, state: 'setup-required' }]);
  await c.scanDevices();
  assert.equal(c.state.session, null);
  assert.equal(store.data.session, null);
  await c.prepareDevice(secondPhone.id);
});
test('failed persistence keeps the old recovery record and retry state', async () => {
  const { c, calls, store, setDevices } = await fixture();
  await c.applyLocation(point);
  const sessionId = c.state.session.id;
  c.state.session.status = 'waiting';
  c.resumeSessionId = sessionId;
  c.retryAt = 1234;
  c.retryAttempts = 3;
  await c.persist();
  calls.length = 0;
  store.save = async value => {
    if (value.session === null) throw new Error('Disk full');
    store.data = structuredClone(value);
  };
  setDevices([secondPhone]);
  await c.scanDevices();
  assert.equal(c.state.session.id, sessionId);
  assert.equal(c.resumeSessionId, sessionId);
  assert.equal(c.retryAt, 1234);
  assert.equal(c.retryAttempts, 3);
  assert.match(c.state.warning, /Could not clear the previous phone record: Disk full/);
  assert.ok(!calls.some(call => call.startsWith('reset:')));
});
test('a malformed stale identity can be discarded without aborting discovery', async () => {
  const stale = { id: 'malformed', platform: 'android', latitude: 1, longitude: 2,
    label: 'Old target', status: 'active', autoReconnect: true };
  const { c, store, initCalls } = await fixture({ session: stale });
  assert.equal(c.state.session, null);
  assert.equal(store.data.session, null);
  assert.ok(!initCalls.some(call => call.startsWith('reset:')));
});
test('a different ready USB phone retires every unresolved status and cancels recovery', async t => {
  for (const status of ['unknown', 'waiting', 'error']) {
    await t.test(status, async () => {
      const { c, calls, store, setDevices, advance } = await fixture();
      await c.applyLocation(point);
      const staleId = c.state.session.id;
      c.state.session.status = status;
      c.state.session.autoReconnect = true;
      c.resumeSessionId = staleId;
      c.retryAt = 1;
      c.retryAttempts = 3;
      await c.persist(); calls.length = 0;

      setDevices([secondPhone]);
      await c.scanDevices();

      assert.equal(c.state.session, null);
      assert.equal(store.data.session, null);
      assert.equal(c.canResume(), false);
      assert.equal(c.retryAt, 0);
      assert.equal(c.retryAttempts, 0);
      assert.deepEqual(calls.filter(call => call.startsWith('reset:')), [`reset:${phone.id}`]);
      assert.ok(!calls.includes('clear'), 'discarding an absent phone record must not clear the replacement phone');

      calls.length = 0;
      setDevices([phone]);
      advance(30_000);
      await c.scanDevices();
      assert.ok(!calls.includes('set'), 'the retired session must not resume when its old phone later returns');
    });
  }
});
test('a same-phone discovery retains an unresolved recovery journal', async () => {
  const stale = { ...point, id: 'same-phone-session', serial: phone.serial, deviceName: phone.name,
    platform: phone.platform, status: 'waiting', autoReconnect: true };
  const { c, store, initCalls } = await fixture({ session: stale });
  assert.equal(c.state.session.id, stale.id);
  assert.equal(c.state.session.deviceId, phone.id);
  assert.equal(c.state.session.status, 'unknown');
  assert.equal(store.data.session.id, stale.id);
  assert.ok(!initCalls.some(call => call.startsWith('reset:')));
});
test('a different phone cannot erase a live or in-flight session', async t => {
  for (const status of ['active', 'applying', 'reconnecting', 'stopping']) {
    await t.test(status, async () => {
      const { c, calls, store, setDevices } = await fixture();
      await c.applyLocation(point);
      const sessionId = c.state.session.id;
      c.state.session.status = status;
      await c.persist(); calls.length = 0;

      setDevices([secondPhone]);
      await c.scanDevices();

      assert.equal(c.state.session.id, sessionId);
      assert.equal(c.state.session.status, status);
      assert.equal(store.data.session.id, sessionId);
      assert.ok(!calls.some(call => call.startsWith('reset:')));
      assert.ok(!calls.includes('clear'));
    });
  }
});
test('USB disappearance persists uncertainty and blocks starting a different phone', async () => {
  const { c, disconnect, store, advance } = await fixture(); await c.applyLocation(point); disconnect();
  await c.scanDevices(); assert.equal(c.state.session.status, 'active');
  advance(7000); await c.scanDevices();
  assert.equal(store.data.session.status, 'waiting');
  c.state.devices = [{ ...phone, id: 'android:SECOND', serial: 'SECOND' }];
  await assert.rejects(c.applyLocation({ ...point, deviceId: 'android:SECOND' }), /Restore the previous/);
});
test('disconnected restore cannot falsely clear the journal; reconnect then clears', async () => {
  const { c, disconnect, reconnect, calls, store } = await fixture();
  await c.applyLocation(point); disconnect(); await c.scanDevices(); await c.scanDevices();
  await assert.rejects(c.stopLocation(), /no longer connected/); assert.ok(store.data.session);
  reconnect(); await c.scanDevices(); await c.stopLocation();
  assert.equal(store.data.session, null); assert.ok(calls.includes('clear'));
});
test('clear failure retains recovery state', async () => {
  const { c, adapter, store } = await fixture(); await c.applyLocation(point);
  adapter.clear = async () => { throw new Error('transport failed'); };
  await assert.rejects(c.stopLocation(), /transport failed/); assert.equal(store.data.session.status, 'unknown');
});
test('failed journal removal after restore retains a recoverable session in memory', async () => {
  const { c, store, calls } = await fixture(); await c.applyLocation(point);
  const save = store.save;
  store.save = async value => { if (value.session === null) throw new Error('Disk full'); return save(value); };
  await assert.rejects(c.stopLocation(), /Disk full/);
  assert.ok(calls.includes('clear'));
  assert.equal(c.state.session.status, 'unknown');
  assert.equal(store.data.session.status, 'unknown');
  store.save = save;
  await c.stopLocation();
  assert.equal(c.state.session, null);
});
test('relaunch never assumes the prior active session is still active', async () => {
  const { c, store } = await fixture({ session: { ...point, platform: 'android', status: 'active' } });
  assert.equal(c.state.session.status, 'unknown'); assert.equal(store.data.session.status, 'unknown');
});
test('concurrent apply and stop do not race transport commands', async () => {
  const { c, adapter, calls } = await fixture(); let finish;
  adapter.set = () => new Promise(resolve => { finish = resolve; });
  const applying = c.applyLocation(point);
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(c.stopLocation(), /current device operation/);
  await assert.rejects(c.prepareDevice(phone.id), /current device operation/);
  finish(); await applying; assert.ok(!calls.includes('clear'));
});
test('unexpected backend exit wins over a late set acknowledgement', async () => {
  const { c, adapter } = await fixture();
  adapter.set = async () => { await c.sessionEnded({ deviceId: phone.id, error: 'Sidecar crashed' }); };
  await assert.rejects(c.applyLocation(point), /Sidecar crashed/); assert.equal(c.state.session.status, 'unknown');
});
test('disk failure before command prevents phone mutation', async () => {
  const { c, store, calls } = await fixture(); store.save = async () => { throw new Error('Disk full'); };
  await assert.rejects(c.applyLocation(point), /Disk full/); assert.ok(!calls.includes('set'));
  assert.equal(c.state.session, null);
});
test('USB replug automatically resumes the exact same live phone and selected point', async () => {
  const { c, adapter, calls, disconnect, reconnect } = await fixture();
  const sets = []; adapter.set = async (device, target) => { sets.push({ device, target }); };
  adapter.reset = async () => calls.push('reset');
  await c.applyLocation({ ...point, latitude: 25.6, longitude: 85.9 });
  const oldId = c.state.session.id;
  disconnect(); await c.scanDevices(); await c.scanDevices(); assert.equal(c.state.session.status, 'waiting');
  reconnect(); await c.scanDevices();
  assert.equal(c.state.session.status, 'active'); assert.equal(c.state.busy, false);
  assert.equal(sets.length, 2); assert.equal(sets[1].device.id, phone.id);
  assert.equal(sets[1].target.latitude, 25.6); assert.equal(sets[1].target.longitude, 85.9);
  assert.equal(sets[1].target.reconnecting, true); assert.notEqual(c.state.session.id, oldId);
  assert.deepEqual(calls.filter(x => x === 'reset'), ['reset']);
});
test('relaunch never automatically reapplies even a persisted autoReconnect flag', async () => {
  const { c, calls } = await fixture({ session: { ...point, id: 'old-process', platform: 'android', status: 'active', autoReconnect: true } });
  await c.scanDevices();
  assert.equal(c.state.session.status, 'unknown'); assert.equal(c.state.session.autoReconnect, false);
  assert.ok(!calls.includes('set'));
  await c.applyLocation(point); assert.equal(c.state.session.status, 'active');
});
test('offline Restore cancels automatic reconnect without claiming the phone was restored', async () => {
  const { c, calls, disconnect, reconnect } = await fixture(); await c.applyLocation(point);
  disconnect(); await c.scanDevices(); await c.scanDevices();
  await assert.rejects(c.stopLocation(), /no longer connected/);
  assert.equal(c.state.session.autoReconnect, false); assert.equal(c.state.session.status, 'unknown');
  calls.length = 0; reconnect(); await c.scanDevices();
  assert.ok(!calls.includes('set')); assert.ok(c.state.session);
  await c.stopLocation(); assert.equal(c.state.session, null);
});
test('failed recovery backs off instead of sending another set on every poll', async () => {
  const { c, adapter, advance, disconnect, reconnect } = await fixture(); await c.applyLocation(point);
  disconnect(); await c.scanDevices(); advance(7000); await c.scanDevices(); reconnect();
  let attempts = 0; adapter.set = async () => { attempts++; throw new Error('Tunnel not ready'); };
  await c.scanDevices(); assert.equal(attempts, 1); assert.equal(c.state.session.status, 'waiting');
  await c.scanDevices(); assert.equal(attempts, 1);
  advance(2000); await c.scanDevices(); assert.equal(attempts, 2);
  advance(2000); await c.scanDevices(); assert.equal(attempts, 2);
  adapter.set = async () => { attempts++; return { ok: true }; };
  advance(2000); await c.scanDevices(); assert.equal(attempts, 3); assert.equal(c.state.session.status, 'active');
});
test('a failed live location change recovers the new target rather than the old one', async () => {
  const { c, adapter, advance } = await fixture(); await c.applyLocation(point);
  adapter.set = async () => { throw new Error('Temporary USB loss'); };
  await assert.rejects(c.applyLocation({ ...point, latitude: 43 }), /Temporary USB loss/);
  let target; adapter.set = async (_device, value) => { target = value; };
  advance(2000); await c.scanDevices();
  assert.equal(target.latitude, 43); assert.equal(c.state.session.status, 'active');
});
test('late confirmations and loss events from old location intents cannot change the current one', async () => {
  const { c } = await fixture(); await c.applyLocation(point);
  const oldId = c.state.session.id;
  await c.applyLocation({ ...point, latitude: 1 });
  const currentId = c.state.session.id;
  c.locationRefreshed({ deviceId: phone.id, sessionId: oldId, ...point, refreshedAt: '2026-09-13T12:00:10Z', refreshCount: 90 });
  await c.sessionEnded({ deviceId: phone.id, sessionId: oldId, error: 'old transport closed' });
  assert.equal(c.state.session.status, 'active'); assert.equal(c.state.session.id, currentId);
  assert.equal(c.state.session.latitude, 1); assert.equal(c.state.session.refreshCount, 1);
});
test('Android rounded readback updates the live confirmation without writing every heartbeat to disk', async () => {
  const { c, calls } = await fixture(); await c.applyLocation({ ...point, latitude: 37.774912345 });
  calls.length = 0;
  c.locationRefreshed({ deviceId: phone.id, sessionId: c.state.session.id, latitude: 37.7749123, longitude: 0, source: 'helper-readback', refreshedAt: '2026-09-13T12:00:10Z' });
  assert.equal(c.state.session.lastRefreshAt, '2026-09-13T12:00:10Z'); assert.equal(c.state.session.refreshCount, 2);
  assert.deepEqual(calls, []);
});
test('one flaky discovery result cannot gray a healthy active session', async () => {
  const { c, disconnect, reconnect } = await fixture(); await c.applyLocation(point);
  disconnect(); await c.scanDevices();
  assert.equal(c.state.session.status, 'active'); assert.equal(c.state.session.autoReconnect, true);
  assert.equal(c.state.devices[0].id, phone.id);
  reconnect(); await c.scanDevices(); assert.equal(c.state.session.status, 'active');
});
test('recent iPhone refresh acknowledgements outweigh temporary discovery misses', async () => {
  const iosPhone = { ...phone, id: 'ios:PHONE123456', serial: 'PHONE123456', platform: 'ios' };
  let devices = [iosPhone], timestamp = Date.parse('2026-09-13T12:00:00Z');
  const data = defaults();
  const store = { load: async () => structuredClone(data), save: async value => Object.assign(data, structuredClone(value)) };
  const adapter = { status: async () => ({ available: true }), list: async () => devices, set: async () => ({}), clear: async () => {}, dispose: async () => {} };
  const c = new Controller({ adapters: { ios: adapter }, store, now: () => timestamp }); await c.init();
  await c.applyLocation({ ...point, deviceId: iosPhone.id });
  const id = c.state.session.id;
  devices = [];
  timestamp += 1900;
  c.locationRefreshed({ deviceId: iosPhone.id, sessionId: id, latitude: 0, longitude: 0, refreshedAt: new Date(timestamp).toISOString(), refreshCount: 2 });
  await c.scanDevices(); await c.scanDevices(); await c.scanDevices();
  assert.equal(c.state.session.status, 'active');
  assert.equal(c.state.devices[0].id, iosPhone.id);
  timestamp += 7000;
  await c.scanDevices();
  assert.equal(c.state.session.status, 'waiting');
});
test('sleep pauses recovery and wake reconnects the same live phone', async () => {
  const { c, calls } = await fixture(); await c.applyLocation(point); calls.length = 0;
  await c.suspend(); await c.scanDevices(); assert.ok(!calls.includes('set'));
  await c.resume(); assert.ok(calls.includes('set')); assert.equal(c.state.session.status, 'active');
});
test('Restore during a pending reconnect queues cleanup and cannot be undone by its late acknowledgement', async () => {
  const { c, adapter, calls } = await fixture(); await c.applyLocation(point);
  await c.sessionEnded({ deviceId: phone.id, sessionId: c.state.session.id, error: 'USB dropped' });
  let finish;
  adapter.set = () => new Promise(resolve => { finish = resolve; });
  const reconnecting = c.scanDevices();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(c.state.session.status, 'reconnecting');
  const stopping = c.stopLocation();
  finish({ ok: true });
  await Promise.all([reconnecting, stopping]);
  assert.equal(c.state.session, null); assert.equal(c.state.busy, false);
  assert.ok(calls.includes('clear'));
});
test('closing during a pending reconnect never resurrects an active session', async () => {
  const { c, adapter } = await fixture(); await c.applyLocation(point);
  await c.sessionEnded({ deviceId: phone.id, sessionId: c.state.session.id, error: 'USB dropped' });
  let finish;
  adapter.set = () => new Promise(resolve => { finish = resolve; });
  const reconnecting = c.scanDevices(); await new Promise(resolve => setImmediate(resolve));
  await c.dispose({ restore: false }); finish({ ok: true }); await reconnecting;
  assert.equal(c.state.session.status, 'unknown'); assert.equal(c.state.session.autoReconnect, false);
});
test('saved places round-trip rename, delete and bounds', async () => {
  const { c, store } = await fixture(); await c.savePlace(point); const id = c.state.savedPlaces[0].id;
  await c.savePlace({ ...point, id, label: 'My spot' }); assert.equal(store.data.savedPlaces.length, 1);
  assert.equal(store.data.savedPlaces[0].label, 'My spot');
  await c.deletePlace(id); assert.equal(store.data.savedPlaces.length, 0);
  await assert.rejects(c.savePlace({ ...point, longitude: 181 }));
});

test('Wi-Fi selection persists and fixed sessions reconnect only on the selected transport', async () => {
  const {c, adapter, store, setDevices, disconnect, advance} = await fixture();
  const wireless = {...phone, connection: 'wifi'};
  setDevices([wireless]);
  await c.setConnection('wifi');
  assert.equal(adapter.connection, 'wifi');
  assert.equal(store.data.preferences.connection, 'wifi');
  await c.applyLocation(point);
  assert.equal(store.data.session.connection, 'wifi');
  await assert.rejects(c.setConnection('usb'), /Restore/);
  await assert.rejects(c.connectWifi({platform: 'android', endpoint: '192.168.1.20:40567'}), /Restore/);
  disconnect();
  advance(6000); await c.scanDevices(); await c.scanDevices();
  assert.equal(c.state.session.status, 'waiting');
  setDevices([phone]); advance(6000); await c.scanDevices();
  assert.notEqual(c.state.session.status, 'active');
  setDevices([wireless]); advance(6000); await c.scanDevices();
  assert.equal(c.state.session.status, 'active');
  await c.stopLocation();
  await c.setConnection('usb');
  assert.equal(store.data.session, null);
  assert.equal(adapter.connection, 'usb');
});

test('a changed Android Wi-Fi port does not erase an unresolved session as a different phone', async () => {
  const previous = {...phone, id: 'android:192.168.1.20:40000', serial: '192.168.1.20:40000', connection: 'wifi'};
  const {c, setDevices} = await fixture({session: {...previous, deviceId: previous.id, status: 'unknown'}, preferences: {...defaults().preferences, connection: 'wifi'}});
  setDevices([{...previous, id: 'android:192.168.1.20:40001', serial: '192.168.1.20:40001'}]);
  await c.scanDevices();
  assert.equal(c.state.session.deviceId, previous.id);
});

test('a disconnected Android Wi-Fi session can reconnect through ADB before Restore', async () => {
  const {c, adapter} = await fixture();
  c.state.preferences.connection = 'wifi'; adapter.connection = 'wifi';
  c.state.session = {...phone, deviceId: phone.id, connection: 'wifi', status: 'unknown'};
  const calls = []; adapter.connectWifi = async input => calls.push(input.endpoint);
  await c.connectWifi({platform: 'android', endpoint: '192.168.1.20:40001'});
  assert.deepEqual(calls, ['192.168.1.20:40001']);
  assert.equal(c.state.session.deviceId, phone.id);
});

const wifiPhone = {...phone, serial: '192.168.1.20:5555', hardwareId: phone.serial, connection: 'wifi'};
test('active USB handoff keeps the same point, journals Wi-Fi, resumes route and ignores old acknowledgements', async t => {
  const {c, adapter, store, calls} = await fixture();
  t.after(() => c.pauseRouteMotion());
  await c.applyLocation(point);
  const oldId = c.state.session.id;
  c.state.route = {status: 'running', traveledMeters: 320, point: {latitude: 0, longitude: 0}};
  adapter.prepareWifi = async d => { assert.equal(d.id, phone.id); assert.equal(c.state.session.status, 'active'); assert.equal(c.state.route.status, 'paused'); return wifiPhone; };
  adapter.set = async (d, target) => {
    assert.equal(d.connection, 'wifi'); assert.equal(target.latitude, 0); assert.equal(target.longitude, 0);
    assert.equal(store.data.session.connection, 'wifi'); assert.equal(store.data.session.serial, wifiPhone.serial);
    return {ok: true};
  };
  calls.length = 0;
  await c.setConnection('wifi');
  assert.equal(c.state.session.status, 'active');
  assert.notEqual(c.state.session.id, oldId);
  assert.equal(c.state.session.hardwareId, phone.serial);
  assert.equal(c.state.route.status, 'running'); assert.equal(c.state.route.traveledMeters, 320);
  assert.equal(adapter.connection, 'wifi'); assert.ok(!calls.includes('clear'));
  await c.sessionEnded({deviceId: phone.id, sessionId: oldId, error: 'Old USB closed'});
  assert.equal(c.state.session.status, 'active');
});
test('Wi-Fi preflight failure or different phone leaves the active USB stream untouched', async () => {
  for (const result of [null, {...wifiPhone, id: secondPhone.id}]) {
    const {c, adapter, calls} = await fixture(); await c.applyLocation(point); calls.length = 0;
    adapter.prepareWifi = async () => { if (!result) throw new Error('Not found'); return result; };
    await assert.rejects(c.switchToWifi(phone.id), /USB/);
    assert.equal(c.state.session.status, 'active'); assert.equal(c.state.preferences.connection, 'usb');
    assert.deepEqual(calls, []);
  }
});
test('failed Wi-Fi Set recovers USB at the same point without Restore', async () => {
  const {c, adapter, calls, store} = await fixture(); await c.applyLocation(point);
  adapter.prepareWifi = async () => wifiPhone;
  const targets = [];
  adapter.set = async (d, target) => { targets.push([d.connection, target.latitude, target.longitude]); if (d.connection === 'wifi') throw new Error('Tunnel failed'); return {ok: true}; };
  await assert.rejects(c.switchToWifi(phone.id), /still running over USB/);
  assert.deepEqual(targets, [['wifi', 0, 0], ['usb', 0, 0]]);
  assert.equal(c.state.session.status, 'active'); assert.equal(store.data.session.connection, 'usb');
  assert.ok(!calls.includes('clear'));
});
test('failed handoff and USB recovery keep an unresolved journal, never a false active state', async () => {
  const {c, adapter, store} = await fixture(); await c.applyLocation(point);
  adapter.prepareWifi = async () => wifiPhone;
  adapter.set = async () => { throw new Error('Disconnected'); };
  await assert.rejects(c.switchToWifi(phone.id));
  assert.equal(c.state.session.status, 'unknown'); assert.equal(store.data.session.status, 'unknown');
  assert.equal(c.resumeSessionId, null);
});
test('failure to journal before handoff does not reset USB', async () => {
  const {c, adapter, calls, store} = await fixture(); await c.applyLocation(point); calls.length = 0;
  adapter.prepareWifi = async () => wifiPhone;
  store.save = async () => { throw new Error('Disk full'); };
  await assert.rejects(c.switchToWifi(phone.id), /Disk full/);
  assert.equal(c.state.session.status, 'active'); assert.deepEqual(calls, []);
});
test('idle USB handoff selects verified Wi-Fi without sending any location', async () => {
  const {c, adapter, calls} = await fixture(); adapter.prepareWifi = async () => wifiPhone;
  await c.switchToWifi(phone.id);
  assert.equal(c.state.session, null); assert.equal(c.state.devices[0].serial, wifiPhone.serial);
  assert.deepEqual(calls, ['persist']);
});

test('an iPhone pin handed to the phone survives disconnects and restarts until restored', async () => {
  const iosPhone = { ...phone, id: 'ios:PHONE123456', serial: 'PHONE123456', platform: 'ios' };
  let devices = [iosPhone];
  const calls = [], data = defaults();
  const store = { load: async () => structuredClone(data), save: async value => Object.assign(data, structuredClone(value)) };
  const adapter = { status: async () => ({ available: true }), list: async () => devices, dispose: async () => {},
    set: async () => { calls.push('set'); return {}; }, clear: async () => calls.push('clear'), reset: async () => calls.push('reset'),
    pin: async (device, value) => calls.push(['pin', value.latitude]), play: async (device, value) => calls.push(['play', value.waypoints.length, value.speedMps]), unpin: async () => calls.push('unpin') };
  const c = new Controller({ adapters: { ios: adapter }, store }); await c.init();
  await c.pinLocation({ ...point, latitude: 12, deviceId: iosPhone.id });
  assert.deepEqual(calls, [['pin', 12]]);
  assert.equal(c.state.session.status, 'pinned'); assert.equal(c.state.session.detached, 'pin');
  devices = []; await c.scanDevices(); await c.scanDevices();
  await c.sessionEnded({ deviceId: iosPhone.id, error: 'cable out' });
  assert.equal(c.state.session.status, 'pinned');
  const reopened = new Controller({ adapters: { ios: adapter }, store }); await reopened.init();
  assert.equal(reopened.state.session.status, 'pinned');
  await assert.rejects(reopened.stopLocation(), /Connect this iPhone again/);
  assert.equal(reopened.state.session.status, 'pinned');
  devices = [iosPhone]; await reopened.scanDevices();
  // A live location replaces the phone's own pin rather than layering on top of it.
  calls.length = 0; await reopened.applyLocation({ ...point, deviceId: iosPhone.id });
  assert.deepEqual(calls.slice(0, 1), ['unpin']); assert.equal(reopened.state.session.status, 'active');
  calls.length = 0; await reopened.pinLocation({ ...point, deviceId: iosPhone.id });
  await reopened.stopLocation();
  assert.deepEqual(calls, [['pin', 0], 'unpin']); assert.equal(reopened.state.session, null);
});

test('a planned route can be played by the iPhone itself at a steady speed', async () => {
  const iosPhone = { ...phone, id: 'ios:PHONE123456', serial: 'PHONE123456', platform: 'ios' };
  const calls = [], data = defaults();
  const store = { load: async () => structuredClone(data), save: async value => Object.assign(data, structuredClone(value)) };
  const adapter = { status: async () => ({ available: true }), list: async () => [iosPhone], dispose: async () => {}, set: async () => ({}), clear: async () => {},
    pin: async () => {}, unpin: async () => {}, play: async (device, value) => calls.push(value) };
  const coordinates = Array.from({ length: 101 }, (_, i) => [0, i * 0.00001]);
  const router = { plan: async () => ({ id: 'r1', mode: 'drive', waypoints: [{ latitude: 0, longitude: 0, label: 'A' }, { latitude: 0.001, longitude: 0, label: 'B' }], coordinates, distanceMeters: 111.2, features: { waypoints: [], intersections: [] } }) };
  const c = new Controller({ adapters: { ios: adapter }, store, router, now: () => Date.parse('2026-10-15T12:00:00Z') }); await c.init();
  await c.planRoute({ stops: [{}, {}], mode: 'drive' });
  await c.playRouteOnPhone({ deviceId: iosPhone.id, routeId: 'r1', profile: { mode: 'drive', speedMph: 10 } });
  const [{ waypoints, speedMps }] = calls;
  assert.ok(Math.abs(speedMps - 4.4704) < 1e-9);
  assert.deepEqual(waypoints[0], [0, 0]); assert.deepEqual(waypoints.at(-1), [0.001, 0]);
  assert.equal(waypoints.length, 2, 'a straight line needs only its ends');
  assert.equal(c.state.session.status, 'pinned'); assert.equal(c.state.session.label, 'Route to B');
  assert.equal(c.state.session.arrivesAt, new Date(Date.parse('2026-10-15T12:00:00Z') + 111.2 / 4.4704 * 1000).toISOString());
  assert.equal(c.state.route, null);
});

test('phone route simplification keeps corners and fits the point limit', async () => {
  const { phoneWaypoints } = await import('../backend/controller.mjs');
  const { measurePath } = await import('../backend/routing.mjs');
  // East along a street, a right-angle corner, then north; with 1 m GPS-like noise.
  const coordinates = [];
  for (let i = 0; i <= 2000; i++) coordinates.push([i * 0.00001 + (i % 2) * 0.000002, 0]);
  for (let i = 1; i <= 2000; i++) coordinates.push([0.02, i * 0.00001]);
  const points = phoneWaypoints(measurePath(coordinates));
  assert.ok(points.length < 20);
  assert.ok(points.some(([latitude, longitude]) => latitude === 0 && longitude === 0.02), 'the corner survives');
  // A long winding road with more corners than the limit allows.
  const winding = measurePath(Array.from({ length: 20000 }, (_, i) => [i * 0.00005, 0.0005 * Math.sin(i / 15)]));
  const capped = phoneWaypoints(winding, 3000);
  assert.ok(capped.length <= 3000 && capped.length > 500, String(capped.length));
});

test('a finished route does not block Clear, a new route or a new location', async () => {
  const { c } = await fixture();
  // 10 m of road: at 45 mph the route ends on the first tick.
  c.router = { plan: async waypoints => ({ id: `r${waypoints.length}`, waypoints, coordinates: [[-87.6233, 41.8827], [-87.6233, 41.88279]], distanceMeters: 10, durationSeconds: 0.5, speedMph: 45 }) };
  const stops = [{ latitude: 41.8827, longitude: -87.6233, label: 'A' }, { latitude: 41.89, longitude: -87.63, label: 'B' }];
  const route = await c.planRoute(stops);
  await c.startRoute({ deviceId: phone.id, routeId: route.id });
  assert.throws(() => c.clearRoute(), /restore real location/);
  for (let i = 0; i < 100 && c.state.route.status !== 'completed'; i += 1) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(c.state.route.status, 'completed');
  assert.equal(c.clearRoute().route, null);
  assert.equal(c.getRoute(), null);
  assert.ok(c.state.session, 'Clear keeps the phone session: Restore still works.');
  await c.planRoute(stops);
  await c.applyLocation(point);
  assert.equal(c.state.session.latitude, 0);
});

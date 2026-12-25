import test from 'node:test';
import assert from 'node:assert/strict';
import { measurePath, distanceBetween } from '../backend/geometry.mjs';
import { Motion, WanderMotion, Wander, motionProfile, planStops, curveLimits, seededRandom, describeMotion, MPS_PER_MPH, METERS_PER_FOOT } from '../backend/motion.mjs';
import { Router, routeFeatures } from '../backend/routing.mjs';
import { Controller } from '../backend/controller.mjs';
import { defaults } from '../backend/store.mjs';

const straight = measurePath([[0, 0], [0.05, 0]]); // ~5.6 km due east
const corner = measurePath([[0, 0], [0.01, 0], [0.01, 0.01]]); // 90° left after ~1.1 km
const run = (motion, seconds, each = () => {}) => { for (let s = 0; s < seconds && !motion.done; s++) each(motion.step(1), s); };
const meters = (a, b) => distanceBetween([a.longitude, a.latitude], [b.longitude, b.latitude]);

test('profiles default per mode, keep the legacy constant drive, and reject bad input', () => {
  assert.deepEqual(motionProfile(), { mode: 'drive', speedMph: 45, natural: false, startWaitSeconds: 0, stopWaitSeconds: 0, wanderFeet: 0, wanderAtEnd: false, busStopFeet: 1300, busDwellSeconds: 20 });
  assert.equal(motionProfile({ mode: 'walk' }).speedMph, 3);
  assert.equal(motionProfile({ mode: 'bus' }).natural, true);
  for (const bad of [{ mode: 'fly' }, { speedMph: 0 }, { speedMph: 500 }, { mode: 'walk', speedMph: 40 }, { wanderFeet: -1 }, { natural: 'yes' }, { startWaitSeconds: NaN }, 'fast']) {
    assert.throws(() => motionProfile(bad), undefined, JSON.stringify(bad));
  }
});

test('natural driving eases up to the set speed and never overshoots it', () => {
  const motion = new Motion({ path: straight, profile: motionProfile({ mode: 'drive', speedMph: 40, natural: true }), features: { intersections: [] } });
  const speeds = [];
  run(motion, 400, status => speeds.push(status.speedMps / MPS_PER_MPH));
  assert.ok(speeds[0] < 6, `first second reached ${speeds[0]} mph`);
  assert.ok(speeds[3] < speeds[8], 'speed builds over several seconds');
  const cruising = speeds.slice(30, 120);
  assert.ok(Math.max(...cruising) <= 40 * 1.05 + 1e-9 && Math.min(...cruising) >= 40 * 0.9, `cruise ${Math.min(...cruising)}–${Math.max(...cruising)}`);
  assert.equal(motion.phase, 'arrived');
  assert.ok(speeds.at(-2) < 15, 'slows before the destination instead of stopping dead');
});

test('corners slow a car to a turning speed, then it accelerates away', () => {
  const motion = new Motion({ path: corner, profile: motionProfile({ mode: 'drive', speedMph: 45 }), features: { intersections: [] }, random: () => 0.5 });
  const limits = curveLimits(corner, { lateral: 2.6, minTurn: 2.2 });
  assert.equal(limits.length, 1);
  assert.ok(limits[0].speed / MPS_PER_MPH < 15);
  let slowest = Infinity, after = 0;
  run(motion, 400, status => {
    // Samples are a second apart, so the slowest one lands just beside the corner.
    if (Math.abs(status.distance - corner.cumulative[1]) < 15) slowest = Math.min(slowest, status.speedMps);
    if (status.distance > corner.cumulative[1] + 300) after = Math.max(after, status.speedMps);
  });
  assert.ok(slowest / MPS_PER_MPH < 18, `took the corner at ${slowest / MPS_PER_MPH} mph`);
  assert.ok(after / MPS_PER_MPH > 40, 'back up to speed after the corner');
});

test('lights, stop signs and crosswalks are seeded per route and placed at real intersections', () => {
  const intersections = Array.from({ length: 40 }, (_, i) => ({ at: 100 + i * 130, ways: i % 3 ? 4 : 3, turn: i % 5 === 0 }));
  const drive = motionProfile({ mode: 'drive' });
  const a = planStops(straight, { intersections }, drive, 'route-1');
  assert.deepEqual(planStops(straight, { intersections }, drive, 'route-1'), a, 'same route → same stops');
  assert.notDeepEqual(planStops(straight, { intersections }, drive, 'route-2'), a);
  assert.ok(a.some(s => s.kind === 'light') && a.every(s => intersections.some(x => x.at === s.at)));
  assert.ok(a.length < intersections.length, 'green lights and priority roads pass through');
  assert.deepEqual(planStops(straight, { intersections }, { ...drive, natural: false }, 'route-1'), []);
  assert.deepEqual(planStops(straight, { intersections: [{ at: 500, ways: 4, turn: true, motorway: true }] }, drive, 'x'), []);
  const walk = planStops(straight, { intersections }, motionProfile({ mode: 'walk' }), 'route-1');
  assert.ok(walk.every(s => s.kind === 'crosswalk'));
});

test('a red light brings the car to a full stop for its wait, then it continues', () => {
  const motion = new Motion({ path: straight, profile: motionProfile({ mode: 'drive', speedMph: 30 }), features: { intersections: [] }, random: () => 0.5 });
  motion.stops = [{ at: 1000, wait: 20, kind: 'light' }];
  const log = [];
  run(motion, 600, status => log.push(status));
  const stopped = log.filter(s => s.phase === 'waiting');
  assert.ok(stopped.length >= 19 && stopped.length <= 21, `waited ${stopped.length} s`);
  assert.ok(stopped.every(s => s.distance === 1000 && s.speedMps === 0));
  const before = log.findIndex(s => s.phase === 'waiting') - 1;
  assert.ok(log[before].speedMps < 10, 'braked on approach');
  assert.match(describeMotion(stopped[0], motion.profile), /Red light · \d+ s/);
  assert.equal(motion.phase, 'arrived');
});

test('bus mode waits for the bus, then stops at spaced bus stops', () => {
  const profile = motionProfile({ mode: 'bus', speedMph: 25, startWaitSeconds: 90, busStopFeet: 1000, busDwellSeconds: 20, natural: false });
  const stops = planStops(straight, { intersections: [] }, profile, 'bus');
  assert.ok(stops.length >= 10 && stops.every(s => s.kind === 'bus-stop'));
  for (let i = 1; i < stops.length; i++) assert.ok(stops[i].at - stops[i - 1].at >= 40);
  const motion = new Motion({ path: straight, profile, features: { intersections: [] }, seed: 'bus' });
  const first = motion.step(1);
  assert.equal(first.phase, 'waiting'); assert.equal(first.waitKind, 'start');
  assert.match(describeMotion(first, profile), /Waiting for the bus · 1:29 left/);
  run(motion, 89); assert.equal(motion.phase, 'moving');
  let busStops = 0, last = null;
  run(motion, 3600, status => { if (status.waitKind === 'bus-stop' && last !== 'bus-stop') busStops++; last = status.waitKind; });
  assert.equal(busStops, stops.length);
});

test('waiting with a meander radius stays inside the circle and leaves from the stop', () => {
  const profile = motionProfile({ mode: 'walk', startWaitSeconds: 300, wanderFeet: 30, natural: false });
  const motion = new Motion({ path: straight, profile, features: { intersections: [] }, random: seededRandom('wander') });
  const start = motion.status().point;
  let farthest = 0, moved = 0, previous = start;
  for (let s = 0; s < 300; s++) {
    const status = motion.step(1);
    if (status.phase !== 'waiting') break;
    farthest = Math.max(farthest, meters(status.point, start));
    if (meters(status.point, previous) > 0.01) moved++;
    previous = status.point;
  }
  assert.ok(farthest > 3 && farthest <= 30 * METERS_PER_FOOT + 0.01, `farthest ${farthest} m`);
  assert.ok(moved > 10 && moved < 290, 'moves sporadically, with pauses');
  assert.ok(meters(previous, start) < 0.5, 'back at the stop before leaving');
});

test('fixed-pin meander stays within its radius for hours and keeps moving now and then', () => {
  const center = { latitude: 40.7, longitude: -74 };
  const motion = new WanderMotion({ center, radiusFeet: 15, random: seededRandom('pin') });
  let farthest = 0, moving = 0;
  for (let s = 0; s < 4 * 3600; s++) {
    const status = motion.step(1);
    farthest = Math.max(farthest, meters(status.point, center));
    if (status.speedMps > 0) moving++;
  }
  assert.ok(farthest <= 15 * METERS_PER_FOOT + 0.01 && farthest > 2);
  assert.ok(moving > 200 && moving < 4 * 3600 / 2);
  const wander = new Wander(center, 10, () => 0.5); wander.east = 8; wander.goHome(); wander.step(30);
  assert.equal(wander.offset(), 0);
});

test('arriving with meander-at-destination keeps the phone ambling instead of completing', () => {
  const motion = new Motion({ path: corner, profile: motionProfile({ mode: 'walk', speedMph: 4, wanderFeet: 20, wanderAtEnd: true, natural: false }), features: { intersections: [] } });
  run(motion, 2000);
  assert.equal(motion.phase, 'wandering');
  assert.equal(motion.remainingSeconds(), 0);
  const end = { latitude: 0.01, longitude: 0.01 };
  for (let s = 0; s < 600; s++) assert.ok(meters(motion.step(1).point, end) <= 20 * METERS_PER_FOOT + 0.01);
});

test('remaining time matches the simulated trip, including stops and waits', () => {
  const profile = motionProfile({ mode: 'drive', speedMph: 35, startWaitSeconds: 30 });
  const intersections = Array.from({ length: 20 }, (_, i) => ({ at: 200 + i * 250, ways: 4, turn: false }));
  const motion = new Motion({ path: straight, profile, features: { intersections }, seed: 'eta', random: () => 0.5 });
  const estimate = motion.remainingSeconds();
  let seconds = 0;
  while (!motion.done) { motion.step(1); seconds++; }
  assert.ok(Math.abs(estimate - seconds) <= 1, `estimate ${estimate} vs ${seconds}`);
  assert.ok(estimate > 30 + straight.distanceMeters / (35 * MPS_PER_MPH));
});

test('live speed changes ease toward the new speed', () => {
  const motion = new Motion({ path: straight, profile: motionProfile({ mode: 'drive', speedMph: 60 }), features: { intersections: [] }, random: () => 0.5 });
  run(motion, 40);
  motion.setSpeed(20);
  const next = motion.step(1).speedMps / MPS_PER_MPH;
  assert.ok(next > 50, 'no instant drop');
  run(motion, 30);
  assert.ok(Math.abs(motion.speed / MPS_PER_MPH - 20) < 0.5);
  assert.throws(() => motion.setSpeed(0));
});

test('OSRM steps become intersections on the path and legs become waypoint positions', () => {
  const path = measurePath([[0, 0], [0.001, 0], [0.002, 0], [0.002, 0.001]]);
  const features = routeFeatures({ legs: [
    { distance: 230, steps: [
      { maneuver: { type: 'depart' }, intersections: [{ location: [0, 0], bearings: [90] }, { location: [0.001, 0], bearings: [0, 90, 180, 270] }] },
      { maneuver: { type: 'turn', modifier: 'left' }, intersections: [{ location: [0.002, 0], bearings: [0, 90, 270] }] }] },
    { distance: 115, steps: [{ maneuver: { type: 'arrive' }, intersections: [{ location: [0.002, 0.001], bearings: [180] }] }] },
  ] }, path);
  assert.deepEqual(features.intersections.map(x => [Math.round(x.at), x.ways, x.turn]), [[111, 4, false], [222, 3, true]]);
  assert.equal(features.waypoints.length, 1);
  assert.ok(Math.abs(features.waypoints[0] - path.distanceMeters * 230 / 345) < 1e-9);
  assert.deepEqual(routeFeatures({ geometry: {} }, path), { waypoints: [], intersections: null });
});

test('walking routes use the foot network and request intersection steps', async () => {
  const urls = [];
  const body = { code: 'Ok', routes: [{ geometry: { type: 'LineString', coordinates: straight.coordinates } }] };
  const router = new Router({ fetcher: async url => { urls.push(new URL(url)); return new Response(JSON.stringify(body)); } });
  const stops = [{ latitude: 0, longitude: 0 }, { latitude: 0, longitude: 0.05 }];
  const walk = await router.plan(stops, { mode: 'walk' });
  assert.equal(urls[0].host, 'routing.openstreetmap.de');
  assert.match(urls[0].pathname, /routed-foot/);
  assert.equal(urls[0].searchParams.get('steps'), 'true');
  assert.equal(walk.mode, 'walk');
  assert.ok(walk.durationSeconds > straight.distanceMeters / (3.2 * MPS_PER_MPH), 'estimate is walking pace');
  await assert.rejects(new Router({ fetcher: () => assert.fail() }).plan(stops, { mode: 'teleport' }), /driving, walking or bus/);
});

async function controllerFixture(t) {
  const phone = { id: 'ios:USB1', serial: 'USB1', platform: 'ios', name: 'Phone', connection: 'usb', state: 'ready' };
  const plan = { id: 'road', mode: 'drive', coordinates: corner.coordinates, distanceMeters: corner.distanceMeters, features: { waypoints: [], intersections: [] }, waypoints: [{ latitude: 0, longitude: 0, label: 'A' }, { latitude: 0.01, longitude: 0.01, label: 'B' }] };
  let clock = 0; const updates = [];
  const store = { load: async () => defaults(), save: async () => {} };
  const adapter = { status: async () => ({ available: true }), list: async () => [phone], set: async () => ({}), update: async (device, point) => { updates.push(point); return {}; }, clear: async () => {}, reset: async () => {}, dispose: async () => {} };
  const c = new Controller({ adapters: { ios: adapter }, store, router: { plan: async () => structuredClone(plan) }, clock: () => clock, now: () => clock });
  await c.init();
  t.after(() => c.dispose({ restore: false }));
  return { c, phone, updates, tick: async () => { clock += 1000; await c.tickRoute(); } };
}

test('controller meanders around a fixed pin, sending a point each second', async t => {
  const f = await controllerFixture(t);
  const center = { latitude: 41.88, longitude: -87.62 };
  await assert.rejects(f.c.startWander({ deviceId: f.phone.id, ...center, radiusFeet: 0 }), /radius/);
  await f.c.startWander({ deviceId: f.phone.id, ...center, label: 'Park', radiusFeet: 25 });
  assert.equal(f.c.state.route.kind, 'wander'); assert.equal(f.c.state.route.status, 'running');
  for (let i = 0; i < 120; i++) await f.tick();
  assert.equal(f.updates.length, 120);
  assert.ok(f.updates.every(p => meters(p, center) <= 25 * METERS_PER_FOOT + 0.01));
  assert.match(f.c.state.route.message, /Meandering within 25 ft of the pin/);
  await f.c.applyLocation({ deviceId: f.phone.id, ...center });
  assert.equal(f.c.state.route, null, 'a plain Update ends the meander');
});

test('controller drives a planned route with its profile and accepts live speed changes', async t => {
  const f = await controllerFixture(t);
  await f.c.planRoute({ stops: [{ latitude: 0, longitude: 0 }, { latitude: 0.01, longitude: 0.01 }], mode: 'drive' });
  await assert.rejects(f.c.startRoute({ deviceId: f.phone.id, routeId: 'road', profile: { mode: 'walk' } }), /Plan the route again for walking/);
  await f.c.startRoute({ deviceId: f.phone.id, routeId: 'road', profile: { mode: 'drive', speedMph: 50 } });
  assert.equal(f.c.state.route.targetMph, 50);
  for (let i = 0; i < 30; i++) await f.tick();
  assert.ok(f.c.state.route.speedMph > 35, `speed ${f.c.state.route.speedMph}`);
  assert.match(f.c.state.route.message, /Driving · \d+ mph/);
  await f.c.updateRouteSpeed(25);
  assert.equal(f.c.state.route.targetMph, 25);
  for (let i = 0; i < 20; i++) await f.tick();
  assert.ok(f.c.state.route.speedMph < 27);
  for (let i = 0; i < 400 && f.c.state.route.status === 'running'; i++) await f.tick();
  assert.equal(f.c.state.route.status, 'completed');
  await assert.rejects(f.c.updateRouteSpeed(30), /Start a route/);
});

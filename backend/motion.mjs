// Pure motion model for route playback and wandering. No Node imports: the
// renderer runs the same model to estimate trip times before starting.
import { bearing, offsetPoint, pointAlong } from './geometry.mjs';

export const MPS_PER_MPH = 1609.344 / 3600;
export const METERS_PER_FOOT = 0.3048;

// Accelerations in m/s². `lateral` caps cornering speed: v = sqrt(lateral × radius).
const MODES = {
  drive: { speedMph: 35, minMph: 1, maxMph: 150, accel: 2.2, decel: 2.8, lateral: 2.6, minTurn: 2.2 },
  bus: { speedMph: 25, minMph: 1, maxMph: 80, accel: 1.1, decel: 1.4, lateral: 1.6, minTurn: 1.8 },
  walk: { speedMph: 3, minMph: 0.5, maxMph: 15, accel: 0.7, decel: 1.2, lateral: Infinity, minTurn: 0 },
};
export const MOTION_MODES = Object.freeze(Object.keys(MODES));
export const speedRange = mode => ({ min: MODES[mode].minMph, max: MODES[mode].maxMph, default: MODES[mode].speedMph });
export const routingProfile = mode => mode === 'walk' ? 'foot' : 'driving';

// Without explicit settings, keep the original behaviour: a constant 45 mph drive.
const LEGACY = Object.freeze({ mode: 'drive', speedMph: 45, natural: false, startWaitSeconds: 0, stopWaitSeconds: 0, wanderFeet: 0, wanderAtEnd: false, busStopFeet: 1300, busDwellSeconds: 20 });

function bounded(value, min, max, fallback, name) {
  if (value == null) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) throw new Error(`${name} must be between ${min} and ${max}.`);
  return value;
}
function flag(value, fallback, name) {
  if (value == null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`Invalid ${name} setting.`);
  return value;
}

export function motionProfile(input) {
  if (input == null) return { ...LEGACY };
  if (typeof input !== 'object') throw new Error('Invalid travel settings.');
  const mode = input.mode ?? 'drive';
  if (!MODES[mode]) throw new Error('Choose driving, walking or bus.');
  const physics = MODES[mode];
  return {
    mode,
    speedMph: bounded(input.speedMph, physics.minMph, physics.maxMph, physics.speedMph, 'Speed (mph)'),
    natural: flag(input.natural, true, 'natural traffic'),
    startWaitSeconds: bounded(input.startWaitSeconds, 0, 7200, 0, 'Wait at start (seconds)'),
    stopWaitSeconds: bounded(input.stopWaitSeconds, 0, 7200, 0, 'Wait at each stop (seconds)'),
    wanderFeet: bounded(input.wanderFeet, 0, 2000, 0, 'Meander radius (feet)'),
    wanderAtEnd: flag(input.wanderAtEnd, false, 'meander at destination'),
    busStopFeet: bounded(input.busStopFeet, 300, 15000, LEGACY.busStopFeet, 'Bus stop spacing (feet)'),
    busDwellSeconds: bounded(input.busDwellSeconds, 0, 600, LEGACY.busDwellSeconds, 'Bus stop wait (seconds)'),
  };
}

export function seededRandom(seed) {
  let h = 1779033703 ^ String(seed).length;
  for (const character of String(seed)) { h = Math.imul(h ^ character.charCodeAt(0), 3432918353); h = (h << 13) | (h >>> 19); }
  let state = h >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const between = (random, min, max) => min + (max - min) * random();
const turnAngle = (a, b) => Math.abs(((b - a + 3 * Math.PI) % (2 * Math.PI)) - Math.PI);

// Cornering speed limits from the road geometry. A 90° city corner allows ~12 mph.
export function curveLimits(path, physics) {
  if (!Number.isFinite(physics.lateral)) return [];
  const window = 12, limits = [];
  const { coordinates, cumulative, distanceMeters } = path;
  for (let i = 1; i < coordinates.length - 1; i++) {
    const at = cumulative[i];
    if (at < window || at > distanceMeters - window) continue;
    const before = pointAlong(path, at - window), after = pointAlong(path, at + window);
    const turn = turnAngle(bearing([before.longitude, before.latitude], coordinates[i]), bearing(coordinates[i], [after.longitude, after.latitude]));
    if (turn < 0.15) continue;
    const radius = window / Math.tan(Math.min(turn, 3.1) / 2);
    const speed = Math.max(physics.minTurn, Math.sqrt(physics.lateral * radius));
    const last = limits.at(-1);
    // A curve drawn with many vertices is one corner: keep its slowest point.
    if (last && at - last.at < 15) { if (speed < last.speed) Object.assign(last, { at, speed, turn }); }
    else limits.push({ at, speed, turn });
  }
  return limits;
}

const STOP_PRIORITY = { waypoint: 5, 'bus-stop': 4, light: 3, 'stop-sign': 2, crosswalk: 1 };

// Full stops along the route. Lights, stop signs and crosswalks are simulated at real
// intersections from the routing service; whether each one stops is a seeded draw, so
// the same planned route always behaves (and estimates) the same way.
export function planStops(path, features = {}, profile, seed = 'ghost') {
  const random = seededRandom(seed);
  const length = path.distanceMeters, stops = [];
  const inside = at => at > 5 && at < length - 5;
  if (profile.stopWaitSeconds > 0) {
    for (const at of features.waypoints || []) if (inside(at)) stops.push({ at, wait: profile.stopWaitSeconds, kind: 'waypoint' });
  }
  // Without intersection data, treat sharp corners as intersections.
  const crossings = (features.intersections ?? curveLimits(path, MODES.drive).filter(curve => curve.turn > 1).map(curve => ({ at: curve.at, ways: 4, turn: true })))
    .filter(crossing => inside(crossing.at) && !crossing.motorway);
  if (profile.natural) {
    for (const crossing of crossings) {
      const roll = random();
      if (profile.mode === 'walk') {
        if (crossing.ways >= 4 && roll < 0.3) stops.push({ at: crossing.at, wait: between(random, 5, 30), kind: 'crosswalk' });
        else if (crossing.ways === 3 && roll < 0.12) stops.push({ at: crossing.at, wait: between(random, 2, 6), kind: 'crosswalk' });
      } else if (crossing.ways >= 4 && roll < (crossing.turn ? 0.6 : 0.4)) {
        stops.push({ at: crossing.at, wait: between(random, 8, 45), kind: 'light' });
      } else if (crossing.ways === 3 && roll < (crossing.turn ? 0.55 : 0.12)) {
        stops.push({ at: crossing.at, wait: between(random, 1, 3), kind: 'stop-sign' });
      }
    }
  }
  if (profile.mode === 'bus' && profile.busDwellSeconds > 0) {
    const spacing = profile.busStopFeet * METERS_PER_FOOT;
    for (let at = spacing * between(random, 0.75, 1.25); at < length - 30; at += spacing * between(random, 0.75, 1.25)) {
      // Real stops sit just past a corner; snap to one nearby when there is one.
      const corner = crossings.find(crossing => Math.abs(crossing.at - at) < 60);
      const skip = random() < 0.15, wait = profile.busDwellSeconds * between(random, 0.5, 1.5);
      if (!skip) stops.push({ at: Math.min(length - 30, corner ? corner.at + 10 : at), wait, kind: 'bus-stop' });
    }
  }
  stops.sort((a, b) => a.at - b.at);
  const merged = [], spacing = profile.mode === 'walk' ? 15 : 40;
  for (const stop of stops) {
    const last = merged.at(-1);
    if (!last || stop.at - last.at >= spacing) { merged.push(stop); continue; }
    if (STOP_PRIORITY[stop.kind] > STOP_PRIORITY[last.kind]) Object.assign(last, { at: stop.at, kind: stop.kind });
    last.wait = Math.max(last.wait, stop.wait);
  }
  return merged;
}

// Ambles around a centre: short hops to random spots inside the circle, with
// irregular pauses between them, like someone waiting or browsing.
export class Wander {
  constructor(center, radiusMeters, random = Math.random) {
    this.center = { latitude: center.latitude, longitude: center.longitude };
    this.radius = radiusMeters; this.random = random;
    this.east = 0; this.north = 0; this.target = null; this.homing = false;
    this.pause = between(random, 2, 10); this.pace = 1; this.speed = 0;
  }
  offset() { return Math.hypot(this.east, this.north); }
  goHome() { if (!this.homing) { this.homing = true; this.target = [0, 0]; this.pause = 0; this.pace = 1.1; } }
  step(seconds) {
    let left = seconds;
    while (left > 1e-9) {
      if (this.pause > 0) { const used = Math.min(this.pause, left); this.pause -= used; left -= used; this.speed = 0; continue; }
      if (!this.target) {
        if (this.homing) { this.speed = 0; return; }
        const angle = this.random() * 2 * Math.PI, reach = this.radius * Math.sqrt(this.random());
        this.target = [reach * Math.cos(angle), reach * Math.sin(angle)];
        this.pace = between(this.random, 0.5, 1.3);
      }
      const dx = this.target[0] - this.east, dy = this.target[1] - this.north, gap = Math.hypot(dx, dy);
      const used = Math.min(left, gap / this.pace);
      if (gap > 1e-9) { this.east += dx / gap * this.pace * used; this.north += dy / gap * this.pace * used; }
      left -= used; this.speed = this.pace;
      if (used * this.pace >= gap - 1e-9) {
        [this.east, this.north] = this.target; this.target = null;
        // Mostly brief pauses, sometimes a long linger.
        if (!this.homing) this.pause = this.random() < 0.2 ? between(this.random, 45, 120) : between(this.random, 3, 30);
      }
    }
  }
  point() { return offsetPoint(this.center, this.east, this.north); }
}

export class Motion {
  constructor({ path, profile, features = {}, seed = 'ghost', random = Math.random }) {
    this.path = path; this.profile = profile; this.random = random;
    this.physics = MODES[profile.mode];
    this.stops = planStops(path, features, profile, seed);
    this.curves = profile.natural ? curveLimits(path, this.physics) : [];
    this.distance = 0; this.speed = 0; this.pace = 1; this.elapsed = 0;
    this.stopIndex = 0; this.curveIndex = 0;
    this.phase = 'moving'; this.waitLeft = 0; this.waitKind = null; this.wander = null; this.dry = false;
    if (profile.startWaitSeconds > 0) this.beginWait(profile.startWaitSeconds, 'start');
  }
  get done() { return this.phase === 'arrived' || this.phase === 'wandering'; }
  setSpeed(speedMph) { this.profile = { ...this.profile, speedMph: motionProfile({ ...this.profile, speedMph }).speedMph }; }
  halt() { this.speed = 0; }
  beginWait(seconds, kind) {
    Object.assign(this, { phase: 'waiting', waitLeft: seconds, waitKind: kind, speed: 0 });
    const radius = ['start', 'waypoint'].includes(kind) && !this.dry ? this.profile.wanderFeet * METERS_PER_FOOT : 0;
    this.wander = radius > 0 ? new Wander(pointAlong(this.path, this.distance), radius, this.random) : null;
  }
  arrive() {
    this.distance = this.path.distanceMeters; this.speed = 0;
    const radius = this.profile.wanderAtEnd ? this.profile.wanderFeet * METERS_PER_FOOT : 0;
    if (radius > 0 && !this.dry) { this.phase = 'wandering'; this.wander = new Wander(pointAlong(this.path, this.distance), radius, this.random); }
    else { this.phase = 'arrived'; this.wander = null; }
  }
  step(seconds) {
    let left = Math.max(0, seconds);
    if (this.phase === 'wandering') { this.wander.step(left); this.elapsed += left; return this.status(); }
    while (left > 1e-9 && !this.done) {
      const used = this.phase === 'waiting' ? this.wait(Math.min(0.25, left)) : this.advance(Math.min(0.25, left));
      left -= used; this.elapsed += used;
    }
    return this.status();
  }
  wait(dt) {
    const used = Math.min(dt, this.waitLeft);
    this.waitLeft -= used;
    if (this.wander) {
      // Drift back to the route in time to leave from where the wait began.
      if (this.waitLeft <= this.wander.offset() / 1.1 + 2) this.wander.goHome();
      this.wander.step(used);
    }
    if (this.waitLeft <= 1e-9) Object.assign(this, { phase: 'moving', waitLeft: 0, waitKind: null, wander: null });
    return Math.max(used, 1e-6);
  }
  advance(dt) {
    const { accel, decel } = this.physics, length = this.path.distanceMeters, stop = this.stops[this.stopIndex];
    const reach = (at, speed = 0) => Math.sqrt(speed * speed + 2 * decel * Math.max(0, at - this.distance));
    if (!this.profile.natural) {
      // Constant speed with instant starts and stops.
      const cruise = this.profile.speedMph * MPS_PER_MPH, goal = stop ? stop.at : length;
      this.speed = cruise;
      if (this.distance + cruise * dt < goal) { this.distance += cruise * dt; return dt; }
      const used = (goal - this.distance) / cruise;
      this.distance = goal;
      if (stop) this.reachStop(stop); else this.arrive();
      return Math.max(used, 1e-6);
    }
    // Cruise pace drifts a few percent and drifts back, like a real driver or walker.
    this.pace = Math.min(1.05, Math.max(0.92, this.pace + (1 - this.pace) * 0.05 * dt + (this.random() - 0.5) * 0.03 * Math.sqrt(dt)));
    const cruise = this.profile.speedMph * MPS_PER_MPH * this.pace;
    // The fastest speed from which every stop, corner and the destination can still be met at a comfortable deceleration.
    let limit = reach(length);
    if (stop) limit = Math.min(limit, reach(stop.at));
    while (this.curves[this.curveIndex]?.at <= this.distance) this.curveIndex++;
    const horizon = Math.max(this.speed, cruise) ** 2 / (2 * decel) + 30;
    for (let i = this.curveIndex; i < this.curves.length && this.curves[i].at - this.distance < horizon; i++) {
      limit = Math.min(limit, reach(this.curves[i].at, this.curves[i].speed));
    }
    const eased = this.speed > cruise ? Math.max(cruise, this.speed - decel * dt) : Math.min(cruise, this.speed + accel * dt);
    const next = Math.min(limit, eased), travel = (this.speed + next) / 2 * dt;
    this.speed = next;
    if (stop && this.distance + travel >= stop.at - 0.3) { this.distance = stop.at; this.reachStop(stop); return dt; }
    if (this.distance + travel >= length - 0.3) { this.arrive(); return dt; }
    this.distance += travel;
    return dt;
  }
  reachStop(stop) {
    this.stopIndex++; this.speed = 0;
    if (stop.wait > 0) this.beginWait(stop.wait, stop.kind);
  }
  status() {
    const point = this.wander ? this.wander.point() : pointAlong(this.path, this.distance);
    const speedMps = this.phase === 'moving' ? this.speed : this.wander?.speed || 0;
    return { point, distance: this.distance, speedMps, phase: this.phase, waitKind: this.waitKind, waitLeft: this.waitLeft };
  }
  // Time to arrival from the current state, simulated without randomness or wandering.
  remainingSeconds(cap = 3 * 86400) {
    if (this.done) return 0;
    const copy = Object.assign(Object.create(Motion.prototype), this, { random: () => 0.5, dry: true, wander: null, pace: 1, elapsed: 0 });
    while (!copy.done && copy.elapsed < cap) copy.step(60);
    return copy.elapsed;
  }
}

// Meandering around a fixed pin, with no route.
export class WanderMotion {
  constructor({ center, radiusFeet, random = Math.random }) {
    this.radiusFeet = radiusFeet;
    this.wander = new Wander(center, radiusFeet * METERS_PER_FOOT, random);
    this.profile = { mode: 'wander', wanderFeet: radiusFeet };
  }
  get done() { return false; }
  halt() {}
  step(seconds) { this.wander.step(Math.max(0, seconds)); return this.status(); }
  status() { return { point: this.wander.point(), distance: 0, speedMps: this.wander.speed, phase: 'wandering', waitKind: null, waitLeft: 0 }; }
  remainingSeconds() { return 0; }
}

export const formatWait = seconds => {
  const whole = Math.max(0, Math.ceil(seconds));
  return whole < 60 ? `${whole} s` : `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
};
const formatMph = mps => {
  const mph = mps / MPS_PER_MPH;
  return `${mph < 10 ? mph.toFixed(1) : Math.round(mph)} mph`;
};

export function describeMotion(status, profile, { route = true } = {}) {
  const mode = profile.mode, feet = Math.round(profile.wanderFeet || 0);
  const meander = feet ? ` · meandering within ${feet} ft` : '';
  if (status.phase === 'wandering') return route ? `Arrived. Meandering within ${feet} ft of the destination.` : `Meandering within ${feet} ft of the pin.`;
  if (status.phase === 'arrived') return 'Arrived. Your phone holds the destination until you restore real location.';
  if (status.phase === 'waiting') {
    const left = formatWait(status.waitLeft);
    return {
      start: `${mode === 'bus' ? 'Waiting for the bus' : 'Waiting at the start'} · ${left} left${meander}`,
      waypoint: `Stopped at a waypoint · ${left} left${meander}`,
      light: `Red light · ${left}`,
      'stop-sign': 'Stop sign',
      crosswalk: `Waiting to cross · ${left}`,
      'bus-stop': `Bus stop · doors open ${left}`,
    }[status.waitKind] || `Stopped · ${left}`;
  }
  const verb = mode === 'walk' ? 'Walking' : mode === 'bus' ? 'On the bus' : 'Driving';
  if (!profile.natural) return `${verb} at ${profile.speedMph} mph. Sending a location every second.`;
  return `${verb} · ${formatMph(status.speedMps)}`;
}

import { randomUUID } from 'node:crypto';
import { place } from './validation.mjs';
import { distanceBetween, measurePath, pointAlong } from './geometry.mjs';
import { MOTION_MODES, MPS_PER_MPH, Motion, motionProfile, routingProfile } from './motion.mjs';

export { distanceBetween, measurePath, pointAlong };
export const ROUTE_SPEED_MPS = 45 * MPS_PER_MPH;

// FOSSGIS hosts the public OSRM foot network; the OSRM demo server only routes cars.
const ENDPOINTS = {
  driving: 'https://router.project-osrm.org/route/v1/driving',
  foot: 'https://routing.openstreetmap.de/routed-foot/route/v1/driving',
};
const TURN_TYPES = new Set(['turn', 'end of road']);
const FREEWAY_TYPES = new Set(['merge', 'on ramp', 'off ramp', 'fork']);

// Waypoint positions and real intersections along the path, as distances from the start.
export function routeFeatures(route, path) {
  const legs = Array.isArray(route?.legs) ? route.legs : [];
  const legDistances = legs.map(leg => Number.isFinite(leg?.distance) && leg.distance > 0 ? leg.distance : 0);
  const total = legDistances.reduce((sum, distance) => sum + distance, 0);
  const waypoints = [];
  if (total > 0) {
    // OSRM measures legs slightly differently; scale them onto this path.
    let run = 0;
    for (const distance of legDistances.slice(0, -1)) { run += distance; waypoints.push(run * path.distanceMeters / total); }
  }
  const steps = legs.flatMap(leg => Array.isArray(leg?.steps) ? leg.steps : []);
  if (!steps.length) return { waypoints, intersections: null };
  const intersections = [];
  let vertex = 0;
  for (const step of steps) {
    const type = step?.maneuver?.type, modifier = String(step?.maneuver?.modifier || '');
    // The public server omits road classes, so infer free-flowing roads (no lights or
    // stop signs) from interstate refs, ramps and merges, and a fast average step speed.
    const freeway = /^I[- ]?\d/.test(String(step?.ref || '')) || (step?.duration > 0 && step.distance / step.duration > 20);
    (Array.isArray(step?.intersections) ? step.intersections : []).forEach((crossing, index) => {
      if (index === 0 && (type === 'depart' || type === 'arrive')) return;
      const location = crossing?.location;
      if (!Array.isArray(location) || location.length !== 2 || !location.every(Number.isFinite)) return;
      // Intersections are route vertices, in order: search forward from the last match.
      let found = -1;
      for (let i = vertex; i < path.coordinates.length && i < vertex + 5000; i++) {
        if (distanceBetween(path.coordinates[i], location) < 2) { found = i; break; }
      }
      if (found < 0) return;
      vertex = found;
      intersections.push({
        at: path.cumulative[found],
        ways: Array.isArray(crossing.bearings) ? crossing.bearings.length : 0,
        turn: index === 0 && TURN_TYPES.has(type) && /left|right|uturn/.test(modifier) && !modifier.includes('slight'),
        motorway: freeway || (index === 0 && FREEWAY_TYPES.has(type)) || (Array.isArray(crossing.classes) && crossing.classes.includes('motorway')),
      });
    });
  }
  return { waypoints, intersections };
}

export class Router {
  constructor({ fetcher = fetch, now = Date.now } = {}) { this.fetcher = fetcher; this.now = now; this.lastRequest = -Infinity; }
  async plan(input, { mode } = {}) {
    if (!Array.isArray(input) || input.length < 2 || input.length > 12) throw new Error('Add between 2 and 12 route stops.');
    if (mode != null && !MOTION_MODES.includes(mode)) throw new Error('Choose driving, walking or bus.');
    const profile = motionProfile(mode ? { mode } : undefined);
    const waypoints = input.map(p => place(p));
    if (this.now() - this.lastRequest < 1000) throw new Error('Wait a second before planning another route.');
    this.lastRequest = this.now();
    const coordinates = waypoints.map(p => `${p.longitude},${p.latitude}`).join(';');
    const url = `${ENDPOINTS[routingProfile(profile.mode)]}/${coordinates}?overview=full&geometries=geojson&steps=true&alternatives=false&radiuses=${waypoints.map(() => 1000).join(';')}`;
    let data;
    try {
      const response = await this.fetcher(url, { signal: AbortSignal.timeout(20000), headers: { 'User-Agent': 'GhostLocation/0.1.8', Accept: 'application/json' } });
      if (!response.ok) throw new Error(`Routing service returned HTTP ${response.status}.`);
      const body = await response.text();
      if (body.length > 16_000_000) throw new Error('Route is too large. Choose a shorter path.');
      data = JSON.parse(body);
    } catch (error) { throw new Error(`Could not plan the route. Check your internet connection and try again. ${error.message}`); }
    if (data.code !== 'Ok' || data.routes?.[0]?.geometry?.type !== 'LineString') throw new Error(`No ${profile.mode === 'walk' ? 'walkable' : 'drivable'} route found. Move the pins closer to connected ${profile.mode === 'walk' ? 'paths' : 'roads'} and try again.`);
    const path = measurePath(data.routes[0].geometry.coordinates);
    const features = routeFeatures(data.routes[0], path);
    const id = randomUUID();
    const durationSeconds = new Motion({ path, profile, features, seed: id }).remainingSeconds();
    return { id, mode: profile.mode, waypoints, coordinates: path.coordinates, distanceMeters: path.distanceMeters, features, durationSeconds, speedMph: profile.speedMph };
  }
}

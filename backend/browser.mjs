import { spawn as nodeSpawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { place } from './validation.mjs';

const MAC_BROWSERS = [['Google Chrome', 'Google Chrome'], ['Microsoft Edge', 'Microsoft Edge'], ['Brave Browser', 'Brave Browser'], ['Chromium', 'Chromium']];
const START_URL = 'https://www.google.com/maps';

export function findBrowser({ exists = existsSync, home = homedir() } = {}) {
  for (const [app, binary] of MAC_BROWSERS) for (const root of ['/Applications', path.join(home, 'Applications')]) {
    const command = path.join(root, `${app}.app`, 'Contents/MacOS', binary);
    if (exists(command)) return { name: app, command };
  }
  return null;
}

/**
 * A separate browser window on this Mac whose websites see a chosen location.
 * macOS only lets Apple-signed tools change the system location, so other Mac apps
 * are unaffected. DevTools commands travel over a private pipe: no network port is
 * opened, and the user's normal browser profile is never touched.
 */
export class MacBrowser {
  constructor({ profilePath, platform = process.platform, find = findBrowser, spawn = nodeSpawn, timeoutMs = 15000, onChange = () => {} }) {
    Object.assign(this, { profilePath, platform, find, spawn, timeoutMs, onChange });
    this.child = null; this.point = null; this.name = null;
  }
  status() { return { supported: this.platform === 'darwin', open: Boolean(this.child && this.point), browser: this.name, ...(this.point ? { place: { ...this.point } } : {}) }; }
  async setLocation(input) {
    const point = place(input);
    if (this.platform !== 'darwin') throw new Error('The browser location is available on Mac.');
    if (this.starting) await this.starting;
    if (this.child) {
      this.point = point;
      await Promise.all([...this.pages].map(page => this.override(page)));
    } else {
      this.starting = this.open(point);
      try { await this.starting; } finally { this.starting = null; }
    }
    this.onChange();
    return this.status();
  }
  async open(point) {
    const browser = this.find();
    if (!browser) throw new Error('Install Google Chrome, Microsoft Edge or Brave to use a location on this Mac.');
    const child = this.spawn(browser.command, ['--remote-debugging-pipe', `--user-data-dir=${this.profilePath}`, '--no-first-run', '--no-default-browser-check', 'about:blank'],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
    this.child = child; this.point = point; this.name = browser.name;
    this.pages = new Set(); this.pending = new Map(); this.sequence = 0; this.buffer = '';
    const ended = () => {
      if (this.child !== child) return;
      this.child = null; this.point = null;
      for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error('The browser window was closed.')); }
      this.pending.clear();
      this.onChange();
    };
    child.once('error', ended); child.once('exit', ended);
    child.stdio[3].on('error', () => {});
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', chunk => {
      if (this.child !== child) return;
      const messages = (this.buffer + chunk).split('\0');
      this.buffer = messages.pop();
      for (const message of messages) this.receive(JSON.parse(message));
    });
    try {
      // Only the simulated location is ever available in this window, so sites need not ask.
      await this.send('Browser.grantPermissions', { permissions: ['geolocation'] });
      await this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
      const { targetInfos = [] } = await this.send('Target.getTargets');
      await this.send('Target.createTarget', { url: `${START_URL}/@${point.latitude},${point.longitude},14z` });
      for (const target of targetInfos) if (target.type === 'page' && target.url === 'about:blank') await this.send('Target.closeTarget', { targetId: target.targetId });
    } catch (error) { await this.close(); throw error; }
  }
  send(method, params = {}, sessionId) {
    return new Promise((resolve, reject) => {
      if (!this.child) { reject(new Error('The browser window was closed.')); return; }
      const id = ++this.sequence;
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('The browser did not respond.')); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdio[3].write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }
  receive(message) {
    const request = this.pending.get(message.id);
    if (request) {
      this.pending.delete(message.id); clearTimeout(request.timer);
      if (message.error) request.reject(new Error(message.error.message)); else request.resolve(message.result);
    } else if (message.method === 'Target.attachedToTarget') this.attach(message.params).catch(() => {});
    else if (message.method === 'Target.detachedFromTarget') this.pages.delete(message.params.sessionId);
  }
  // New tabs and cross-site frames start paused until their location is in place.
  async attach({ sessionId, targetInfo }) {
    try {
      if (['page', 'iframe'].includes(targetInfo.type)) {
        this.pages.add(sessionId);
        await Promise.all([this.override(sessionId), this.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId)]);
      }
    } finally { await this.send('Runtime.runIfWaitingForDebugger', {}, sessionId); }
  }
  async override(sessionId) {
    const { latitude, longitude } = this.point;
    try { await this.send('Emulation.setGeolocationOverride', { latitude, longitude, accuracy: 10 }, sessionId); }
    catch (error) { if (this.pages.has(sessionId)) throw error; } // The tab closed meanwhile.
  }
  async close() {
    const child = this.child;
    if (!child) return this.status();
    const exited = new Promise(resolve => child.once('exit', resolve));
    this.send('Browser.close').catch(() => {});
    const timer = setTimeout(() => child.kill(), 3000);
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 4000).unref())]);
    clearTimeout(timer);
    return this.status();
  }
}

import { _electron } from 'playwright';
import electronPath from 'electron';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// Mac only. Opens the real menu bar panel and a real browser window with an
// isolated profile. Never sends a phone command.
if (process.platform !== 'darwin') { console.log('SKIP: the menu bar panel is Mac only.'); process.exit(0); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await mkdir(path.join(root, 'artifacts'), { recursive: true });
const userData = await mkdtemp(path.join(tmpdir(), 'ghost-menu-'));
const env = { ...process.env, GHOST_TEST_DATA: userData };
delete env.ELECTRON_RUN_AS_NODE;
const application = await _electron.launch({ executablePath: electronPath, args: [root, `--user-data-dir=${userData}`], cwd: root, env, timeout: 30000 });
const title = () => application.evaluate(() => globalThis.ghostMacMenu.tray.getTitle());
const visible = name => application.evaluate(({ BrowserWindow }, part) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes(part)).isVisible(), name);
try {
  const main = await application.firstWindow();
  await main.locator('#search-input').waitFor();
  for (let attempt = 0; attempt < 50 && !await application.evaluate(() => Boolean(globalThis.ghostMacMenu)); attempt++) await delay(100);
  const [panel] = await Promise.all([
    application.waitForEvent('window'),
    application.evaluate(() => { globalThis.ghostMacMenu.tray.emit('click'); }),
  ]);
  const errors = [];
  panel.on('pageerror', error => errors.push(error.message));
  panel.setDefaultTimeout(20000);
  await panel.locator('#map.leaflet-container').waitFor();
  await panel.waitForFunction(() => document.querySelector('.leaflet-tile-loaded'), null, { timeout: 10000 }).catch(() => console.log('Map tiles unavailable.'));
  assert.equal(await panel.locator('#set').isDisabled(), true);
  assert.equal(await title(), '');

  await panel.locator('#map').click({ position: { x: 120, y: 120 } });
  assert.match(await panel.locator('#status').textContent(), /^-?\d+\.\d+, -?\d+\.\d+$/);
  await panel.locator('#set').click();
  await panel.locator('#stop').waitFor();
  const state = await panel.evaluate(() => window.ghost.getState());
  assert.equal(state.macBrowser.open, true);
  assert.match(await title(), /●/, 'The green dot shows while the location is active.');
  await panel.screenshot({ path: path.join(root, 'artifacts/ghost-mac-menu.png') });
  if (process.env.GHOST_MENU_HOLD) await delay(Number(process.env.GHOST_MENU_HOLD));

  assert.match(await panel.evaluate(() => window.ghost.stopLocation().then(() => 'allowed', error => error.message)), /Untrusted/, 'The panel must not control a phone.');
  await panel.locator('#stop').click();
  await panel.locator('#stop').waitFor({ state: 'hidden' });
  assert.equal(await title(), '');

  // Closing the main window keeps Ghost in the menu bar; Open Ghost brings it back.
  await application.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().includes('index.html')).close());
  await delay(300);
  assert.equal(await visible('index.html'), false);
  await panel.locator('#main').click();
  await delay(300);
  assert.equal(await visible('index.html'), true);
  assert.equal(await visible('tray.html'), false);
  assert.deepEqual(errors, []);
  console.log('PASS: menu bar panel, green dot, set and stop, main window hide and reopen. No phone commands.');
} finally {
  await application.close();
  await rm(userData, { recursive: true, force: true, maxRetries: 5 }).catch(() => {});
}

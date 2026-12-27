// The bug button in the real, packed Ghost. Never merged. Nothing here talks to publikhq.com: PUBLIK_ORIGIN is a local server.
// node ci-proof/proof.mjs <Ghost executable> <folder for pictures>
import { _electron } from 'playwright';
import http from 'node:http';
import { spawn, spawnSync, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [exe, out] = [process.argv[2], path.resolve(process.argv[3])], here = path.dirname(fileURLToPath(import.meta.url));
const win = process.platform === 'win32', sleep = ms => new Promise(r => setTimeout(r, ms));
mkdirSync(out, { recursive: true });
const failed = [], notes = [];
const check = (ok, text) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${text}`); if (!ok) failed.push(text); return ok; };
const say = text => { console.log(`INFO  ${text}`); notes.push(text); };
const stage = async (name, run) => { console.log(`\n== ${name}`); try { await run(); } catch (error) { check(false, `${name}: ${String(error.message).split('\n').slice(0, 4).join(' / ')}`); await shot(`failed-${name[0]}`); } finally { if (running) await stop(running); } };
let running = null;

// ---- a local publik ----
const KEY = 'pk_live_ghostproof000_00000000000000000000000000000000';
const publik = { claimed: false, reply: null, reports: [], wallets: 0 };
const server = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = Buffer.concat(chunks), json = (code, data) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(data));
  if (req.url === '/api/v1/installs') return json(201, { key: KEY, install_id: JSON.parse(body).install_id, claim_url: `${origin}/claim/x`, claim_state: 'anonymous' });
  if (req.url === '/api/v1/wallet') publik.wallets++;
  if (req.url === '/api/v1/wallet') return json(200, { claim_state: publik.claimed ? 'claimed' : 'anonymous', claim_url: publik.claimed ? null : `${origin}/claim/x`, account: publik.claimed ? { handle: 'ci' } : null, plan: { kind: 'none', label: null }, balance_micros: 0 });
  if (req.url === '/api/report') {
    const form = await new Response(body, { headers: { 'content-type': req.headers['content-type'] } }).formData();
    const got = { method: req.method, auth: req.headers.authorization, cookie: req.headers.cookie, origin: req.headers.origin, fields: {}, files: [] };
    for (const [k, v] of form) if (typeof v === 'string') got.fields[k] = v; else { const b = Buffer.from(await v.arrayBuffer()); got.files.push({ field: k, name: v.name, type: v.type, bytes: b.length, jpeg: b[0] === 0xff && b[1] === 0xd8, body: b }); }
    publik.reports.push(got);
    if (publik.reply === 'down') return req.socket.destroy();
    if (publik.reply) return json(...publik.reply);
    return json(200, { ok: true, statusPath: '/reports/x' });
  }
  json(req.url === '/api/v1/telemetry' ? 200 : 404, {});
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const origin = `http://127.0.0.1:${server.address().port}`;

// ---- the desktop ----
const ps = (...a) => { const r = spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, 'desk.ps1'), ...a.map(String)], { encoding: 'utf8', timeout: 90000 }); if (r.status !== 0) say(`desk.ps1 ${a[0]}: ${(r.stderr ?? '').slice(0, 300)}`); return (r.stdout ?? '').trim(); };
const osa = (...lines) => { const r = spawnSync('osascript', lines.flatMap(l => ['-e', l]), { encoding: 'utf8', timeout: 30000 }); if (r.status !== 0) say(`osascript: ${(r.stderr ?? '').trim().slice(0, 200)}`); return r.status === 0 ? r.stdout.trim() || 'ok' : null; };
const shot = async name => { await sleep(700); const file = path.join(out, `${name}.png`); if (win) ps('shot', file); else spawnSync('screencapture', ['-x', file]); console.log(`PICTURE ${name}`); };
const where = item => { const r = osa(`tell application "System Events" to get {position, size} of ${item}`)?.split(',').map(Number); return r?.length === 4 && r.every(Number.isFinite) ? [r[0] + r[2] / 2, r[1] + r[3] / 2] : null; };
const macClick = ([x, y], right) => spawnSync(path.join(here, 'click'), [String(x), String(y), ...(right ? ['right'] : [])]);
const prompts = () => { for (const [app, name] of [['UserNotificationCenter', 'Don\u2019t Allow'], ['universalAccessAuthWarn', 'Deny']]) { const at = where(`button "${name}" of window 1 of process "${app}"`); if (at) macClick(at); } };
const osClick = (x, y) => { if (win) ps('click', Math.round(x), Math.round(y)); else spawnSync(path.join(here, 'click'), [String(x), String(y)]); };

// ---- the app ----
const publikDir = win ? path.join(process.env.LOCALAPPDATA, 'publik') : path.join(homedir(), 'Library', 'Application Support', 'publik');
const userData = win ? path.join(process.env.APPDATA, 'Ghost') : path.join(homedir(), 'Library', 'Application Support', 'Ghost');
const env = { ...process.env, PUBLIK_ORIGIN: origin, PUBLIK_APP_TOKEN: 'pat_proof-not-a-real-token', PUBLIK_UPDATES: '0', DO_NOT_TRACK: '1' };
delete env.ELECTRON_RUN_AS_NODE;
const fresh = () => { for (const d of [publikDir, userData]) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); };
async function launch(...args) {
  const ghost = await _electron.launch({ executablePath: exe, args, env, timeout: 60000 });
  running = ghost;
  await ghost.evaluate(({ shell }) => { globalThis.opened = []; shell.openExternal = async url => { globalThis.opened.push(url); }; });
  return ghost;
}
async function stop(ghost) {
  running = null; const child = ghost.process();
  await Promise.race([ghost.close().catch(() => {}), sleep(15000)]);
  if (child.exitCode === null) { if (win) spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F']); else child.kill('SIGKILL'); }
  await sleep(1500);
}
const mainPage = async ghost => { for (let i = 0; i < 120; i++) { const p = ghost.windows().find(w => w.url().startsWith('ghost://')); if (p) { await p.locator('.titlebar').waitFor({ timeout: 30000 }); return p; } await sleep(500); } throw new Error('the main window did not open'); };
const dialog = page => page.locator('publik-report dialog[open]');
const isOpen = async (page, ms = 6000) => dialog(page).waitFor({ timeout: ms }).then(() => true, () => false);
const text = page => page.locator('publik-report textarea');
const button = page => page.getByRole('button', { name: 'Report a Bug', exact: true });
const closed = async page => { await sleep(300); return !(await dialog(page).count()); };
/** The window in screen points, and the middle of the bug button there. */
async function place(ghost, page) {
  const b = await button(page).boundingBox();
  const w = await ghost.evaluate(({ BrowserWindow }, title) => { const all = BrowserWindow.getAllWindows(), x = all.find(z => z.webContents.getURL().slice(0, 40) === title) ?? all[0]; return { content: x.getContentBounds(), outer: x.getBounds(), focused: x.isFocused(), minimized: x.isMinimized() }; }, page.url().slice(0, 40));
  return { b, w, x: w.content.x + b.x + b.width / 2, y: w.content.y + b.y + b.height / 2 };
}
const look = page => page.evaluate(() => {
  const box = e => { const b = e.getBoundingClientRect(); return { l: Math.round(b.left), t: Math.round(b.top), r: Math.round(b.right), b: Math.round(b.bottom) }; };
  const host = [...document.querySelectorAll('publik-report')].find(h => h.shadowRoot.querySelector('.bug')), bug = box(host), hit = document.elementFromPoint((bug.l + bug.r) / 2, (bug.t + bug.b) / 2) === host;
  const free = navigator.windowControlsOverlay?.visible ? navigator.windowControlsOverlay.getTitlebarAreaRect() : null;
  const others = Object.fromEntries(['.wordmark', '#saved-nav-button', '#help-button', '#settings-button', 'main', 'h1', '.buttons'].map(s => [s, document.querySelector(s)]).filter(([, e]) => e).map(([s, e]) => [s, box(e)]));
  return { size: [innerWidth, innerHeight], bug, hit, others, freeRight: free && Math.round(free.right) };
});
const cover = (a, b) => a.l < b.r && b.l < a.r && a.t < b.b && b.t < a.b;

await stage('1 sign-in page', async () => {
  fresh(); publik.claimed = false;
  const ghost = await launch(), page = await ghost.firstWindow(), bad = [];
  page.on('console', m => { if (m.type() === 'error') bad.push(m.text()); }); page.on('pageerror', e => bad.push(e.message));
  await page.getByRole('button', { name: 'Sign in with publik' }).waitFor({ timeout: 30000 });
  await sleep(1500);
  const l = await look(page); say(`sign-in page: ${JSON.stringify(l)}`);
  check(l.hit && l.bug.r === l.size[0] - 16 && l.bug.r - l.bug.l === 36, 'sign-in page: the button is 36 x 36, 16 px from the right, and on top');
  check(!cover(l.bug, l.others.h1) && !cover(l.bug, l.others['.buttons']), 'sign-in page: it covers no text and no button');
  await shot('gate-light');
  const at = await place(ghost, page); osClick(at.x, at.y);
  if (!check(await isOpen(page), 'sign-in page: a real mouse click opens the page')) await button(page).click();
  await shot('gate-report-open');
  await text(page).fill('Sign-in does not work. This text must stay.');
  await page.keyboard.press('Escape'); check(await closed(page), 'sign-in page: Escape closes the page');
  await button(page).focus(); await page.keyboard.press('Enter');
  check(await isOpen(page) && (await text(page).inputValue()).startsWith('Sign-in does'), 'sign-in page: Enter opens it again, the text is there');
  for (const [name, reply, want] of [['server error', [500, 'x'], /was not sent/], ['limit', [429, { ok: false, error: 'Too many reports from here. Try again in an hour.' }], /Too many reports from here/], ['no connection', 'down', /was not sent/]]) {
    publik.reply = reply; await page.getByRole('button', { name: 'Send Report' }).click();
    const said = await page.locator('publik-report footer p').filter({ hasText: want }).textContent({ timeout: 20000 }).catch(() => null);
    check(said && (await text(page).inputValue()).startsWith('Sign-in does'), `sign-in page: ${name}: "${said}", the text stays`);
  }
  await shot('gate-failure');
  publik.reply = null; await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Sign in with publik' }).click();
  await page.getByText('Waiting for you to sign in').waitFor({ timeout: 10000 });
  await sleep(800); await button(page).click();
  check((await text(page).inputValue()).startsWith('Sign-in does'), 'sign-in page: the text is there after a press on Sign in with publik (the window loads a new page)');
  await text(page).fill('Sign-in does not work on this computer.'); await page.getByLabel('Email (optional)').fill('ci@example.com');
  const n = publik.reports.length; await page.getByRole('button', { name: 'Send Report' }).click();
  await page.getByText('Report sent').waitFor({ timeout: 15000 }).catch(() => {});
  const got = publik.reports[n]; say(`sign-in report: ${JSON.stringify(got?.fields)} auth=${got?.auth?.slice(0, 13)}`);
  check(got?.fields.appSlug === 'ghost' && /Pages: sign_in/.test(got.fields.description) && got.auth === `Bearer ${KEY}` && got.fields.email === 'ci@example.com', 'sign-in page: the report arrives, before the sign-in');
  await page.getByRole('button', { name: 'Done' }).click();
  await ghost.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'dark'; }); await page.emulateMedia({ colorScheme: 'dark' }); await sleep(1000); await shot('gate-dark');
  await button(page).click(); await isOpen(page); await shot('gate-dark-report');
  await text(page).fill('Started on the sign-in page.'); await page.keyboard.press('Escape');
  await ghost.evaluate(({ nativeTheme }) => { nativeTheme.themeSource = 'system'; });
  check(!bad.length, `sign-in page: no console error ${JSON.stringify(bad)}`);
  publik.claimed = true;
  const main = await mainPage(ghost); await sleep(2500);
  check(!(await dialog(main).count()), 'main window: the report page does not open by itself after the sign-in');
  await shot('onboarding');
  await ghost.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('publik-report').click());
  check(await isOpen(main), 'Help menu item opens the page over the welcome dialog');
  check(await text(main).inputValue() === 'Started on the sign-in page.', 'main window: the text from the sign-in page is there');
  await text(main).fill(''); await main.keyboard.press('Escape');
  await main.locator(`[data-survey-host="${win ? 'windows' : 'mac'}"]`).click(); await main.locator('[data-survey-phone="ios"]').click();
  await main.getByRole('button', { name: 'Continue', exact: true }).click(); await main.getByRole('button', { name: 'Continue to map', exact: true }).click();
  await main.locator('#onboarding-dialog').waitFor({ state: 'hidden' });
  await stop(ghost);
});

await stage('2 main window', async () => {
  publik.claimed = true;
  const ghost = await launch(), page = await mainPage(ghost), bad = [];
  page.on('console', m => { if (m.type() === 'error') bad.push(m.text()); });
  await page.addInitScript(() => { globalThis.csp = []; addEventListener('securitypolicyviolation', e => csp.push(`${e.violatedDirective} ${e.blockedURI}`)); });
  await page.waitForLoadState('load'); await sleep(4000); // Ghost stops with an error when the first load is cut
  await page.reload({ waitUntil: 'domcontentloaded' }); await page.locator('.titlebar').waitFor(); await sleep(3000);
  const policy = await page.evaluate(async () => (await fetch('ghost://app/index.html')).headers.get('content-security-policy')); say(`CSP: ${policy}`);
  check(/script-src 'self';/.test(policy) && /connect-src 'self';/.test(policy), 'the CSP has no new address and no new permission');
  if (!win) { await sleep(1000); prompts(); await sleep(500); }
  const resize = (w, h) => ghost.evaluate(({ BrowserWindow }, [w, h]) => { const x = BrowserWindow.getAllWindows()[0]; x.unmaximize(); x.setSize(w, h); x.setPosition(60, 40); x.focus(); }, [w, h]);
  for (const [w, h] of [[960, 680], [1280, 800], [1440, 940]]) {
    await resize(w, h); await sleep(1200);
    const l = await look(page), o = l.others; say(`main ${w}x${h}: ${JSON.stringify(l)}`);
    check(l.hit && l.bug.r - l.bug.l === 32 && o['#help-button'].r <= l.bug.l && l.bug.r <= o['#settings-button'].l && o['.wordmark'].r < o['#saved-nav-button'].l && o['#settings-button'].r <= (l.freeRight ?? l.size[0]) && !Object.values(o).some(b => cover(b, l.bug)),
      `main ${w}x${h}: 32 x 32, directly left of Settings, over nothing${win ? `, left of the Windows buttons (they start at ${l.freeRight})` : ''}`);
    await shot(`main-${w}x${h}`); if (!win) await page.screenshot({ path: path.join(out, `page-${w}x${h}.png`) });
  }
  await ghost.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].maximize()); await shot('main-maximized');
  await resize(960, 680); await sleep(1000);
  const at = await place(ghost, page); osClick(at.x, at.y);
  if (!check(await isOpen(page), 'main 960x680: a real mouse click in the title bar opens the page')) await button(page).click();
  await shot('main-report-open');
  await page.keyboard.press('Escape'); check(await closed(page), 'Escape closes the page');
  const again = await page.evaluate(() => { const open = () => [...document.querySelectorAll('publik-report')].some(h => h.shadowRoot.querySelector('dialog[open]')); PublikReport.openReport(); const a = open(); [...document.querySelectorAll('publik-report')].map(h => h.shadowRoot.querySelector('dialog')).find(Boolean).close(); PublikReport.openReport(); return [a, open()]; });
  check(again.join() === 'true,true', `the page opens again at once after Escape ${again}`); await page.keyboard.press('Escape'); await sleep(300);
  // Keyboard only: from Setup, one Tab goes to the bug button, Enter opens the page.
  await page.locator('#help-button').focus(); await page.keyboard.press('Tab');
  check(await page.evaluate(() => document.activeElement.localName) === 'publik-report', 'Tab reaches the button after Setup'); await shot('main-focus');
  await page.keyboard.press('Enter'); check(await isOpen(page), 'Enter opens the page');
  await page.keyboard.type('The map does not load. k K'); check(await text(page).inputValue() === 'The map does not load. k K', 'the text field has the focus');
  await page.keyboard.press('Escape');
  // Use the app: Saved, a route, Settings, one error that the app shows. Then a report with one picture.
  await page.locator('#saved-nav-button').click(); await page.locator('#saved-nav-button').click();
  await page.locator('#settings-button').click(); await page.locator('#provider-url').fill('http://192.168.7.7/x'); await page.locator('#provider-form [type=submit]').click(); await sleep(300); await page.keyboard.press('Escape');
  await page.evaluate(() => PublikReport.note('failed to connect to 192.168.7.7:5555 in /Users/someone/Secret Folder/a.txt'));
  await button(page).click(); await isOpen(page);
  await text(page).fill('The map does not load.\nI press Saved and nothing happens.');
  const big = path.join(out, 'main-960x680.png');
  await page.locator('publik-report input[type=file]').setInputFiles(big); await page.getByRole('img', { name: 'Screenshot 1' }).waitFor({ timeout: 15000 });
  const also = await page.locator('publik-report small').allTextContents(); say(`also sent: ${JSON.stringify(also)}`);
  await shot('main-report-filled');
  publik.reply = 'down'; await page.getByRole('button', { name: 'Send Report' }).click();
  await page.locator('publik-report footer p').filter({ hasText: /was not sent/ }).waitFor({ timeout: 20000 });
  check((await text(page).inputValue()).startsWith('The map') && await page.getByRole('img', { name: 'Screenshot 1' }).count() === 1, 'no connection: the text and the picture stay'); await shot('main-failure');
  publik.reply = null; const n = publik.reports.length; await page.getByRole('button', { name: 'Send Report' }).click();
  await page.getByText('Report sent').waitFor({ timeout: 20000 }); await shot('main-sent');
  const { files = [], fields: f = {}, ...head } = publik.reports[n] ?? {}; say(`report: ${JSON.stringify({ ...head, auth: head.auth?.slice(0, 13), fields: f, files: files.map(({ body, ...x }) => x) })}`);
  if (files[0]) writeFileSync(path.join(out, 'arrived.jpg'), files[0].body);
  check(f.appSlug === 'ghost' && f.surface === 'in_app' && f.appVersion === process.env.VERSION && f.platform === (win ? 'windows' : 'macos'), `the fields appSlug, surface, appVersion ${f.appVersion}, platform ${f.platform}`);
  check(f.description.replace(/\r\n/g, '\n').startsWith(`The map does not load.\nI press Saved and nothing happens.\n\nGhost ${process.env.VERSION} on ${win ? 'Windows' : 'macOS'} `) && f.description.length <= 5000, 'the description: the text, an empty line, "Also sent"');
  check(/Pages: map > saved > map > settings/.test(f.description), 'the pages that were open');
  check(/Messages: Use a valid HTTPS URL/.test(f.description) && !/someone|Secret/.test(f.description), 'the error that the app showed is there, the folder name is not');
  check(!/192\.168/.test(f.description), 'no network address in the messages');
  check(files.length === 1 && files[0].field === 'screenshots' && files[0].type === 'image/jpeg' && files[0].jpeg, `one JPEG picture (${files[0]?.bytes} bytes)`);
  check(head.auth === `Bearer ${KEY}` && !head.cookie && !('email' in f), 'the install key is there, no cookie, no empty email');
  await page.getByRole('button', { name: 'Done' }).click(); await button(page).click(); check(await text(page).inputValue() === '', 'after a sent report the page is empty'); await page.keyboard.press('Escape');
  const csp = await page.evaluate(() => globalThis.csp); check(!csp.length, `no CSP violation ${JSON.stringify(csp)}`);
  say(`console errors: ${JSON.stringify(bad.slice(0, 5))}`); check(!bad.some(t => /publik|Content Security/i.test(t)), 'no console error of the report');

  console.log('\n== 3 menus and the second start');
  const menus = await ghost.evaluate(({ Menu, app }) => ({ bar: Menu.getApplicationMenu().items.map(i => [i.label, i.role, i.submenu.items.map(s => s.label || s.type)]), dock: app.dock?.getMenu()?.items.map(i => i.label) ?? null, version: app.getVersion() }));
  say(`menus: ${JSON.stringify(menus)}`);
  check(menus.bar.filter(m => m[1] === 'help').length === 1 && menus.bar.at(-1)[2].filter(l => l === 'Report a Bug').length === 1, 'one Help menu with one "Report a Bug"');
  await ghost.evaluate(({ Menu }) => Menu.getApplicationMenu().getMenuItemById('publik-report').click()); check(await isOpen(page), 'the Help menu item opens the page'); await page.keyboard.press('Escape');
  if (!win) {
    check(menus.dock?.join() === 'Report a Bug', `Dock menu: ${menus.dock}`);
    await ghost.evaluate(({ app }) => app.dock.getMenu().items[0].click()); check(await isOpen(page), 'the Dock menu item opens the page'); await page.keyboard.press('Escape');
    // With the real mouse: the menu bar and the Dock of macOS.
    await sleep(1000); prompts();
    for (const [name, item, right] of [['Help menu', 'menu bar item "Help" of menu bar 1 of process "Ghost"', ''], ['Dock menu', 'UI element "Ghost" of list 1 of process "Dock"', 'right']]) {
      const at = where(item); say(`macOS ${name}: ${at}`); if (!at) { check(false, `macOS ${name}: not found`); continue; }
      macClick(at, right); await sleep(1500); await shot(right ? 'mac-dock-menu' : 'mac-help-menu');
      const entry = where(`menu item "Report a Bug" of menu 1 of ${item}`); say(`its item: ${entry}`);
      if (entry) macClick(entry); check(entry && await isOpen(page), `macOS ${name}, with real mouse clicks: Report a Bug opens the page`); await page.keyboard.press('Escape'); await sleep(500);
    }
  }
  await ghost.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].minimize()); await sleep(1500);
  if (win) {
    const second = spawn(exe, ['--report-a-bug'], { env, stdio: 'ignore' }), code = await Promise.race([new Promise(r => second.once('exit', r)), sleep(20000).then(() => 'still runs')]);
    check(await isOpen(page), `a second start with --report-a-bug opens the page in the running app (the second one ended with ${code})`);
    const w = (await place(ghost, page)).w; check(w.focused && !w.minimized, `the window came back from the taskbar and has the focus ${JSON.stringify(w)}`);
    await shot('win-second-start'); await page.keyboard.press('Escape');
    console.log('\n== 4 Windows taskbar'); say(ps('ids'));
    const mine = ps('find', '*Ghost*', 'Shell_TrayWnd', 'right'); say(`taskbar button: ${mine}`); await sleep(3000); await shot('win-taskbar-menu');
    if (mine === 'none') say(ps('taskbar').slice(0, 3000));
    const [bx, by, bw] = mine.split(' | ').at(-1).split(',').map(Number), seen = await isOpen(page, 500); ps('click', bx + bw / 2, by - 133);
    check(!seen && await isOpen(page, 15000), 'taskbar > right click > Report a Bug, with real mouse clicks, opens the page'); await shot('win-taskbar-after'); await page.keyboard.press('Escape');
    ps('keys', '%h'); await shot('win-help-menu'); ps('keys', '{ESC}{ESC}');
  } else {
    await ghost.evaluate(({ app }) => app.dock.getMenu().items[0].click()); check(await isOpen(page), 'Dock menu with a minimized window opens the page');
    const w = (await place(ghost, page)).w; check(!w.minimized, 'the window came back from the Dock'); await page.keyboard.press('Escape');
  }
  await stop(ghost);
});

await stage('5 closed app, signed in', async () => {
  const ghost = await launch('--report-a-bug'), page = await mainPage(ghost);
  check(await isOpen(page, 20000), 'a start with --report-a-bug opens the page in the main window'); await sleep(5000); if (!win) prompts(); await shot('closed-start');
  const top = () => page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2).localName); say(`welcome dialog open: ${await page.locator('#onboarding-dialog[open]').count()} (this person finished it before)`);
  check(await top() === 'publik-report', 'the page is on top'); await text(page).fill('Text at the start'); if (!await page.locator('#onboarding-dialog[open]').count()) await page.evaluate(() => document.querySelector('#onboarding-dialog').showModal()); await sleep(500);
  check(await top() === 'publik-report' && await text(page).inputValue() === 'Text at the start', 'the page stays above a dialog that Ghost opens, the text is there');
  await page.keyboard.press('Escape'); await sleep(3000); check(!(await dialog(page).count()), 'it opens once');
  await stop(ghost);
});
await stage('6 closed app, not signed in', async () => {
  fresh(); publik.claimed = false;
  const ghost = await launch('--report-a-bug'), page = await ghost.firstWindow();
  check(await isOpen(page, 20000), 'a start with --report-a-bug opens the page on the sign-in page'); await shot('closed-start-gate');
  await stop(ghost);
});
if (win) await stage('7 Start menu, app closed', async () => {
  // Windows starts the app itself, so the test address must be in the settings of the user.
  publik.claimed = true; publik.reports.length = 0;
  for (const name of ['PUBLIK_ORIGIN', 'PUBLIK_APP_TOKEN', 'PUBLIK_UPDATES', 'DO_NOT_TRACK']) ps('env', name, env[name]);
  await sleep(3000);
  ps('keys', '^{ESC}'); await sleep(2500); ps('keys', 'Ghost'); await sleep(5000); ps('click', 1030, 797); await sleep(2500); ps('keys', '{ESC}'); await sleep(1500);
  const wallets = publik.wallets, pin = ps('find', '*Ghost*', 'Shell_TrayWnd', 'right'); say(`pinned icon of the closed app: ${pin}`); await sleep(3000); await shot('win-pinned-menu');
  if (pin !== 'none') { const [x, y, w] = pin.split(' | ').at(-1).split(',').map(Number); ps('click', x + w / 2, y - 101); }
  for (let i = 0; i < 40 && publik.wallets === wallets; i++) await sleep(500);
  check(publik.wallets > wallets, 'pinned icon > right click > Report a Bug starts the closed app'); await sleep(8000); await shot('win-pinned-after');
}); if (false) await stage('8', async () => { ps('keys', '^{ESC}'); await sleep(2500); ps('keys', 'Ghost'); await sleep(5000); await shot('win-start-menu');
  const task = ps('scan', 'Report a Bug', 1008, '560-1010'); say(`task of the closed app: ${task}`);
  check(task !== 'none', 'Start menu, app closed: "Report a Bug" is there (the pinned icon has the same list)');
  await sleep(15000); await shot('win-start-menu-after');
});
server.close(); server.closeAllConnections();
console.log(`\nRESULT ${process.platform}: ${failed.length ? `FAIL (${failed.length})\n- ${failed.join('\n- ')}` : 'PASS'}`);
process.exit(failed.length ? 1 : 0);

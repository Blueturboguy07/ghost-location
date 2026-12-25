import { BrowserWindow, Menu, Tray, nativeImage, screen } from 'electron';
import path from 'node:path';

const PANEL = { width: 340, height: 460 };
// The template icon follows the menu bar's colour, so the dot is a coloured title beside it.
const GREEN_DOT = '\u001b[32m●\u001b[0m';

/** The Mac menu bar icon and the small map panel below it. */
export function createMacMenu({ rootPath, url, actions, onError = () => {} }) {
  const tray = new Tray(nativeImage.createFromPath(path.join(rootPath, 'electron/tray/ghostTemplate.png')));
  let panel = null, active = null, hiddenAt = 0;

  function createPanel() {
    panel = new BrowserWindow({
      ...PANEL, show: false, frame: false, resizable: false, movable: false, minimizable: false, maximizable: false,
      fullscreenable: false, skipTaskbar: true, title: 'Ghost — This Mac', vibrancy: 'popover', visualEffectState: 'active',
      webPreferences: { preload: path.join(rootPath, 'electron/preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true }
    });
    panel.setAlwaysOnTop(true, 'pop-up-menu');
    panel.webContents.on('will-navigate', event => event.preventDefault());
    panel.webContents.setWindowOpenHandler(({ url: target }) => { actions.openExternal(target); return { action: 'deny' }; });
    panel.on('blur', () => { if (!panel.webContents.isDevToolsOpened()) hide(); });
    panel.on('closed', () => { panel = null; });
    return panel.loadURL(url);
  }
  function hide() { if (panel?.isVisible()) { hiddenAt = Date.now(); panel.hide(); } }
  async function toggle() {
    // Clicking the icon first blurs (and hides) an open panel: that click means "close".
    if (panel?.isVisible() || Date.now() - hiddenAt < 250) { hide(); return; }
    if (!panel) await createPanel();
    const icon = tray.getBounds();
    const { workArea } = screen.getDisplayNearestPoint({ x: icon.x, y: icon.y });
    const x = Math.round(icon.x + icon.width / 2 - PANEL.width / 2);
    panel.setPosition(Math.max(workArea.x + 8, Math.min(x, workArea.x + workArea.width - PANEL.width - 8)), Math.round(icon.y + icon.height + 4));
    // Appear over full-screen apps too, without moving the user to another Space.
    panel.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
    panel.show(); panel.focus();
  }
  function update(status) {
    const next = status?.open ? status.place.label : null;
    if (next === active) return;
    active = next;
    tray.setTitle(active ? GREEN_DOT : '');
    tray.setToolTip(active ? `Ghost: ${active} (browser window)` : 'Ghost: this Mac uses its real location');
  }
  tray.setToolTip('Ghost: this Mac uses its real location');
  tray.on('click', () => toggle().catch(onError));
  tray.on('right-click', () => tray.popUpContextMenu(Menu.buildFromTemplate([
    { label: active ? `Location: ${active}` : 'Real location', enabled: false },
    { label: 'Stop', visible: Boolean(active), click: () => Promise.resolve(actions.stop()).catch(onError) },
    { type: 'separator' },
    { label: 'Open Ghost', click: actions.openMain },
    { label: 'Quit Ghost', click: actions.quit }
  ])));
  return {
    tray, toggle, hide, update,
    owns: event => Boolean(panel && event.sender === panel.webContents && event.senderFrame === panel.webContents.mainFrame),
    send: state => { if (panel && !panel.isDestroyed()) panel.webContents.send('ghost:state', state); },
    destroy: () => { panel?.destroy(); if (!tray.isDestroyed()) tray.destroy(); }
  };
}

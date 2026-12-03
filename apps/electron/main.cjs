// Marine Monitor for Windows: the bundled app in a locked-down window (no Node in the page, sandboxed).
// The app is served from a private app:// scheme (ES modules don't load reliably from file://).
// Links that leave the app open in the normal browser.
const { app, BrowserWindow, shell, session, protocol, net, ipcMain } = require('electron');
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const WWW = path.join(__dirname, '..', 'www');
protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();
let win = null;
app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

function createWindow() {
  win = new BrowserWindow({
    width: 1200, height: 860, minWidth: 380, minHeight: 600,
    backgroundColor: '#06141f', title: 'Marine Monitor', autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'assets', 'icon-only.png'),
    webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, devTools: !app.isPackaged,
      preload: path.join(__dirname, 'preload.cjs') },
  });
  win.loadURL('app://local/index.html');
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith('app://local/')) { e.preventDefault(); if (/^https:\/\//.test(url)) shell.openExternal(url); } });
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
}

// ---------------------------------------------------------------- station helper (receive only)
// The Windows app carries the station helper (MarineMonitorStation.exe): with "Run the station on this PC" ticked it
// reads the UM435, IC-9100 and TH-D74 here - AIS, DSC and COFDMTV pictures - and the app connects to it at ws://127.0.0.1:8765.
const STATION_EXE = app.isPackaged ? path.join(process.resourcesPath, 'station', 'MarineMonitorStation.exe') : null;
const PREFS = () => path.join(app.getPath('userData'), 'station-desktop.json');
const st = { proc: null, log: [], running: false, started: 0, restarts: 0, wantRun: false, error: '' };
function prefs() { try { return JSON.parse(fs.readFileSync(PREFS(), 'utf8')); } catch { return {}; } }
function savePrefs(p) { try { fs.writeFileSync(PREFS(), JSON.stringify(p)); } catch { /* read-only */ } }
function logLine(t) { for (const l of String(t).split(/\r?\n/)) if (l.trim()) st.log.push(l.slice(0, 300)); if (st.log.length > 80) st.log.splice(0, st.log.length - 80); }
function startStation() {
  if (st.proc) return;
  if (!STATION_EXE || !fs.existsSync(STATION_EXE)) { st.error = 'The station helper is not in this build (development copy) - run helper/marine_helper.py instead.'; return; }
  const p = prefs();
  const args = ['--config', path.join(app.getPath('userData'), 'station.json'), '--ws', '8765'];
  if (/^https:\/\//.test(p.relay || '') && (p.feedKey || '').length >= 16) args.push('--relay', p.relay, '--feed-key', p.feedKey);
  st.error = ''; st.started = Date.now();
  const proc = spawn(STATION_EXE, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1' } });
  st.proc = proc; st.running = true;
  proc.stdout.on('data', logLine); proc.stderr.on('data', logLine);
  proc.on('error', (e) => { st.error = e.message; });
  proc.on('exit', (code) => {
    st.proc = null; st.running = false; logLine(`station helper stopped (code ${code})`);
    if (st.wantRun && !app.isQuitting) { st.restarts += 1; setTimeout(() => { if (st.wantRun && !st.proc) startStation(); }, Math.min(60, 5 * st.restarts) * 1000); }
  });
}
function stopStation() { st.wantRun = false; if (st.proc) { try { st.proc.kill(); } catch { /* gone */ } } }
ipcMain.handle('station:status', () => ({ available: !!STATION_EXE && fs.existsSync(STATION_EXE), running: st.running, wantRun: st.wantRun,
  started: st.started, restarts: st.restarts, error: st.error, log: st.log.slice(-15), relaySharing: !!(prefs().feedKey) }));
ipcMain.handle('station:start', (_e, o) => {
  const p = prefs(); p.run = true;
  if (typeof o.relay === 'string') p.relay = o.relay.slice(0, 200);
  if (typeof o.feedKey === 'string') p.feedKey = o.feedKey.slice(0, 200);
  savePrefs(p); st.wantRun = true; st.restarts = 0;
  if (st.proc && (typeof o.feedKey === 'string' || typeof o.relay === 'string')) { st.proc.once('exit', () => { if (st.wantRun) startStation(); }); st.proc.kill(); }
  else startStation();
  return true;
});
ipcMain.handle('station:stop', () => { const p = prefs(); p.run = false; savePrefs(p); stopStation(); return true; });
app.on('before-quit', () => { app.isQuitting = true; stopStation(); });

app.whenReady().then(() => {
  if (prefs().run) { st.wantRun = true; startStation(); }
  protocol.handle('app', (req) => {
    const p = decodeURIComponent(new URL(req.url).pathname);
    const file = path.normalize(path.join(WWW, p === '/' ? 'index.html' : p));
    if (!file.startsWith(WWW)) return new Response('not found', { status: 404 });
    return net.fetch(pathToFileURL(file).toString());
  });
  // Direct USB capture (Receiver tab): Web Serial to the DSC radio's USB RS-422 adapter, listen only.
  // Electron has no port chooser, so pick the adapter: an FTDI / Prolific / CH340 / CP210x serial chip first, else the first port.
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false)); // nothing else is needed
  ses.setPermissionCheckHandler((_wc, perm, origin) => perm === 'serial' && String(origin).startsWith('app://local'));
  ses.setDevicePermissionHandler((d) => d.deviceType === 'serial' && String(d.origin).startsWith('app://local'));
  ses.on('select-serial-port', (event, ports, _wc, cb) => {
    event.preventDefault();
    const known = ['0403', '067b', '1a86', '10c4'];
    const hex = (v) => (v == null ? '' : Number(v).toString(16).padStart(4, '0'));
    const pick = ports.find((p) => known.includes(hex(p.vendorId))) || ports[0];
    cb(pick ? pick.portId : '');
  });
  createWindow();
});
app.on('window-all-closed', () => app.quit());

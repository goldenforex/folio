// Folio desktop app: starts the local Folio server, then shows the web app in its own window.
//
// The server (packages/server/src/main.ts) runs as a child process on Electron's built-in Node
// (ELECTRON_RUN_AS_NODE), so no separate Node.js install is needed. It talks to us over an IPC
// channel only to know when to stop: closing the window disconnects it and it shuts down cleanly.
//
// If a Folio server already answers on the port (for example one started with `npm run serve`),
// the window simply opens it and leaves that server alone.
'use strict';

const { app, BrowserWindow, Menu, nativeTheme, screen, session, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PORT = Number(process.env.FOLIO_PORT || 4300);
const HOST = process.env.FOLIO_HOST || '127.0.0.1';
const BASE = `http://127.0.0.1:${PORT}`;
const ICON = path.join(ROOT, 'desktop', 'folio.ico');
const LOADING = path.join(__dirname, 'loading.html');
const LOADING_URL = pathToFileURL(LOADING).href;
const START_TIMEOUT_MS = 90_000; // a cold first start (antivirus scans, empty caches) can be slow
const STOP_TIMEOUT_MS = 5_000;
// What the Folio page may ask for; everything else (camera, location, ...) is refused.
const ALLOWED_PERMISSIONS = new Set(['notifications', 'fullscreen', 'clipboard-sanitized-write', 'clipboard-read']);

// Same profile folder (%APPDATA%\Folio) whether run from source or installed. The app user model
// ID gives Windows notifications Folio's name.
app.setName('Folio');
app.setPath('userData', path.join(app.getPath('appData'), 'Folio'));
if (process.platform === 'win32') app.setAppUserModelId('Folio');

let win = null;
let server = null; // child process we started, if any
let quitting = false;

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });
  app.whenReady().then(main);
}

function dataDir() {
  if (process.env.FOLIO_DATA_DIR) return path.resolve(process.env.FOLIO_DATA_DIR);
  // Installed app: keep the library in %APPDATA%\Folio. From a source checkout: the repo's data/
  // folder, the same one `npm run serve` uses.
  return app.isPackaged ? path.join(app.getPath('userData'), 'data') : path.join(ROOT, 'data');
}

function logFile() {
  const dir = app.getPath('logs');
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, 'server.log');
}

async function healthy() {
  try {
    const r = await fetch(`${BASE}/api/health`, { signal: AbortSignal.timeout(1500) });
    return r.ok && (await r.json())?.ok === true;
  } catch {
    return false;
  }
}

function showStatus(params) {
  if (win && !win.isDestroyed()) win.loadFile(LOADING, { query: params });
}

// Window size and position, remembered between runs.
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');

function loadBounds() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    // Only reuse a position that is still on a connected screen.
    const area = screen.getDisplayMatching(s.bounds).workArea;
    const visible = s.bounds.x < area.x + area.width && s.bounds.x + s.bounds.width > area.x
      && s.bounds.y < area.y + area.height && s.bounds.y + s.bounds.height > area.y;
    return visible ? s : { bounds: { width: s.bounds.width, height: s.bounds.height }, maximized: s.maximized };
  } catch {
    return { bounds: { width: 1200, height: 820 }, maximized: false };
  }
}

function saveBounds() {
  if (!win || win.isDestroyed()) return;
  try {
    const state = { bounds: win.getNormalBounds(), maximized: win.isMaximized() };
    fs.writeFileSync(stateFile(), JSON.stringify(state));
  } catch {
    // not worth failing over
  }
}

function createWindow() {
  const saved = loadBounds();
  win = new BrowserWindow({
    ...saved.bounds,
    minWidth: 380,
    minHeight: 520,
    title: 'Folio',
    icon: ICON,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e1014' : '#f5f6f9',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => {
    if (saved.maximized) win.maximize();
    win.show();
  });
  win.on('close', saveBounds);
  win.on('closed', () => { win = null; });

  // The window only ever shows Folio (or its own startup screen); links to other sites open in
  // the normal browser.
  const isFolio = (url) => url === BASE || url.startsWith(`${BASE}/`) || url.split('?')[0] === LOADING_URL;
  const openOutside = (url) => { if (/^https?:\/\//i.test(url)) shell.openExternal(url); };
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (!isFolio(url)) openOutside(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (isFolio(url)) return;
    event.preventDefault();
    openOutside(url);
  });
  // If the page itself crashes, load it again instead of leaving a blank window.
  win.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit' && !quitting) win?.webContents.reload();
  });

  showStatus({});
}

function startServer() {
  const log = logFile();
  const out = fs.createWriteStream(log, { flags: 'w' });
  out.write(`Folio desktop ${app.getVersion()} - ${new Date().toISOString()}\nData: ${dataDir()}\n\n`);

  const entry = path.join(ROOT, 'packages', 'server', 'src', 'main.ts');
  const child = spawn(
    process.execPath,
    ['--disable-warning=ExperimentalWarning', '--import', 'tsx', entry, '--port', String(PORT), '--host', HOST],
    {
      cwd: ROOT,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', FOLIO_DATA_DIR: dataDir() },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true,
    },
  );
  child.logClosed = new Promise((resolve) => out.on('close', resolve));
  const endLog = (line) => { if (!out.writableEnded) out.end(line); }; // 'error' and 'close' can both fire

  let portBusy = false;
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  child.stderr.on('data', (chunk) => { if (String(chunk).includes('EADDRINUSE')) portBusy = true; });

  const failed = (message) => {
    if (server === child) server = null;
    if (!quitting) showStatus({ state: 'error', message, log });
  };
  // 'exit', not 'close': helper processes the server started (tsx's esbuild service) can hold its
  // output pipes open for a while after it has exited.
  child.on('exit', (code, signal) => {
    endLog(`\nServer exited (code ${code}, signal ${signal}).\n`);
    failed(portBusy
      ? `Another program is already using port ${PORT}. Close it, or start Folio with a different FOLIO_PORT.`
      : `The Folio server stopped (exit code ${code}).`);
  });
  child.on('error', (e) => {
    endLog(`\nCould not start the server: ${e.message}\n`);
    failed(`Could not start the server: ${e.message}`);
  });
  return child;
}

async function main() {
  // Keep the usual shortcuts (reload, zoom, full screen, dev tools) without showing a menu bar.
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'viewMenu' },
    { role: 'editMenu' },
    { role: 'windowMenu' },
  ]));
  const fromFolio = (url) => url === BASE || url.startsWith(`${BASE}/`);
  session.defaultSession.setPermissionRequestHandler((wc, permission, done) => done(fromFolio(wc.getURL()) && ALLOWED_PERMISSIONS.has(permission)));
  session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => fromFolio(origin) && ALLOWED_PERMISSIONS.has(permission));
  createWindow();

  if (!fs.existsSync(path.join(ROOT, 'packages', 'web', 'dist', 'index.html'))) {
    showStatus({ state: 'error', message: 'The interface is not built yet. Run "npm run build:web" in the Folio folder, then start Folio again.' });
    return;
  }

  if (!(await healthy())) {
    server = startServer();
    const started = Date.now();
    while (!(await healthy())) {
      if (!server || quitting) return; // it stopped (the error screen is showing) or the app is closing
      if (Date.now() - started > START_TIMEOUT_MS) {
        showStatus({ state: 'error', message: `The server did not answer on port ${PORT} within ${START_TIMEOUT_MS / 1000} seconds.`, log: logFile() });
        return;
      }
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  if (win && !win.isDestroyed()) win.loadURL(`${BASE}/`);
}

function stopServer() {
  const child = server;
  if (!child) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => { child.kill(); resolve(); }, STOP_TIMEOUT_MS);
    child.once('exit', () => {
      clearTimeout(timer);
      // Let the last log line reach the disk, but never hold up quitting for it.
      Promise.race([child.logClosed, new Promise((r) => setTimeout(r, 500))]).then(resolve);
    });
    if (child.connected) child.disconnect();
    else child.kill();
  });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (quitting || !server) return;
  event.preventDefault();
  quitting = true;
  stopServer().then(() => app.quit());
});

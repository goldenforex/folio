// Folio desktop app: starts the local Folio server, then shows the web app in its own window.
//
// The server (packages/server/src/main.ts) runs as a child process on Electron's built-in Node
// (ELECTRON_RUN_AS_NODE), so no separate Node.js install is needed. It talks to us over an IPC
// channel only to know when to stop: closing the window disconnects it and it shuts down cleanly.
//
// If a Folio server already answers on the port (for example one started with `npm run serve`),
// the window simply opens it and leaves that server alone.
'use strict';

const { app, BrowserWindow, Menu, nativeTheme, shell } = require('electron');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..', '..', '..');
const PORT = Number(process.env.FOLIO_PORT || 4300);
const HOST = process.env.FOLIO_HOST || '127.0.0.1';
const BASE = `http://127.0.0.1:${PORT}`;
const ICON = path.join(ROOT, 'desktop', 'folio.ico');
const LOADING = path.join(__dirname, 'loading.html');
const START_TIMEOUT_MS = 90_000; // a cold first start (antivirus scans, empty caches) can be slow

// Same profile folder (%APPDATA%\Folio) whether run from source or installed.
app.setName('Folio');
app.setPath('userData', path.join(app.getPath('appData'), 'Folio'));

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

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 380,
    minHeight: 520,
    title: 'Folio',
    icon: ICON,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#0e1014' : '#f5f6f9',
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false },
  });
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => { win = null; });

  // Links to other sites open in the normal browser; the window only ever shows Folio.
  const isFolio = (url) => url.startsWith(`${BASE}/`) || url === BASE || url.startsWith('file:');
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
  let portBusy = false;
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  child.stderr.on('data', (chunk) => { if (String(chunk).includes('EADDRINUSE')) portBusy = true; });
  child.on('exit', (code, signal) => {
    out.write(`\nServer exited (code ${code}, signal ${signal}).\n`);
    if (server === child) server = null;
    if (!quitting) {
      const message = portBusy
        ? `Another program is already using port ${PORT}. Close it, or start Folio with a different FOLIO_PORT.`
        : `The Folio server stopped (exit code ${code}).`;
      showStatus({ state: 'error', message, log });
    }
  });
  child.on('error', (e) => {
    out.write(`\nCould not start the server: ${e.message}\n`);
    if (!quitting) showStatus({ state: 'error', message: e.message, log });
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
  createWindow();

  if (!fs.existsSync(path.join(ROOT, 'packages', 'web', 'dist', 'index.html'))) {
    showStatus({ state: 'error', message: 'The interface is not built yet. Run "npm run build:web" in the Folio folder, then start Folio again.' });
    return;
  }

  if (!(await healthy())) {
    server = startServer();
    const started = Date.now();
    while (!(await healthy())) {
      if (!server) return; // it exited; the error screen is already showing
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
  return new Promise((resolve) => {
    const child = server;
    if (!child || child.exitCode !== null) return resolve();
    const timer = setTimeout(() => { child.kill(); resolve(); }, 5000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.disconnect(); } catch { child.kill(); }
  });
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', (event) => {
  if (quitting || !server) return;
  event.preventDefault();
  quitting = true;
  stopServer().then(() => app.quit());
});

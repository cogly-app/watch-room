'use strict';
/**
 * سينما السلاحف — desktop shell (Electron).
 *
 * The web app is the app. This file only does the things a browser page cannot:
 *   1. runs the signaling server inside the app (so there is no "npm install" and no terminal),
 *   2. replaces the browser's screen picker with our own, so sharing the screen brings the
 *      system audio with it on Windows (getDisplayMedia + audio: 'loopback'),
 *   3. keeps the machine awake while a film is being shared.
 *
 * Nothing else about the pages changes: the same public/ folder runs in Chrome (the browser
 * version) and in this window.
 */

const { app, BrowserWindow, Menu, desktopCapturer, ipcMain, powerSaveBlocker, session, shell } = require('electron');
const path = require('node:path');
const { start } = require('../server.js');

const APP_TITLE = 'سينما السلاحف';
const BG = '#0b1017';

let mainWindow = null;
let guestWindows = [];
let httpPort = 0;
let serverHandle = null;
let chosenSource = null; // the source the host picked in our own picker
let keepAwakeId = null;

/* --------------------------------------------------------------- the server -- */

async function startServer() {
  serverHandle = await start({ port: 0, bind: '0.0.0.0', quiet: true });
  httpPort = serverHandle.port;
  return httpPort;
}

/* ----------------------------------------------------------- screen sharing -- */

/**
 * Our picker calls this before asking for the stream, so by the time getDisplayMedia
 * runs we already know which screen or window the host chose.
 */
function installDisplayMediaHandler() {
  session.defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!chosenSource) {
      callback({}); // nothing chosen: deny (getDisplayMedia rejects, the page shows it)
      return;
    }
    const grant = { video: chosenSource };
    // system audio: Windows only (Electron supports the loopback device there and nowhere else)
    if (process.platform === 'win32' && request.audioRequested) grant.audio = 'loopback';
    callback(grant);
  });
}

function installPermissions() {
  // the pages are local; they need the clipboard, fullscreen and screen capture, nothing else
  const allowed = new Set(['clipboard-sanitized-write', 'clipboard-read', 'fullscreen', 'media', 'display-capture']);
  session.defaultSession.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(allowed.has(permission));
  });
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => allowed.has(permission));
}

/* ------------------------------------------------------------------ windows -- */

function hardenNavigation(win) {
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(`http://127.0.0.1:${httpPort}`)) {
      event.preventDefault();
      if (/^https?:/i.test(url)) shell.openExternal(url);
    }
  });
  // F5 / Ctrl+R reload, F12 devtools: no menu bar in a film app, but keep the keys
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
      win.webContents.reload();
      event.preventDefault();
    } else if (input.key === 'F12') {
      win.webContents.toggleDevTools();
      event.preventDefault();
    }
  });
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 900,
    minWidth: 900,
    minHeight: 620,
    title: APP_TITLE,
    backgroundColor: BG,
    autoHideMenuBar: true,
    show: false,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  hardenNavigation(mainWindow);
  mainWindow.once('ready-to-show', () => mainWindow.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    for (const win of guestWindows) if (!win.isDestroyed()) win.close();
  });
  mainWindow.loadURL(`http://127.0.0.1:${httpPort}/host.html`);
}

/** a second window acting as the guest, so he can try the room on one machine */
function openGuestWindow(code) {
  const win = new BrowserWindow({
    width: 900,
    height: 700,
    title: 'سينما السلاحف — نافذة تجربة (ضيف)',
    backgroundColor: '#000000',
    autoHideMenuBar: true,
    icon: path.join(__dirname, '..', 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });
  hardenNavigation(win);
  guestWindows.push(win);
  win.on('closed', () => {
    guestWindows = guestWindows.filter((w) => w !== win);
  });
  win.loadURL(`http://127.0.0.1:${httpPort}/guest.html?code=${encodeURIComponent(code || '')}&test=1`);
  return win;
}

/* ---------------------------------------------------------------------- ipc -- */

function installIpc() {
  ipcMain.handle('app:info', () => ({
    desktop: true,
    platform: process.platform,
    version: app.getVersion(),
    port: httpPort,
    screenAudio: process.platform === 'win32',
  }));

  let listedSources = []; // what the picker was shown, so choosing cannot miss it

  ipcMain.handle('sources:list', async () => {
    // the first enumeration right after launch can come back empty: ask again before
    // showing the host an empty picker
    let sources = [];
    for (let attempt = 0; attempt < 4; attempt++) {
      sources = await desktopCapturer
        .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 360, height: 220 }, fetchWindowIcons: true })
        .catch(() => []);
      if (sources.length) break;
      await new Promise((done) => setTimeout(done, 400));
    }
    listedSources = sources.filter((s) => s.id && s.name);
    return listedSources.map((s) => ({
      id: s.id,
      name: s.name,
      kind: s.id.startsWith('screen') ? 'screen' : 'window',
      thumbnail: s.thumbnail && !s.thumbnail.isEmpty() ? s.thumbnail.toDataURL() : null,
      icon: s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.toDataURL() : null,
    }));
  });

  ipcMain.handle('sources:choose', async (_event, id) => {
    const wanted = String(id || '');
    // resolve from the list the picker showed; only re-enumerate if it is gone
    let found = listedSources.find((s) => s.id === wanted) || null;
    if (!found) {
      const fresh = await desktopCapturer.getSources({ types: ['screen', 'window'], thumbnailSize: { width: 1, height: 1 } }).catch(() => []);
      found = fresh.find((s) => s.id === wanted) || null;
    }
    if (!found) return false;
    chosenSource = found;
    return true;
  });

  ipcMain.handle('window:guest', (_event, code) => {
    openGuestWindow(code);
    return true;
  });

  ipcMain.handle('power:keep', (_event, on) => {
    if (on) {
      if (keepAwakeId === null || !powerSaveBlocker.isStarted(keepAwakeId)) {
        keepAwakeId = powerSaveBlocker.start('prevent-display-sleep');
      }
    } else if (keepAwakeId !== null && powerSaveBlocker.isStarted(keepAwakeId)) {
      powerSaveBlocker.stop(keepAwakeId);
      keepAwakeId = null;
    }
    return keepAwakeId !== null;
  });

  ipcMain.handle('shell:open', (_event, url) => {
    if (/^https?:/i.test(String(url || ''))) shell.openExternal(String(url));
  });
}

/* --------------------------------------------------------------------- boot -- */

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.setAppUserModelId('com.abdelfattah.odetelfarga');

  app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    await startServer();
    installPermissions();
    installDisplayMediaHandler();
    installIpc();
    createMainWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
    });
  });

  app.on('window-all-closed', () => {
    if (serverHandle) serverHandle.close().catch(() => {});
    app.quit();
  });
}

delete process.env.ELECTRON_RUN_AS_NODE;

const { app, BrowserWindow, shell, dialog, Notification, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { fork } = require('child_process');
const http = require('http');

function logStartup(msg) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    const logPath = path.join(dir, 'desktop-startup.log');
    try {
      if (fs.existsSync(logPath) && fs.statSync(logPath).size > 65536) {
        fs.writeFileSync(logPath, '');
      }
    } catch (_) {}
    fs.appendFileSync(logPath, `[${new Date().toISOString()}] ${msg}\n`);
  } catch (_) {}
}

let autoUpdater = null;
if (app.isPackaged) {
  try {
    autoUpdater = require('electron-updater').autoUpdater;
  } catch (err) {
    console.warn('Auto-updater disabled in this environment:', err.message);
  }
}

let mainWindow = null;
let serverProcess = null;
let startupPromise = null;
let isQuitting = false;
let updateDownloaded = false;
let updateCheckInProgress = false;

const SERVER_PORT = Number(process.env.PORT || 3001);
const SERVER_START_TIMEOUT = 15000;
const SERVER_POLL_INTERVAL = 250;

function getAppRoot() {
  return app.isPackaged ? path.join(process.resourcesPath, 'app.asar') : path.join(__dirname, '..');
}

function getJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim()) {
    return process.env.JWT_SECRET.trim();
  }
  const userDataDir = app.getPath('userData');
  const secretFile = path.join(userDataDir, '.jwt_secret');
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch (err) {
    console.warn('Could not persist Electron JWT secret:', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

function waitForServer(child) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolve();
    };

    const onEarlyExit = (code, signal) => {
      fail(new Error(`Backend server exited unexpectedly (code=${code}, signal=${signal})`));
    };
    if (child) {
      child.once('exit', onEarlyExit);
    }

    const attempt = () => {
      if (settled) return;
      if (Date.now() - startedAt > SERVER_START_TIMEOUT) {
        if (child) child.removeListener('exit', onEarlyExit);
        fail(new Error('Server did not become ready within timeout'));
        return;
      }
      const req = http.get(`http://127.0.0.1:${SERVER_PORT}/api/health`, (res) => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          if (res.statusCode === 200 && body.includes('"ok":true')) {
            if (child) child.removeListener('exit', onEarlyExit);
            succeed();
          } else {
            setTimeout(attempt, SERVER_POLL_INTERVAL);
          }
        });
      });
      req.on('error', () => setTimeout(attempt, SERVER_POLL_INTERVAL));
      req.setTimeout(2000, () => {
        req.destroy();
        setTimeout(attempt, SERVER_POLL_INTERVAL);
      });
    };
    attempt();
  });
}

async function startServer() {
  if (serverProcess) return;
  const appRoot = getAppRoot();
  const child = fork(path.join(appRoot, 'server', 'index.js'), [], {
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(SERVER_PORT),
      DB_DIR: app.getPath('userData'),
      CLIENT_BUILD_PATH: path.join(appRoot, 'client', 'dist'),
      JWT_SECRET: getJwtSecret()
    },
    silent: true
  });
  serverProcess = child;

  child.stdout.on('data', (data) => console.log('[server]', data.toString().trim()));
  child.stderr.on('data', (data) => console.error('[server:err]', data.toString().trim()));
  child.on('exit', (code, signal) => {
    if (serverProcess === child) serverProcess = null;
    logStartup(`server exited code=${code} signal=${signal} isQuitting=${isQuitting}`);
  });
  await waitForServer(child);
}

async function createWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
    return;
  }

  logStartup('createWindow() start');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    center: true,
    title: 'NetWorth Tracker',
    show: true,
    backgroundColor: '#070b14',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js')
    }
  });

  mainWindow.setMenuBarVisibility(false);

  const revealWindow = (source) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
    logStartup(`revealWindow(${source}) visible=${mainWindow.isVisible()} bounds=${JSON.stringify(mainWindow.getBounds())}`);
  };

  // Register listeners BEFORE loadURL so ready-to-show can never be missed on fast loads
  mainWindow.once('ready-to-show', () => revealWindow('ready-to-show'));
  mainWindow.webContents.once('did-finish-load', () => revealWindow('did-finish-load'));
  mainWindow.webContents.on('did-fail-load', (event, errorCode, errorDesc) => {
    console.error('did-fail-load:', errorCode, errorDesc);
    logStartup(`did-fail-load code=${errorCode} desc=${errorDesc}`);
    revealWindow('did-fail-load');
  });

  const showFallbackTimer = setTimeout(() => revealWindow('fallback-timer'), 1500);

  mainWindow.webContents.setWindowOpenHandler(({ url: targetUrl }) => {
    shell.openExternal(targetUrl);
    return { action: 'deny' };
  });

  // Recover gracefully if renderer ever stalls or crashes on Windows
  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('Renderer process gone:', details?.reason);
    logStartup(`render-process-gone reason=${details?.reason}`);
    const url = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : 'http://127.0.0.1:5173';
    if (details?.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.loadURL(url).catch(() => {});
    }
  });

  mainWindow.on('unresponsive', () => {
    console.warn('MainWindow became unresponsive');
    logStartup('MainWindow unresponsive');
  });

  mainWindow.on('closed', () => {
    logStartup('MainWindow closed');
    clearTimeout(showFallbackTimer);
    mainWindow = null;
  });

  const url = app.isPackaged ? `http://127.0.0.1:${SERVER_PORT}` : 'http://127.0.0.1:5173';
  logStartup(`loading URL ${url}`);
  try {
    await mainWindow.loadURL(url);
  } catch (loadErr) {
    logStartup(`loadURL warning: ${loadErr.message}`);
  }
  revealWindow('post-loadURL');
}

function shutdownServer() {
  const child = serverProcess;
  if (!child) return Promise.resolve();

  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      if (serverProcess === child) serverProcess = null;
      resolve();
    };

    child.once('exit', finish);
    try {
      if (child.connected) {
        child.send({ type: 'shutdown' });
      }
    } catch (_) {}

    setTimeout(() => {
      try { child.kill('SIGTERM'); } catch (_) {}
      try { child.kill(); } catch (_) {}
      finish();
    }, 2500);
  });
}

function ensureAutoUpdaterConfig() {
  if (!autoUpdater || !app.isPackaged) return;
  try {
    const bundledConfig = path.join(process.resourcesPath, 'app-update.yml');
    if (fs.existsSync(bundledConfig)) return;

    let publishCfg = { provider: 'github', owner: 'DX101', repo: 'Networth-tracker' };
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(getAppRoot(), 'package.json'), 'utf8'));
      const pub = Array.isArray(pkg?.build?.publish) ? pkg.build.publish[0] : pkg?.build?.publish;
      if (pub && pub.owner && pub.repo) {
        publishCfg = {
          provider: pub.provider || 'github',
          owner: pub.owner,
          repo: pub.repo
        };
      }
    } catch (_) {}

    const userDataDir = app.getPath('userData');
    fs.mkdirSync(userDataDir, { recursive: true });
    const fallbackConfigPath = path.join(userDataDir, 'app-update.yml');
    const ymlContent = [
      `provider: ${publishCfg.provider}`,
      `owner: ${publishCfg.owner}`,
      `repo: ${publishCfg.repo}`,
      'updaterCacheDirName: networth-tracker-v2-updater',
      ''
    ].join('\n');
    fs.writeFileSync(fallbackConfigPath, ymlContent, 'utf8');
    autoUpdater.updateConfigPath = fallbackConfigPath;
    autoUpdater.setFeedURL(publishCfg);
    logStartup(`autoUpdater configured via fallback ${fallbackConfigPath}`);
  } catch (err) {
    logStartup(`ensureAutoUpdaterConfig error: ${err?.message || err}`);
  }
}

function sanitizeUpdaterError(err) {
  const raw = String(err?.message || err || '');
  if (raw.includes('latest.yml') || raw.includes('404')) {
    return 'No desktop release package (latest.yml) found on GitHub for this release. You are on the latest available build.';
  }
  if (raw.includes('ERR_INTERNET_DISCONNECTED') || raw.includes('ENOTFOUND') || raw.includes('ETIMEDOUT')) {
    return 'Unable to reach update server. Please check your internet connection.';
  }
  if (raw.includes('app-update.yml')) {
    return 'Update metadata could not be loaded cleanly. Please try again.';
  }
  if (raw.includes('HttpError')) {
    const first = raw.split('\n')[0];
    return first.length > 120 ? first.slice(0, 120) + '...' : first;
  }
  return raw.length > 150 ? raw.slice(0, 150) + '...' : raw;
}

// Register update IPC handlers unconditionally so dev/disabled environments return clean responses
ipcMain.handle('app:check-for-updates', async () => {
  if (!app.isPackaged) {
    return { status: 'dev', message: 'Manual update checks are disabled in development.' };
  }
  if (!autoUpdater) {
    return { status: 'error', error: 'Auto-updater is unavailable in this build.' };
  }
  if (updateCheckInProgress) {
    return { status: 'checking', message: 'Update check already in progress.' };
  }
  updateCheckInProgress = true;
  try {
    ensureAutoUpdaterConfig();
    const res = await autoUpdater.checkForUpdates();
    if (res?.isUpdateAvailable) {
      return { status: 'available', version: res?.updateInfo?.version };
    }
    return { status: 'latest', version: res?.updateInfo?.version || app.getVersion() };
  } catch (err) {
    return { status: 'error', error: sanitizeUpdaterError(err) };
  } finally {
    updateCheckInProgress = false;
  }
});

ipcMain.handle('app:restart-and-install', async () => {
  if (!app.isPackaged || !autoUpdater || !updateDownloaded) {
    return { status: 'unavailable', message: 'No downloaded update is ready to install.' };
  }
  isQuitting = true;
  await shutdownServer();
  autoUpdater.quitAndInstall(true, true);
  return { status: 'installing' };
});

// Prevent multiple simultaneous desktop instances from colliding on port 3001
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', async () => {
    if (startupPromise) {
      try { await startupPromise; } catch (_) {}
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (app.isReady() && !isQuitting) {
      createWindow().catch(() => {});
    }
  });

  app.whenReady().then(() => {
    startupPromise = (async () => {
      try {
        if (app.isPackaged) {
          await startServer();

          if (autoUpdater) {
            ensureAutoUpdaterConfig();
            autoUpdater.autoDownload = true;
            autoUpdater.autoInstallOnAppQuit = true;

            autoUpdater.on('checking-for-update', () => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', { status: 'checking' });
              }
            });

            autoUpdater.on('update-available', (info) => {
              logStartup(`autoUpdater: update-available version=${info?.version}`);
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', { status: 'available', version: info.version });
              }
              if (Notification.isSupported()) {
                new Notification({
                  title: 'NetWorth Tracker Update Available',
                  body: `Version ${info.version} has been found! Downloading update in the background...`
                }).show();
              }
            });

            autoUpdater.on('download-progress', (progressObj) => {
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', {
                  status: 'downloading',
                  percent: Math.round(progressObj.percent)
                });
              }
            });

            autoUpdater.on('update-not-available', (info) => {
              logStartup(`autoUpdater: update-not-available version=${info?.version}`);
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', { status: 'latest', version: info.version });
              }
            });

            // Send non-blocking update banner to renderer instead of modal dialog (which can freeze Windows input focus)
            autoUpdater.on('update-downloaded', (info) => {
              logStartup(`autoUpdater: update-downloaded version=${info?.version}`);
              updateDownloaded = true;
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', { status: 'downloaded', version: info.version });
              }
              if (Notification.isSupported()) {
                new Notification({
                  title: `NetWorth Tracker v${info.version} Ready`,
                  body: 'Update downloaded! Click "Restart & Update" in the app banner or restart the app to apply.'
                }).show();
              }
            });

            autoUpdater.on('error', (err) => {
              logStartup(`autoUpdater: error=${err?.message || err}`);
              console.error('AutoUpdater Error:', err);
              if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('update:status', { status: 'error', error: sanitizeUpdaterError(err) });
              }
            });

            setTimeout(() => {
              if (app.isPackaged && autoUpdater && !updateCheckInProgress) {
                updateCheckInProgress = true;
                autoUpdater.checkForUpdatesAndNotify()
                  .catch(() => {})
                  .finally(() => { updateCheckInProgress = false; });
              }
            }, 8000);

            setInterval(() => {
              if (app.isPackaged && autoUpdater && !updateCheckInProgress) {
                updateCheckInProgress = true;
                autoUpdater.checkForUpdates()
                  .catch(err => console.error('Periodic update check error:', err))
                  .finally(() => { updateCheckInProgress = false; });
              }
            }, 15 * 60 * 1000);
          }
        }
        await createWindow();
      } catch (err) {
        logStartup(`startup error: ${err?.stack || err?.message || err}`);
        dialog.showErrorBox('Startup Error', `Failed to start NetWorth Tracker:\n\n${err.message}`);
        isQuitting = true;
        await shutdownServer();
        app.quit();
      }
    })();
  });

  app.on('window-all-closed', () => {
    logStartup('app window-all-closed');
    app.quit();
  });

  app.on('before-quit', async (event) => {
    if (isQuitting || !serverProcess) {
      isQuitting = true;
      return;
    }
    event.preventDefault();
    isQuitting = true;
    await shutdownServer();
    app.quit();
  });

  app.on('activate', async () => {
    if (startupPromise) {
      try { await startupPromise; } catch (_) {}
    }
    if (mainWindow === null && !isQuitting) {
      createWindow().catch(() => {});
    }
  });
}

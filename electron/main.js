delete process.env.ELECTRON_RUN_AS_NODE;

const { app, BrowserWindow, shell, dialog, Notification, ipcMain } = require('electron');
const path = require('path');
const fs = require('fs');
const { fork } = require('child_process');
const http = require('http');

function logStartup(msg) {
  try {
    const dir = app.getPath('userData');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'desktop-startup.log'), `[${new Date().toISOString()}] ${msg}\n`);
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

const SERVER_PORT = Number(process.env.PORT || 3001);
const SERVER_START_TIMEOUT = 15000;
const SERVER_POLL_INTERVAL = 250;

// Prevent multiple simultaneous desktop instances from colliding on port 3001
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else if (app.isReady()) {
      createWindow().catch(() => {});
    }
  });
}

function getAppRoot() {
  return app.isPackaged ? path.join(process.resourcesPath, 'app.asar') : path.join(__dirname, '..');
}

function getJwtSecret() {
  return process.env.JWT_SECRET || `networth-local-${app.getPath('userData')}`;
}

function waitForServer() {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (Date.now() - startedAt > SERVER_START_TIMEOUT) {
        reject(new Error('Server did not become ready within timeout'));
        return;
      }
      const req = http.get(`http://127.0.0.1:${SERVER_PORT}/api/health`, (res) => {
        res.resume();
        resolve();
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
  serverProcess = fork(path.join(appRoot, 'server', 'index.js'), [], {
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

  serverProcess.stdout.on('data', (data) => console.log('[server]', data.toString().trim()));
  serverProcess.stderr.on('data', (data) => console.error('[server:err]', data.toString().trim()));
  serverProcess.on('exit', () => { serverProcess = null; });
  await waitForServer();
}

async function createWindow() {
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
  await mainWindow.loadURL(url);
  revealWindow('post-loadURL');
}

function shutdownServer() {
  if (!serverProcess) return;
  try {
    serverProcess.kill('SIGTERM');
  } catch (_) {}
  try {
    serverProcess.kill();
  } catch (_) {}
  serverProcess = null;
}

if (gotTheLock) {
  app.whenReady().then(async () => {
    try {
      if (app.isPackaged) {
        await startServer();

        if (autoUpdater) {
          autoUpdater.autoDownload = true;
          autoUpdater.autoInstallOnAppQuit = true;

          autoUpdater.on('checking-for-update', () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('update:status', { status: 'checking' });
            }
          });

          autoUpdater.on('update-available', (info) => {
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
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('update:status', { status: 'latest', version: info.version });
            }
          });

          // Send non-blocking update banner to renderer instead of modal dialog (which can freeze Windows input focus)
          autoUpdater.on('update-downloaded', (info) => {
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

          function sanitizeUpdaterError(err) {
            const raw = String(err?.message || err || '');
            if (raw.includes('latest.yml') || raw.includes('404')) {
              return 'No desktop release package (latest.yml) found on GitHub for this release. You are on the latest available build.';
            }
            if (raw.includes('ERR_INTERNET_DISCONNECTED') || raw.includes('ENOTFOUND') || raw.includes('ETIMEDOUT')) {
              return 'Unable to reach update server. Please check your internet connection.';
            }
            if (raw.includes('HttpError')) {
              const first = raw.split('\n')[0];
              return first.length > 120 ? first.slice(0, 120) + '...' : first;
            }
            return raw.length > 150 ? raw.slice(0, 150) + '...' : raw;
          }

          autoUpdater.on('error', (err) => {
            console.error('AutoUpdater Error:', err);
            if (mainWindow && !mainWindow.isDestroyed()) {
              mainWindow.webContents.send('update:status', { status: 'error', error: sanitizeUpdaterError(err) });
            }
          });

          // Delay initial update check slightly so login & dashboard settle smoothly
          setTimeout(() => {
            if (app.isPackaged && autoUpdater) {
              autoUpdater.checkForUpdatesAndNotify().catch(() => {});
            }
          }, 8000);

          setInterval(() => {
            if (app.isPackaged && autoUpdater) {
              autoUpdater.checkForUpdates().catch(err => console.error('Periodic update check error:', err));
            }
          }, 15 * 60 * 1000);
        }

        ipcMain.handle('app:check-for-updates', async () => {
          if (!app.isPackaged) {
            return { status: 'dev', message: 'Manual update checks are disabled in development.' };
          }
          try {
            const res = await autoUpdater.checkForUpdates();
            return { status: 'ok', version: res?.updateInfo?.version };
          } catch (err) {
            return { status: 'error', error: sanitizeUpdaterError(err) };
          }
        });

        ipcMain.handle('app:restart-and-install', () => {
          shutdownServer();
          setTimeout(() => {
            autoUpdater.quitAndInstall(true, true);
          }, 300);
        });
      }
      await createWindow();
    } catch (err) {
      logStartup(`startup error: ${err?.stack || err?.message || err}`);
      dialog.showErrorBox('Startup Error', `Failed to start NetWorth Tracker:\n\n${err.message}`);
      app.quit();
    }
  });
}

app.on('window-all-closed', () => {
  logStartup('app window-all-closed');
  shutdownServer();
  app.quit();
});

app.on('before-quit', shutdownServer);
app.on('activate', () => { if (mainWindow === null) createWindow(); });

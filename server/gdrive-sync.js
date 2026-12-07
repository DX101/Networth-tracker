const fs = require('fs');
const { google } = require('googleapis');
const initSqlJs = require('sql.js');

const MAX_RETAINED_BACKUPS = 10;
const HOURLY_BACKUP_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const PENDING_RETRY_INTERVAL_MS = 30 * 1000; // 30 seconds when offline writes are queued

let syncTimeout = null;
let isSyncing = false;
let pendingSync = false;
let schedulerStarted = false;
let syncState = {
  lastSyncAt: null,
  lastHourlyBackupAt: null,
  lastError: null,
  lastPrunedCount: 0,
  totalBackupsInDrive: null
};

function getSyncStatePath(dbPath) {
  return dbPath + '.sync_status.json';
}

function loadSyncState(dbPath) {
  try {
    const p = getSyncStatePath(dbPath);
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      syncState = { ...syncState, ...parsed };
    }
  } catch (_) {}
  return syncState;
}

function saveSyncState(dbPath, patch) {
  syncState = { ...syncState, ...patch };
  try {
    fs.writeFileSync(getSyncStatePath(dbPath), JSON.stringify(syncState, null, 2));
  } catch (_) {}
}

function getCredentials() {
  // Prefer DB settings if initialized (so in-app Reconnect updates take effect immediately)
  try {
    const { getDb } = require('./db');
    const db = getDb();
    const row = db
      .prepare("SELECT gdrive_client_id, gdrive_client_secret, gdrive_refresh_token FROM settings WHERE gdrive_refresh_token IS NOT NULL AND gdrive_refresh_token != '' ORDER BY id DESC LIMIT 1")
      .get();
    if (row?.gdrive_client_id && row?.gdrive_client_secret && row?.gdrive_refresh_token) {
      return {
        clientId: row.gdrive_client_id.trim(),
        clientSecret: row.gdrive_client_secret.trim(),
        refreshToken: row.gdrive_refresh_token.trim()
      };
    }
  } catch (_) {}

  const clientId = (process.env.GDRIVE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GDRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GDRIVE_REFRESH_TOKEN || '').trim();

  if (clientId && clientSecret && refreshToken) {
    return { clientId, clientSecret, refreshToken };
  }

  return null;
}

function getDriveClient() {
  const creds = getCredentials();
  if (!creds) return null;

  const oauth2Client = new google.auth.OAuth2(creds.clientId, creds.clientSecret);
  oauth2Client.setCredentials({ refresh_token: creds.refreshToken });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

function isValidSqliteBuffer(buf) {
  if (!buf || buf.length < 100) return false;
  return buf.slice(0, 15).toString('utf8') === 'SQLite format 3';
}

async function getSqliteMetricsFromBuffer(buf) {
  try {
    if (!isValidSqliteBuffer(buf)) return null;
    const SQL = await initSqlJs();
    const d = new SQL.Database(buf);
    const countOf = (table) => {
      try {
        const res = d.exec(`SELECT COUNT(*) FROM ${table}`);
        return Number(res?.[0]?.values?.[0]?.[0] || 0);
      } catch (_) {
        return 0;
      }
    };
    const maxIdOf = (table) => {
      try {
        const res = d.exec(`SELECT COALESCE(MAX(id), 0) FROM ${table}`);
        return Number(res?.[0]?.values?.[0]?.[0] || 0);
      } catch (_) {
        return 0;
      }
    };
    const metrics = {
      cashflowCount: countOf('cashflow'),
      maxCashflowId: maxIdOf('cashflow'),
      categoriesCount: countOf('categories'),
      maxCategoryId: maxIdOf('categories'),
      assetsCount: countOf('assets'),
      investmentsCount: countOf('investments'),
      liabilitiesCount: countOf('liabilities')
    };
    d.close();
    return metrics;
  } catch (_) {
    return null;
  }
}

/**
 * Deletes older networth-backup-*.db files in Google Drive, keeping only the newest maxKeep files.
 * Never deletes networth-live.db.
 */
async function pruneOldGoogleDriveBackups(drive, maxKeep = MAX_RETAINED_BACKUPS) {
  try {
    const listRes = await drive.files.list({
      q: "name contains 'networth-backup-' and trashed = false",
      orderBy: 'modifiedTime desc',
      pageSize: 100,
      fields: 'files(id, name, modifiedTime, createdTime, size)'
    });
    const backups = listRes?.data?.files || [];
    let pruned = 0;
    if (backups.length > maxKeep) {
      const toDelete = backups.slice(maxKeep);
      for (const oldFile of toDelete) {
        try {
          await drive.files.delete({ fileId: oldFile.id });
          pruned++;
          console.log(`[GDrive Sync] Pruned old backup to save space: ${oldFile.name} (${oldFile.id})`);
        } catch (delErr) {
          console.warn(`[GDrive Sync] Failed to delete old backup ${oldFile.name}:`, delErr.message);
        }
      }
    }
    return { totalAfter: Math.max(0, backups.length - pruned), pruned };
  } catch (err) {
    console.warn('[GDrive Sync] Prune check skipped:', err.message);
    return { totalAfter: null, pruned: 0 };
  }
}

/**
 * Finds the truly newest backup between networth-live.db and networth-backup-*.db by modifiedTime.
 */
async function findLatestBackupFile(drive) {
  const [liveRes, backupRes] = await Promise.all([
    drive.files.list({
      q: "name = 'networth-live.db' and trashed = false",
      orderBy: 'modifiedTime desc',
      pageSize: 2,
      fields: 'files(id, name, createdTime, modifiedTime, size)'
    }),
    drive.files.list({
      q: "name contains 'networth-backup-' and trashed = false",
      orderBy: 'modifiedTime desc',
      pageSize: 5,
      fields: 'files(id, name, createdTime, modifiedTime, size)'
    })
  ]);

  const liveFile = liveRes?.data?.files?.[0] || null;
  const latestDated = backupRes?.data?.files?.[0] || null;

  if (!liveFile && !latestDated) return null;
  if (!liveFile) return latestDated;
  if (!latestDated) return liveFile;

  const liveTime = new Date(liveFile.modifiedTime || liveFile.createdTime || 0).getTime();
  const datedTime = new Date(latestDated.modifiedTime || latestDated.createdTime || 0).getTime();
  // Prefer networth-live.db unless a dated backup is strictly newer by > 5 seconds
  return datedTime - liveTime > 5000 ? latestDated : liveFile;
}

async function downloadDriveFileBuffer(drive, fileId) {
  const driveRes = await drive.files.get(
    { fileId, alt: 'media' },
    { responseType: 'arraybuffer' }
  );
  return Buffer.from(driveRes.data);
}

/**
 * Downloads the latest backup database from Google Drive into targetDbPath.
 * Returns true if restored successfully, false otherwise.
 */
async function restoreFromGoogleDrive(targetDbPath) {
  try {
    const drive = getDriveClient();
    if (!drive) {
      console.log('[GDrive Sync] No Google Drive credentials configured. Skipping boot restore.');
      return false;
    }

    console.log('[GDrive Sync] Checking Google Drive for cloud database backup...');
    const targetFile = await findLatestBackupFile(drive);
    if (!targetFile) {
      console.log('[GDrive Sync] No database backups found in Google Drive.');
      return false;
    }

    console.log(`[GDrive Sync] Found backup: "${targetFile.name}" (ID: ${targetFile.id}, Modified: ${targetFile.modifiedTime}). Downloading...`);

    const buf = await downloadDriveFileBuffer(drive, targetFile.id);
    if (!isValidSqliteBuffer(buf)) {
      console.error('[GDrive Sync] Downloaded file is not a valid SQLite database. Aborting restore.');
      return false;
    }

    if (fs.existsSync(targetDbPath) && fs.statSync(targetDbPath).size > 0) {
      try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
    }

    const tempPath = targetDbPath + '.downloading';
    fs.writeFileSync(tempPath, buf);
    fs.copyFileSync(tempPath, targetDbPath);
    try { fs.unlinkSync(tempPath); } catch (_) {}
    saveSyncState(targetDbPath, { lastSyncAt: targetFile.modifiedTime || new Date().toISOString(), lastError: null });
    console.log(`[GDrive Sync] ✓ Database successfully restored from Google Drive (${fs.statSync(targetDbPath).size} bytes)!`);
    return true;
  } catch (err) {
    console.error('[GDrive Sync] Boot restore failed:', err.message);
    return false;
  }
}

/**
 * Checks on startup whether Google Drive has a strictly newer networth-live.db than local disk,
 * and pulls it down safely (without ever discarding offline pending local writes).
 */
async function pullNewerFromGoogleDriveIfAvailable(targetDbPath, timeoutMs = 4500) {
  try {
    if (!fs.existsSync(targetDbPath)) return false;
    const { hasPendingSync } = require('./db');
    if (hasPendingSync()) return false;

    const drive = getDriveClient();
    if (!drive) return false;

    const listPromise = drive.files.list({
      q: "name = 'networth-live.db' and trashed = false",
      orderBy: 'modifiedTime desc',
      pageSize: 1,
      fields: 'files(id, name, modifiedTime, size)'
    });
    const listRes = await Promise.race([
      listPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))
    ]);
    const liveFile = listRes?.data?.files?.[0];
    if (!liveFile?.modifiedTime) return false;

    const state = loadSyncState(targetDbPath);
    const localRefMs = Math.max(
      state.lastSyncAt ? new Date(state.lastSyncAt).getTime() : 0,
      fs.statSync(targetDbPath).mtimeMs
    );
    const cloudModMs = new Date(liveFile.modifiedTime).getTime();
    if (cloudModMs - localRefMs <= 10000) return false;

    const localBuf = fs.readFileSync(targetDbPath);
    const localMetrics = await getSqliteMetricsFromBuffer(localBuf);
    const cloudBuf = await Promise.race([
      downloadDriveFileBuffer(drive, liveFile.id),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))
    ]);
    const cloudMetrics = await getSqliteMetricsFromBuffer(cloudBuf);
    if (!cloudMetrics) return false;

    const cloudHasMoreOrEqual = !localMetrics ||
      cloudMetrics.cashflowCount > localMetrics.cashflowCount ||
      cloudMetrics.maxCashflowId > localMetrics.maxCashflowId ||
      cloudMetrics.categoriesCount > localMetrics.categoriesCount ||
      (cloudMetrics.cashflowCount === localMetrics.cashflowCount && cloudMetrics.assetsCount >= localMetrics.assetsCount);

    if (!cloudHasMoreOrEqual) return false;

    try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
    fs.writeFileSync(targetDbPath, cloudBuf);
    saveSyncState(targetDbPath, { lastSyncAt: liveFile.modifiedTime, lastError: null });
    console.log(`[GDrive Sync] ✓ Pulled newer cloud DB on boot (${cloudMetrics.cashflowCount} txns, maxId=${cloudMetrics.maxCashflowId}).`);
    return true;
  } catch (err) {
    if (err?.message !== 'timeout') {
      console.warn('[GDrive Sync] Boot cloud check skipped:', err.message);
    }
    return false;
  }
}

async function mergeMissingCloudRecordsIntoLocal(cloudBuf, getDb) {
  try {
    if (!isValidSqliteBuffer(cloudBuf)) return 0;
    const SQL = await initSqlJs();
    const cloudDb = new SQL.Database(cloudBuf);
    const db = getDb();
    const { withSkipCloudSync } = require('./db');

    const cloudCats = (() => {
      try {
        const res = cloudDb.exec('SELECT name, type, user_id FROM categories WHERE user_id IS NOT NULL');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudCashflow = (() => {
      try {
        const res = cloudDb.exec('SELECT id, type, amount, category, date, description, is_recurring, frequency, account_id, to_account_id, adjust_balance, created_at, updated_at, user_id FROM cashflow');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    cloudDb.close();

    let mergedCount = 0;
    withSkipCloudSync(() => {
      const tx = db.transaction(() => {
        for (const [name, type, userId] of cloudCats) {
          const exists = db.prepare('SELECT id FROM categories WHERE name = ? AND type = ? AND (user_id = ? OR user_id IS NULL)').get(name, type, userId);
          if (!exists) {
            db.prepare('INSERT INTO categories (name, type, user_id) VALUES (?, ?, ?)').run(name, type, userId);
            mergedCount++;
          }
        }

        const localRows = db.prepare('SELECT user_id, date, type, amount, category, description FROM cashflow').all();
        const sig = (r) => `${r.user_id || 1}|${r.date || ''}|${r.type || ''}|${Number(r.amount || 0)}|${r.category || ''}|${r.description || ''}`;
        const localSigs = new Set(localRows.map(sig));

        for (const row of cloudCashflow) {
          const [, type, amount, category, date, description, isRecurring, frequency, accountId, toAccountId, adjustBalance, createdAt, updatedAt, userId] = row;
          const s = `${userId || 1}|${date || ''}|${type || ''}|${Number(amount || 0)}|${category || ''}|${description || ''}`;
          if (!localSigs.has(s)) {
            localSigs.add(s);
            db.prepare(`
              INSERT INTO cashflow (type, amount, category, date, description, is_recurring, frequency, account_id, to_account_id, adjust_balance, created_at, updated_at, user_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(type, amount, category, date, description || '', isRecurring || 0, frequency || null, accountId || null, toAccountId || null, adjustBalance ?? 1, createdAt || null, updatedAt || null, userId || 1);

            const amt = Number(amount || 0);
            const shouldAdjust = adjustBalance !== 0 && amt > 0;
            if (shouldAdjust) {
              if (type === 'expense' && accountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, accountId, userId || 1);
              } else if (type === 'income' && accountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, accountId, userId || 1);
              } else if (type === 'transfer' && accountId && toAccountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, accountId, userId || 1);
                db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, toAccountId, userId || 1);
              }
            }
            mergedCount++;
          }
        }
      });
      tx();
    });
    return mergedCount;
  } catch (err) {
    console.warn('[GDrive Sync] Merge helper error:', err.message);
    return 0;
  }
}

/**
 * Uploads targetDbPath to Google Drive (updating networth-live.db, and optionally creating a timestamped backup + pruning old ones).
 */
async function uploadToGoogleDrive(targetDbPath, options = {}) {
  const { createSnapshot = false, force = false } = options;

  // Ensure in-memory SQLite state is flushed to disk before streaming
  try {
    const { flushDbToDisk } = require('./db');
    flushDbToDisk();
  } catch (_) {}

  if (!fs.existsSync(targetDbPath) || fs.statSync(targetDbPath).size === 0) {
    return { success: false, error: 'Database file is empty or missing' };
  }

  let localBuf = fs.readFileSync(targetDbPath);
  if (!isValidSqliteBuffer(localBuf)) {
    return { success: false, error: 'Local database file failed integrity check' };
  }

  const drive = getDriveClient();
  if (!drive) {
    return { success: false, error: 'Google Drive not configured' };
  }

  if (isSyncing) {
    pendingSync = true;
    return { success: false, queued: true, error: 'Sync already in progress' };
  }

  try {
    isSyncing = true;
    console.log(`[GDrive Sync] ${createSnapshot ? 'Running backup + live sync' : 'Syncing networth-live.db'} to Google Drive...`);

    const listRes = await drive.files.list({
      q: "name = 'networth-live.db' and trashed = false",
      orderBy: 'modifiedTime desc',
      pageSize: 1,
      fields: 'files(id, name, modifiedTime, size)'
    });
    const existingLive = listRes?.data?.files?.[0];

    // Guard against accidentally overwriting a newer/richer cloud DB with an un-synced stale local DB
    if (existingLive && !force) {
      try {
        const localMetrics = await getSqliteMetricsFromBuffer(localBuf);
        if (localMetrics && localMetrics.cashflowCount === 0 && localMetrics.assetsCount === 0 && localMetrics.investmentsCount === 0) {
          console.warn('[GDrive Sync] Skipping upload: local DB has 0 records.');
          isSyncing = false;
          return { success: false, skippedEmpty: true, error: 'Refused to overwrite cloud backup with an empty local database.' };
        }
        const cloudBuf = await downloadDriveFileBuffer(drive, existingLive.id);
        const cloudMetrics = await getSqliteMetricsFromBuffer(cloudBuf);
        const { hasPendingSync, getDb, reloadDb, flushDbToDisk } = require('./db');
        const hasPending = hasPendingSync();
        const cloudHasNewerAdds = cloudMetrics && localMetrics && (
          cloudMetrics.maxCashflowId > localMetrics.maxCashflowId ||
          cloudMetrics.maxCategoryId > localMetrics.maxCategoryId ||
          cloudMetrics.cashflowCount > localMetrics.cashflowCount ||
          cloudMetrics.categoriesCount > localMetrics.categoriesCount
        );

        if (cloudHasNewerAdds) {
          if (!hasPending) {
            // No local edits queued — pull newer cloud DB instead of overwriting it!
            try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
            fs.writeFileSync(targetDbPath, cloudBuf);
            await reloadDb();
            saveSyncState(targetDbPath, { lastSyncAt: existingLive.modifiedTime || new Date().toISOString(), lastError: null });
            console.log(`[GDrive Sync] Pulled newer cloud DB instead of overwriting stale local (cloud=${cloudMetrics.cashflowCount}/${cloudMetrics.maxCashflowId} vs local=${localMetrics.cashflowCount}/${localMetrics.maxCashflowId}).`);
            isSyncing = false;
            return {
              success: false,
              cloudNewer: true,
              pulledLatest: true,
              error: 'Google Drive has newer transactions/categories from another device. Local data has been updated automatically.'
            };
          }

          // Concurrent edits on both local & cloud: refuse blind overwrite on background sync unless merged safely
          const merged = await mergeMissingCloudRecordsIntoLocal(cloudBuf, getDb);
          if (merged > 0) {
            flushDbToDisk();
            localBuf = fs.readFileSync(targetDbPath);
            console.log(`[GDrive Sync] Merged ${merged} newer cloud record(s) with local pending writes before upload.`);
          } else {
            console.warn(`[GDrive Sync] Skipping upload: cloud networth-live.db has newer data (cloud=${cloudMetrics.cashflowCount}/${cloudMetrics.maxCashflowId} vs local=${localMetrics.cashflowCount}/${localMetrics.maxCashflowId}).`);
            isSyncing = false;
            return {
              success: false,
              cloudNewer: true,
              error: 'Google Drive has newer transactions/categories from another device. Click "Restore Latest" first so newer records are not erased.'
            };
          }
        }
      } catch (guardErr) {
        console.warn('[GDrive Sync] Cloud comparison note:', guardErr.message);
      }
    }

    let snapshotFileId = null;
    if (createSnapshot) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
      const snapFile = await drive.files.create({
        resource: { name: `networth-backup-${stamp}.db` },
        media: { mimeType: 'application/octet-stream', body: fs.createReadStream(targetDbPath) },
        fields: 'id, name'
      });
      snapshotFileId = snapFile?.data?.id || null;
      console.log(`[GDrive Sync] ✓ Snapshot created: networth-backup-${stamp}.db`);
    }

    let liveFileId = null;
    if (existingLive) {
      await drive.files.update({
        fileId: existingLive.id,
        media: { mimeType: 'application/octet-stream', body: fs.createReadStream(targetDbPath) }
      });
      liveFileId = existingLive.id;
      console.log('[GDrive Sync] ✓ Google Drive updated: networth-live.db');
    } else {
      const created = await drive.files.create({
        resource: { name: 'networth-live.db' },
        media: { mimeType: 'application/octet-stream', body: fs.createReadStream(targetDbPath) },
        fields: 'id'
      });
      liveFileId = created?.data?.id || null;
      console.log('[GDrive Sync] ✓ Google Drive created: networth-live.db');
    }

    let pruneResult = { totalAfter: syncState.totalBackupsInDrive, pruned: 0 };
    if (createSnapshot) {
      pruneResult = await pruneOldGoogleDriveBackups(drive, MAX_RETAINED_BACKUPS);
    }

    try {
      const { clearPendingSync } = require('./db');
      clearPendingSync();
    } catch (_) {}

    const nowIso = new Date().toISOString();
    saveSyncState(targetDbPath, {
      lastSyncAt: nowIso,
      ...(createSnapshot ? { lastHourlyBackupAt: nowIso, lastPrunedCount: pruneResult.pruned, totalBackupsInDrive: pruneResult.totalAfter } : {}),
      lastError: null
    });

    isSyncing = false;
    if (pendingSync) {
      pendingSync = false;
      setTimeout(() => uploadToGoogleDrive(targetDbPath, { createSnapshot: false }), 1500);
    }
    return {
      success: true,
      fileId: snapshotFileId || liveFileId,
      liveFileId,
      pruned: pruneResult.pruned,
      totalBackupsInDrive: pruneResult.totalAfter
    };
  } catch (err) {
    isSyncing = false;
    saveSyncState(targetDbPath, { lastError: err.message });
    console.error('[GDrive Sync] Upload failed (will retry automatically when online):', err.message);
    return { success: false, error: err.message };
  }
}

/**
 * Debounced sync trigger called whenever a database write occurs.
 */
function scheduleGoogleDriveSync(targetDbPath, delayMs = 6000) {
  const creds = getCredentials();
  if (!creds) return;

  if (isSyncing) {
    pendingSync = true;
    return;
  }

  if (syncTimeout) clearTimeout(syncTimeout);
  syncTimeout = setTimeout(() => {
    uploadToGoogleDrive(targetDbPath, { createSnapshot: false });
  }, delayMs);
  if (syncTimeout?.unref) syncTimeout.unref();
}

/**
 * Starts the background hourly backup scheduler & 30-second offline-reconnect retry loop.
 */
function startCloudSyncScheduler(targetDbPath) {
  if (schedulerStarted) return;
  schedulerStarted = true;
  loadSyncState(targetDbPath);

  // Retry pending offline writes every 30 seconds until online & synced
  const retryTimer = setInterval(async () => {
    try {
      const { hasPendingSync } = require('./db');
      if (hasPendingSync() && !isSyncing && getCredentials()) {
        await uploadToGoogleDrive(targetDbPath, { createSnapshot: false });
      }
    } catch (_) {}
  }, PENDING_RETRY_INTERVAL_MS);
  if (retryTimer?.unref) retryTimer.unref();

  // Hourly automatic cloud backup with retention cleanup (keep latest 10)
  const hourlyTimer = setInterval(async () => {
    try {
      if (!isSyncing && getCredentials()) {
        console.log('[GDrive Sync] Running scheduled hourly cloud backup...');
        await uploadToGoogleDrive(targetDbPath, { createSnapshot: true });
      }
    } catch (err) {
      console.warn('[GDrive Sync] Hourly backup error:', err.message);
    }
  }, HOURLY_BACKUP_INTERVAL_MS);
  if (hourlyTimer?.unref) hourlyTimer.unref();

  console.log('[GDrive Sync] Hourly auto-backup & offline sync scheduler started (retention: keep latest 10 backups).');
}

function getCloudSyncStatus(targetDbPath) {
  const state = loadSyncState(targetDbPath);
  let hasPending = false;
  try {
    const { hasPendingSync } = require('./db');
    hasPending = hasPendingSync();
  } catch (_) {}
  return {
    ...state,
    isSyncing,
    hasPendingSync: hasPending,
    maxRetainedBackups: MAX_RETAINED_BACKUPS,
    hourlyIntervalMinutes: 60
  };
}

module.exports = {
  getCredentials,
  getDriveClient,
  findLatestBackupFile,
  pruneOldGoogleDriveBackups,
  restoreFromGoogleDrive,
  pullNewerFromGoogleDriveIfAvailable,
  uploadToGoogleDrive,
  scheduleGoogleDriveSync,
  startCloudSyncScheduler,
  getCloudSyncStatus
};

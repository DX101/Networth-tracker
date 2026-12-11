const fs = require('fs');
const { Readable } = require('stream');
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

function getCredentials(preferredUserId = null) {
  // Prefer DB settings if initialized (scoped strictly to preferredUserId if supplied)
  try {
    const { getDb } = require('./db');
    const db = getDb();
    let row = null;
    if (preferredUserId) {
      row = db
        .prepare("SELECT gdrive_client_id, gdrive_client_secret, gdrive_refresh_token FROM settings WHERE user_id = ? AND gdrive_refresh_token IS NOT NULL AND gdrive_refresh_token != ''")
        .get(preferredUserId);
    } else {
      row = db
        .prepare("SELECT gdrive_client_id, gdrive_client_secret, gdrive_refresh_token FROM settings WHERE gdrive_refresh_token IS NOT NULL AND gdrive_refresh_token != '' ORDER BY id DESC LIMIT 1")
        .get();
    }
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

function getDriveClient(preferredUserId = null) {
  const creds = getCredentials(preferredUserId);
  if (!creds) return null;

  const oauth2Client = new google.auth.OAuth2(creds.clientId, creds.clientSecret);
  oauth2Client.setCredentials({ refresh_token: creds.refreshToken });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

function cancelScheduledSync() {
  if (syncTimeout) {
    clearTimeout(syncTimeout);
    syncTimeout = null;
  }
  pendingSync = false;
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
      liabilitiesCount: countOf('liabilities'),
      investmentsCount: countOf('investments'),
      budgetsCount: countOf('budgets'),
      goalsCount: countOf('goals'),
      subscriptionsCount: countOf('subscriptions'),
      insuranceCount: countOf('insurance'),
      usersCount: countOf('users')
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
    let backups = [];
    let pageToken = undefined;
    do {
      const listRes = await drive.files.list({
        q: "name contains 'networth-backup-' and trashed = false",
        orderBy: 'modifiedTime desc',
        pageSize: 100,
        pageToken,
        fields: 'nextPageToken, files(id, name, modifiedTime, createdTime, size)'
      });
      backups = backups.concat(listRes?.data?.files || []);
      pageToken = listRes?.data?.nextPageToken;
    } while (pageToken);

    backups = backups.filter(f => /^networth-backup-\d{4}-\d{2}-\d{2}(?:-\d{4}Z?)?\.db$/i.test(f.name || ''));
    let pruned = 0;
    if (backups.length > maxKeep) {
      const toDelete = backups.slice(maxKeep);
      for (const oldFile of toDelete) {
        try {
          // Move to Trash instead of permanent hard delete for extra safety
          await drive.files.update({ fileId: oldFile.id, requestBody: { trashed: true } });
          pruned++;
          console.log(`[GDrive Sync] Moved old backup to Trash: ${oldFile.name} (${oldFile.id})`);
        } catch (delErr) {
          console.warn(`[GDrive Sync] Failed to prune old backup ${oldFile.name}:`, delErr.message);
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

function withTimeout(promise, ms, label = 'operation') {
  let timer = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
    })
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Downloads the latest backup database from Google Drive into targetDbPath.
 * Returns true if restored successfully, false otherwise.
 */
async function restoreFromGoogleDrive(targetDbPath, timeoutMs = 15000) {
  try {
    const drive = getDriveClient();
    if (!drive) {
      console.log('[GDrive Sync] No Google Drive credentials configured. Skipping boot restore.');
      return false;
    }

    console.log('[GDrive Sync] Checking Google Drive for cloud database backup...');
    const targetFile = await withTimeout(findLatestBackupFile(drive), timeoutMs, 'Google Drive backup lookup');
    if (!targetFile) {
      console.log('[GDrive Sync] No database backups found in Google Drive.');
      return false;
    }

    console.log(`[GDrive Sync] Found backup: "${targetFile.name}" (ID: ${targetFile.id}, Modified: ${targetFile.modifiedTime}). Downloading...`);

    const buf = await withTimeout(downloadDriveFileBuffer(drive, targetFile.id), timeoutMs, 'Google Drive backup download');
    if (!isValidSqliteBuffer(buf)) {
      console.error('[GDrive Sync] Downloaded file is not a valid SQLite database. Aborting restore.');
      return false;
    }

    if (fs.existsSync(targetDbPath) && fs.statSync(targetDbPath).size > 0) {
      try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
    }

    const { atomicWriteFileSync } = require('./db');
    atomicWriteFileSync(targetDbPath, buf);
    cancelScheduledSync();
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
    const { hasPendingSync, atomicWriteFileSync, getWriteSeq } = require('./db');
    if (hasPendingSync()) return false;

    const drive = getDriveClient();
    if (!drive) return false;

    const writeSeqBefore = getWriteSeq();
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
    const localRefMs = state.lastSyncAt ? new Date(state.lastSyncAt).getTime() : 0;
    const cloudModMs = new Date(liveFile.modifiedTime).getTime();
    if (localRefMs && cloudModMs - localRefMs <= 10000) return false;

    const localBuf = fs.readFileSync(targetDbPath);
    const localMetrics = await getSqliteMetricsFromBuffer(localBuf);
    const cloudBuf = await Promise.race([
      downloadDriveFileBuffer(drive, liveFile.id),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), timeoutMs))
    ]);
    const cloudMetrics = await getSqliteMetricsFromBuffer(cloudBuf);
    if (!cloudMetrics) return false;

    // Re-check after network I/O that no local write happened mid-flight
    if (hasPendingSync() || getWriteSeq() !== writeSeqBefore) return false;

    const cloudHasMoreOrEqual = !localMetrics ||
      cloudMetrics.cashflowCount > localMetrics.cashflowCount ||
      cloudMetrics.maxCashflowId > localMetrics.maxCashflowId ||
      cloudMetrics.categoriesCount > localMetrics.categoriesCount ||
      cloudMetrics.assetsCount > localMetrics.assetsCount ||
      cloudMetrics.investmentsCount > localMetrics.investmentsCount ||
      cloudMetrics.liabilitiesCount > localMetrics.liabilitiesCount ||
      (cloudModMs > localRefMs + 10000 && cloudMetrics.cashflowCount === localMetrics.cashflowCount && cloudMetrics.assetsCount >= localMetrics.assetsCount);

    if (!cloudHasMoreOrEqual) return false;

    try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
    atomicWriteFileSync(targetDbPath, cloudBuf);
    cancelScheduledSync();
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

async function mergeMissingCloudRecordsIntoLocal(cloudBuf, getDb, localMaxCashflowId = 0, lastSyncIso = null) {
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
    const cloudAssetsRows = (() => {
      try {
        const res = cloudDb.exec('SELECT id, name, category, current_value, currency, date_added, notes, created_at, user_id FROM assets');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudLiabRows = (() => {
      try {
        const res = cloudDb.exec('SELECT name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes, created_at, user_id FROM liabilities');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudGoalRows = (() => {
      try {
        const res = cloudDb.exec('SELECT name, target_amount, current_amount, target_date, color, icon, linked_asset_id, created_at, user_id FROM goals');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudSubRows = (() => {
      try {
        const res = cloudDb.exec('SELECT name, amount, category, frequency, next_due_date, active, created_at, user_id FROM subscriptions WHERE active = 1');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudInvRows = (() => {
      try {
        const res = cloudDb.exec('SELECT asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes, currency, ticker, created_at, user_id FROM investments');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudBudgetRows = (() => {
      try {
        const res = cloudDb.exec('SELECT category, monthly_limit, month, year, start_date, end_date, notes, created_at, user_id FROM budgets');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudInsRows = (() => {
      try {
        const res = cloudDb.exec('SELECT policy_name, provider, policy_type, policy_number, sum_assured, cash_value, premium_amount, premium_frequency, next_due_date, start_date, maturity_date, account_id, nominee, status, notes, created_at, user_id FROM insurance');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    const cloudAssetsById = new Map();
    for (const r of cloudAssetsRows) {
      cloudAssetsById.set(`${r[8] || 1}:${r[0]}`, r[1]);
    }
    const cloudCashflow = (() => {
      try {
        const res = cloudDb.exec('SELECT id, type, amount, category, date, description, is_recurring, frequency, account_id, to_account_id, adjust_balance, created_at, updated_at, user_id FROM cashflow');
        return res?.[0]?.values || [];
      } catch (_) { return []; }
    })();
    cloudDb.close();

    const lastSyncMs = lastSyncIso ? new Date(lastSyncIso).getTime() : 0;
    const isAfterSync = (ts) => {
      if (!ts || !lastSyncMs) return false;
      const ms = new Date(String(ts).replace(' ', 'T') + (String(ts).includes('Z') ? '' : 'Z')).getTime();
      return !Number.isNaN(ms) && ms > lastSyncMs;
    };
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

        // Safely merge assets created after lastSyncMs that do not already exist by (user_id, lower(name))
        const existingAssetKeys = new Set(
          db.prepare('SELECT user_id, name FROM assets').all()
            .map(a => `${a.user_id || 1}:${String(a.name || '').trim().toLowerCase()}`)
        );
        for (const [aid, name, category, current_value, currency, date_added, notes, createdAt, uid] of cloudAssetsRows) {
          const key = `${uid || 1}:${String(name || '').trim().toLowerCase()}`;
          if (!existingAssetKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO assets (name, category, current_value, currency, date_added, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(name, category, current_value || 0, currency || null, date_added || null, notes || '', uid || 1);
            existingAssetKeys.add(key);
            mergedCount++;
          }
        }

        const existingLiabKeys = new Set(
          db.prepare('SELECT user_id, name FROM liabilities').all()
            .map(l => `${l.user_id || 1}:${String(l.name || '').trim().toLowerCase()}`)
        );
        for (const [name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes, createdAt, uid] of cloudLiabRows) {
          const key = `${uid || 1}:${String(name || '').trim().toLowerCase()}`;
          if (!existingLiabKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO liabilities (name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(name, category, current_value || 0, currency || null, interest_rate ?? null, minimum_payment ?? null, total_emis ?? null, remaining_emis ?? null, maturity_date || null, emi_day ?? null, date_added || null, notes || '', uid || 1);
            existingLiabKeys.add(key);
            mergedCount++;
          }
        }

        const localAssets = db.prepare('SELECT id, name, user_id FROM assets').all();
        const localAssetByName = new Map();
        const localAssetIds = new Set();
        for (const a of localAssets) {
          localAssetByName.set(`${a.user_id || 1}:${String(a.name || '').trim().toLowerCase()}`, a.id);
          localAssetIds.add(`${a.user_id || 1}:${a.id}`);
        }
        const resolveLocalAssetId = (cloudUid, cloudAssetId) => {
          if (!cloudAssetId) return null;
          const uid = cloudUid || 1;
          const cloudName = cloudAssetsById.get(`${uid}:${cloudAssetId}`);
          if (cloudName) {
            const byName = localAssetByName.get(`${uid}:${String(cloudName).trim().toLowerCase()}`);
            if (byName) return byName;
          }
          return localAssetIds.has(`${uid}:${cloudAssetId}`) ? cloudAssetId : null;
        };

        const existingGoalKeys = new Set(
          db.prepare('SELECT user_id, name FROM goals').all()
            .map(g => `${g.user_id || 1}:${String(g.name || '').trim().toLowerCase()}`)
        );
        for (const [name, target_amount, current_amount, target_date, color, icon, linked_asset_id, createdAt, uid] of cloudGoalRows) {
          const key = `${uid || 1}:${String(name || '').trim().toLowerCase()}`;
          if (!existingGoalKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO goals (name, target_amount, current_amount, target_date, color, icon, linked_asset_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(name, target_amount || 0, current_amount || 0, target_date || null, color || null, icon || null, resolveLocalAssetId(uid, linked_asset_id), uid || 1);
            existingGoalKeys.add(key);
            mergedCount++;
          }
        }

        const existingSubKeys = new Set(
          db.prepare('SELECT user_id, name FROM subscriptions WHERE active = 1').all()
            .map(s => `${s.user_id || 1}:${String(s.name || '').trim().toLowerCase()}`)
        );
        for (const [name, amount, category, frequency, next_due_date, active, createdAt, uid] of cloudSubRows) {
          const key = `${uid || 1}:${String(name || '').trim().toLowerCase()}`;
          if (!existingSubKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO subscriptions (name, amount, category, frequency, next_due_date, active, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)')
              .run(name, amount || 0, category || 'Subscriptions', frequency || 'monthly', next_due_date, active ?? 1, uid || 1);
            existingSubKeys.add(key);
            mergedCount++;
          }
        }

        const existingInvKeys = new Set(
          db.prepare('SELECT user_id, asset_name, buy_date, buy_price FROM investments').all()
            .map(r => `${r.user_id || 1}|${String(r.asset_name || '').trim().toLowerCase()}|${r.buy_date || ''}|${Number(r.buy_price || 0)}`)
        );
        for (const [asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes, currency, ticker, createdAt, uid] of cloudInvRows) {
          const key = `${uid || 1}|${String(asset_name || '').trim().toLowerCase()}|${buy_date || ''}|${Number(buy_price || 0)}`;
          if (!existingInvKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO investments (asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes, currency, ticker, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(asset_name, category, buy_price || 0, current_price || 0, quantity || 1, buy_date || null, platform || '', notes || '', currency || null, ticker || '', uid || 1);
            existingInvKeys.add(key);
            mergedCount++;
          }
        }

        const existingBudgetKeys = new Set(
          db.prepare('SELECT user_id, category, month, year FROM budgets').all()
            .map(b => `${b.user_id || 1}|${String(b.category || '').trim().toLowerCase()}|${b.month || ''}|${b.year || ''}`)
        );
        for (const [category, monthly_limit, month, year, start_date, end_date, notes, createdAt, uid] of cloudBudgetRows) {
          const key = `${uid || 1}|${String(category || '').trim().toLowerCase()}|${month || ''}|${year || ''}`;
          if (!existingBudgetKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO budgets (category, monthly_limit, month, year, start_date, end_date, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
              .run(category, monthly_limit || 0, month ?? null, year ?? null, start_date || null, end_date || null, notes || '', uid || 1);
            existingBudgetKeys.add(key);
            mergedCount++;
          }
        }

        const existingInsKeys = new Set(
          db.prepare('SELECT user_id, policy_name, provider FROM insurance').all()
            .map(p => `${p.user_id || 1}|${String(p.policy_name || '').trim().toLowerCase()}|${String(p.provider || '').trim().toLowerCase()}`)
        );
        for (const [policy_name, provider, policy_type, policy_number, sum_assured, cash_value, premium_amount, premium_frequency, next_due_date, start_date, maturity_date, account_id, nominee, status, notes, createdAt, uid] of cloudInsRows) {
          const key = `${uid || 1}|${String(policy_name || '').trim().toLowerCase()}|${String(provider || '').trim().toLowerCase()}`;
          if (!existingInsKeys.has(key) && isAfterSync(createdAt)) {
            db.prepare('INSERT INTO insurance (policy_name, provider, policy_type, policy_number, sum_assured, cash_value, premium_amount, premium_frequency, next_due_date, start_date, maturity_date, account_id, nominee, status, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
              .run(policy_name, provider, policy_type || 'term_life', policy_number || '', sum_assured || 0, cash_value || 0, premium_amount || 0, premium_frequency || 'annual', next_due_date || null, start_date || null, maturity_date || null, resolveLocalAssetId(uid, account_id), nominee || '', status || 'active', notes || '', uid || 1);
            existingInsKeys.add(key);
            mergedCount++;
          }
        }

        const localRows = db.prepare('SELECT user_id, date, type, amount, category, description, created_at FROM cashflow').all();
        const sig = (r) => `${r.user_id || 1}|${r.date || ''}|${r.type || ''}|${Number(r.amount || 0)}|${r.category || ''}|${r.description || ''}|${r.created_at || ''}`;
        const localSigs = new Set(localRows.map(sig));

        for (const row of cloudCashflow) {
          const [cid, type, amount, category, date, description, isRecurring, frequency, accountId, toAccountId, adjustBalance, createdAt, updatedAt, userId] = row;
          const rowCreatedMs = createdAt ? new Date(String(createdAt).replace(' ', 'T') + (String(createdAt).includes('Z') ? '' : 'Z')).getTime() : 0;
          // Only pull rows strictly created after local max id or after lastSyncMs so deliberate local deletions aren't resurrected
          const isNewCloudAddition = Number(cid) > localMaxCashflowId || (lastSyncMs > 0 && rowCreatedMs > lastSyncMs);
          if (!isNewCloudAddition) continue;

          const s = `${userId || 1}|${date || ''}|${type || ''}|${Number(amount || 0)}|${category || ''}|${description || ''}|${createdAt || ''}`;
          if (!localSigs.has(s)) {
            localSigs.add(s);
            const targetAccountId = resolveLocalAssetId(userId, accountId);
            const targetToAccountId = resolveLocalAssetId(userId, toAccountId);
            db.prepare(`
              INSERT INTO cashflow (type, amount, category, date, description, is_recurring, frequency, account_id, to_account_id, adjust_balance, created_at, updated_at, user_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(type, amount, category, date, description || '', isRecurring || 0, frequency || null, targetAccountId, targetToAccountId, adjustBalance ?? 1, createdAt || null, updatedAt || null, userId || 1);

            const amt = Number(amount || 0);
            const shouldAdjust = adjustBalance !== 0 && amt > 0;
            if (shouldAdjust) {
              if (type === 'expense' && targetAccountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, targetAccountId, userId || 1);
              } else if (type === 'income' && targetAccountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, targetAccountId, userId || 1);
              } else if (type === 'transfer' && targetAccountId && targetToAccountId) {
                db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, targetAccountId, userId || 1);
                db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?").run(amt, targetToAccountId, userId || 1);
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
  const { createSnapshot = false, force = false, userId = null } = options;

  const { flushDbToDisk, getWriteSeq, atomicWriteFileSync, clearPendingSync, hasPendingSync, getDb, reloadDb } = require('./db');

  // Ensure in-memory SQLite state is flushed to disk safely before capturing buffer
  try {
    flushDbToDisk();
  } catch (flushErr) {
    return { success: false, error: `Database flush failed: ${flushErr.message}` };
  }

  if (!fs.existsSync(targetDbPath) || fs.statSync(targetDbPath).size === 0) {
    return { success: false, error: 'Database file is empty or missing' };
  }

  let localBuf = fs.readFileSync(targetDbPath);
  if (!isValidSqliteBuffer(localBuf)) {
    return { success: false, error: 'Local database file failed integrity check' };
  }

  const drive = getDriveClient(userId);
  if (!drive) {
    return { success: false, error: 'Google Drive not configured' };
  }

  if (isSyncing) {
    pendingSync = true;
    return { success: false, queued: true, error: 'Sync already in progress' };
  }

  const writeSeqBefore = getWriteSeq();
  let triggerPendingFollowUp = false;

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
        const isLocalEmpty = localMetrics &&
          localMetrics.cashflowCount === 0 &&
          localMetrics.assetsCount === 0 &&
          localMetrics.investmentsCount === 0 &&
          localMetrics.liabilitiesCount === 0 &&
          localMetrics.budgetsCount === 0 &&
          localMetrics.goalsCount === 0 &&
          localMetrics.subscriptionsCount === 0 &&
          localMetrics.insuranceCount === 0;
        if (isLocalEmpty) {
          console.warn('[GDrive Sync] Skipping upload: local DB has 0 records.');
          return { success: false, skippedEmpty: true, error: 'Refused to overwrite cloud backup with an empty local database.' };
        }
        const cloudBuf = await downloadDriveFileBuffer(drive, existingLive.id);
        const cloudMetrics = await getSqliteMetricsFromBuffer(cloudBuf);
        const hasPending = hasPendingSync();
        const cloudHasNewerAdds = cloudMetrics && localMetrics && (
          cloudMetrics.maxCashflowId > localMetrics.maxCashflowId ||
          cloudMetrics.maxCategoryId > localMetrics.maxCategoryId ||
          cloudMetrics.cashflowCount > localMetrics.cashflowCount ||
          cloudMetrics.categoriesCount > localMetrics.categoriesCount ||
          cloudMetrics.assetsCount > localMetrics.assetsCount ||
          cloudMetrics.investmentsCount > localMetrics.investmentsCount ||
          cloudMetrics.liabilitiesCount > localMetrics.liabilitiesCount ||
          cloudMetrics.goalsCount > localMetrics.goalsCount ||
          cloudMetrics.budgetsCount > localMetrics.budgetsCount ||
          cloudMetrics.insuranceCount > localMetrics.insuranceCount ||
          cloudMetrics.subscriptionsCount > localMetrics.subscriptionsCount
        );

        if (cloudHasNewerAdds) {
          if (!hasPending && getWriteSeq() === writeSeqBefore) {
            try { fs.copyFileSync(targetDbPath, targetDbPath + '.bak_pre_sync'); } catch (_) {}
            atomicWriteFileSync(targetDbPath, cloudBuf);
            await reloadDb();
            clearPendingSync();
            cancelScheduledSync();
            saveSyncState(targetDbPath, { lastSyncAt: existingLive.modifiedTime || new Date().toISOString(), lastError: null });
            console.log(`[GDrive Sync] Pulled newer cloud DB instead of overwriting stale local (cloud=${cloudMetrics.cashflowCount}/${cloudMetrics.maxCashflowId} vs local=${localMetrics.cashflowCount}/${localMetrics.maxCashflowId}).`);
            return {
              success: false,
              cloudNewer: true,
              pulledLatest: true,
              error: 'Google Drive has newer records from another device. Local data has been updated automatically.'
            };
          }

          const state = loadSyncState(targetDbPath);
          const merged = await mergeMissingCloudRecordsIntoLocal(cloudBuf, getDb, localMetrics.maxCashflowId || 0, state.lastSyncAt || null);
          if (merged > 0) {
            flushDbToDisk();
            localBuf = fs.readFileSync(targetDbPath);
            console.log(`[GDrive Sync] Merged ${merged} newer cloud record(s) with local pending writes before upload.`);
          } else {
            console.warn(`[GDrive Sync] Skipping upload: cloud networth-live.db has newer data (cloud=${cloudMetrics.cashflowCount}/${cloudMetrics.maxCashflowId} vs local=${localMetrics.cashflowCount}/${localMetrics.maxCashflowId}).`);
            return {
              success: false,
              cloudNewer: true,
              error: 'Google Drive has newer data from another device. Click "Restore Latest" first so newer records are not erased.'
            };
          }
        }
      } catch (guardErr) {
        console.warn('[GDrive Sync] Cloud comparison note:', guardErr.message);
      }
    }

    // Re-read buffer if any local writes happened before network upload
    if (getWriteSeq() !== writeSeqBefore) {
      flushDbToDisk();
      localBuf = fs.readFileSync(targetDbPath);
    }
    const uploadedSeq = getWriteSeq();

    let snapshotFileId = null;
    if (createSnapshot) {
      const now = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const stamp = `${now.getUTCFullYear()}-${pad(now.getUTCMonth() + 1)}-${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}Z`;
      const snapFile = await drive.files.create({
        resource: { name: `networth-backup-${stamp}.db` },
        media: { mimeType: 'application/octet-stream', body: Readable.from(localBuf) },
        fields: 'id, name'
      });
      snapshotFileId = snapFile?.data?.id || null;
      console.log(`[GDrive Sync] ✓ Snapshot created: networth-backup-${stamp}.db`);
    }

    let liveFileId = null;
    if (existingLive) {
      await drive.files.update({
        fileId: existingLive.id,
        media: { mimeType: 'application/octet-stream', body: Readable.from(localBuf) }
      });
      liveFileId = existingLive.id;
      console.log('[GDrive Sync] ✓ Google Drive updated: networth-live.db');
    } else {
      const created = await drive.files.create({
        resource: { name: 'networth-live.db' },
        media: { mimeType: 'application/octet-stream', body: Readable.from(localBuf) },
        fields: 'id'
      });
      liveFileId = created?.data?.id || null;
      console.log('[GDrive Sync] ✓ Google Drive created: networth-live.db');
    }

    let pruneResult = { totalAfter: syncState.totalBackupsInDrive, pruned: 0 };
    if (createSnapshot) {
      pruneResult = await pruneOldGoogleDriveBackups(drive, MAX_RETAINED_BACKUPS);
    }

    if (!pendingSync && getWriteSeq() === uploadedSeq) {
      clearPendingSync();
    } else {
      triggerPendingFollowUp = true;
    }

    const nowIso = new Date().toISOString();
    saveSyncState(targetDbPath, {
      lastSyncAt: nowIso,
      ...(createSnapshot ? { lastHourlyBackupAt: nowIso, lastPrunedCount: pruneResult.pruned, totalBackupsInDrive: pruneResult.totalAfter } : {}),
      lastError: null
    });

    return {
      success: true,
      fileId: snapshotFileId || liveFileId,
      liveFileId,
      pruned: pruneResult.pruned,
      totalBackupsInDrive: pruneResult.totalAfter
    };
  } catch (err) {
    saveSyncState(targetDbPath, { lastError: err.message });
    console.error('[GDrive Sync] Upload failed (will retry automatically when online):', err.message);
    return { success: false, error: err.message };
  } finally {
    isSyncing = false;
    if (pendingSync || triggerPendingFollowUp) {
      pendingSync = false;
      setTimeout(() => uploadToGoogleDrive(targetDbPath, { createSnapshot: false, userId }), 1500);
    }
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
  isValidSqliteBuffer,
  cancelScheduledSync,
  isCloudSyncBusy: () => isSyncing,
  findLatestBackupFile,
  pruneOldGoogleDriveBackups,
  restoreFromGoogleDrive,
  pullNewerFromGoogleDriveIfAvailable,
  uploadToGoogleDrive,
  scheduleGoogleDriveSync,
  startCloudSyncScheduler,
  getCloudSyncStatus
};

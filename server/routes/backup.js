const express = require('express');
const router = express.Router();
const fs = require('fs');
const crypto = require('crypto');
const { pipeline } = require('stream/promises');
const { google } = require('googleapis');
const { Dropbox } = require('dropbox');
const jwt = require('jsonwebtoken');
const initSqlJs = require('sql.js');
const {
  getDb,
  reloadDb,
  flushDbToDisk,
  atomicWriteFileSync,
  clearPendingSync,
  hasPendingSync,
  withSkipCloudSync,
  DB_PATH
} = require('../db');
const {
  findLatestBackupFile,
  uploadToGoogleDrive,
  getCloudSyncStatus,
  isValidSqliteBuffer,
  cancelScheduledSync
} = require('../gdrive-sync');
const { JWT_SECRET, authMiddleware } = require('../middleware/auth');

function signOAuthState(userId, provider) {
  return jwt.sign(
    { userId, provider, nonce: crypto.randomBytes(16).toString('hex'), purpose: 'oauth_state' },
    JWT_SECRET,
    { expiresIn: '10m' }
  );
}

function verifyOAuthState(stateToken, expectedProvider) {
  if (!stateToken || typeof stateToken !== 'string') return null;
  try {
    const payload = jwt.verify(stateToken, JWT_SECRET);
    if (payload?.purpose !== 'oauth_state' || payload?.provider !== expectedProvider || !payload?.userId) {
      return null;
    }
    return payload.userId;
  } catch (_) {
    return null;
  }
}

async function verifySqliteBinary(buf) {
  if (!isValidSqliteBuffer(buf)) return false;
  try {
    const SQL = await initSqlJs();
    const d = new SQL.Database(buf);
    d.exec("SELECT name FROM sqlite_master LIMIT 1");
    d.close();
    return true;
  } catch (_) {
    return false;
  }
}

function getBaseRedirectUri(req, provider) {
  if (process.env.APP_URL) {
    return `${process.env.APP_URL.replace(/\/+$/, '')}/api/backup/callback/${provider}`;
  }
  if (req?.get) {
    const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
    const host = req.headers['x-forwarded-host'] || req.get('host');
    if (host) {
      return `${proto}://${host}/api/backup/callback/${provider}`;
    }
  }
  return `http://127.0.0.1:3001/api/backup/callback/${provider}`;
}

function getGoogleOAuthClient(req, userId) {
  const db = getDb();
  if (!userId) {
    throw new Error('Authentication required for Google Drive integration.');
  }

  let settings = db.prepare(
    'SELECT gdrive_client_id, gdrive_client_secret, gdrive_refresh_token FROM settings WHERE user_id = ?'
  ).get(userId);

  if ((!settings || !settings.gdrive_client_id || !settings.gdrive_client_secret) && process.env.GDRIVE_CLIENT_ID && process.env.GDRIVE_CLIENT_SECRET) {
    settings = {
      gdrive_client_id: process.env.GDRIVE_CLIENT_ID,
      gdrive_client_secret: process.env.GDRIVE_CLIENT_SECRET,
      gdrive_refresh_token: settings?.gdrive_refresh_token || process.env.GDRIVE_REFRESH_TOKEN || null
    };
  }

  if (!settings || !settings.gdrive_client_id || !settings.gdrive_client_secret) {
    throw new Error('Google Drive Client ID and Secret are not configured in settings.');
  }

  const redirectUri = getBaseRedirectUri(req, 'google');
  const oauth2Client = new google.auth.OAuth2(
    settings.gdrive_client_id.trim(),
    settings.gdrive_client_secret.trim(),
    redirectUri
  );

  if (settings.gdrive_refresh_token) {
    oauth2Client.setCredentials({ refresh_token: settings.gdrive_refresh_token.trim() });
  }
  return oauth2Client;
}

function getDropboxSettings(userId) {
  const db = getDb();
  if (!userId) {
    throw new Error('Authentication required for Dropbox integration.');
  }
  return db.prepare(
    'SELECT dropbox_client_id, dropbox_client_secret, dropbox_refresh_token FROM settings WHERE user_id = ?'
  ).get(userId);
}

// Generate Google OAuth URL (Authenticated)
router.get('/auth/google', authMiddleware, (req, res) => {
  try {
    const oauth2Client = getGoogleOAuthClient(req, req.user.id);
    const state = signOAuthState(req.user.id, 'google');
    const url = oauth2Client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: ['https://www.googleapis.com/auth/drive.file'],
      state
    });
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Google OAuth Callback (Verified by HMAC-signed state)
router.get('/callback/google', async (req, res) => {
  const { code, state } = req.query;
  try {
    const userId = verifyOAuthState(state, 'google');
    if (!userId) {
      return res.status(400).send('Invalid or expired OAuth state parameter. Please click Reconnect from Settings again.');
    }
    if (!code || typeof code !== 'string') {
      return res.status(400).send('Missing authorization code.');
    }

    const oauth2Client = getGoogleOAuthClient(req, userId);
    const { tokens } = await oauth2Client.getToken(code);

    if (tokens.refresh_token) {
      const db = getDb();
      db.prepare('UPDATE settings SET gdrive_refresh_token = ? WHERE user_id = ?').run(tokens.refresh_token, userId);
    }

    res.send('<html><body><h2>Google Drive connected successfully!</h2><p>You can close this window and return to the app.</p><script>setTimeout(()=>window.close(), 2000);</script></body></html>');
  } catch (err) {
    res.status(500).send(`Error: ${err.message}`);
  }
});

// Cloud sync & auto-backup status (Authenticated)
router.get('/status', authMiddleware, (req, res) => {
  try {
    const status = getCloudSyncStatus(DB_PATH);
    res.json({ success: true, ...status });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Flush pending offline writes to Google Drive (Authenticated)
router.post('/sync-pending', authMiddleware, async (req, res) => {
  try {
    flushDbToDisk();
    const result = await uploadToGoogleDrive(DB_PATH, { createSnapshot: false, userId: req.user.id });
    if (result.queued) {
      return res.status(202).json({ ...result, status: getCloudSyncStatus(DB_PATH) });
    }
    if (result.cloudNewer) {
      return res.status(result.pulledLatest ? 200 : 409).json({ ...result, status: getCloudSyncStatus(DB_PATH) });
    }
    if (!result.success) {
      return res.status(500).json({ error: result.error || 'Sync failed' });
    }
    res.json({ ...result, status: getCloudSyncStatus(DB_PATH) });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Upload to Google Drive (manual backup + retention cleanup, Authenticated)
router.post('/upload/google', authMiddleware, async (req, res) => {
  try {
    flushDbToDisk();
    getGoogleOAuthClient(req, req.user.id);
    const force = Boolean(req.body && req.body.force);

    const result = await uploadToGoogleDrive(DB_PATH, { createSnapshot: true, force, userId: req.user.id });
    if (!result.success) {
      if (result.cloudNewer) {
        return res.status(409).json({
          cloudNewer: true,
          pulledLatest: Boolean(result.pulledLatest),
          error: result.error
        });
      }
      if (result.queued) {
        return res.status(202).json({ queued: true, error: result.error, status: getCloudSyncStatus(DB_PATH) });
      }
      const msg = result.error || 'Backup failed';
      if (msg.includes('invalid_grant')) {
        return res.status(401).json({ error: 'Google Drive authorization expired. Please click "Reconnect" under Cloud Integrations to authorize again.' });
      }
      return res.status(500).json({ error: msg });
    }

    res.json({
      success: true,
      fileId: result.fileId,
      pruned: result.pruned || 0,
      totalBackupsInDrive: result.totalBackupsInDrive,
      status: getCloudSyncStatus(DB_PATH)
    });
  } catch (err) {
    console.error('Google Drive backup error:', err.message);
    const msg = err.message || '';
    if (msg.includes('invalid_grant')) {
      return res.status(401).json({ error: 'Google Drive authorization expired. Please click "Reconnect" under Cloud Integrations to authorize again.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Restore from Google Drive (Authenticated)
router.post('/restore/google', authMiddleware, async (req, res) => {
  const destPath = `${DB_PATH}.${process.pid}.restore_temp`;
  try {
    const oauth2Client = getGoogleOAuthClient(req, req.user.id);
    const drive = google.drive({ version: 'v3', auth: oauth2Client });

    let targetFile = null;
    if (req.body && req.body.fileId) {
      const fileMeta = await drive.files.get({
        fileId: req.body.fileId,
        fields: 'id, name, createdTime, modifiedTime, size'
      });
      targetFile = fileMeta?.data || null;
    } else {
      targetFile = await findLatestBackupFile(drive);
    }

    if (!targetFile) {
      return res.status(404).json({ error: 'No backups found in Google Drive.' });
    }

    const dest = fs.createWriteStream(destPath);
    const driveRes = await drive.files.get(
      { fileId: targetFile.id, alt: 'media' },
      { responseType: 'stream' }
    );
    await pipeline(driveRes.data, dest);

    const restoredBuf = fs.readFileSync(destPath);
    try { fs.unlinkSync(destPath); } catch (_) {}

    if (!(await verifySqliteBinary(restoredBuf))) {
      return res.status(400).json({ error: 'Downloaded backup file is invalid or corrupted.' });
    }

    if (fs.existsSync(DB_PATH)) {
      fs.copyFileSync(DB_PATH, DB_PATH + '.pre_restore_bak');
    }

    atomicWriteFileSync(DB_PATH, restoredBuf);
    await reloadDb();
    clearPendingSync();
    cancelScheduledSync();

    res.json({ success: true, restoredFile: targetFile.name, createdTime: targetFile.modifiedTime || targetFile.createdTime });
  } catch (err) {
    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch (_) {}
    console.error('Google Drive restore error:', err.message);
    const msg = err.message || '';
    if (msg.includes('invalid_grant')) {
      return res.status(401).json({ error: 'Google Drive authorization expired. Please click "Reconnect" under Cloud Integrations to authorize again.' });
    }
    res.status(500).json({ error: err.message });
  }
});

// Generate Dropbox OAuth URL (Authenticated)
router.get('/auth/dropbox', authMiddleware, async (req, res) => {
  try {
    const settings = getDropboxSettings(req.user.id) || {};
    if (!settings.dropbox_client_id) {
      return res.status(400).json({ error: 'Dropbox Client ID is not configured.' });
    }

    const redirectUri = getBaseRedirectUri(req, 'dropbox');
    const state = signOAuthState(req.user.id, 'dropbox');
    const dbx = new Dropbox({ clientId: settings.dropbox_client_id.trim() });
    const url = await dbx.auth.getAuthenticationUrl(redirectUri, state, 'code', 'offline', null, 'none', false);
    res.json({ url });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dropbox OAuth Callback (Verified by HMAC-signed state)
router.get('/callback/dropbox', async (req, res) => {
  const { code, state } = req.query;
  try {
    const userId = verifyOAuthState(state, 'dropbox');
    if (!userId) {
      return res.status(400).send('Invalid or expired OAuth state parameter. Please click Reconnect from Settings again.');
    }
    if (!code || typeof code !== 'string') {
      return res.status(400).send('Missing authorization code.');
    }

    const settings = getDropboxSettings(userId) || {};
    if (!settings.dropbox_client_id || !settings.dropbox_client_secret) {
      return res.status(400).send('Dropbox client credentials are not configured.');
    }

    const redirectUri = getBaseRedirectUri(req, 'dropbox');
    const dbxAuth = new Dropbox({
      clientId: settings.dropbox_client_id.trim(),
      clientSecret: settings.dropbox_client_secret.trim()
    }).auth;
    const response = await dbxAuth.getAccessTokenFromCode(redirectUri, code);
    const refresh_token = response.result.refresh_token;

    if (refresh_token) {
      const db = getDb();
      db.prepare('UPDATE settings SET dropbox_refresh_token = ? WHERE user_id = ?').run(refresh_token, userId);
    }

    res.send('<html><body><h2>Dropbox connected successfully!</h2><p>You can close this window and return to the app.</p><script>setTimeout(()=>window.close(), 2000);</script></body></html>');
  } catch (err) {
    res.status(500).send(`Error: ${err.message}`);
  }
});

// Upload to Dropbox (Authenticated)
router.post('/upload/dropbox', authMiddleware, async (req, res) => {
  try {
    const settings = getDropboxSettings(req.user.id);
    if (!settings || !settings.dropbox_refresh_token) {
      return res.status(400).json({ error: 'Dropbox is not connected.' });
    }

    flushDbToDisk();
    const fileContent = fs.readFileSync(DB_PATH);
    if (!isValidSqliteBuffer(fileContent)) {
      return res.status(500).json({ error: 'Local database file failed integrity check.' });
    }

    const dbx = new Dropbox({
      clientId: settings.dropbox_client_id.trim(),
      clientSecret: settings.dropbox_client_secret.trim(),
      refreshToken: settings.dropbox_refresh_token.trim()
    });

    const timestamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16) + 'Z';
    const response = await dbx.filesUpload({
      path: `/networth-backup-${timestamp}.db`,
      contents: fileContent,
      mode: 'add',
      autorename: true
    });

    clearPendingSync();
    res.json({ success: true, path: response.result.path_display });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Restore from Dropbox (Authenticated)
router.post('/restore/dropbox', authMiddleware, async (req, res) => {
  try {
    const settings = getDropboxSettings(req.user.id);
    if (!settings || !settings.dropbox_refresh_token) {
      return res.status(400).json({ error: 'Dropbox is not connected.' });
    }

    const dbx = new Dropbox({
      clientId: settings.dropbox_client_id.trim(),
      clientSecret: settings.dropbox_client_secret.trim(),
      refreshToken: settings.dropbox_refresh_token.trim()
    });

    let entries = [];
    let listRes = await dbx.filesListFolder({ path: '' });
    entries = entries.concat(listRes.result.entries || []);
    while (listRes.result.has_more) {
      listRes = await dbx.filesListFolderContinue({ cursor: listRes.result.cursor });
      entries = entries.concat(listRes.result.entries || []);
    }

    const backupFiles = entries
      .filter(f => f['.tag'] === 'file' && f.name.startsWith('networth-backup-') && f.name.endsWith('.db'))
      .sort((a, b) => new Date(b.server_modified || b.client_modified) - new Date(a.server_modified || a.client_modified));

    if (backupFiles.length === 0) {
      return res.status(404).json({ error: 'No backup files found in Dropbox.' });
    }

    const targetFile = backupFiles[0];
    const downloadRes = await dbx.filesDownload({ path: targetFile.path_display });
    const fileBinary = Buffer.from(downloadRes.result.fileBinary);

    if (!(await verifySqliteBinary(fileBinary))) {
      return res.status(400).json({ error: 'Downloaded Dropbox backup is invalid or corrupted.' });
    }

    if (fs.existsSync(DB_PATH)) {
      fs.copyFileSync(DB_PATH, DB_PATH + '.pre_restore_bak');
    }

    atomicWriteFileSync(DB_PATH, fileBinary);
    await reloadDb();
    clearPendingSync();
    cancelScheduledSync();

    res.json({ success: true, restoredFile: targetFile.name, modified: targetFile.server_modified || targetFile.client_modified });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Disconnect endpoints (Authenticated, strictly scoped to req.user.id)
router.post('/disconnect/google', authMiddleware, (req, res) => {
  const db = getDb();
  db.prepare('UPDATE settings SET gdrive_refresh_token = NULL WHERE user_id = ?').run(req.user.id);
  res.json({ success: true });
});

router.post('/disconnect/dropbox', authMiddleware, (req, res) => {
  const db = getDb();
  db.prepare('UPDATE settings SET dropbox_refresh_token = NULL WHERE user_id = ?').run(req.user.id);
  res.json({ success: true });
});

// Export all tenant financial data as JSON (Authenticated, OAuth secrets redacted)
router.get('/export-json', authMiddleware, (req, res) => {
  try {
    const db = getDb();
    const userId = req.user.id;
    const rawSettings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    const safeSettings = rawSettings ? {
      currency: rawSettings.currency,
      currency_symbol: rawSettings.currency_symbol,
      date_format: rawSettings.date_format,
      app_name: rawSettings.app_name,
      theme: rawSettings.theme,
      dashboard_layout: rawSettings.dashboard_layout,
      exchange_rates: rawSettings.exchange_rates
    } : null;

    const data = {
      assets: db.prepare('SELECT * FROM assets WHERE user_id = ?').all(userId),
      liabilities: db.prepare('SELECT * FROM liabilities WHERE user_id = ?').all(userId),
      investments: db.prepare('SELECT * FROM investments WHERE user_id = ?').all(userId),
      cashflow: db.prepare('SELECT * FROM cashflow WHERE user_id = ?').all(userId),
      snapshots: db.prepare('SELECT * FROM snapshots WHERE user_id = ?').all(userId),
      budgets: db.prepare('SELECT * FROM budgets WHERE user_id = ?').all(userId),
      budget_expenses: db.prepare('SELECT * FROM budget_expenses WHERE user_id = ?').all(userId),
      goals: db.prepare('SELECT * FROM goals WHERE user_id = ?').all(userId),
      goal_contributions: db.prepare('SELECT * FROM goal_contributions WHERE user_id = ?').all(userId),
      subscriptions: db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').all(userId),
      insurance: db.prepare('SELECT * FROM insurance WHERE user_id = ?').all(userId),
      categories: db.prepare('SELECT * FROM categories WHERE user_id = ?').all(userId),
      settings: safeSettings
    };
    res.json({ success: true, data });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const IMPORT_COLUMN_ALLOWLIST = {
  assets: ['name', 'category', 'current_value', 'date_added', 'notes', 'currency', 'created_at', 'updated_at', 'user_id'],
  liabilities: ['name', 'category', 'current_value', 'interest_rate', 'minimum_payment', 'currency', 'total_emis', 'remaining_emis', 'maturity_date', 'emi_day', 'date_added', 'notes', 'created_at', 'updated_at', 'user_id'],
  investments: ['asset_name', 'category', 'buy_price', 'current_price', 'quantity', 'buy_date', 'platform', 'notes', 'ticker', 'currency', 'is_sip', 'sip_monthly', 'interest_rate', 'maturity_date', 'tenure', 'payout_frequency', 'receiving_account_id', 'receiving_account_name', 'source_account_id', 'source_account_name', 'last_interest_date', 'previous_close', 'created_at', 'updated_at', 'user_id'],
  cashflow: ['type', 'amount', 'category', 'date', 'description', 'is_recurring', 'frequency', 'account_id', 'to_account_id', 'adjust_balance', 'investment_id', 'created_at', 'updated_at', 'user_id'],
  snapshots: ['direct_assets', 'total_assets', 'total_liabilities', 'net_worth', 'investment_value', 'investment_pnl', 'monthly_income', 'monthly_expenses', 'snapshot_date', 'is_manual', 'created_at', 'user_id'],
  budgets: ['category', 'monthly_limit', 'month', 'year', 'start_date', 'end_date', 'notes', 'created_at', 'updated_at', 'user_id'],
  budget_expenses: ['budget_id', 'title', 'amount', 'date', 'notes', 'created_at', 'user_id'],
  goals: ['name', 'target_amount', 'current_amount', 'target_date', 'color', 'icon', 'linked_asset_id', 'created_at', 'user_id'],
  goal_contributions: ['goal_id', 'amount', 'date', 'notes', 'created_at', 'user_id'],
  subscriptions: ['name', 'amount', 'category', 'frequency', 'next_due_date', 'active', 'created_at', 'user_id'],
  insurance: ['policy_name', 'provider', 'policy_type', 'policy_number', 'sum_assured', 'cash_value', 'premium_amount', 'premium_frequency', 'next_due_date', 'start_date', 'maturity_date', 'account_id', 'nominee', 'status', 'notes', 'policy_term', 'maturity_payout_option', 'maturity_amount', 'vested_bonus', 'loyalty_addition', 'created_at', 'updated_at', 'user_id']
};

// Import tenant financial data from JSON (Authenticated, SQL-safe whitelist + FK remapping)
router.post('/import-json', authMiddleware, (req, res) => {
  try {
    const db = getDb();
    const userId = req.user.id;
    const { data, overwrite } = req.body || {};
    if (!data || typeof data !== 'object') {
      return res.status(400).json({ error: 'Missing data payload' });
    }

    const insertTableRows = (tableName, rows, transformRow) => {
      const allowed = IMPORT_COLUMN_ALLOWLIST[tableName];
      if (!allowed || !Array.isArray(rows) || rows.length === 0) return new Map();
      const idMap = new Map();
      for (const rawRow of rows) {
        if (!rawRow || typeof rawRow !== 'object') continue;
        const oldId = rawRow.id;
        const transformed = transformRow ? transformRow({ ...rawRow }) : { ...rawRow };
        transformed.user_id = userId;
        const cols = allowed.filter(col => transformed[col] !== undefined);
        const placeholders = cols.map(() => '?').join(', ');
        const sql = `INSERT INTO ${tableName} (${cols.join(', ')}) VALUES (${placeholders})`;
        const result = db.prepare(sql).run(...cols.map(c => transformed[c]));
        if (oldId !== undefined && oldId !== null && result?.lastInsertRowid) {
          idMap.set(Number(oldId), Number(result.lastInsertRowid));
        }
      }
      return idMap;
    };

    db.transaction(() => {
      if (overwrite) {
        db.prepare('DELETE FROM budget_expenses WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM budgets WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM goal_contributions WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM goals WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM cashflow WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM investments WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM insurance WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM liabilities WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM assets WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM snapshots WHERE user_id = ?').run(userId);
        db.prepare('DELETE FROM subscriptions WHERE user_id = ?').run(userId);
      }

      const assetIdMap = insertTableRows('assets', data.assets);
      const mapAssetId = (val) => (val !== undefined && val !== null && assetIdMap.has(Number(val)) ? assetIdMap.get(Number(val)) : (val ?? null));

      insertTableRows('liabilities', data.liabilities);
      const invIdMap = insertTableRows('investments', data.investments, r => ({
        ...r,
        receiving_account_id: mapAssetId(r.receiving_account_id),
        source_account_id: mapAssetId(r.source_account_id)
      }));
      const mapInvId = (val) => (val !== undefined && val !== null && invIdMap.has(Number(val)) ? invIdMap.get(Number(val)) : null);
      insertTableRows('cashflow', data.cashflow, r => ({
        ...r,
        account_id: mapAssetId(r.account_id),
        to_account_id: mapAssetId(r.to_account_id),
        investment_id: mapInvId(r.investment_id)
      }));
      insertTableRows('snapshots', data.snapshots);

      const budgetIdMap = insertTableRows('budgets', data.budgets);
      insertTableRows('budget_expenses', data.budget_expenses, r => {
        const mapped = budgetIdMap.get(Number(r.budget_id));
        if (!mapped && r.budget_id !== undefined) return { ...r, budget_id: r.budget_id };
        return { ...r, budget_id: mapped };
      });

      const goalIdMap = insertTableRows('goals', data.goals, r => ({
        ...r,
        linked_asset_id: mapAssetId(r.linked_asset_id)
      }));
      insertTableRows('goal_contributions', data.goal_contributions, r => {
        const mapped = goalIdMap.get(Number(r.goal_id));
        if (!mapped && r.goal_id !== undefined) return { ...r, goal_id: r.goal_id };
        return { ...r, goal_id: mapped };
      });

      insertTableRows('subscriptions', data.subscriptions);
      insertTableRows('insurance', data.insurance, r => ({
        ...r,
        account_id: mapAssetId(r.account_id)
      }));

      if (Array.isArray(data.categories)) {
        for (const cat of data.categories) {
          if (!cat?.name || !cat?.type) continue;
          const exists = db.prepare('SELECT id FROM categories WHERE name = ? AND type = ? AND (user_id = ? OR user_id IS NULL)').get(cat.name, cat.type, userId);
          if (!exists) {
            db.prepare('INSERT INTO categories (name, type, user_id) VALUES (?, ?, ?)').run(cat.name, cat.type, userId);
          }
        }
      }

      if (data.settings && typeof data.settings === 'object') {
        const s = data.settings;
        db.prepare(`
          UPDATE settings SET
            currency = COALESCE(?, currency),
            currency_symbol = COALESCE(?, currency_symbol),
            date_format = COALESCE(?, date_format),
            app_name = COALESCE(?, app_name),
            dashboard_layout = COALESCE(?, dashboard_layout),
            exchange_rates = COALESCE(?, exchange_rates)
          WHERE user_id = ?
        `).run(
          s.currency ?? null, s.currency_symbol ?? null, s.date_format ?? null, s.app_name ?? null,
          s.dashboard_layout ?? null, s.exchange_rates ?? null,
          userId
        );
      }
    })();

    res.json({ success: true, message: 'Data imported successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

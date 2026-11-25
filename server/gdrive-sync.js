const fs = require('fs');
const path = require('path');
const { google } = require('googleapis');

let syncTimeout = null;
let isSyncing = false;
let pendingSync = false;

function getCredentials() {
  const clientId = (process.env.GDRIVE_CLIENT_ID || '').trim();
  const clientSecret = (process.env.GDRIVE_CLIENT_SECRET || '').trim();
  const refreshToken = (process.env.GDRIVE_REFRESH_TOKEN || '').trim();

  if (clientId && clientSecret && refreshToken) {
    return { clientId, clientSecret, refreshToken };
  }

  // Fallback to checking database settings table if db is initialized
  try {
    const { getDb } = require('./db');
    const db = getDb();
    const row = db.prepare("SELECT gdrive_client_id, gdrive_client_secret, gdrive_refresh_token FROM settings WHERE gdrive_refresh_token IS NOT NULL AND gdrive_refresh_token != '' ORDER BY id DESC LIMIT 1").get();
    if (row?.gdrive_client_id && row?.gdrive_client_secret && row?.gdrive_refresh_token) {
      return {
        clientId: row.gdrive_client_id.trim(),
        clientSecret: row.gdrive_client_secret.trim(),
        refreshToken: row.gdrive_refresh_token.trim()
      };
    }
  } catch (_) {}

  return null;
}

function getDriveClient() {
  const creds = getCredentials();
  if (!creds) return null;

  const oauth2Client = new google.auth.OAuth2(creds.clientId, creds.clientSecret);
  oauth2Client.setCredentials({ refresh_token: creds.refreshToken });
  return google.drive({ version: 'v3', auth: oauth2Client });
}

/**
 * Downloads the latest backup database from Google Drive into targetDbPath.
 * Returns true if restored successfully, false otherwise.
 */
async function restoreFromGoogleDrive(targetDbPath) {
  try {
    const drive = getDriveClient();
    if (!drive) {
      console.log('[GDrive Sync] No Google Drive credentials in environment variables. Skipping boot restore.');
      return false;
    }

    console.log('[GDrive Sync] Checking Google Drive for cloud database backup...');
    const listRes = await drive.files.list({
      q: "(name = 'networth-live.db' or name contains 'networth-backup-') and trashed = false",
      orderBy: 'createdTime desc',
      pageSize: 5,
      fields: 'files(id, name, createdTime, size)'
    });

    const files = listRes?.data?.files || [];
    if (files.length === 0) {
      console.log('[GDrive Sync] No database backups found in Google Drive.');
      return false;
    }

    // Prefer networth-live.db if updated, otherwise latest backup
    const targetFile = files.find(f => f.name === 'networth-live.db') || files[0];
    console.log(`[GDrive Sync] Found backup: "${targetFile.name}" (ID: ${targetFile.id}, Size: ${targetFile.size} bytes). Downloading...`);

    const tempPath = targetDbPath + '.downloading';
    const dest = fs.createWriteStream(tempPath);
    const driveRes = await drive.files.get(
      { fileId: targetFile.id, alt: 'media' },
      { responseType: 'stream' }
    );

    await new Promise((resolve, reject) => {
      driveRes.data
        .pipe(dest)
        .on('finish', resolve)
        .on('error', reject);
    });

    if (fs.existsSync(tempPath) && fs.statSync(tempPath).size > 0) {
      fs.copyFileSync(tempPath, targetDbPath);
      try { fs.unlinkSync(tempPath); } catch (_) {}
      console.log(`[GDrive Sync] ✓ Database successfully restored from Google Drive (${fs.statSync(targetDbPath).size} bytes)!`);
      return true;
    }

    return false;
  } catch (err) {
    console.error('[GDrive Sync] Boot restore failed:', err.message);
    return false;
  }
}

/**
 * Uploads targetDbPath to Google Drive as networth-live.db.
 */
async function uploadToGoogleDrive(targetDbPath) {
  if (!fs.existsSync(targetDbPath) || fs.statSync(targetDbPath).size === 0) {
    return false;
  }

  const drive = getDriveClient();
  if (!drive) return false;

  try {
    isSyncing = true;
    console.log('[GDrive Sync] Syncing database to Google Drive...');

    // Find if networth-live.db already exists
    const listRes = await drive.files.list({
      q: "name = 'networth-live.db' and trashed = false",
      pageSize: 1,
      fields: 'files(id, name)'
    });

    const existingFile = listRes?.data?.files?.[0];
    const media = {
      mimeType: 'application/octet-stream',
      body: fs.createReadStream(targetDbPath)
    };

    if (existingFile) {
      await drive.files.update({
        fileId: existingFile.id,
        media: media
      });
      console.log('[GDrive Sync] ✓ Google Drive updated: networth-live.db');
    } else {
      await drive.files.create({
        resource: { name: 'networth-live.db' },
        media: media,
        fields: 'id'
      });
      console.log('[GDrive Sync] ✓ Google Drive created: networth-live.db');
    }

    isSyncing = false;
    if (pendingSync) {
      pendingSync = false;
      uploadToGoogleDrive(targetDbPath);
    }
    return true;
  } catch (err) {
    isSyncing = false;
    console.error('[GDrive Sync] Upload failed:', err.message);
    return false;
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
    uploadToGoogleDrive(targetDbPath);
  }, delayMs);
  if (syncTimeout?.unref) syncTimeout.unref();
}

module.exports = {
  getCredentials,
  restoreFromGoogleDrive,
  uploadToGoogleDrive,
  scheduleGoogleDriveSync
};

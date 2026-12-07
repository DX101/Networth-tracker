const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

function resolveJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim()) {
    return process.env.JWT_SECRET.trim();
  }
  const secretDir = process.env.DB_DIR || path.join(__dirname, '..');
  const secretFile = path.join(secretDir, '.jwt_secret');
  try {
    if (fs.existsSync(secretFile)) {
      const existing = fs.readFileSync(secretFile, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
    fs.mkdirSync(secretDir, { recursive: true });
    const generated = crypto.randomBytes(48).toString('hex');
    fs.writeFileSync(secretFile, generated, { mode: 0o600 });
    return generated;
  } catch (err) {
    console.warn('[Auth] Could not persist .jwt_secret file:', err.message);
    return crypto.randomBytes(32).toString('hex');
  }
}

const JWT_SECRET = resolveJwtSecret();

function authMiddleware(req, res, next) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Authentication required' });
  }
  const token = header.split(' ')[1];
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    if (!decoded || !decoded.id) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    // Verify user still exists and token wasn't revoked by password change/reset
    try {
      const { getDb } = require('../db');
      const db = getDb();
      const userRow = db.prepare('SELECT id, username, token_version FROM users WHERE id = ?').get(decoded.id);
      if (!userRow) {
        return res.status(401).json({ error: 'Session invalidated. Please log in again.' });
      }
      const tokenVer = decoded.token_version ?? 0;
      const dbVer = userRow.token_version ?? 0;
      if (tokenVer !== dbVer) {
        return res.status(401).json({ error: 'Session expired due to password change. Please log in again.' });
      }
    } catch (_) {
      // Allow auth before DB init if middleware ever checked separately; normal routes require DB
    }
    req.user = decoded; // { id, username, token_version }
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireUserId(req, res) {
  const uid = req?.user?.id;
  if (!uid) {
    if (res) res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  return uid;
}

module.exports = { authMiddleware, JWT_SECRET, requireUserId };
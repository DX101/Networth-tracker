const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { getDb, ensureUserColumns } = require('../db');
const { JWT_SECRET, authMiddleware } = require('../middleware/auth');
const { sendPasswordResetEmail } = require('../mailer');

const router = express.Router();

function getAppBaseUrl(req) {
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.get('host') || '127.0.0.1:3001';
  return `${proto}://${host}`;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// POST /api/auth/register
router.post('/register', (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    let { username, password, email } = req.body || {};
    if (typeof username !== 'string' || typeof password !== 'string' || typeof email !== 'string') {
      return res.status(400).json({ error: 'Username, email, and password must be strings' });
    }
    username = username.trim();
    password = password.trim();
    email = email.trim().toLowerCase();

    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password are required' });
    }
    if (username.length < 2) {
      return res.status(400).json({ error: 'Username must be at least 2 characters' });
    }
    if (password.length < 4) {
      return res.status(400).json({ error: 'Password must be at least 4 characters' });
    }
    if (!email || !EMAIL_REGEX.test(email)) {
      return res.status(400).json({ error: 'A valid email address is required for account security and recovery' });
    }

    // Check if username already exists
    const existingUser = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?)').get(username);
    if (existingUser) {
      return res.status(409).json({ error: 'Username already taken' });
    }

    // Check if email already registered
    const existingEmail = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?)').get(email);
    if (existingEmail) {
      return res.status(409).json({ error: 'An account with this email address already exists' });
    }

    const hash = bcrypt.hashSync(password, 10);
    db.prepare('INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)').run(username, email, hash);

    const user = db.prepare('SELECT id, username, email, created_at FROM users WHERE LOWER(username) = LOWER(?)').get(username);

    // Initialize default settings for the new user
    try {
      db.prepare(`
        INSERT INTO settings (user_id, currency, currency_symbol, date_format, app_name)
        VALUES (?, 'INR', '₹', 'DD/MM/YYYY', 'Net Worth Tracker')
      `).run(user.id);
    } catch (e) {}

    const token = jwt.sign({ id: user.id, username: user.username, token_version: user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d' });

    res.status(201).json({ token, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/login (supports username OR email)
router.post('/login', (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    let { username, password } = req.body || {};
    const rawId = username ?? req.body?.email;
    const identifier = typeof rawId === 'string' ? rawId.trim() : '';
    password = typeof password === 'string' ? password.trim() : '';

    if (!identifier || !password) {
      return res.status(400).json({ error: 'Username/email and password are required' });
    }

    // Case-insensitive lookup by username OR email
    const user = db.prepare('SELECT * FROM users WHERE LOWER(username) = LOWER(?) OR LOWER(email) = LOWER(?)').get(identifier, identifier);
    if (!user) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const valid = bcrypt.compareSync(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const token = jwt.sign({ id: user.id, username: user.username, token_version: user.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d' });

    res.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        email: user.email || null,
        created_at: user.created_at
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/auth/me — verify token and return current user
router.get('/me', authMiddleware, (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    const user = db.prepare('SELECT id, username, email, created_at FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(401).json({ error: 'User not found' });
    res.json({ user });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/change-password (Authenticated)
router.post('/change-password', authMiddleware, (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const { current_password, new_password } = req.body || {};
    if (typeof current_password !== 'string' || typeof new_password !== 'string' || !current_password.trim() || !new_password.trim()) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }
    const cleanCurrent = current_password.trim();
    const cleanNew = new_password.trim();
    if (cleanNew.length < 4) {
      return res.status(400).json({ error: 'New password must be at least 4 characters long' });
    }

    const valid = bcrypt.compareSync(cleanCurrent, user.password_hash);
    if (!valid) {
      return res.status(400).json({ error: 'Current password is incorrect' });
    }

    const newHash = bcrypt.hashSync(cleanNew, 10);
    const nextVersion = (user.token_version ?? 0) + 1;
    db.prepare("UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expiry = NULL, token_version = ? WHERE id = ?").run(newHash, nextVersion, user.id);
    const token = jwt.sign({ id: user.id, username: user.username, token_version: nextVersion }, JWT_SECRET, { expiresIn: '30d' });

    res.json({ success: true, message: 'Password updated successfully', token });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/update-profile (Authenticated: change username or email)
router.post('/update-profile', authMiddleware, (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    let { username, email } = req.body || {};
    if (username !== undefined) {
      if (typeof username !== 'string' || username.trim().length < 2) {
        return res.status(400).json({ error: 'Username must be at least 2 characters long' });
      }
      username = username.trim();
    } else {
      username = user.username;
    }

    if (email !== undefined) {
      if (typeof email !== 'string' || !email.trim()) {
        return res.status(400).json({ error: 'Email cannot be empty' });
      }
      email = email.trim().toLowerCase();
      if (!EMAIL_REGEX.test(email)) {
        return res.status(400).json({ error: 'Please enter a valid email address' });
      }
    } else {
      email = user.email;
    }

    // Check if new username taken by another user
    if (username.toLowerCase() !== user.username.toLowerCase()) {
      const existing = db.prepare('SELECT id FROM users WHERE LOWER(username) = LOWER(?) AND id != ?').get(username, user.id);
      if (existing) return res.status(409).json({ error: 'Username already in use by another account' });
    }

    // Check if new email taken by another user
    if (email && (!user.email || email.toLowerCase() !== user.email.toLowerCase())) {
      const existing = db.prepare('SELECT id FROM users WHERE LOWER(email) = LOWER(?) AND id != ?').get(email, user.id);
      if (existing) return res.status(409).json({ error: 'Email already in use by another account' });
    }

    db.prepare('UPDATE users SET username = ?, email = ? WHERE id = ?').run(username, email || null, user.id);
    const updated = db.prepare('SELECT id, username, email, token_version, created_at FROM users WHERE id = ?').get(user.id);
    const newToken = jwt.sign({ id: updated.id, username: updated.username, token_version: updated.token_version ?? 0 }, JWT_SECRET, { expiresIn: '30d' });

    res.json({
      success: true,
      message: 'Profile updated successfully',
      token: newToken,
      user: { id: updated.id, username: updated.username, email: updated.email, created_at: updated.created_at }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/forgot-password (Public)
router.post('/forgot-password', async (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    const rawId = req.body?.email ?? req.body?.username ?? req.body?.identifier;
    const identifier = typeof rawId === 'string' ? rawId.trim() : '';
    if (!identifier) {
      return res.status(400).json({ error: 'Please enter your registered email or username' });
    }

    const genericSuccess = {
      success: true,
      message: 'If an account with a linked email matches that identifier, password reset instructions have been sent.'
    };

    const user = db.prepare('SELECT * FROM users WHERE LOWER(email) = LOWER(?) OR LOWER(username) = LOWER(?)').get(identifier, identifier);
    if (!user || !user.email) {
      return res.json(genericSuccess);
    }

    // Generate secure 32-byte token valid for 1 hour
    const token = crypto.randomBytes(32).toString('hex');
    const expiry = new Date(Date.now() + 60 * 60 * 1000).toISOString();

    db.prepare('UPDATE users SET reset_token = ?, reset_token_expiry = ? WHERE id = ?').run(token, expiry, user.id);

    const baseUrl = getAppBaseUrl(req);
    const resetUrl = `${baseUrl}/#reset-token=${token}`;

    let emailResult = { sent: false };
    try {
      emailResult = await sendPasswordResetEmail({
        to: user.email,
        username: user.username,
        resetUrl
      });
    } catch (e) {
      console.warn('[Auth] Email dispatch warning:', e.message);
    }

    if (emailResult.sent) {
      return res.json({
        success: true,
        emailSent: true,
        message: 'If an account with a linked email matches that identifier, password reset instructions have been sent.'
      });
    }
    return res.status(503).json({
      success: false,
      emailSent: false,
      error: 'Password reset email could not be sent (SMTP not configured on server).'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /api/auth/reset-password (Public with reset token)
router.post('/reset-password', (req, res) => {
  try {
    const db = getDb();
    ensureUserColumns(db);

    const { token, new_password } = req.body || {};
    if (typeof token !== 'string' || !token.trim()) {
      return res.status(400).json({ error: 'Reset token is required' });
    }
    if (typeof new_password !== 'string' || new_password.trim().length < 4) {
      return res.status(400).json({ error: 'New password must be at least 4 characters long' });
    }

    const user = db.prepare('SELECT * FROM users WHERE reset_token = ?').get(token.trim());
    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired password reset link' });
    }

    if (user.reset_token_expiry && new Date(user.reset_token_expiry) < new Date()) {
      return res.status(400).json({ error: 'This password reset link has expired. Please request a new one.' });
    }

    const newHash = bcrypt.hashSync(new_password.trim(), 10);
    const nextVersion = (user.token_version ?? 0) + 1;
    db.prepare('UPDATE users SET password_hash = ?, reset_token = NULL, reset_token_expiry = NULL, token_version = ? WHERE id = ?').run(newHash, nextVersion, user.id);

    res.json({
      success: true,
      message: 'Password reset successfully! You can now log in with your new password.'
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

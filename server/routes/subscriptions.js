const express = require('express');
const router = express.Router();
const db = require('../db');
const { requireUserId } = require('../middleware/auth');
const { parseFiniteNumber } = require('../utils/finance');
const { takeSnapshot } = require('./snapshots');

const VALID_FREQUENCIES = new Set(['weekly', 'monthly', 'yearly']);

function isValidIsoDate(val) {
  if (typeof val !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(val)) return false;
  const [y, m, d] = val.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function advanceDate(dateStr, frequency) {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (frequency === 'weekly') {
    const dt = new Date(Date.UTC(y, m - 1, d + 7));
    return dt.toISOString().slice(0, 10);
  }
  const addMonths = frequency === 'yearly' ? 12 : 1;
  const targetMonthIndex = (m - 1) + addMonths;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const targetMonth = targetMonthIndex % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

// Get all active subscriptions
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const subs = db.getDb().prepare('SELECT * FROM subscriptions WHERE active = 1 AND user_id = ? ORDER BY next_due_date ASC').all(userId);
    res.json(subs);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Create a new subscription
router.post('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const { name, amount, category, frequency, next_due_date } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanCategory = typeof category === 'string' ? category.trim() : '';
    const parsedAmount = parseFiniteNumber(amount);
    if (!cleanName || !cleanCategory || parsedAmount === null || Number.isNaN(parsedAmount) || parsedAmount <= 0 || !VALID_FREQUENCIES.has(frequency) || !isValidIsoDate(next_due_date)) {
      return res.status(400).json({ error: 'Valid name, category, positive amount, frequency (weekly|monthly|yearly), and YYYY-MM-DD next_due_date are required' });
    }
    const info = db.getDb().prepare(`
      INSERT INTO subscriptions (name, amount, category, frequency, next_due_date, user_id)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(cleanName, parsedAmount, cleanCategory, frequency, next_due_date, userId);
    res.status(201).json({ id: info.lastInsertRowid });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a subscription
router.put('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const { name, amount, category, frequency, next_due_date } = req.body;
    const existing = db.getDb().prepare('SELECT * FROM subscriptions WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Subscription not found' });

    const nextName = name !== undefined ? (typeof name === 'string' ? name.trim() : '') : existing.name;
    const nextCategory = category !== undefined ? (typeof category === 'string' ? category.trim() : '') : existing.category;
    const nextAmount = amount !== undefined ? parseFiniteNumber(amount) : existing.amount;
    const nextFrequency = frequency !== undefined ? frequency : existing.frequency;
    const nextDue = next_due_date !== undefined ? next_due_date : existing.next_due_date;

    if (!nextName || !nextCategory || nextAmount === null || Number.isNaN(nextAmount) || nextAmount <= 0 || !VALID_FREQUENCIES.has(nextFrequency) || !isValidIsoDate(nextDue)) {
      return res.status(400).json({ error: 'Valid name, category, positive amount, frequency, and YYYY-MM-DD next_due_date are required' });
    }

    db.getDb().prepare(`
      UPDATE subscriptions 
      SET name = ?, amount = ?, category = ?, frequency = ?, next_due_date = ?
      WHERE id = ? AND user_id = ?
    `).run(nextName, nextAmount, nextCategory, nextFrequency, nextDue, req.params.id, userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a subscription
router.delete('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const existing = db.getDb().prepare('SELECT * FROM subscriptions WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Subscription not found' });

    db.getDb().prepare('UPDATE subscriptions SET active = 0 WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Process due subscriptions (Auto-inject into cashflow period-by-period up to today)
router.post('/process', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const today = new Date().toISOString().slice(0, 10);
    const database = db.getDb();
    const dueSubs = database.prepare(`
      SELECT * FROM subscriptions 
      WHERE active = 1 AND date(next_due_date) <= date(?) AND user_id = ?
    `).all(today, userId);

    let injectedCount = 0;

    const injectTx = database.transaction((subs) => {
      const insertStmt = database.prepare(`
        INSERT INTO cashflow (type, amount, category, date, description, is_recurring, frequency, adjust_balance, user_id) 
        VALUES ('expense', ?, ?, ?, ?, 1, ?, 0, ?)
      `);
      const updateStmt = database.prepare('UPDATE subscriptions SET next_due_date = ? WHERE id = ? AND user_id = ?');

      for (const sub of subs) {
        let cursor = String(sub.next_due_date || '').slice(0, 10);
        if (!isValidIsoDate(cursor)) continue;
        const freq = VALID_FREQUENCIES.has(sub.frequency) ? sub.frequency : 'monthly';
        let iterations = 0;
        while (cursor <= today && iterations < 120) {
          insertStmt.run(sub.amount, sub.category, cursor, `Auto-paid: ${sub.name}`, freq, userId);
          cursor = advanceDate(cursor, freq);
          injectedCount++;
          iterations++;
        }
        updateStmt.run(cursor, sub.id, userId);
      }
    });

    injectTx(dueSubs);
    if (injectedCount > 0) {
      await takeSnapshot(userId);
    }
    res.json({ success: true, processed: injectedCount });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

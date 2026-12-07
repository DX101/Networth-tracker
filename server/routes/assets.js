const express = require('express');
const router = express.Router();
const { getDb, ensureInsuranceTable, ensureCashflowColumns } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { parseFiniteNumber } = require('../utils/finance');
const { takeSnapshot } = require('./snapshots');

// GET all assets
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const assets = db.prepare('SELECT * FROM assets WHERE user_id = ? ORDER BY date_added DESC').all(userId);
    res.json(assets);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single asset
router.get('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!asset) return res.status(404).json({ error: 'Asset not found' });
    res.json(asset);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create asset
router.post('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { name, category, current_value, currency, date_added, notes } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanCategory = typeof category === 'string' ? category.trim() : '';
    if (!cleanName) return res.status(400).json({ error: 'Asset name is required' });
    if (!cleanCategory) return res.status(400).json({ error: 'Asset category is required' });

    const parsedValue = parseFiniteNumber(current_value === undefined || current_value === '' || current_value === null ? 0 : current_value);
    if (Number.isNaN(parsedValue) || parsedValue < 0) {
      return res.status(400).json({ error: 'Asset value must be a non-negative number' });
    }

    const stmt = db.prepare(
      'INSERT INTO assets (name, category, current_value, currency, date_added, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const result = stmt.run(
      cleanName,
      cleanCategory,
      parsedValue,
      currency || null,
      date_added || new Date().toISOString().slice(0, 10),
      notes ? String(notes) : '',
      userId
    );
    await takeSnapshot(userId);
    const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, userId)
      || db.prepare('SELECT * FROM assets WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId)
      || { id: result.lastInsertRowid, name: cleanName, category: cleanCategory, current_value: parsedValue, user_id: userId };
    res.status(201).json(asset);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update asset
router.put('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { name, category, current_value, currency, date_added, notes } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Asset name cannot be empty' });
    if (category !== undefined && (typeof category !== 'string' || !category.trim())) return res.status(400).json({ error: 'Asset category cannot be empty' });
    const existing = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Asset not found' });

    const parsedValue = current_value !== undefined ? parseFiniteNumber(current_value === '' || current_value === null ? 0 : current_value) : existing.current_value;
    if (Number.isNaN(parsedValue) || parsedValue < 0) {
      return res.status(400).json({ error: 'Asset value must be a non-negative number' });
    }

    const stmt = db.prepare(
      "UPDATE assets SET name=?, category=?, current_value=?, currency=?, date_added=?, notes=?, updated_at=datetime('now') WHERE id=? AND user_id=?"
    );
    stmt.run(
      name !== undefined ? name.trim() : existing.name,
      category !== undefined ? category.trim() : existing.category,
      parsedValue,
      currency !== undefined ? (currency || null) : existing.currency,
      date_added ?? existing.date_added,
      notes !== undefined ? String(notes ?? '') : existing.notes,
      req.params.id,
      userId
    );
    await takeSnapshot(userId);
    const asset = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json(asset);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE asset and detach references cleanly
router.delete('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    ensureCashflowColumns(db);
    const existing = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Asset not found' });

    db.transaction(() => {
      db.prepare('UPDATE goals SET linked_asset_id = NULL WHERE linked_asset_id = ? AND user_id = ?').run(req.params.id, userId);
      db.prepare('UPDATE insurance SET account_id = NULL WHERE account_id = ? AND user_id = ?').run(req.params.id, userId);
      db.prepare('UPDATE cashflow SET account_id = NULL WHERE account_id = ? AND user_id = ?').run(req.params.id, userId);
      db.prepare('UPDATE cashflow SET to_account_id = NULL WHERE to_account_id = ? AND user_id = ?').run(req.params.id, userId);
      try {
        const invCols = db.prepare('PRAGMA table_info(investments)').all().map(c => c.name);
        if (invCols.includes('source_account_id')) {
          db.prepare("UPDATE investments SET source_account_id = NULL, source_account_name = '' WHERE source_account_id = ? AND user_id = ?").run(req.params.id, userId);
        }
        if (invCols.includes('receiving_account_id')) {
          db.prepare("UPDATE investments SET receiving_account_id = NULL, receiving_account_name = '' WHERE receiving_account_id = ? AND user_id = ?").run(req.params.id, userId);
        }
      } catch (e) {}
      db.prepare('DELETE FROM assets WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    })();

    await takeSnapshot(userId);
    res.json({ message: 'Asset deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

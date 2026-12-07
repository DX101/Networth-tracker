const express = require('express');
const router = express.Router();
const { getDb } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency, getOwnedAsset, parseFiniteNumber } = require('../utils/finance');

// GET all goals, with contributions
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const goals = db.prepare('SELECT * FROM goals WHERE user_id = ? ORDER BY target_date ASC, created_at DESC').all(userId);
    
    // For each goal, if it's linked to an asset, dynamically compute current_amount in user base currency
    for (const goal of goals) {
      if (goal.linked_asset_id) {
        const asset = db.prepare('SELECT current_value, currency FROM assets WHERE id = ? AND user_id = ?').get(goal.linked_asset_id, userId);
        if (asset) {
          goal.current_amount = Math.round(convertCurrency(asset.current_value, asset.currency, baseCur, rates, baseCur) * 100) / 100;
        }
      }
      
      const contributions = db.prepare('SELECT * FROM goal_contributions WHERE goal_id = ? AND user_id = ? ORDER BY date DESC').all(goal.id, userId);
      goal.contributions = contributions;
    }

    res.json(goals);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST new goal
router.post('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { name, target_amount, current_amount = 0, target_date = null, color = null, icon = null, linked_asset_id = null } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    if (!cleanName) return res.status(400).json({ error: 'Goal name is required' });

    const parsedTarget = parseFiniteNumber(target_amount);
    const parsedCurrent = parseFiniteNumber(current_amount === '' || current_amount === null ? 0 : current_amount);
    if (parsedTarget === null || Number.isNaN(parsedTarget) || parsedTarget <= 0) {
      return res.status(400).json({ error: 'Target amount must be a positive number' });
    }
    if (parsedCurrent === null || Number.isNaN(parsedCurrent) || parsedCurrent < 0) {
      return res.status(400).json({ error: 'Current amount must be a non-negative number' });
    }

    let validLinkedAssetId = null;
    if (linked_asset_id !== undefined && linked_asset_id !== null && linked_asset_id !== '') {
      const asset = getOwnedAsset(db, linked_asset_id, userId);
      if (!asset) return res.status(404).json({ error: 'Linked asset not found' });
      validLinkedAssetId = asset.id;
    }

    const stmt = db.prepare(
      'INSERT INTO goals (name, target_amount, current_amount, target_date, color, icon, linked_asset_id, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const info = stmt.run(cleanName, parsedTarget, parsedCurrent, target_date || null, color || null, icon || null, validLinkedAssetId, userId);
    
    const newGoal = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(info.lastInsertRowid, userId);
    res.status(201).json(newGoal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update goal
router.put('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { name, target_amount, current_amount, target_date, color, icon, linked_asset_id } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Goal name cannot be empty' });
    
    const existing = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Goal not found' });

    const nextTarget = target_amount !== undefined ? parseFiniteNumber(target_amount) : existing.target_amount;
    const nextCurrent = current_amount !== undefined ? parseFiniteNumber(current_amount === '' || current_amount === null ? 0 : current_amount) : existing.current_amount;
    if (nextTarget === null || Number.isNaN(nextTarget) || nextTarget <= 0) {
      return res.status(400).json({ error: 'Target amount must be a positive number' });
    }
    if (nextCurrent === null || Number.isNaN(nextCurrent) || nextCurrent < 0) {
      return res.status(400).json({ error: 'Current amount must be a non-negative number' });
    }

    let nextLinkedId = existing.linked_asset_id;
    if (linked_asset_id !== undefined) {
      if (linked_asset_id === null || linked_asset_id === '') {
        nextLinkedId = null;
      } else {
        const asset = getOwnedAsset(db, linked_asset_id, userId);
        if (!asset) return res.status(404).json({ error: 'Linked asset not found' });
        nextLinkedId = asset.id;
      }
    }

    const stmt = db.prepare(
      'UPDATE goals SET name=?, target_amount=?, current_amount=?, target_date=?, color=?, icon=?, linked_asset_id=? WHERE id=? AND user_id=?'
    );
    stmt.run(
      name !== undefined ? name.trim() : existing.name,
      nextTarget,
      nextCurrent,
      target_date !== undefined ? (target_date || null) : existing.target_date,
      color !== undefined ? (color || null) : existing.color,
      icon !== undefined ? (icon || null) : existing.icon,
      nextLinkedId,
      req.params.id,
      userId
    );
    
    const updated = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json(updated);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE goal
router.delete('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const existing = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Goal not found' });
    db.transaction(() => {
      db.prepare('DELETE FROM goal_contributions WHERE goal_id = ? AND user_id = ?').run(req.params.id, userId);
      db.prepare('DELETE FROM goals WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    })();
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST contribute to goal
router.post('/:id/contribute', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const goal_id = req.params.id;
    const { amount, date, notes } = req.body;
    const parsedAmount = parseFiniteNumber(amount);
    if (parsedAmount === null || Number.isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Contribution amount must be a positive number' });
    }

    const goal = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(goal_id, userId);
    if (!goal) return res.status(404).json({ error: 'Goal not found' });
    if (goal.linked_asset_id) return res.status(400).json({ error: 'Cannot manually contribute to a goal linked to an asset' });

    const contribDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const newAmount = (Number(goal.current_amount) || 0) + parsedAmount;

    db.transaction(() => {
      db.prepare('INSERT INTO goal_contributions (goal_id, amount, date, notes, user_id) VALUES (?, ?, ?, ?, ?)')
        .run(goal_id, parsedAmount, contribDate, notes ? String(notes) : '', userId);
      db.prepare('UPDATE goals SET current_amount = ? WHERE id = ? AND user_id = ?')
        .run(newAmount, goal_id, userId);
    })();
    
    const updatedGoal = db.prepare('SELECT * FROM goals WHERE id = ? AND user_id = ?').get(goal_id, userId);
    res.json(updatedGoal);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

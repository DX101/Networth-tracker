const express = require('express');
const router = express.Router();
const { getDb, ensureCashflowColumns } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency, getOwnedAsset, parseFiniteNumber } = require('../utils/finance');
const { takeSnapshot } = require('./snapshots');

const VALID_TYPES = new Set(['income', 'expense', 'transfer']);

function isValidIsoDate(val) {
  return typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim());
}

// Adjust asset balance, converting base-currency cashflow amount to the asset's currency
function adjustAssetBalanceConverted(db, assetId, deltaInBaseCurrency, userId, baseCur, rates) {
  if (!assetId || !deltaInBaseCurrency || Number.isNaN(deltaInBaseCurrency)) return;
  const asset = db.prepare('SELECT id, currency FROM assets WHERE id = ? AND user_id = ?').get(assetId, userId);
  if (!asset) return;
  const assetCur = asset.currency || baseCur;
  const deltaInAssetCur = convertCurrency(deltaInBaseCurrency, baseCur, assetCur, rates, baseCur);
  db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
    .run(Number(deltaInAssetCur), assetId, userId);
}

// GET all cashflow entries with account details
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const { type, category, month, year, account_id } = req.query;

    let query = `
      SELECT c.*, 
             a1.name AS account_name, 
             a2.name AS to_account_name 
      FROM cashflow c
      LEFT JOIN assets a1 ON c.account_id = a1.id AND a1.user_id = c.user_id
      LEFT JOIN assets a2 ON c.to_account_id = a2.id AND a2.user_id = c.user_id
      WHERE c.user_id = ?
    `;
    const params = [userId];

    if (type) { query += ' AND c.type = ?'; params.push(type); }
    if (category) { query += ' AND c.category = ?'; params.push(category); }
    if (month) { query += " AND strftime('%m', c.date) = ?"; params.push(String(month).padStart(2, '0')); }
    if (year) { query += " AND strftime('%Y', c.date) = ?"; params.push(String(year)); }
    if (account_id) {
      query += ' AND (c.account_id = ? OR c.to_account_id = ?)';
      params.push(account_id, account_id);
    }

    query += ' ORDER BY c.date DESC, c.id DESC';
    const items = db.prepare(query).all(...params);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET summary for a month (placed before /:id to avoid routing ambiguity)
router.get('/summary/:year/:month', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const yNum = Number(req.params.year);
    const mNum = Number(req.params.month);
    if (!Number.isInteger(yNum) || !Number.isInteger(mNum) || mNum < 1 || mNum > 12) {
      return res.status(400).json({ error: 'Valid year and month (1-12) are required' });
    }
    const m = String(mNum).padStart(2, '0');
    const y = String(yNum);

    const income = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='income' AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id=?"
    ).get(y, m, userId);

    const expenses = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='expense' AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id=?"
    ).get(y, m, userId);

    const transfers = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='transfer' AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id=?"
    ).get(y, m, userId);

    res.json({
      year: yNum, month: mNum,
      total_income: income.total,
      total_expenses: expenses.total,
      total_transfers: transfers.total,
      net_cashflow: income.total - expenses.total,
      savings_rate: income.total > 0 ? ((income.total - expenses.total) / income.total * 100) : 0
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET account statement / passbook
router.get('/account/:id/statement', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const assetId = req.params.id;

    const account = db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(assetId, userId);
    if (!account) return res.status(404).json({ error: 'Account/Asset not found' });

    const rawRows = db.prepare(`
      SELECT c.*, 
             a1.name AS account_name, 
             a2.name AS to_account_name 
      FROM cashflow c
      LEFT JOIN assets a1 ON c.account_id = a1.id AND a1.user_id = c.user_id
      LEFT JOIN assets a2 ON c.to_account_id = a2.id AND a2.user_id = c.user_id
      WHERE (c.account_id = ? OR c.to_account_id = ?) AND c.user_id = ?
      ORDER BY c.date ASC, c.id ASC
    `).all(assetId, assetId, userId);

    let totalInflow = 0;
    let totalOutflow = 0;

    const transactions = rawRows.map(tx => {
      let direction = 'inflow';
      let descriptionLabel = tx.description || tx.category;

      if (tx.type === 'expense') {
        direction = 'outflow';
        totalOutflow += tx.amount;
      } else if (tx.type === 'income') {
        direction = 'inflow';
        totalInflow += tx.amount;
      } else if (tx.type === 'transfer') {
        if (Number(tx.account_id) === Number(assetId)) {
          direction = 'outflow';
          totalOutflow += tx.amount;
          descriptionLabel = `Transfer to ${tx.to_account_name || 'Account'} (${tx.description || 'Fund Transfer'})`;
        } else {
          direction = 'inflow';
          totalInflow += tx.amount;
          descriptionLabel = `Transfer from ${tx.account_name || 'Account'} (${tx.description || 'Fund Transfer'})`;
        }
      }

      return {
        ...tx,
        direction,
        display_label: descriptionLabel
      };
    });

    res.json({
      account,
      total_inflow: totalInflow,
      total_outflow: totalOutflow,
      net_change: totalInflow - totalOutflow,
      transactions: transactions.reverse()
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single entry
router.get('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const item = db.prepare(`
      SELECT c.*, 
             a1.name AS account_name, 
             a2.name AS to_account_name 
      FROM cashflow c
      LEFT JOIN assets a1 ON c.account_id = a1.id AND a1.user_id = c.user_id
      LEFT JOIN assets a2 ON c.to_account_id = a2.id AND a2.user_id = c.user_id
      WHERE c.id = ? AND c.user_id = ?
    `).get(req.params.id, userId);

    if (!item) return res.status(404).json({ error: 'Cashflow entry not found' });
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create
router.post('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const {
      type, amount, category, date, description,
      is_recurring, frequency, account_id, to_account_id, adjust_balance
    } = req.body;

    if (!type || !VALID_TYPES.has(type)) {
      return res.status(400).json({ error: 'Valid cashflow type (income, expense, transfer) is required' });
    }

    const amt = parseFiniteNumber(amount);
    if (amt === null || Number.isNaN(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }

    let cat = typeof category === 'string' ? category.trim() : '';
    if (type === 'transfer' && !cat) cat = 'Transfer';
    if (!cat) return res.status(400).json({ error: 'Category is required' });

    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';

    let srcAsset = null;
    let dstAsset = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      srcAsset = getOwnedAsset(db, account_id, userId);
      if (!srcAsset) return res.status(404).json({ error: 'Selected account not found' });
    }
    if (to_account_id !== undefined && to_account_id !== null && to_account_id !== '') {
      dstAsset = getOwnedAsset(db, to_account_id, userId);
      if (!dstAsset) return res.status(404).json({ error: 'Selected destination account not found' });
    }

    if (type === 'transfer') {
      if (!srcAsset || !dstAsset) {
        return res.status(400).json({ error: 'Both Source and Destination accounts are required for a transfer' });
      }
      if (Number(srcAsset.id) === Number(dstAsset.id)) {
        return res.status(400).json({ error: 'Source and Destination accounts cannot be the same' });
      }
    }

    const txDate = isValidIsoDate(date) ? String(date).trim() : new Date().toISOString().slice(0, 10);
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    const runInsert = db.transaction(() => {
      if (type === 'transfer') {
        if (shouldAdjust) {
          adjustAssetBalanceConverted(db, srcAsset.id, -amt, userId, baseCur, rates);
          adjustAssetBalanceConverted(db, dstAsset.id, amt, userId, baseCur, rates);
        }
      } else if (type === 'expense') {
        if (srcAsset && shouldAdjust) {
          adjustAssetBalanceConverted(db, srcAsset.id, -amt, userId, baseCur, rates);
        }
      } else if (type === 'income') {
        if (srcAsset && shouldAdjust) {
          adjustAssetBalanceConverted(db, srcAsset.id, amt, userId, baseCur, rates);
        }
      }

      const stmt = db.prepare(`
        INSERT INTO cashflow (
          type, amount, category, date, description,
          is_recurring, frequency, account_id, to_account_id, adjust_balance, user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      return stmt.run(
        type, amt, cat, txDate,
        description ? String(description) : '', is_recurring ? 1 : 0, frequency || null,
        srcAsset ? srcAsset.id : null,
        type === 'transfer' && dstAsset ? dstAsset.id : null,
        shouldAdjust ? 1 : 0,
        userId
      );
    });

    const result = runInsert();

    await takeSnapshot(userId);

    const item = db.prepare(`
      SELECT c.*, 
             a1.name AS account_name, 
             a2.name AS to_account_name 
      FROM cashflow c
      LEFT JOIN assets a1 ON c.account_id = a1.id AND a1.user_id = c.user_id
      LEFT JOIN assets a2 ON c.to_account_id = a2.id AND a2.user_id = c.user_id
      WHERE c.id = ? AND c.user_id = ?
    `).get(result.lastInsertRowid, userId);

    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Bulk Import Cashflow (atomic transaction)
router.post('/bulk', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const { transactions } = req.body;
    if (!Array.isArray(transactions) || transactions.length === 0) {
      return res.status(400).json({ error: 'transactions must be a non-empty array' });
    }

    const ownedIds = new Set(db.prepare('SELECT id FROM assets WHERE user_id = ?').all(userId).map(r => Number(r.id)));
    const normalized = [];
    for (let i = 0; i < transactions.length; i++) {
      const tx = transactions[i] || {};
      const type = tx.type && VALID_TYPES.has(tx.type) ? tx.type : 'expense';
      const amt = parseFiniteNumber(tx.amount);
      if (amt === null || Number.isNaN(amt) || amt <= 0) {
        return res.status(400).json({ error: `Row ${i + 1}: amount must be a positive number` });
      }
      const cat = typeof tx.category === 'string' && tx.category.trim() ? tx.category.trim() : (type === 'transfer' ? 'Transfer' : 'Other');
      const txDate = isValidIsoDate(tx.date) ? String(tx.date).trim() : new Date().toISOString().slice(0, 10);
      const accId = tx.account_id && ownedIds.has(Number(tx.account_id)) ? Number(tx.account_id) : null;
      const toAccId = tx.to_account_id && ownedIds.has(Number(tx.to_account_id)) ? Number(tx.to_account_id) : null;
      normalized.push({ type, amt, cat, txDate, description: tx.description ? String(tx.description) : '', accId, toAccId });
    }

    db.transaction(() => {
      const insert = db.prepare(`
        INSERT INTO cashflow (type, amount, category, date, description, account_id, to_account_id, adjust_balance, user_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?)
      `);
      for (const row of normalized) {
        insert.run(row.type, row.amt, row.cat, row.txDate, row.description, row.accId, row.toAccId, userId);
      }
    })();

    await takeSnapshot(userId);
    res.json({ success: true, count: normalized.length });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update
router.put('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const existing = db.prepare('SELECT * FROM cashflow WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Cashflow entry not found' });

    const {
      type, amount, category, date, description,
      is_recurring, frequency, account_id, to_account_id, adjust_balance
    } = req.body;

    const newType = type !== undefined ? type : existing.type;
    if (!VALID_TYPES.has(newType)) {
      return res.status(400).json({ error: 'Valid cashflow type (income, expense, transfer) is required' });
    }

    const newAmount = amount !== undefined ? parseFiniteNumber(amount) : Number(existing.amount);
    if (newAmount === null || Number.isNaN(newAmount) || newAmount <= 0) {
      return res.status(400).json({ error: 'Amount must be a positive number' });
    }

    const newCat = category !== undefined
      ? (typeof category === 'string' && category.trim() ? category.trim() : (newType === 'transfer' ? 'Transfer' : ''))
      : existing.category;
    if (!newCat) return res.status(400).json({ error: 'Category cannot be empty' });

    let newAccountId = existing.account_id;
    if (account_id !== undefined) {
      if (account_id === null || account_id === '') {
        newAccountId = null;
      } else {
        const owned = getOwnedAsset(db, account_id, userId);
        if (!owned) return res.status(404).json({ error: 'Selected account not found' });
        newAccountId = owned.id;
      }
    }

    let newToAccountId = existing.to_account_id;
    if (to_account_id !== undefined) {
      if (to_account_id === null || to_account_id === '') {
        newToAccountId = null;
      } else {
        const owned = getOwnedAsset(db, to_account_id, userId);
        if (!owned) return res.status(404).json({ error: 'Selected destination account not found' });
        newToAccountId = owned.id;
      }
    }
    if (newType !== 'transfer') {
      newToAccountId = null;
    } else {
      if (!newAccountId || !newToAccountId) {
        return res.status(400).json({ error: 'Both Source and Destination accounts are required for a transfer' });
      }
      if (Number(newAccountId) === Number(newToAccountId)) {
        return res.status(400).json({ error: 'Source and Destination accounts cannot be the same' });
      }
    }

    const newDate = date !== undefined ? (isValidIsoDate(date) ? String(date).trim() : null) : existing.date;
    if (!newDate) return res.status(400).json({ error: 'Valid YYYY-MM-DD date is required' });

    const newAdjustBalance = adjust_balance !== undefined ? (adjust_balance ? 1 : 0) : existing.adjust_balance;
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    const runUpdate = db.transaction(() => {
      // 1. Revert previous asset adjustment
      if (existing.adjust_balance) {
        const oldAmt = Number(existing.amount) || 0;
        if (existing.type === 'expense' && existing.account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, oldAmt, userId, baseCur, rates);
        } else if (existing.type === 'income' && existing.account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, -oldAmt, userId, baseCur, rates);
        } else if (existing.type === 'transfer' && existing.account_id && existing.to_account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, oldAmt, userId, baseCur, rates);
          adjustAssetBalanceConverted(db, existing.to_account_id, -oldAmt, userId, baseCur, rates);
        }
      }

      // 2. Apply new asset adjustment
      if (newAdjustBalance) {
        if (newType === 'expense' && newAccountId) {
          adjustAssetBalanceConverted(db, newAccountId, -newAmount, userId, baseCur, rates);
        } else if (newType === 'income' && newAccountId) {
          adjustAssetBalanceConverted(db, newAccountId, newAmount, userId, baseCur, rates);
        } else if (newType === 'transfer' && newAccountId && newToAccountId) {
          adjustAssetBalanceConverted(db, newAccountId, -newAmount, userId, baseCur, rates);
          adjustAssetBalanceConverted(db, newToAccountId, newAmount, userId, baseCur, rates);
        }
      }

      // 3. Update record
      const stmt = db.prepare(`
        UPDATE cashflow SET 
          type = ?, amount = ?, category = ?, date = ?, description = ?,
          is_recurring = ?, frequency = ?, account_id = ?, to_account_id = ?,
          adjust_balance = ?, updated_at = datetime('now')
        WHERE id = ? AND user_id = ?
      `);

      stmt.run(
        newType, newAmount, newCat, newDate,
        description !== undefined ? String(description ?? '') : existing.description,
        is_recurring !== undefined ? (is_recurring ? 1 : 0) : existing.is_recurring,
        frequency !== undefined ? (frequency || null) : existing.frequency,
        newAccountId, newToAccountId, newAdjustBalance,
        req.params.id,
        userId
      );
    });

    runUpdate();

    await takeSnapshot(userId);

    const item = db.prepare(`
      SELECT c.*, 
             a1.name AS account_name, 
             a2.name AS to_account_name 
      FROM cashflow c
      LEFT JOIN assets a1 ON c.account_id = a1.id AND a1.user_id = c.user_id
      LEFT JOIN assets a2 ON c.to_account_id = a2.id AND a2.user_id = c.user_id
      WHERE c.id = ? AND c.user_id = ?
    `).get(req.params.id, userId);

    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE
router.delete('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureCashflowColumns(db);
    const existing = db.prepare('SELECT * FROM cashflow WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Cashflow entry not found' });
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    const runDelete = db.transaction(() => {
      if (existing.adjust_balance) {
        const amt = Number(existing.amount) || 0;
        if (existing.type === 'expense' && existing.account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, amt, userId, baseCur, rates);
        } else if (existing.type === 'income' && existing.account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, -amt, userId, baseCur, rates);
        } else if (existing.type === 'transfer' && existing.account_id && existing.to_account_id) {
          adjustAssetBalanceConverted(db, existing.account_id, amt, userId, baseCur, rates);
          adjustAssetBalanceConverted(db, existing.to_account_id, -amt, userId, baseCur, rates);
        }
      }

      db.prepare('DELETE FROM cashflow WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    });

    runDelete();
    await takeSnapshot(userId);
    res.json({ message: 'Cashflow entry deleted and balance reversed' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

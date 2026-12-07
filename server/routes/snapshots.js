const express = require('express');
const router = express.Router();
const { getDb, ensureSnapshotColumns } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency } = require('../utils/finance');

// Helper function to calculate and store a snapshot for a user
async function takeSnapshot(userIdOrManual = 1, isManualParam = false) {
  let userId = 1;
  let isManual = false;
  if (typeof userIdOrManual === 'boolean') {
    isManual = userIdOrManual;
    userId = 1;
  } else {
    userId = Number(userIdOrManual) || 1;
    isManual = Boolean(isManualParam);
  }

  try {
    const db = getDb();
    ensureSnapshotColumns(db);

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    const assets = db.prepare('SELECT current_value, currency FROM assets WHERE user_id = ?').all(userId);
    let directAssets = 0;
    for (const a of assets) directAssets += convertCurrency(a.current_value, a.currency, baseCur, rates, baseCur);

    const liabilities = db.prepare('SELECT current_value, currency FROM liabilities WHERE user_id = ?').all(userId);
    let liabilitiesTotal = 0;
    for (const l of liabilities) liabilitiesTotal += convertCurrency(l.current_value, l.currency, baseCur, rates, baseCur);

    const investments = db.prepare('SELECT current_price, buy_price, quantity, currency FROM investments WHERE user_id = ?').all(userId);
    let investmentValue = 0;
    let investmentCost = 0;
    for (const inv of investments) {
      investmentValue += convertCurrency((inv.current_price || 0) * (inv.quantity || 0), inv.currency, baseCur, rates, baseCur);
      investmentCost += convertCurrency((inv.buy_price || 0) * (inv.quantity || 0), inv.currency, baseCur, rates, baseCur);
    }
    const investmentPnl = investmentValue - investmentCost;

    let insuranceCashValue = 0;
    try {
      const insRow = db.prepare("SELECT COALESCE(SUM(cash_value), 0) as total FROM insurance WHERE status='active' AND user_id = ?").get(userId);
      if (insRow) insuranceCashValue = Number(insRow.total) || 0;
    } catch (e) {}

    // Align month calculation with SQLite datetime('now') UTC clock
    const utcToday = new Date().toISOString().slice(0, 10);
    const year = utcToday.slice(0, 4);
    const month = utcToday.slice(5, 7);

    const incomeTotal = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='income' AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id = ?"
    ).get(year, month, userId);

    const expenseTotal = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='expense' AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id = ?"
    ).get(year, month, userId);

    // Only unadjusted cashflow entries adjust net worth, since adjust_balance=1 entries already updated account balances
    const unadjIncome = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='income' AND (adjust_balance = 0 OR adjust_balance IS NULL) AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id = ?"
    ).get(year, month, userId);

    const unadjExpense = db.prepare(
      "SELECT COALESCE(SUM(amount), 0) as total FROM cashflow WHERE type='expense' AND (adjust_balance = 0 OR adjust_balance IS NULL) AND strftime('%Y', date)=? AND strftime('%m', date)=? AND user_id = ?"
    ).get(year, month, userId);

    const totalAssetsWithInvestments = directAssets + investmentValue + insuranceCashValue;
    const unadjustedNetCashflow = (unadjIncome?.total || 0) - (unadjExpense?.total || 0);
    const netWorth = totalAssetsWithInvestments - liabilitiesTotal + unadjustedNetCashflow;

    const stmt = db.prepare(
      `INSERT INTO snapshots (direct_assets, total_assets, total_liabilities, net_worth, investment_value, investment_pnl,
       monthly_income, monthly_expenses, is_manual, snapshot_date, user_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), ?)`
    );
    stmt.run(
      directAssets, totalAssetsWithInvestments, liabilitiesTotal, netWorth,
      investmentValue, investmentPnl,
      incomeTotal?.total || 0, expenseTotal?.total || 0,
      isManual ? 1 : 0,
      userId
    );
  } catch (err) {
    console.error('Snapshot error:', err.message);
  }
}

// GET all snapshots with optional date filtering
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureSnapshotColumns(db);
    const { period } = req.query; // 'daily', 'weekly', 'monthly', 'yearly', or 'all'
    let query = 'SELECT * FROM snapshots WHERE user_id = ?';
    const params = [userId];

    if (period === 'daily') {
      query += " AND snapshot_date >= datetime('now', '-30 days')";
    } else if (period === 'weekly') {
      query += " AND snapshot_date >= datetime('now', '-90 days')";
    } else if (period === 'monthly') {
      query += " AND snapshot_date >= datetime('now', '-12 months')";
    } else if (period === 'yearly') {
      query += " AND snapshot_date >= datetime('now', '-5 years')";
    }

    query += ' ORDER BY snapshot_date ASC';
    const items = db.prepare(query).all(...params).map((snapshot) => ({
      ...snapshot,
      direct_assets: snapshot.direct_assets !== null && snapshot.direct_assets !== undefined
        ? Number(snapshot.direct_assets)
        : Math.max(Number(snapshot.total_assets || 0) - Number(snapshot.investment_value || 0), 0)
    }));
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST manual snapshot
router.post('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    await takeSnapshot(userId, true);
    const db = getDb();
    ensureSnapshotColumns(db);
    const latest = db.prepare('SELECT * FROM snapshots WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
    res.status(201).json(latest);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET latest snapshot
router.get('/latest', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureSnapshotColumns(db);
    const latest = db.prepare('SELECT * FROM snapshots WHERE user_id = ? ORDER BY id DESC LIMIT 1').get(userId);
    if (!latest) return res.json(null);

    // Get previous for change calculation
    const prev = db.prepare('SELECT * FROM snapshots WHERE id < ? AND user_id = ? ORDER BY id DESC LIMIT 1').get(latest.id, userId);

    res.json({
      ...latest,
      prev_net_worth: prev ? prev.net_worth : latest.net_worth,
      net_worth_change: prev ? latest.net_worth - prev.net_worth : 0
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE snapshot
router.delete('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const existing = db.prepare('SELECT * FROM snapshots WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Snapshot not found' });
    db.prepare('DELETE FROM snapshots WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    res.json({ message: 'Snapshot deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
module.exports.takeSnapshot = takeSnapshot;

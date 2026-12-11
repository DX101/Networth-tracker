const express = require('express');
const router = express.Router();
const { getDb } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency, getOwnedAsset, parseFiniteNumber } = require('../utils/finance');
const { takeSnapshot } = require('./snapshots');

// GET all liabilities
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const items = db.prepare('SELECT * FROM liabilities WHERE user_id = ? ORDER BY date_added DESC').all(userId);
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single
router.get('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const item = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Liability not found' });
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
    const { name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes } = req.body;
    const cleanName = typeof name === 'string' ? name.trim() : '';
    const cleanCategory = typeof category === 'string' ? category.trim() : '';
    if (!cleanName) return res.status(400).json({ error: 'Liability name is required' });
    if (!cleanCategory) return res.status(400).json({ error: 'Liability category is required' });

    const parsedValue = parseFiniteNumber(current_value === undefined || current_value === '' || current_value === null ? 0 : current_value);
    const parsedRate = parseFiniteNumber(interest_rate);
    const parsedMinPay = parseFiniteNumber(minimum_payment);
    const parsedTotalEmis = parseFiniteNumber(total_emis);
    const parsedRemEmis = parseFiniteNumber(remaining_emis);
    const parsedEmiDay = parseFiniteNumber(emi_day);
    if (Number.isNaN(parsedValue) || parsedValue < 0) return res.status(400).json({ error: 'Current balance must be a non-negative number' });
    if (Number.isNaN(parsedRate) || (parsedRate !== null && parsedRate < 0)) return res.status(400).json({ error: 'Interest rate must be a non-negative number' });
    if (Number.isNaN(parsedMinPay) || (parsedMinPay !== null && parsedMinPay < 0)) return res.status(400).json({ error: 'Minimum payment must be a non-negative number' });
    if (Number.isNaN(parsedTotalEmis) || (parsedTotalEmis !== null && parsedTotalEmis < 0)) return res.status(400).json({ error: 'Total EMIs must be a non-negative number' });
    if (Number.isNaN(parsedRemEmis) || (parsedRemEmis !== null && parsedRemEmis < 0)) return res.status(400).json({ error: 'Remaining EMIs must be a non-negative number' });
    if (Number.isNaN(parsedEmiDay) || (parsedEmiDay !== null && (parsedEmiDay < 1 || parsedEmiDay > 31))) return res.status(400).json({ error: 'EMI day must be between 1 and 31' });

    const stmt = db.prepare(
      'INSERT INTO liabilities (name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const result = stmt.run(
      cleanName,
      cleanCategory,
      parsedValue,
      currency || null,
      parsedRate,
      parsedMinPay,
      parsedTotalEmis !== null ? Math.round(parsedTotalEmis) : null,
      parsedRemEmis !== null ? Math.round(parsedRemEmis) : null,
      maturity_date || null,
      parsedEmiDay !== null ? Math.round(parsedEmiDay) : null,
      date_added || new Date().toISOString().slice(0, 10),
      notes ? String(notes) : '',
      userId
    );
    await takeSnapshot(userId);
    const item = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, userId);
    res.status(201).json(item);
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
    const { name, category, current_value, currency, interest_rate, minimum_payment, total_emis, remaining_emis, maturity_date, emi_day, date_added, notes } = req.body;
    if (name !== undefined && (typeof name !== 'string' || !name.trim())) return res.status(400).json({ error: 'Liability name cannot be empty' });
    if (category !== undefined && (typeof category !== 'string' || !category.trim())) return res.status(400).json({ error: 'Liability category cannot be empty' });
    const existing = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Liability not found' });

    const parsedValue = current_value !== undefined ? parseFiniteNumber(current_value === '' || current_value === null ? 0 : current_value) : existing.current_value;
    const parsedRate = interest_rate !== undefined ? parseFiniteNumber(interest_rate) : existing.interest_rate;
    const parsedMinPay = minimum_payment !== undefined ? parseFiniteNumber(minimum_payment) : existing.minimum_payment;
    const parsedTotalEmis = total_emis !== undefined ? parseFiniteNumber(total_emis) : existing.total_emis;
    const parsedRemEmis = remaining_emis !== undefined ? parseFiniteNumber(remaining_emis) : existing.remaining_emis;
    const parsedEmiDay = emi_day !== undefined ? parseFiniteNumber(emi_day) : existing.emi_day;
    if (Number.isNaN(parsedValue) || parsedValue < 0) return res.status(400).json({ error: 'Current balance must be a non-negative number' });
    if (Number.isNaN(parsedRate) || (parsedRate !== null && parsedRate < 0)) return res.status(400).json({ error: 'Interest rate must be a non-negative number' });
    if (Number.isNaN(parsedMinPay) || (parsedMinPay !== null && parsedMinPay < 0)) return res.status(400).json({ error: 'Minimum payment must be a non-negative number' });
    if (Number.isNaN(parsedTotalEmis) || (parsedTotalEmis !== null && parsedTotalEmis < 0)) return res.status(400).json({ error: 'Total EMIs must be a non-negative number' });
    if (Number.isNaN(parsedRemEmis) || (parsedRemEmis !== null && parsedRemEmis < 0)) return res.status(400).json({ error: 'Remaining EMIs must be a non-negative number' });
    if (Number.isNaN(parsedEmiDay) || (parsedEmiDay !== null && (parsedEmiDay < 1 || parsedEmiDay > 31))) return res.status(400).json({ error: 'EMI day must be between 1 and 31' });

    const stmt = db.prepare(
      "UPDATE liabilities SET name=?, category=?, current_value=?, currency=?, interest_rate=?, minimum_payment=?, total_emis=?, remaining_emis=?, maturity_date=?, emi_day=?, date_added=?, notes=?, updated_at=datetime('now') WHERE id=? AND user_id=?"
    );
    stmt.run(
      name !== undefined ? name.trim() : existing.name,
      category !== undefined ? category.trim() : existing.category,
      parsedValue,
      currency !== undefined ? (currency || null) : existing.currency,
      parsedRate,
      parsedMinPay,
      parsedTotalEmis !== null ? Math.round(parsedTotalEmis) : null,
      parsedRemEmis !== null ? Math.round(parsedRemEmis) : null,
      maturity_date !== undefined ? (maturity_date || null) : existing.maturity_date,
      parsedEmiDay !== null ? Math.round(parsedEmiDay) : null,
      date_added ?? existing.date_added,
      notes !== undefined ? String(notes ?? '') : existing.notes,
      req.params.id,
      userId
    );
    await takeSnapshot(userId);
    const item = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST pay-emi: confirms an EMI payment, calculates interest/principal, deducts balance & remaining EMIs, and logs cashflow
router.post('/:id/pay-emi', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const existing = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Liability not found' });

    const { amount, date, syncCashflow, account_id, principal_only } = req.body;
    const rawAmount = amount !== undefined && amount !== null && amount !== '' ? amount : existing.minimum_payment;
    const payment = parseFiniteNumber(rawAmount);
    if (payment === null || Number.isNaN(payment) || payment <= 0) {
      return res.status(400).json({ error: 'Payment amount must be greater than 0' });
    }

    let payAccount = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      payAccount = getOwnedAsset(db, account_id, userId);
      if (!payAccount) return res.status(404).json({ error: 'Selected payment account not found' });
    }

    const balance = Number(existing.current_value) || 0;
    const rate = principal_only ? 0 : (Number(existing.interest_rate) || 0);
    const monthlyInterest = Math.round((balance * (rate / 100 / 12)) * 100) / 100;
    const principalPaid = Math.max(0, Math.round((payment - monthlyInterest) * 100) / 100);
    const newBalance = Math.max(0, Math.round((balance - principalPaid) * 100) / 100);

    let newRemaining = existing.remaining_emis;
    if (newBalance === 0) {
      newRemaining = 0;
    } else if (newRemaining !== null && newRemaining !== undefined) {
      newRemaining = Math.max(0, Number(newRemaining) - 1);
    }

    const paymentDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const liabilityCur = existing.currency || baseCur;
    const cashflowAmount = Math.round(convertCurrency(payment, liabilityCur, baseCur, rates, baseCur) * 100) / 100;

    db.transaction(() => {
      db.prepare(
        "UPDATE liabilities SET current_value=?, remaining_emis=?, updated_at=datetime('now') WHERE id=? AND user_id=?"
      ).run(newBalance, newRemaining, req.params.id, userId);

      let didAdjustAccount = 0;
      if (payAccount) {
        const deductAmt = convertCurrency(payment, liabilityCur, payAccount.currency || baseCur, rates, baseCur);
        db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(deductAmt, payAccount.id, userId);
        didAdjustAccount = 1;
      }

      if (syncCashflow !== false) {
        db.prepare(
          'INSERT INTO cashflow (type, category, description, amount, date, account_id, adjust_balance, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('expense', 'EMI/Loan Payments', `EMI Payment - ${existing.name}`, cashflowAmount, paymentDate, payAccount ? payAccount.id : null, didAdjustAccount, userId);
      }
    })();

    await takeSnapshot(userId);

    const updated = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json({
      success: true,
      liability: updated,
      breakdown: {
        payment,
        monthlyInterest,
        principalPaid,
        newBalance,
        remaining_emis: newRemaining
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST foreclose: pays off remaining loan balance in full (or partial settlement) and closes the loan
router.post('/:id/foreclose', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const existing = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Liability not found' });

    const { amount, charges, date, syncCashflow, notes, account_id } = req.body;
    const balance = Number(existing.current_value) || 0;
    const payoffAmount = amount !== undefined && amount !== '' && amount !== null ? parseFiniteNumber(amount) : balance;
    const extraCharges = charges !== undefined && charges !== '' && charges !== null ? parseFiniteNumber(charges) : 0;
    if (payoffAmount === null || Number.isNaN(payoffAmount) || payoffAmount < 0) {
      return res.status(400).json({ error: 'Payoff amount must be a non-negative number' });
    }
    if (extraCharges === null || Number.isNaN(extraCharges) || extraCharges < 0) {
      return res.status(400).json({ error: 'Foreclosure charges must be a non-negative number' });
    }

    let payAccount = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      payAccount = getOwnedAsset(db, account_id, userId);
      if (!payAccount) return res.status(404).json({ error: 'Selected payment account not found' });
    }

    const totalPaid = payoffAmount + extraCharges;
    const payoffDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const liabilityCur = existing.currency || baseCur;
    const cashflowAmount = Math.round(convertCurrency(totalPaid, liabilityCur, baseCur, rates, baseCur) * 100) / 100;

    const customNote = notes && String(notes).trim() ? ` - ${String(notes).trim()}` : '';
    const closeNote = (existing.notes ? existing.notes + ' | ' : '') + `Foreclosed on ${payoffDate} for ${payoffAmount} ${liabilityCur}` + (extraCharges > 0 ? ` (Charges: ${extraCharges})` : '') + customNote;

    db.transaction(() => {
      db.prepare(
        "UPDATE liabilities SET current_value=0, remaining_emis=0, notes=?, updated_at=datetime('now') WHERE id=? AND user_id=?"
      ).run(closeNote, req.params.id, userId);

      let didAdjustAccount = 0;
      if (payAccount && totalPaid > 0) {
        const deductAmt = convertCurrency(totalPaid, liabilityCur, payAccount.currency || baseCur, rates, baseCur);
        db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(deductAmt, payAccount.id, userId);
        didAdjustAccount = 1;
      }

      if (syncCashflow !== false && totalPaid > 0) {
        db.prepare(
          'INSERT INTO cashflow (type, category, description, amount, date, account_id, adjust_balance, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run('expense', 'EMI/Loan Payments', `Loan Foreclosure / Settlement - ${existing.name}`, cashflowAmount, payoffDate, payAccount ? payAccount.id : null, didAdjustAccount, userId);
      }
    })();

    await takeSnapshot(userId);

    const updated = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json({ success: true, liability: updated, totalPaid });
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
    const existing = db.prepare('SELECT * FROM liabilities WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Liability not found' });
    db.prepare('DELETE FROM liabilities WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    await takeSnapshot(userId);
    res.json({ message: 'Liability deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

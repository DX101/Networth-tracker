const express = require('express');
const router = express.Router();
const { getDb, ensureInsuranceTable, ensureCashflowColumns } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency, getOwnedAsset, parseFiniteNumber } = require('../utils/finance');
const { takeSnapshot } = require('./snapshots');

function advanceDueDate(currentDateStr, frequency) {
  const iso = typeof currentDateStr === 'string' && /^\d{4}-\d{2}-\d{2}/.test(currentDateStr)
    ? currentDateStr.slice(0, 10)
    : new Date().toISOString().slice(0, 10);
  const [y, m, d] = iso.split('-').map(Number);

  const freq = (frequency || 'annual').toLowerCase();
  if (freq === 'single' || freq === 'one_time') return null;

  let addMonths = 12;
  if (freq === 'semi_annual' || freq === 'half_yearly') addMonths = 6;
  else if (freq === 'quarterly') addMonths = 3;
  else if (freq === 'monthly') addMonths = 1;

  const targetMonthIndex = (m - 1) + addMonths;
  const targetYear = y + Math.floor(targetMonthIndex / 12);
  const targetMonth = targetMonthIndex % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const clampedDay = Math.min(d, lastDay);
  return `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}-${String(clampedDay).padStart(2, '0')}`;
}

// GET all policies
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    const policies = db.prepare(`
      SELECT ins.*, 
             a.name AS account_name 
      FROM insurance ins
      LEFT JOIN assets a ON ins.account_id = a.id AND a.user_id = ins.user_id
      WHERE ins.user_id = ?
      ORDER BY ins.next_due_date ASC, ins.id DESC
    `).all(userId);
    res.json(policies);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single policy
router.get('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    const policy = db.prepare(`
      SELECT ins.*, 
             a.name AS account_name 
      FROM insurance ins
      LEFT JOIN assets a ON ins.account_id = a.id AND a.user_id = ins.user_id
      WHERE ins.id = ? AND ins.user_id = ?
    `).get(req.params.id, userId);

    if (!policy) return res.status(404).json({ error: 'Policy not found' });
    res.json(policy);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create policy
router.post('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    const {
      policy_name, provider, policy_type, policy_number,
      sum_assured, cash_value, premium_amount, premium_frequency,
      next_due_date, start_date, maturity_date, account_id,
      nominee, status, notes,
      policy_term, maturity_payout_option, maturity_amount, vested_bonus, loyalty_addition
    } = req.body;

    const cleanPolicyName = typeof policy_name === 'string' ? policy_name.trim() : '';
    const cleanProvider = typeof provider === 'string' ? provider.trim() : '';
    if (!cleanPolicyName) return res.status(400).json({ error: 'Policy name is required' });
    if (!cleanProvider) return res.status(400).json({ error: 'Insurance provider is required' });

    const parsedSumAssured = parseFiniteNumber(sum_assured === undefined || sum_assured === '' || sum_assured === null ? 0 : sum_assured);
    const parsedCashValue = parseFiniteNumber(cash_value === undefined || cash_value === '' || cash_value === null ? 0 : cash_value);
    const parsedPremium = parseFiniteNumber(premium_amount === undefined || premium_amount === '' || premium_amount === null ? 0 : premium_amount);
    const parsedMaturityAmt = parseFiniteNumber(maturity_amount === undefined || maturity_amount === '' || maturity_amount === null ? 0 : maturity_amount);
    const parsedBonus = parseFiniteNumber(vested_bonus === undefined || vested_bonus === '' || vested_bonus === null ? 0 : vested_bonus);
    const parsedLoyalty = parseFiniteNumber(loyalty_addition === undefined || loyalty_addition === '' || loyalty_addition === null ? 0 : loyalty_addition);
    if ([parsedSumAssured, parsedCashValue, parsedPremium, parsedMaturityAmt, parsedBonus, parsedLoyalty].some(v => Number.isNaN(v) || v < 0)) {
      return res.status(400).json({ error: 'Numeric policy amounts must be non-negative numbers' });
    }

    let validAccountId = null;
    if (account_id !== undefined && account_id !== null && account_id !== '') {
      const owned = getOwnedAsset(db, account_id, userId);
      if (!owned) return res.status(404).json({ error: 'Selected linked account not found' });
      validAccountId = owned.id;
    }

    const stmt = db.prepare(`
      INSERT INTO insurance (
        policy_name, provider, policy_type, policy_number,
        sum_assured, cash_value, premium_amount, premium_frequency,
        next_due_date, start_date, maturity_date, account_id,
        nominee, status, notes,
        policy_term, maturity_payout_option, maturity_amount, vested_bonus, loyalty_addition, user_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const result = stmt.run(
      cleanPolicyName,
      cleanProvider,
      policy_type || 'term_life',
      policy_number ? String(policy_number) : '',
      parsedSumAssured,
      parsedCashValue,
      parsedPremium,
      premium_frequency || 'annual',
      next_due_date || null,
      start_date || new Date().toISOString().slice(0, 10),
      maturity_date || null,
      validAccountId,
      nominee ? String(nominee) : '',
      status || 'active',
      notes ? String(notes) : '',
      policy_term ? String(policy_term) : '',
      maturity_payout_option ? String(maturity_payout_option) : '',
      parsedMaturityAmt,
      parsedBonus,
      parsedLoyalty,
      userId
    );

    await takeSnapshot(userId);

    const policy = db.prepare(`
      SELECT ins.*, a.name AS account_name 
      FROM insurance ins
      LEFT JOIN assets a ON ins.account_id = a.id AND a.user_id = ins.user_id
      WHERE ins.id = ? AND ins.user_id = ?
    `).get(result.lastInsertRowid, userId);

    res.status(201).json(policy);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update policy
router.put('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    const existing = db.prepare('SELECT * FROM insurance WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Policy not found' });

    const {
      policy_name, provider, policy_type, policy_number,
      sum_assured, cash_value, premium_amount, premium_frequency,
      next_due_date, start_date, maturity_date, account_id,
      nominee, status, notes,
      policy_term, maturity_payout_option, maturity_amount, vested_bonus, loyalty_addition
    } = req.body;

    if (policy_name !== undefined && (typeof policy_name !== 'string' || !policy_name.trim())) {
      return res.status(400).json({ error: 'Policy name cannot be empty' });
    }
    if (provider !== undefined && (typeof provider !== 'string' || !provider.trim())) {
      return res.status(400).json({ error: 'Provider cannot be empty' });
    }

    const parsedSumAssured = sum_assured !== undefined ? parseFiniteNumber(sum_assured === '' || sum_assured === null ? 0 : sum_assured) : existing.sum_assured;
    const parsedCashValue = cash_value !== undefined ? parseFiniteNumber(cash_value === '' || cash_value === null ? 0 : cash_value) : existing.cash_value;
    const parsedPremium = premium_amount !== undefined ? parseFiniteNumber(premium_amount === '' || premium_amount === null ? 0 : premium_amount) : existing.premium_amount;
    const parsedMaturityAmt = maturity_amount !== undefined ? parseFiniteNumber(maturity_amount === '' || maturity_amount === null ? 0 : maturity_amount) : (existing.maturity_amount || 0);
    const parsedBonus = vested_bonus !== undefined ? parseFiniteNumber(vested_bonus === '' || vested_bonus === null ? 0 : vested_bonus) : (existing.vested_bonus || 0);
    const parsedLoyalty = loyalty_addition !== undefined ? parseFiniteNumber(loyalty_addition === '' || loyalty_addition === null ? 0 : loyalty_addition) : (existing.loyalty_addition || 0);
    if ([parsedSumAssured, parsedCashValue, parsedPremium, parsedMaturityAmt, parsedBonus, parsedLoyalty].some(v => Number.isNaN(v) || v < 0)) {
      return res.status(400).json({ error: 'Numeric policy amounts must be non-negative numbers' });
    }

    let nextAccountId = existing.account_id;
    if (account_id !== undefined) {
      if (account_id === null || account_id === '') {
        nextAccountId = null;
      } else {
        const owned = getOwnedAsset(db, account_id, userId);
        if (!owned) return res.status(404).json({ error: 'Selected linked account not found' });
        nextAccountId = owned.id;
      }
    }

    const stmt = db.prepare(`
      UPDATE insurance SET
        policy_name = ?, provider = ?, policy_type = ?, policy_number = ?,
        sum_assured = ?, cash_value = ?, premium_amount = ?, premium_frequency = ?,
        next_due_date = ?, start_date = ?, maturity_date = ?, account_id = ?,
        nominee = ?, status = ?, notes = ?,
        policy_term = ?, maturity_payout_option = ?, maturity_amount = ?, vested_bonus = ?, loyalty_addition = ?,
        updated_at = datetime('now')
      WHERE id = ? AND user_id = ?
    `);

    stmt.run(
      policy_name !== undefined ? policy_name.trim() : existing.policy_name,
      provider !== undefined ? provider.trim() : existing.provider,
      policy_type !== undefined ? policy_type : existing.policy_type,
      policy_number !== undefined ? String(policy_number ?? '') : existing.policy_number,
      parsedSumAssured,
      parsedCashValue,
      parsedPremium,
      premium_frequency !== undefined ? premium_frequency : existing.premium_frequency,
      next_due_date !== undefined ? (next_due_date || null) : existing.next_due_date,
      start_date !== undefined ? (start_date || null) : existing.start_date,
      maturity_date !== undefined ? (maturity_date || null) : existing.maturity_date,
      nextAccountId,
      nominee !== undefined ? String(nominee ?? '') : existing.nominee,
      status !== undefined ? status : existing.status,
      notes !== undefined ? String(notes ?? '') : existing.notes,
      policy_term !== undefined ? String(policy_term ?? '') : (existing.policy_term || ''),
      maturity_payout_option !== undefined ? String(maturity_payout_option ?? '') : (existing.maturity_payout_option || ''),
      parsedMaturityAmt,
      parsedBonus,
      parsedLoyalty,
      req.params.id,
      userId
    );

    await takeSnapshot(userId);

    const policy = db.prepare(`
      SELECT ins.*, a.name AS account_name 
      FROM insurance ins
      LEFT JOIN assets a ON ins.account_id = a.id AND a.user_id = ins.user_id
      WHERE ins.id = ? AND ins.user_id = ?
    `).get(req.params.id, userId);

    res.json(policy);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE policy
router.delete('/:id', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    const existing = db.prepare('SELECT * FROM insurance WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Policy not found' });

    db.prepare('DELETE FROM insurance WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    await takeSnapshot(userId);
    res.json({ message: 'Policy deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST pay-premium: records payment in Cashflow and advances next_due_date atomically
router.post('/:id/pay-premium', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInsuranceTable(db);
    ensureCashflowColumns(db);

    const policy = db.prepare('SELECT * FROM insurance WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!policy) return res.status(404).json({ error: 'Policy not found' });

    const { amount, date, account_id, syncCashflow } = req.body;
    const rawAmount = amount !== undefined && amount !== null && amount !== '' ? amount : policy.premium_amount;
    const paymentAmount = parseFiniteNumber(rawAmount);
    if (paymentAmount === null || Number.isNaN(paymentAmount) || paymentAmount <= 0) {
      return res.status(400).json({ error: 'Premium payment amount must be greater than 0' });
    }

    const paymentDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const targetAccountId = account_id !== undefined && account_id !== null && account_id !== '' ? account_id : policy.account_id;
    let payAccount = null;
    if (targetAccountId !== null && targetAccountId !== undefined && targetAccountId !== '') {
      payAccount = getOwnedAsset(db, targetAccountId, userId);
      if (!payAccount) return res.status(404).json({ error: 'Selected payment account not found' });
    }

    const newDueDate = advanceDueDate(policy.next_due_date || paymentDate, policy.premium_frequency);
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    db.transaction(() => {
      db.prepare("UPDATE insurance SET next_due_date = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
        .run(newDueDate, req.params.id, userId);

      if (syncCashflow !== false) {
        let didAdjustAccount = 0;
        if (payAccount) {
          const deductAmt = convertCurrency(paymentAmount, baseCur, payAccount.currency || baseCur, rates, baseCur);
          db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
            .run(deductAmt, payAccount.id, userId);
          didAdjustAccount = 1;
        }

        db.prepare(`
          INSERT INTO cashflow (type, amount, category, date, description, account_id, adjust_balance, user_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          'expense', paymentAmount, 'Insurance', paymentDate,
          `Premium - ${policy.policy_name} (${policy.provider})`,
          payAccount ? payAccount.id : null,
          didAdjustAccount,
          userId
        );
      }
    })();

    await takeSnapshot(userId);

    const updated = db.prepare(`
      SELECT ins.*, a.name AS account_name 
      FROM insurance ins
      LEFT JOIN assets a ON ins.account_id = a.id AND a.user_id = ins.user_id
      WHERE ins.id = ? AND ins.user_id = ?
    `).get(req.params.id, userId);

    res.json({
      success: true,
      policy: updated,
      payment: {
        amount: paymentAmount,
        date: paymentDate,
        new_due_date: newDueDate
      }
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

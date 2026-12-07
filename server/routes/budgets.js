const express = require('express');
const router = express.Router();
const { getDb, ensureBudgetColumns } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { parseFiniteNumber } = require('../utils/finance');

function getBudgetDb() {
  const db = getDb();
  ensureBudgetColumns(db);
  return db;
}

function decorateBudget(db, budget, userId) {
  if (!budget) return null;
  const expenses = db.prepare('SELECT * FROM budget_expenses WHERE budget_id = ? AND user_id = ? ORDER BY date DESC, id DESC').all(budget.id, userId);
  const spent = expenses.reduce((sum, item) => sum + Number(item.amount || 0), 0);
  const limit = Number(budget.monthly_limit || 0);
  return {
    ...budget,
    expenses,
    spent,
    remaining: limit - spent,
    percent_used: limit > 0 ? (spent / limit) * 100 : 0,
  };
}

function getBudgetByInsertResult(db, result, payload, userId) {
  const byId = result?.lastInsertRowid
    ? db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, userId)
    : null;
  if (byId) return byId;

  return db.prepare(
    'SELECT * FROM budgets WHERE category = ? AND month IS ? AND year IS ? AND user_id = ? ORDER BY id DESC LIMIT 1'
  ).get(payload.category, payload.month || null, payload.year || null, userId);
}

// GET all budgets, optionally filtered by month/year/date overlap
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const { month, year, from, to } = req.query;
    let query = 'SELECT * FROM budgets WHERE user_id = ?';
    const params = [userId];

    if (month) { query += ' AND month = ?'; params.push(Number(month)); }
    if (year)  { query += ' AND year = ?';  params.push(Number(year)); }
    if (from) { query += ' AND (end_date IS NULL OR end_date >= ?)'; params.push(from); }
    if (to) { query += ' AND (start_date IS NULL OR start_date <= ?)'; params.push(to); }

    query += ' ORDER BY created_at DESC, id DESC';
    const items = db.prepare(query).all(...params).map((item) => decorateBudget(db, item, userId));
    res.json(items);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET planner summary for a specific month/year (must be before /:id)
router.get('/summary/:year/:month', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const yNum = Number(req.params.year);
    const mNum = Number(req.params.month);
    if (!Number.isInteger(yNum) || !Number.isInteger(mNum) || mNum < 1 || mNum > 12) {
      return res.status(400).json({ error: 'Valid year and month (1-12) are required' });
    }
    const m = String(mNum).padStart(2, '0');
    const y = String(yNum);
    const lastDay = new Date(Date.UTC(yNum, mNum, 0)).getUTCDate();
    const monthStart = `${y}-${m}-01`;
    const monthEnd = `${y}-${m}-${String(lastDay).padStart(2, '0')}`;

    const budgets = db.prepare(`
      SELECT * FROM budgets
      WHERE user_id = ?
        AND (
          ((start_date IS NOT NULL OR end_date IS NOT NULL) AND (start_date IS NULL OR start_date <= ?) AND (end_date IS NULL OR end_date >= ?))
          OR (start_date IS NULL AND end_date IS NULL AND ((month = ? AND year = ?) OR (month IS NULL AND year IS NULL)))
        )
      ORDER BY created_at DESC
    `).all(userId, monthEnd, monthStart, mNum, yNum).map((budget) => decorateBudget(db, budget, userId));

    const totalBudget = budgets.reduce((s, b) => s + Number(b.monthly_limit || 0), 0);
    const totalSpent = budgets.reduce((s, b) => s + Number(b.spent || 0), 0);

    res.json({
      year: yNum,
      month: mNum,
      total_budget: totalBudget,
      total_spent: totalSpent,
      total_remaining: totalBudget - totalSpent,
      percent_used: totalBudget > 0 ? (totalSpent / totalBudget * 100) : 0,
      categories: budgets
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single budget
router.get('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const item = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Budget not found' });
    res.json(decorateBudget(db, item, userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create a budget
router.post('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const { category, monthly_limit, month, year, start_date, end_date, notes } = req.body;
    const cleanCat = typeof category === 'string' ? category.trim() : '';
    if (!cleanCat) return res.status(400).json({ error: 'Budget category is required' });

    const parsedLimit = parseFiniteNumber(monthly_limit === undefined || monthly_limit === '' || monthly_limit === null ? 0 : monthly_limit);
    if (Number.isNaN(parsedLimit) || parsedLimit < 0) {
      return res.status(400).json({ error: 'Monthly limit must be a non-negative number' });
    }
    const parsedMonth = parseFiniteNumber(month);
    const parsedYear = parseFiniteNumber(year);
    if (Number.isNaN(parsedMonth) || (parsedMonth !== null && (parsedMonth < 1 || parsedMonth > 12))) {
      return res.status(400).json({ error: 'Month must be between 1 and 12' });
    }
    if (Number.isNaN(parsedYear) || (parsedYear !== null && (parsedYear < 1900 || parsedYear > 2200))) {
      return res.status(400).json({ error: 'Valid year is required' });
    }

    const payload = {
      category: cleanCat,
      monthly_limit: parsedLimit,
      month: parsedMonth !== null ? Math.round(parsedMonth) : null,
      year: parsedYear !== null ? Math.round(parsedYear) : null,
      start_date: start_date || null,
      end_date: end_date || null,
      notes: notes ? String(notes) : ''
    };
    const stmt = db.prepare(
      'INSERT INTO budgets (category, monthly_limit, month, year, start_date, end_date, notes, user_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const result = stmt.run(payload.category, payload.monthly_limit, payload.month, payload.year, payload.start_date, payload.end_date, payload.notes, userId);
    const item = getBudgetByInsertResult(db, result, payload, userId);
    if (!item) return res.status(500).json({ error: 'Budget was saved, but could not be reloaded' });
    res.status(201).json(decorateBudget(db, item, userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update a budget
router.put('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const { category, monthly_limit, month, year, start_date, end_date, notes } = req.body;
    const existing = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Budget not found' });

    const nextCategory = category !== undefined ? (typeof category === 'string' ? category.trim() : '') : existing.category;
    if (!nextCategory) return res.status(400).json({ error: 'Budget category cannot be empty' });

    const nextLimit = monthly_limit !== undefined ? parseFiniteNumber(monthly_limit) : existing.monthly_limit;
    if (nextLimit === null || Number.isNaN(nextLimit) || nextLimit < 0) {
      return res.status(400).json({ error: 'Monthly limit must be a non-negative number' });
    }
    const nextMonth = month !== undefined ? parseFiniteNumber(month) : existing.month;
    const nextYear = year !== undefined ? parseFiniteNumber(year) : existing.year;
    if (Number.isNaN(nextMonth) || (nextMonth !== null && (nextMonth < 1 || nextMonth > 12))) {
      return res.status(400).json({ error: 'Month must be between 1 and 12' });
    }
    if (Number.isNaN(nextYear) || (nextYear !== null && (nextYear < 1900 || nextYear > 2200))) {
      return res.status(400).json({ error: 'Valid year is required' });
    }

    const stmt = db.prepare(
      "UPDATE budgets SET category=?, monthly_limit=?, month=?, year=?, start_date=?, end_date=?, notes=?, updated_at=datetime('now') WHERE id=? AND user_id=?"
    );
    stmt.run(
      nextCategory,
      nextLimit,
      nextMonth !== null ? Math.round(nextMonth) : null,
      nextYear !== null ? Math.round(nextYear) : null,
      start_date !== undefined ? (start_date || null) : existing.start_date,
      end_date !== undefined ? (end_date || null) : existing.end_date,
      notes !== undefined ? String(notes ?? '') : existing.notes,
      req.params.id,
      userId
    );
    const item = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(500).json({ error: 'Budget was updated, but could not be reloaded' });
    res.json(decorateBudget(db, item, userId));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE a budget
router.delete('/:id', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const existing = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Budget not found' });
    db.transaction(() => {
      db.prepare('DELETE FROM budget_expenses WHERE budget_id = ? AND user_id = ?').run(req.params.id, userId);
      db.prepare('DELETE FROM budgets WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    })();
    res.json({ message: 'Budget deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST expense under budget
router.post('/:id/expenses', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const budget = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!budget) return res.status(404).json({ error: 'Budget not found' });
    const { title, amount, date, notes } = req.body;
    const cleanTitle = typeof title === 'string' ? title.trim() : '';
    const parsedAmount = parseFiniteNumber(amount);
    if (!cleanTitle) return res.status(400).json({ error: 'Expense title is required' });
    if (parsedAmount === null || Number.isNaN(parsedAmount) || parsedAmount <= 0) {
      return res.status(400).json({ error: 'Expense amount must be a positive number' });
    }
    const expDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const result = db.prepare('INSERT INTO budget_expenses (budget_id, title, amount, date, notes, user_id) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.params.id, cleanTitle, parsedAmount, expDate, notes ? String(notes) : '', userId);
    const item = db.prepare('SELECT * FROM budget_expenses WHERE id = ? AND user_id = ?').get(result.lastInsertRowid, userId);
    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE expense under budget
router.delete('/:id/expenses/:expenseId', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getBudgetDb();
    const budget = db.prepare('SELECT * FROM budgets WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!budget) return res.status(404).json({ error: 'Budget not found' });
    const existing = db.prepare('SELECT * FROM budget_expenses WHERE id = ? AND budget_id = ? AND user_id = ?').get(req.params.expenseId, req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Budget expense not found' });
    db.prepare('DELETE FROM budget_expenses WHERE id = ? AND user_id = ?').run(req.params.expenseId, userId);
    res.json({ message: 'Budget expense deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

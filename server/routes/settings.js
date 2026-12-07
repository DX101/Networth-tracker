const express = require('express');
const router = express.Router();
const { getDb, withSkipCloudSync } = require('../db');

const FALLBACK_RATES = {
  INR: { USD: 93.95, EUR: 102.5, GBP: 121.0, AED: 25.5, CAD: 66.5, SGD: 70.0, JPY: 0.60 },
  USD: { INR: 0.01064, EUR: 1.09, GBP: 1.28, AED: 0.27, CAD: 0.71, SGD: 0.74, JPY: 0.0064 },
  EUR: { USD: 0.917, INR: 0.00975, GBP: 1.17, AED: 0.25 },
  GBP: { USD: 0.781, EUR: 0.854, INR: 0.00826 },
  AED: { USD: 0.272, INR: 0.0392, EUR: 0.297 }
};

// GET settings
router.get('/', async (req, res) => {
  try {
    const db = getDb();
    const userId = req.user?.id || 1;
    let settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    
    if (!settings) {
      const unassigned = db.prepare('SELECT id FROM settings WHERE user_id IS NULL ORDER BY id ASC LIMIT 1').get();
      if (unassigned) {
        db.prepare('UPDATE settings SET user_id = ? WHERE id = ?').run(userId, unassigned.id);
        settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
      } else {
        db.prepare(`
          INSERT INTO settings (user_id, currency, currency_symbol, date_format, app_name)
          VALUES (?, 'INR', '₹', 'DD/MM/YYYY', 'Net Worth Tracker')
        `).run(userId);
        settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
      }
    }
    
    // Auto-populate exchange rates if null or empty
    if (!settings.exchange_rates || settings.exchange_rates === '{}') {
      const base = settings.currency || 'INR';
      const initialRates = FALLBACK_RATES[base] || { USD: 93.95 };
      const ratesJson = JSON.stringify(initialRates, null, 2);
      db.prepare('UPDATE settings SET exchange_rates = ? WHERE user_id = ?').run(ratesJson, userId);
      settings.exchange_rates = ratesJson;
    }
    
    // Fetch categories: default system categories (user_id IS NULL) + user's custom categories
    const catRows = db.prepare('SELECT * FROM categories WHERE user_id = ? OR user_id IS NULL ORDER BY type, name').all(userId);
    const categories = {};
    for (const c of catRows) {
      if (!categories[c.type]) categories[c.type] = [];
      if (!categories[c.type].includes(c.name)) {
        categories[c.type].push(c.name);
      }
    }

    // Ensure all standard category types exist and include defaults
    const DEFAULT_CATEGORIES = {
      asset: ['Cash', 'Bank Accounts', 'Trading / Brokerage Account', 'Real Estate', 'Vehicles', 'Crypto', 'Stocks', 'Mutual Funds', 'ETF', 'PF/PPF', 'Gold', 'Other'],
      liability: ['Home Loan', 'Car Loan', 'Personal Loan', 'Credit Card', 'Other Debt'],
      income: ['Salary', 'Freelance', 'Rental', 'Dividends', 'Interest', 'Business', 'Other'],
      expense: ['Housing', 'Food', 'Transport', 'EMI/Loan Payments', 'Subscriptions', 'Medical', 'Utilities', 'Entertainment', 'Shopping', 'Education', 'Insurance', 'Other'],
      investment: ['Stocks', 'Mutual Funds', 'National Pension System (NPS)', 'Crypto', 'Fixed Deposit (FD)', 'Recurring Deposit (RD)', 'Bonds', 'Real Estate', 'Gold', 'SIP'],
      transfer: ['Transfer', 'Trading Account Fund', 'Stock Broker Deposit', 'Investment Deposit', 'ATM Cash Withdrawal', 'Wallet Top-up', 'Credit Card Payment', 'Savings Transfer', 'Other Transfer']
    };
    for (const [type, defaults] of Object.entries(DEFAULT_CATEGORIES)) {
      if (!categories[type] || categories[type].length === 0) {
        categories[type] = defaults;
      }
    }
    
    res.json({ settings, categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET live rates from Yahoo Finance
router.get('/live-rates', async (req, res) => {
  const { base, symbols } = req.query;
  const userId = req.user?.id || 1;
  if (!base || !symbols) {
    return res.status(400).json({ error: 'Missing base or symbols query parameters' });
  }
  
  const symbolList = symbols.split(',').map(s => s.trim().toUpperCase()).filter(s => s && s !== base);
  if (symbolList.length === 0) return res.json({});
  
  const rates = {};
  for (const sym of symbolList) {
    try {
      const ticker = `${sym}${base}=X`;
      const response = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}`, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
          'Accept': 'application/json'
        },
        signal: AbortSignal.timeout(4000)
      });
      if (response.ok) {
        const data = await response.json();
        const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
        if (price !== undefined && price !== null && Number(price) > 0) {
          rates[sym] = price;
          continue;
        }
      }
    } catch (e) {
      console.warn(`Yahoo rate fetch failed for ${sym}${base}=X:`, e.message);
    }
    
    if (FALLBACK_RATES[base] && FALLBACK_RATES[base][sym]) {
      rates[sym] = FALLBACK_RATES[base][sym];
    }
  }

  // Auto-persist fresh rates to settings for this user without triggering a cloud backup upload
  try {
    const db = getDb();
    const existing = db.prepare('SELECT exchange_rates FROM settings WHERE user_id = ?').get(userId);
    let current = {};
    try { current = JSON.parse(existing?.exchange_rates || '{}'); } catch(e) {}
    const merged = { ...current, ...rates };
    withSkipCloudSync(() => {
      db.prepare('UPDATE settings SET exchange_rates = ? WHERE user_id = ?').run(JSON.stringify(merged, null, 2), userId);
    });
  } catch (e) {}

  res.json(rates);
});

// PUT update settings
router.put('/', (req, res) => {
  try {
    const db = getDb();
    const userId = req.user?.id || 1;
    const { currency, currency_symbol, date_format, app_name, dashboard_layout, exchange_rates, categories, gdrive_client_id, gdrive_client_secret, gdrive_refresh_token, dropbox_client_id, dropbox_client_secret, dropbox_refresh_token } = req.body;
    
    let existing = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    if (!existing) {
      const unassigned = db.prepare('SELECT id FROM settings WHERE user_id IS NULL ORDER BY id ASC LIMIT 1').get();
      if (unassigned) {
        db.prepare('UPDATE settings SET user_id = ? WHERE id = ?').run(userId, unassigned.id);
        existing = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
      } else {
        db.prepare('INSERT INTO settings (user_id) VALUES (?)').run(userId);
        existing = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId) || {};
      }
    }

    const stmt = db.prepare(
      'UPDATE settings SET currency=?, currency_symbol=?, date_format=?, app_name=?, dashboard_layout=?, exchange_rates=?, gdrive_client_id=?, gdrive_client_secret=?, gdrive_refresh_token=?, dropbox_client_id=?, dropbox_client_secret=?, dropbox_refresh_token=? WHERE user_id=?'
    );
    stmt.run(
      currency ?? existing.currency,
      currency_symbol ?? existing.currency_symbol,
      date_format ?? existing.date_format,
      app_name ?? existing.app_name,
      dashboard_layout ?? existing.dashboard_layout,
      exchange_rates ?? existing.exchange_rates,
      gdrive_client_id !== undefined ? (typeof gdrive_client_id === 'string' ? gdrive_client_id.trim() : gdrive_client_id) : existing.gdrive_client_id,
      gdrive_client_secret !== undefined ? (typeof gdrive_client_secret === 'string' ? gdrive_client_secret.trim() : gdrive_client_secret) : existing.gdrive_client_secret,
      gdrive_refresh_token !== undefined ? (typeof gdrive_refresh_token === 'string' ? gdrive_refresh_token.trim() : gdrive_refresh_token) : existing.gdrive_refresh_token,
      dropbox_client_id !== undefined ? (typeof dropbox_client_id === 'string' ? dropbox_client_id.trim() : dropbox_client_id) : existing.dropbox_client_id,
      dropbox_client_secret !== undefined ? (typeof dropbox_client_secret === 'string' ? dropbox_client_secret.trim() : dropbox_client_secret) : existing.dropbox_client_secret,
      dropbox_refresh_token !== undefined ? (typeof dropbox_refresh_token === 'string' ? dropbox_refresh_token.trim() : dropbox_refresh_token) : existing.dropbox_refresh_token,
      userId
    );

    // If categories object is provided, update user-specific categories
    if (categories && typeof categories === 'object') {
      db.prepare('DELETE FROM categories WHERE user_id = ?').run(userId);
      const insertCat = db.prepare('INSERT INTO categories (name, type, user_id) VALUES (?, ?, ?)');
      for (const [type, names] of Object.entries(categories)) {
        if (Array.isArray(names)) {
          for (const name of names) {
            // Only add if not already a default system category
            const isSystemCat = db.prepare('SELECT id FROM categories WHERE name = ? AND type = ? AND user_id IS NULL').get(name, type);
            if (!isSystemCat) {
              insertCat.run(name, type, userId);
            }
          }
        }
      }
    }

    // Return the updated state
    const updatedSettings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    const catRows = db.prepare('SELECT * FROM categories WHERE user_id = ? OR user_id IS NULL ORDER BY type, name').all(userId);
    const updatedCategories = {};
    for (const c of catRows) {
      if (!updatedCategories[c.type]) updatedCategories[c.type] = [];
      if (!updatedCategories[c.type].includes(c.name)) {
        updatedCategories[c.type].push(c.name);
      }
    }
    
    res.json({ settings: updatedSettings, categories: updatedCategories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

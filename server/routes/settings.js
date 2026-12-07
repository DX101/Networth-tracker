const express = require('express');
const router = express.Router();
const { getDb, withSkipCloudSync } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { FALLBACK_RATES } = require('../utils/finance');

const SECRET_MASK = '••••••••';
const TOKEN_CONNECTED_SENTINEL = '__CONNECTED__';

const DEFAULT_CATEGORIES = {
  asset: ['Cash', 'Bank Accounts', 'Trading / Brokerage Account', 'Real Estate', 'Vehicles', 'Crypto', 'Stocks', 'Mutual Funds', 'ETF', 'PF/PPF', 'Gold', 'Other'],
  liability: ['Home Loan', 'Car Loan', 'Personal Loan', 'Credit Card', 'Other Debt'],
  income: ['Salary', 'Freelance', 'Rental', 'Dividends', 'Interest', 'Business', 'Other'],
  expense: ['Housing', 'Food', 'Transport', 'EMI/Loan Payments', 'Subscriptions', 'Medical', 'Utilities', 'Entertainment', 'Shopping', 'Education', 'Insurance', 'Other'],
  investment: ['Stocks', 'Mutual Funds', 'National Pension System (NPS)', 'Crypto', 'Fixed Deposit (FD)', 'Recurring Deposit (RD)', 'Bonds', 'Real Estate', 'Gold', 'SIP'],
  transfer: ['Transfer', 'Trading Account Fund', 'Stock Broker Deposit', 'Investment Deposit', 'ATM Cash Withdrawal', 'Wallet Top-up', 'Credit Card Payment', 'Savings Transfer', 'Other Transfer']
};

function sanitizeSettingsForClient(row) {
  if (!row) return {};
  return {
    ...row,
    gdrive_connected: Boolean(row.gdrive_refresh_token),
    dropbox_connected: Boolean(row.dropbox_refresh_token),
    gdrive_client_secret: row.gdrive_client_secret ? SECRET_MASK : '',
    gdrive_refresh_token: row.gdrive_refresh_token ? TOKEN_CONNECTED_SENTINEL : null,
    dropbox_client_secret: row.dropbox_client_secret ? SECRET_MASK : '',
    dropbox_refresh_token: row.dropbox_refresh_token ? TOKEN_CONNECTED_SENTINEL : null
  };
}

function getMergedCategories(db, userId) {
  const catRows = db.prepare('SELECT * FROM categories WHERE user_id = ? OR user_id IS NULL ORDER BY type, name').all(userId);
  const categories = {};
  for (const c of catRows) {
    if (!categories[c.type]) categories[c.type] = [];
    if (!categories[c.type].includes(c.name)) {
      categories[c.type].push(c.name);
    }
  }
  for (const [type, defaults] of Object.entries(DEFAULT_CATEGORIES)) {
    if (!categories[type] || categories[type].length === 0) {
      categories[type] = defaults;
    }
  }
  return categories;
}

function resolveSecretUpdate(submitted, existingValue, isToken = false) {
  if (submitted === undefined) return existingValue;
  if (submitted === null) return null;
  if (typeof submitted === 'string') {
    const trimmed = submitted.trim();
    if (trimmed === SECRET_MASK || (isToken && trimmed === TOKEN_CONNECTED_SENTINEL)) {
      return existingValue;
    }
    return trimmed || null;
  }
  return existingValue;
}

// GET settings
router.get('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    let settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    
    if (!settings) {
      db.prepare(`
        INSERT INTO settings (user_id, currency, currency_symbol, date_format, app_name)
        VALUES (?, 'INR', '₹', 'DD/MM/YYYY', 'Net Worth Tracker')
      `).run(userId);
      settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    }
    
    if (!settings.exchange_rates || settings.exchange_rates === '{}') {
      const base = settings.currency || 'INR';
      const initialRates = FALLBACK_RATES[base] || { USD: 93.95 };
      const ratesJson = JSON.stringify(initialRates, null, 2);
      db.prepare('UPDATE settings SET exchange_rates = ? WHERE user_id = ?').run(ratesJson, userId);
      settings.exchange_rates = ratesJson;
    }
    
    const categories = getMergedCategories(db, userId);
    res.json({ settings: sanitizeSettingsForClient(settings), categories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET live rates from Yahoo Finance
router.get('/live-rates', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const rawBase = req.query.base;
    const rawSymbols = req.query.symbols;
    if (!rawBase || !rawSymbols) {
      return res.status(400).json({ error: 'Missing base or symbols query parameters' });
    }
    const base = String(rawBase).trim().toUpperCase();
    const symbolList = String(rawSymbols).split(',').map(s => s.trim().toUpperCase()).filter(s => s && s !== base);
    if (symbolList.length === 0) return res.json({});
    
    const rates = {};
    const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
    for (const sym of symbolList) {
      let fetchedRate = null;
      for (const host of hosts) {
        try {
          const ticker = `${sym}${base}=X`;
          const response = await fetch(`https://${host}/v8/finance/chart/${ticker}`, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
              'Accept': 'application/json'
            },
            signal: AbortSignal.timeout(4500)
          });
          if (response.ok) {
            const data = await response.json();
            const price = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
            if (price !== undefined && price !== null && Number(price) > 0) {
              fetchedRate = Number(price);
              break;
            }
          }
        } catch (e) {
          console.warn(`Yahoo rate fetch failed (${host}) for ${sym}${base}=X:`, e.message);
        }
      }

      if (!fetchedRate) {
        try {
          const erRes = await fetch(`https://open.er-api.com/v6/latest/${encodeURIComponent(sym)}`, {
            signal: AbortSignal.timeout(4500)
          });
          if (erRes.ok) {
            const erData = await erRes.json();
            const r = Number(erData?.rates?.[base]);
            if (r > 0) fetchedRate = Number(r.toFixed(6));
          }
        } catch (_) {}
      }

      if (fetchedRate && fetchedRate > 0) {
        rates[sym] = fetchedRate;
      } else if (FALLBACK_RATES[base] && FALLBACK_RATES[base][sym]) {
        rates[sym] = FALLBACK_RATES[base][sym];
      }
    }

    // Persist only if fetched base matches user's configured base currency
    try {
      const db = getDb();
      const existing = db.prepare('SELECT currency, exchange_rates FROM settings WHERE user_id = ?').get(userId);
      const userBase = (existing?.currency || 'INR').toUpperCase();
      if (existing && base === userBase && Object.keys(rates).length > 0) {
        let current = {};
        try { current = JSON.parse(existing.exchange_rates || '{}'); } catch (e) {}
        const merged = { ...current, ...rates };
        withSkipCloudSync(() => {
          db.prepare('UPDATE settings SET exchange_rates = ? WHERE user_id = ?').run(JSON.stringify(merged, null, 2), userId);
        });
      }
    } catch (e) {}

    res.json(rates);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update settings
router.put('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const {
      currency, currency_symbol, date_format, app_name, dashboard_layout,
      exchange_rates, categories,
      gdrive_client_id, gdrive_client_secret, gdrive_refresh_token,
      dropbox_client_id, dropbox_client_secret, dropbox_refresh_token
    } = req.body;
    
    let existing = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    if (!existing) {
      db.prepare('INSERT INTO settings (user_id) VALUES (?)').run(userId);
      existing = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId) || {};
    }

    const nextCurrency = currency ?? existing.currency;
    let nextExchangeRates = existing.exchange_rates;
    if (exchange_rates !== undefined) {
      nextExchangeRates = exchange_rates;
    } else if (currency && currency !== existing.currency) {
      nextExchangeRates = JSON.stringify(FALLBACK_RATES[currency] || {}, null, 2);
    }

    db.transaction(() => {
      db.prepare(
        'UPDATE settings SET currency=?, currency_symbol=?, date_format=?, app_name=?, dashboard_layout=?, exchange_rates=?, gdrive_client_id=?, gdrive_client_secret=?, gdrive_refresh_token=?, dropbox_client_id=?, dropbox_client_secret=?, dropbox_refresh_token=? WHERE user_id=?'
      ).run(
        nextCurrency,
        currency_symbol ?? existing.currency_symbol,
        date_format ?? existing.date_format,
        app_name ?? existing.app_name,
        dashboard_layout ?? existing.dashboard_layout,
        nextExchangeRates,
        gdrive_client_id !== undefined ? (typeof gdrive_client_id === 'string' ? gdrive_client_id.trim() : gdrive_client_id) : existing.gdrive_client_id,
        resolveSecretUpdate(gdrive_client_secret, existing.gdrive_client_secret, false),
        resolveSecretUpdate(gdrive_refresh_token, existing.gdrive_refresh_token, true),
        dropbox_client_id !== undefined ? (typeof dropbox_client_id === 'string' ? dropbox_client_id.trim() : dropbox_client_id) : existing.dropbox_client_id,
        resolveSecretUpdate(dropbox_client_secret, existing.dropbox_client_secret, false),
        resolveSecretUpdate(dropbox_refresh_token, existing.dropbox_refresh_token, true),
        userId
      );

      if (categories && typeof categories === 'object') {
        const validTypes = new Set(['asset', 'liability', 'income', 'expense', 'investment', 'transfer']);
        db.prepare('DELETE FROM categories WHERE user_id = ?').run(userId);
        const insertCat = db.prepare('INSERT INTO categories (name, type, user_id) VALUES (?, ?, ?)');
        for (const [type, names] of Object.entries(categories)) {
          if (!validTypes.has(type) || !Array.isArray(names)) continue;
          const seen = new Set();
          for (const rawName of names) {
            const cleanName = typeof rawName === 'string' ? rawName.trim() : '';
            if (!cleanName || seen.has(cleanName)) continue;
            seen.add(cleanName);
            const isSystemCat = db.prepare('SELECT id FROM categories WHERE TRIM(name) = ? AND type = ? AND user_id IS NULL').get(cleanName, type);
            if (!isSystemCat) {
              insertCat.run(cleanName, type, userId);
            }
          }
        }
      }
    })();

    const updatedSettings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId);
    const updatedCategories = getMergedCategories(db, userId);
    
    res.json({ settings: sanitizeSettingsForClient(updatedSettings), categories: updatedCategories });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

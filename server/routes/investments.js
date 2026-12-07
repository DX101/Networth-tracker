const express = require('express');
const router = express.Router();
const { getDb, ensureInvestmentColumns, withSkipCloudSync } = require('../db');
const { takeSnapshot } = require('./snapshots');

function isFd(category) {
  if (!category) return false;
  const s = String(category).trim().toLowerCase();
  return (
    s === 'fixed deposit (fd)' ||
    s === 'fixed deposit' ||
    s === 'fd' ||
    s.includes('fixed deposit') ||
    s === 'term deposit' ||
    s === 'fd/rd'
  );
}

function isRd(category) {
  if (!category) return false;
  const s = String(category).trim().toLowerCase();
  return (
    s === 'recurring deposit (rd)' ||
    s === 'recurring deposit' ||
    s === 'rd' ||
    s.includes('recurring deposit')
  );
}

function isFdorRd(category) {
  return isFd(category) || isRd(category);
}

const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  'Accept': 'application/json'
};

function cleanMfQuery(text) {
  if (!text) return '';
  return String(text)
    .replace(/\b(dir|direct|reg|regular|gr|growth|idcw|dividend|payout|plan|option|fund|mutual)\b/gi, ' ')
    .replace(/[^\w\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanStockTicker(raw, currency) {
  if (!raw) return '';
  let t = String(raw).trim();
  const parenMatch = t.match(/\(([^)]+)\)/);
  if (parenMatch) t = parenMatch[1].trim();
  t = t.replace(/[^\w\.\-\&\^]/g, '');
  const cur = (currency || 'INR').toUpperCase();
  if (cur === 'INR' && !t.includes('.') && !t.includes('^')) {
    t = t + '.NS';
  }
  return t;
}

async function pMap(items, mapper, concurrency = 6) {
  const results = [];
  let index = 0;
  async function worker() {
    while (index < items.length) {
      const i = index++;
      results[i] = await mapper(items[i], i);
    }
  }
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, worker);
  await Promise.all(workers);
  return results;
}

async function resolveLivePrice(inv, usdRate = 94.0) {
  const isMf = inv.category && inv.category.toLowerCase().includes('mutual');
  const rawTicker = (inv.ticker || '').trim();
  const assetName = (inv.asset_name || '').trim();
  const targetCur = (inv.currency || 'INR').toUpperCase();

  // 1. Check Indian Mutual Funds (MFAPI / AMFI)
  if (isMf || /^\d{5,7}$/.test(rawTicker)) {
    let schemeCode = /^\d{5,7}$/.test(rawTicker) ? rawTicker : null;
    if (!schemeCode) {
      const q = cleanMfQuery(rawTicker || assetName);
      if (q) {
        try {
          const searchRes = await fetch(`https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`, {
            headers: BROWSER_HEADERS,
            signal: AbortSignal.timeout(4000)
          });
          if (searchRes.ok) {
            const list = await searchRes.json();
            if (Array.isArray(list) && list.length > 0) {
              const directGrowth = list.find(s => /direct/i.test(s.schemeName) && /growth/i.test(s.schemeName));
              const direct = list.find(s => /direct/i.test(s.schemeName));
              const best = directGrowth || direct || list[0];
              schemeCode = best.schemeCode;
            }
          }
        } catch (e) {
          // fallback
        }
      }
    }

    if (schemeCode) {
      try {
        const mfRes = await fetch(`https://api.mfapi.in/mf/${schemeCode}`, {
          headers: BROWSER_HEADERS,
          signal: AbortSignal.timeout(4000)
        });
        if (mfRes.ok) {
          const mfData = await mfRes.json();
          const nav = Number(mfData?.data?.[0]?.nav);
          if (!isNaN(nav) && nav > 0) {
            return {
              price: nav,
              currency: 'INR',
              source: 'MFAPI',
              resolvedTicker: String(schemeCode),
              name: mfData?.meta?.scheme_name || assetName
            };
          }
        }
      } catch (e) {
        // fallback
      }
    }
  }

  // 2. Stocks & ETFs via Yahoo Finance
  const symbol = cleanStockTicker(rawTicker || assetName, targetCur);
  if (!symbol) return null;

  try {
    const resp = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}`, {
      headers: BROWSER_HEADERS,
      signal: AbortSignal.timeout(4000)
    });
    if (resp.ok) {
      const data = await resp.json();
      const meta = data?.chart?.result?.[0]?.meta;
      const rawPrice = meta?.regularMarketPrice;
      const quoteCurrency = (meta?.currency || targetCur).toUpperCase();

      if (rawPrice !== undefined && rawPrice !== null) {
        let finalPrice = rawPrice;
        if (targetCur === 'INR' && quoteCurrency === 'USD') {
          finalPrice = Number((rawPrice * usdRate).toFixed(2));
        } else if (targetCur === 'USD' && quoteCurrency === 'INR') {
          finalPrice = Number((rawPrice / usdRate).toFixed(4));
        }

        return {
          price: finalPrice,
          rawPrice,
          currency: targetCur,
          quoteCurrency,
          resolvedTicker: symbol,
          source: 'Yahoo'
        };
      }
    }
  } catch (e) {
    // ignore
  }

  return null;
}

// GET all investments
router.get('/', (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const items = db.prepare('SELECT * FROM investments WHERE user_id = ? ORDER BY buy_date DESC').all(userId);
    // Calculate computed fields
    const enriched = items.map(item => ({
      ...item,
      invested_amount: item.buy_price * item.quantity,
      current_value: item.current_price * item.quantity,
      pnl: (item.current_price - item.buy_price) * item.quantity,
      pnl_percent: item.buy_price > 0 ? ((item.current_price - item.buy_price) / item.buy_price * 100) : 0
    }));
    res.json(enriched);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single quote
router.get('/quote', async (req, res) => {
  try {
    const db = getDb();
    const userId = req.user?.id || 1;
    const { ticker, name, category, currency } = req.query;

    if (!ticker && !name) {
      return res.status(400).json({ error: 'Ticker or Name is required' });
    }

    const settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId) || {};
    let rates = {};
    try { rates = JSON.parse(settings.exchange_rates || '{}'); } catch(e) {}
    const usdRate = Number(rates.USD) || 94.0;

    const result = await resolveLivePrice({
      ticker: ticker || '',
      asset_name: name || '',
      category: category || '',
      currency: currency || settings.currency || 'INR'
    }, usdRate);

    if (result && result.price !== undefined && result.price !== null) {
      res.json({
        success: true,
        price: result.price,
        currency: result.currency,
        resolvedTicker: result.resolvedTicker,
        source: result.source
      });
    } else {
      res.status(404).json({ error: `Could not fetch live price for "${ticker || name}"` });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single
router.get('/:id', (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });
    res.json({
      ...item,
      invested_amount: item.buy_price * item.quantity,
      current_value: item.current_price * item.quantity,
      pnl: (item.current_price - item.buy_price) * item.quantity,
      pnl_percent: item.buy_price > 0 ? ((item.current_price - item.buy_price) / item.buy_price * 100) : 0
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST create
router.post('/', async (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const {
      asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
      is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
      tenure, payout_frequency, receiving_account_id, receiving_account_name,
      source_account_id, source_account_name, deduct_from_source, last_interest_date
    } = req.body;

    if (!asset_name || !category) return res.status(400).json({ error: 'Name and Category required' });

    const isFd = isFdorRd(category);
    const finalQty = isFd ? 1 : (Number(quantity) || 1);
    const finalTicker = isFd ? '' : (ticker || '');
    const finalCurPrice = (current_price !== undefined && current_price !== null && current_price !== '')
      ? Number(current_price)
      : (isFd ? Number(buy_price || 0) : 0);
    const finalPayout = payout_frequency || (isFd ? 'Payment on Maturity' : '');

    // Resolve source and receiving account names
    const srcId = source_account_id ? Number(source_account_id) : null;
    let finalSourceName = source_account_name || '';
    if (srcId && !finalSourceName) {
      const srcAcc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(srcId, userId);
      if (srcAcc) finalSourceName = srcAcc.name;
    }

    const recId = receiving_account_id ? Number(receiving_account_id) : null;
    let finalReceivingName = receiving_account_name || '';
    if (recId && !finalReceivingName) {
      const recAcc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(recId, userId);
      if (recAcc) finalReceivingName = recAcc.name;
    }

    const txDate = buy_date || new Date().toISOString().split('T')[0];
    const totalCost = isFd
      ? Number(buy_price || 0)
      : (req.body.total_cost_override ? Number(req.body.total_cost_override) : (Number(buy_price || 0) * finalQty));
    const shouldDeduct = Boolean(deduct_from_source && srcId && totalCost > 0);

    let insertedId;
    db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO investments (
          asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
          is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
          tenure, payout_frequency, receiving_account_id, receiving_account_name,
          source_account_id, source_account_name, last_interest_date, user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const result = stmt.run(
        asset_name, category, buy_price || 0, finalCurPrice, finalQty,
        txDate, platform || '', notes || '',
        is_sip ? 1 : 0, sip_monthly || 0, interest_rate || 0, maturity_date || null, currency || null, finalTicker,
        tenure || '', finalPayout, recId, finalReceivingName,
        srcId, finalSourceName, last_interest_date || null,
        userId
      );
      insertedId = result.lastInsertRowid;

      // If requested, deduct totalCost from source account and record Cashflow expense
      if (shouldDeduct) {
        db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(totalCost, srcId, userId);

        const cfDesc = `Investment: Bought ${asset_name} (${category}${finalQty > 1 ? ` x ${finalQty}` : ''})${platform ? ` via ${platform}` : ''}`;
        db.prepare(`
          INSERT INTO cashflow (
            type, amount, category, date, description, account_id, adjust_balance, user_id
          ) VALUES ('expense', ?, 'Investment Deposit', ?, ?, ?, 1, ?)
        `).run(totalCost, txDate, cfDesc, srcId, userId);
      }
    })();

    await takeSnapshot(userId);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(insertedId, userId);
    res.status(201).json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// PUT update
router.put('/:id', async (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const {
      asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
      is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
      tenure, payout_frequency, receiving_account_id, receiving_account_name,
      source_account_id, source_account_name, last_interest_date
    } = req.body;

    const existing = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const isFd = isFdorRd(category ?? existing.category);
    const finalQty = isFd ? 1 : (quantity ?? existing.quantity ?? 1);
    const finalTicker = isFd ? '' : (ticker ?? existing.ticker ?? '');
    const finalCurPrice = current_price ?? existing.current_price;

    const srcId = source_account_id !== undefined ? (source_account_id ? Number(source_account_id) : null) : existing.source_account_id;
    let finalSourceName = source_account_name ?? existing.source_account_name ?? '';
    if (srcId && !finalSourceName) {
      const srcAcc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(srcId, userId);
      if (srcAcc) finalSourceName = srcAcc.name;
    } else if (!srcId) {
      finalSourceName = '';
    }

    const recId = receiving_account_id !== undefined ? (receiving_account_id ? Number(receiving_account_id) : null) : existing.receiving_account_id;
    let finalReceivingName = receiving_account_name ?? existing.receiving_account_name ?? '';
    if (recId && !finalReceivingName) {
      const recAcc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(recId, userId);
      if (recAcc) finalReceivingName = recAcc.name;
    } else if (!recId) {
      finalReceivingName = '';
    }

    const stmt = db.prepare(`
      UPDATE investments SET 
        asset_name = ?, category = ?, buy_price = ?, current_price = ?, 
        quantity = ?, buy_date = ?, platform = ?, notes = ?, is_sip = ?, sip_monthly = ?, interest_rate = ?, maturity_date = ?, currency = ?, ticker = ?,
        tenure = ?, payout_frequency = ?, receiving_account_id = ?, receiving_account_name = ?,
        source_account_id = ?, source_account_name = ?, last_interest_date = ?, updated_at = datetime('now')
       WHERE id = ? AND user_id = ?
    `);
    stmt.run(
      asset_name ?? existing.asset_name,
      category ?? existing.category,
      buy_price ?? existing.buy_price,
      finalCurPrice,
      finalQty,
      buy_date ?? existing.buy_date,
      platform ?? existing.platform,
      notes ?? existing.notes,
      is_sip !== undefined ? (is_sip ? 1 : 0) : existing.is_sip,
      sip_monthly ?? existing.sip_monthly,
      interest_rate ?? existing.interest_rate,
      maturity_date ?? existing.maturity_date,
      currency ?? existing.currency,
      finalTicker,
      tenure ?? existing.tenure ?? '',
      payout_frequency ?? existing.payout_frequency ?? 'Payment on Maturity',
      recId,
      finalReceivingName,
      srcId,
      finalSourceName,
      last_interest_date ?? existing.last_interest_date ?? null,
      req.params.id,
      userId
    );

    // Sync current_price and ticker to all lots of the same asset_name for this user!
    if (current_price !== undefined && current_price !== existing.current_price) {
       const syncStmt = db.prepare("UPDATE investments SET current_price=?, updated_at=datetime('now') WHERE asset_name=? AND user_id=?");
       syncStmt.run(current_price, asset_name ?? existing.asset_name, userId);
    }
    if (ticker !== undefined && ticker !== existing.ticker && !isFd) {
       const syncStmt = db.prepare("UPDATE investments SET ticker=?, updated_at=datetime('now') WHERE asset_name=? AND user_id=?");
       syncStmt.run(ticker, asset_name ?? existing.asset_name, userId);
    }

    await takeSnapshot(userId);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json(item);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST record interest payout for FD/RD/Bonds
router.post('/:id/record-interest', async (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    let { amount, date, account_id, description, adjust_balance } = req.body;

    // Auto-calculate if amount not provided or <= 0
    let amt = Number(amount);
    if (isNaN(amt) || amt <= 0) {
      const units = Number(item.quantity || 1);
      const isBondCat = String(item.category || '').toLowerCase().includes('bond');
      const principal = isBondCat ? Number(item.buy_price || 0) * units : Number(item.buy_price || 0);
      const rate = Number(item.interest_rate || 0);
      const freq = item.payout_frequency || 'Monthly Payout';
      if (freq === 'Quarterly Payout') {
        amt = Number(((principal * (rate / 100)) / 4).toFixed(2));
      } else if (freq === 'Half-Yearly Payout' || freq === 'Semi-Annual Payout') {
        amt = Number(((principal * (rate / 100)) / 2).toFixed(2));
      } else if (freq === 'Annual Payout' || freq === 'Yearly Payout') {
        amt = Number(((principal * (rate / 100))).toFixed(2));
      } else {
        amt = Number(((principal * (rate / 100)) / 12).toFixed(2));
      }
    }

    if (amt <= 0) {
      return res.status(400).json({ error: 'Interest amount must be greater than 0' });
    }

    const txDate = date || new Date().toISOString().split('T')[0];
    const targetAccountId = account_id || item.receiving_account_id;
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';

    let accountName = '';
    if (targetAccountId) {
      const acc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(targetAccountId, userId);
      if (acc) accountName = acc.name;
    }

    const txDesc = description || `Interest payout from ${item.asset_name} (${item.payout_frequency || 'Monthly/Quarterly'})`;

    const txResult = db.transaction(() => {
      // 1. Credit target account if requested and target exists
      if (targetAccountId && shouldAdjust) {
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(amt, targetAccountId, userId);
      }

      // 2. Insert into cashflow
      const cfStmt = db.prepare(`
        INSERT INTO cashflow (
          type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
        ) VALUES ('income', ?, 'Interest Income', ?, ?, 0, NULL, ?, ?, ?)
      `);
      const cfResult = cfStmt.run(amt, txDate, txDesc, targetAccountId || null, shouldAdjust ? 1 : 0, userId);

      // 3. Update investment last_interest_date and receiving_account
      db.prepare(`
        UPDATE investments SET 
          last_interest_date = ?, 
          receiving_account_id = COALESCE(?, receiving_account_id),
          receiving_account_name = CASE WHEN ? != '' THEN ? ELSE receiving_account_name END,
          updated_at = datetime('now') 
        WHERE id = ? AND user_id = ?
      `).run(txDate, targetAccountId || null, accountName, accountName, item.id, userId);

      return { cashflow_id: cfResult.lastInsertRowid };
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Recorded interest of ₹${amt.toLocaleString('en-IN', { minimumFractionDigits: 2 })} successfully${accountName ? ' into ' + accountName : ''}!`,
      amount: amt,
      date: txDate,
      account_id: targetAccountId,
      account_name: accountName,
      last_interest_date: txDate,
      cashflow_id: txResult.cashflow_id
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST record dividend or distribution for stocks, mutual funds, crypto, real estate, etc.
router.post('/:id/record-dividend', async (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    let { amount, date, account_id, description, adjust_balance } = req.body;
    let amt = Number(amount);
    if (isNaN(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Dividend amount must be greater than 0' });
    }

    const txDate = date || new Date().toISOString().split('T')[0];
    const targetAccountId = account_id ? Number(account_id) : item.receiving_account_id;
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';

    let accountName = '';
    if (targetAccountId) {
      const acc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(targetAccountId, userId);
      if (acc) accountName = acc.name;
    }

    const txDesc = description || `Dividend / Distribution from ${item.asset_name} (${item.category})`;

    const txResult = db.transaction(() => {
      // 1. Credit target account if requested and target exists
      if (targetAccountId && shouldAdjust) {
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(amt, targetAccountId, userId);
      }

      // 2. Insert into cashflow as income
      const cfResult = db.prepare(`
        INSERT INTO cashflow (
          type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
        ) VALUES ('income', ?, 'Dividends', ?, ?, 0, NULL, ?, ?, ?)
      `).run(amt, txDate, txDesc, targetAccountId || null, shouldAdjust ? 1 : 0, userId);

      // 3. Update investment receiving account and last_interest_date
      db.prepare(`
        UPDATE investments SET 
          last_interest_date = ?, 
          receiving_account_id = COALESCE(?, receiving_account_id),
          receiving_account_name = CASE WHEN ? != '' THEN ? ELSE receiving_account_name END,
          updated_at = datetime('now') 
        WHERE id = ? AND user_id = ?
      `).run(txDate, targetAccountId || null, accountName, accountName, item.id, userId);

      return { cashflow_id: cfResult.lastInsertRowid };
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Recorded dividend of ₹${amt.toLocaleString('en-IN', { minimumFractionDigits: 2 })} successfully${accountName ? ' into ' + accountName : ''}!`,
      amount: amt,
      date: txDate,
      account_id: targetAccountId,
      account_name: accountName,
      cashflow_id: txResult.cashflow_id
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST sell or redeem shares/units from an investment lot
router.post('/:id/sell', async (req, res) => {
  try {
    const db = getDb();
    ensureInvestmentColumns(db);
    const userId = req.user?.id || 1;
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    let { quantity_sold, sale_price, date, account_id, description, adjust_balance } = req.body;
    const isFd = isFdorRd(item.category);
    const availableQty = isFd ? 1 : Number(item.quantity || 1);
    const qtyToSell = isFd ? 1 : Number(quantity_sold || availableQty);

    if (qtyToSell <= 0 || qtyToSell > availableQty) {
      return res.status(400).json({ error: `Quantity to sell must be between 1 and ${availableQty}` });
    }

    const price = Number(sale_price) || Number(item.current_price) || Number(item.buy_price) || 0;
    const totalProceeds = isFd ? price : (price * qtyToSell);
    const txDate = date || new Date().toISOString().split('T')[0];
    const targetAccountId = account_id ? Number(account_id) : (item.receiving_account_id || item.source_account_id);
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';

    let accountName = '';
    if (targetAccountId) {
      const acc = db.prepare('SELECT name FROM assets WHERE id = ? AND user_id = ?').get(targetAccountId, userId);
      if (acc) accountName = acc.name;
    }

    const txDesc = description || `Sold ${qtyToSell} ${isFd ? 'deposit' : 'unit(s)'} of ${item.asset_name} @ ₹${price}`;

    db.transaction(() => {
      // 1. Credit target account if requested
      if (targetAccountId && shouldAdjust && totalProceeds > 0) {
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(totalProceeds, targetAccountId, userId);
      }

      // 2. Insert into cashflow as income
      if (totalProceeds > 0) {
        db.prepare(`
          INSERT INTO cashflow (
            type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
          ) VALUES ('income', ?, 'Investment Redemption', ?, ?, 0, NULL, ?, ?, ?)
        `).run(totalProceeds, txDate, txDesc, targetAccountId || null, shouldAdjust ? 1 : 0, userId);
      }

      // 3. Update or delete investment lot
      if (qtyToSell >= availableQty) {
        db.prepare('DELETE FROM investments WHERE id = ? AND user_id = ?').run(item.id, userId);
      } else {
        const remainingQty = availableQty - qtyToSell;
        db.prepare("UPDATE investments SET quantity = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(remainingQty, item.id, userId);
      }
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Sold ${qtyToSell} unit(s) of ${item.asset_name} for ₹${totalProceeds.toLocaleString('en-IN', { minimumFractionDigits: 2 })}${accountName ? ' into ' + accountName : ''}!`,
      totalProceeds,
      date: txDate,
      account_id: targetAccountId,
      account_name: accountName
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST sync prices
router.post('/sync-prices', async (req, res) => {
  try {
    const db = getDb();
    const userId = req.user?.id || 1;
    const rows = db.prepare('SELECT id, asset_name, category, ticker, currency, current_price FROM investments WHERE ticker IS NOT NULL AND ticker != "" AND user_id = ?').all(userId);
    if (rows.length === 0) return res.json({ message: 'No tickers to sync', updated: 0, total: 0 });

    const settings = db.prepare('SELECT * FROM settings WHERE user_id = ?').get(userId) || {};
    let rates = {};
    try { rates = JSON.parse(settings.exchange_rates || '{}'); } catch(e) {}
    const usdRate = Number(rates.USD) || 94.0;

    let updatedCount = 0;
    const failedList = [];

    // Parallel fetch with concurrency 6
    await pMap(rows, async (inv) => {
      try {
        const resolved = await resolveLivePrice(inv, usdRate);
        if (resolved && resolved.price !== undefined && resolved.price !== null) {
          withSkipCloudSync(() => {
            if (resolved.resolvedTicker && resolved.resolvedTicker !== inv.ticker && !/^\d+$/.test(resolved.resolvedTicker)) {
              db.prepare("UPDATE investments SET current_price = ?, ticker = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
                .run(resolved.price, resolved.resolvedTicker, inv.id, userId);
            } else {
              db.prepare("UPDATE investments SET current_price = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
                .run(resolved.price, inv.id, userId);
            }
          });
          updatedCount++;
        } else {
          failedList.push(inv.ticker || inv.asset_name);
        }
      } catch (e) {
        console.error(`Failed to update price for ${inv.asset_name}:`, e.message);
        failedList.push(inv.ticker || inv.asset_name);
      }
    }, 6);
    
    if (updatedCount > 0) {
      await takeSnapshot(userId);
    }
    
    res.json({
      message: `Updated prices for ${updatedCount} asset${updatedCount === 1 ? '' : 's'}`,
      updated: updatedCount,
      total: rows.length,
      failed: failedList
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE
router.delete('/:id', async (req, res) => {
  try {
    const db = getDb();
    const userId = req.user?.id || 1;
    const existing = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Investment not found' });
    db.prepare('DELETE FROM investments WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    await takeSnapshot(userId);
    res.json({ message: 'Investment deleted' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

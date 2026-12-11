const express = require('express');
const router = express.Router();
const { getDb, ensureInvestmentColumns, ensureCashflowColumns, withSkipCloudSync } = require('../db');
const { requireUserId } = require('../middleware/auth');
const { getUserSettingsAndRates, convertCurrency, getOwnedAsset, parseFiniteNumber } = require('../utils/finance');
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

function isFixedIncomeCategory(category) {
  if (!category) return false;
  const s = String(category).trim().toLowerCase();
  return (
    isFdorRd(category) ||
    s.includes('bond') ||
    s.includes('debenture') ||
    s.includes('nps') ||
    s.includes('national pension') ||
    s.includes('ppf') ||
    s.includes('epf')
  );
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
  t = t.replace(/[^\w\.\-\&\^]/g, '').toUpperCase();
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

let cachedYahooAuth = { cookie: '', crumb: '', fetchedAt: 0 };

async function getYahooAuth(force = false) {
  if (!force && cachedYahooAuth.crumb && Date.now() - cachedYahooAuth.fetchedAt < 10 * 60 * 1000) {
    return cachedYahooAuth;
  }
  try {
    const fc = await fetch('https://fc.yahoo.com', {
      headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'] },
      redirect: 'manual',
      signal: AbortSignal.timeout(4500)
    });
    const rawCookie = fc.headers.get('set-cookie') || '';
    const cookie = rawCookie.split(';')[0];
    if (!cookie) return null;
    const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
    for (const host of hosts) {
      const crRes = await fetch(`https://${host}/v1/test/getcrumb`, {
        headers: { 'User-Agent': BROWSER_HEADERS['User-Agent'], Cookie: cookie },
        signal: AbortSignal.timeout(4500)
      });
      if (crRes.ok) {
        const crumb = (await crRes.text()).trim();
        if (crumb && !crumb.includes('<')) {
          cachedYahooAuth = { cookie, crumb, fetchedAt: Date.now() };
          return cachedYahooAuth;
        }
      }
    }
  } catch (_) { }
  return null;
}

async function fetchYahooBatchQuotes(symbols) {
  const map = new Map();
  const list = Array.from(new Set(symbols.filter(Boolean)));
  if (list.length === 0) return map;
  const auth = await getYahooAuth();
  if (!auth) return map;
  for (let i = 0; i < list.length; i += 40) {
    const chunk = list.slice(i, i + 40);
    for (const host of ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']) {
      try {
        const url = `https://${host}/v7/finance/quote?symbols=${encodeURIComponent(chunk.join(','))}&crumb=${encodeURIComponent(auth.crumb)}`;
        const resp = await fetch(url, {
          headers: { ...BROWSER_HEADERS, Cookie: auth.cookie },
          signal: AbortSignal.timeout(5000)
        });
        if (resp.ok) {
          const data = await resp.json();
          const results = data?.quoteResponse?.result || [];
          for (const q of results) {
            if (q?.symbol && q.regularMarketPrice !== undefined && q.regularMarketPrice !== null) {
              map.set(q.symbol.toUpperCase(), { meta: q, resolvedSymbol: q.symbol });
            }
          }
          break;
        }
      } catch (_) { }
    }
  }
  return map;
}

async function fetchYahooChart(symbol) {
  if (!symbol) return null;
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  for (const host of hosts) {
    try {
      const resp = await fetch(`https://${host}/v8/finance/chart/${encodeURIComponent(symbol)}`, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(4500)
      });
      if (resp.ok) {
        const data = await resp.json();
        const meta = data?.chart?.result?.[0]?.meta;
        if (meta && meta.regularMarketPrice !== undefined && meta.regularMarketPrice !== null) {
          return { meta, resolvedSymbol: meta.symbol || symbol };
        }
      }
    } catch (_) { }
  }
  const batch = await fetchYahooBatchQuotes([symbol]);
  if (batch.has(symbol.toUpperCase())) {
    return batch.get(symbol.toUpperCase());
  }
  return null;
}

async function fetchGoogleFinanceQuote(symbol, targetCur = 'INR') {
  if (!symbol) return null;
  const clean = String(symbol).trim().toUpperCase();
  const candidates = [];
  if (clean.endsWith('.NS')) candidates.push(`${clean.slice(0, -3)}:NSE`);
  else if (clean.endsWith('.BO')) candidates.push(`${clean.slice(0, -3)}:BOM`);
  else if (targetCur === 'INR') candidates.push(`${clean}:NSE`, `${clean}:BOM`);
  else candidates.push(`${clean}:NASDAQ`, `${clean}:NYSE`);

  for (const gSym of candidates) {
    try {
      const resp = await fetch(`https://www.google.com/finance/quote/${encodeURIComponent(gSym)}`, {
        headers: {
          'User-Agent': BROWSER_HEADERS['User-Agent'],
          'Accept-Language': 'en-US,en;q=0.9',
          Cookie: 'CONSENT=YES+cb.20210328-17-p0.en+FX+299'
        },
        signal: AbortSignal.timeout(4500)
      });
      if (!resp.ok) continue;
      const html = await resp.text();
      const attrMatch = html.match(/data-last-price="([0-9.,]+)"/);
      const curAttrMatch = html.match(/data-currency-code="([A-Za-z]+)"/);
      const classMatch = html.match(/YMlKec fxKbKc[^>]*>([^<]+)</);
      const rawStr = attrMatch?.[1] || classMatch?.[1];
      if (!rawStr) continue;
      const num = Number(rawStr.replace(/[^0-9.]/g, ''));
      if (!Number.isFinite(num) || num <= 0) continue;
      let qCur = (curAttrMatch?.[1] || '').toUpperCase();
      if (!qCur) {
        if (rawStr.includes('₹') || gSym.endsWith(':NSE') || gSym.endsWith(':BOM')) qCur = 'INR';
        else if (rawStr.includes('$')) qCur = 'USD';
        else qCur = targetCur;
      }
      const prevMatch = html.match(/Previous close[\s\S]{0,200}?class="P6K39c"[^>]*>([^<]+)</i);
      const prevNum = prevMatch ? Number(prevMatch[1].replace(/[^0-9.]/g, '')) : NaN;
      const meta = { regularMarketPrice: num, currency: qCur };
      if (Number.isFinite(prevNum) && prevNum > 0) meta.previousClose = prevNum;
      return { meta, resolvedSymbol: clean };
    } catch (_) { }
  }
  return null;
}

function extractQuoteWithPrevClose(meta, targetCur, rates, baseCur) {
  let rawPrice = Number(meta?.regularMarketPrice);
  let rawPrev = Number(meta?.chartPreviousClose ?? meta?.previousClose ?? meta?.regularMarketPreviousClose);
  let quoteCurrency = meta?.currency || targetCur;
  if (quoteCurrency === 'GBp') {
    rawPrice = rawPrice / 100;
    if (Number.isFinite(rawPrev)) rawPrev = rawPrev / 100;
    quoteCurrency = 'GBP';
  } else {
    quoteCurrency = String(quoteCurrency).toUpperCase();
  }
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) return null;

  const needsFx = quoteCurrency !== targetCur;
  const price = needsFx
    ? Number(convertCurrency(rawPrice, quoteCurrency, targetCur, rates, baseCur).toFixed(4))
    : rawPrice;
  const previousClose = (Number.isFinite(rawPrev) && rawPrev > 0)
    ? (needsFx ? Number(convertCurrency(rawPrev, quoteCurrency, targetCur, rates, baseCur).toFixed(4)) : rawPrev)
    : null;

  return { price, previousClose, rawPrice, quoteCurrency };
}

function enrichInvestmentItem(item) {
  const buyPrice = Number(item.buy_price || 0);
  const curPrice = Number(item.current_price || 0);
  const qty = Number(item.quantity || 0);
  const prevClose = Number(item.previous_close);
  const now = new Date();
  const todayStr = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const buyDate = String(item.buy_date || '').slice(0, 10);
  const isMarket = !isFixedIncomeCategory(item.category);
  const refPrice = !isMarket
    ? 0
    : (buyDate && buyDate >= todayStr)
      ? (Number.isFinite(buyPrice) && buyPrice > 0 ? buyPrice : 0)
      : (Number.isFinite(prevClose) && prevClose > 0 ? prevClose : 0);
  const hasRef = refPrice > 0;
  const dayChange = hasRef ? (curPrice - refPrice) : 0;
  return {
    ...item,
    invested_amount: buyPrice * qty,
    current_value: curPrice * qty,
    pnl: (curPrice - buyPrice) * qty,
    pnl_percent: buyPrice > 0 ? ((curPrice - buyPrice) / buyPrice * 100) : 0,
    day_change: dayChange,
    day_pnl: dayChange * qty,
    day_change_percent: hasRef ? ((dayChange / refPrice) * 100) : 0
  };
}

async function searchYahooSymbol(query, targetCur = 'INR') {
  if (!query || String(query).trim().length < 2) return '';
  const hosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
  for (const host of hosts) {
    try {
      const url = `https://${host}/v1/finance/search?q=${encodeURIComponent(String(query).trim())}&quotesCount=6&newsCount=0`;
      const resp = await fetch(url, {
        headers: BROWSER_HEADERS,
        signal: AbortSignal.timeout(4500)
      });
      if (resp.ok) {
        const data = await resp.json();
        const quotes = (data?.quotes || []).filter(q => q?.symbol);
        if (quotes.length === 0) continue;
        if (targetCur === 'INR') {
          const ns = quotes.find(q => q.symbol.endsWith('.NS'));
          if (ns) return ns.symbol;
          const bo = quotes.find(q => q.symbol.endsWith('.BO'));
          if (bo) return bo.symbol;
        }
        const eq = quotes.find(q => ['EQUITY', 'ETF', 'CRYPTOCURRENCY'].includes(q.quoteType));
        return (eq || quotes[0]).symbol;
      }
    } catch (_) { }
  }
  return '';
}

async function resolveLivePrice(inv, rates = {}, baseCur = 'INR') {
  const isMf = inv.category && inv.category.toLowerCase().includes('mutual');
  const rawTicker = (inv.ticker || '').trim();
  const assetName = (inv.asset_name || '').trim();
  const targetCur = (inv.currency || baseCur || 'INR').toUpperCase();

  // 1. Check Indian Mutual Funds (MFAPI / AMFI)
  if (isMf || /^\d{5,7}$/.test(rawTicker)) {
    let schemeCode = /^\d{5,7}$/.test(rawTicker) ? rawTicker : null;
    if (!schemeCode) {
      const q = cleanMfQuery(rawTicker || assetName);
      if (q) {
        try {
          const searchRes = await fetch(`https://api.mfapi.in/mf/search?q=${encodeURIComponent(q)}`, {
            headers: BROWSER_HEADERS,
            signal: AbortSignal.timeout(5000)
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
          signal: AbortSignal.timeout(5000)
        });
        if (mfRes.ok) {
          const mfData = await mfRes.json();
          const nav = Number(mfData?.data?.[0]?.nav);
          const prevNav = Number(mfData?.data?.[1]?.nav);
          if (!isNaN(nav) && nav > 0) {
            const convertedNav = targetCur !== 'INR'
              ? Number(convertCurrency(nav, 'INR', targetCur, rates, baseCur).toFixed(4))
              : nav;
            const convertedPrevNav = (!isNaN(prevNav) && prevNav > 0)
              ? (targetCur !== 'INR' ? Number(convertCurrency(prevNav, 'INR', targetCur, rates, baseCur).toFixed(4)) : prevNav)
              : null;
            return {
              price: convertedNav,
              previousClose: convertedPrevNav,
              currency: targetCur,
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

  // 2. Stocks, ETFs & Crypto via Yahoo Finance (direct chart -> Yahoo Search fallback)
  let symbol = rawTicker ? cleanStockTicker(rawTicker, targetCur) : '';
  let chart = symbol ? await fetchYahooChart(symbol) : null;

  if (!chart && assetName) {
    const searchedSymbol = await searchYahooSymbol(rawTicker || assetName, targetCur);
    if (searchedSymbol) {
      symbol = searchedSymbol;
      chart = await fetchYahooChart(symbol);
    }
  }
  if (!chart && !rawTicker && assetName) {
    const guessed = cleanStockTicker(assetName, targetCur);
    if (guessed && guessed !== symbol) {
      symbol = guessed;
      chart = await fetchYahooChart(symbol);
    }
  }
  if (!chart && (symbol || rawTicker)) {
    chart = await fetchGoogleFinanceQuote(symbol || rawTicker, targetCur);
  }

  if (chart?.meta) {
    const parsed = extractQuoteWithPrevClose(chart.meta, targetCur, rates, baseCur);
    if (parsed) {
      return {
        price: parsed.price,
        previousClose: parsed.previousClose,
        rawPrice: parsed.rawPrice,
        currency: targetCur,
        quoteCurrency: parsed.quoteCurrency,
        resolvedTicker: chart.resolvedSymbol || symbol,
        source: 'Yahoo'
      };
    }
  }

  return null;
}

// GET all investments
router.get('/', (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const items = db.prepare('SELECT * FROM investments WHERE user_id = ? ORDER BY buy_date DESC').all(userId);
    res.json(items.map(enrichInvestmentItem));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET single quote
router.get('/quote', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    const { ticker, name, category, currency } = req.query;

    if (!ticker && !name) {
      return res.status(400).json({ error: 'Ticker or Name is required' });
    }

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    const result = await resolveLivePrice({
      ticker: ticker || '',
      asset_name: name || '',
      category: category || '',
      currency: currency || baseCur
    }, rates, baseCur);

    if (result && result.price !== undefined && result.price !== null) {
      res.json({
        success: true,
        price: result.price,
        previous_close: result.previousClose ?? null,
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
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });
    res.json(enrichInvestmentItem(item));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

function recordBankDeduction(db, { userId, srcAcc, nativeAmount, invCur, baseCur, rates, txDate, description, investmentId = null }) {
  if (!srcAcc || !(Number(nativeAmount) > 0)) return;
  ensureCashflowColumns(db);
  const deductAmt = convertCurrency(nativeAmount, invCur, srcAcc.currency || baseCur, rates, baseCur);
  const cashflowAmt = Math.round(convertCurrency(nativeAmount, invCur, baseCur, rates, baseCur) * 100) / 100;
  db.prepare("UPDATE assets SET current_value = ROUND(current_value - ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
    .run(deductAmt, srcAcc.id, userId);

  db.prepare(`
    INSERT INTO cashflow (
      type, amount, category, date, description, account_id, adjust_balance, investment_id, user_id
    ) VALUES ('expense', ?, 'Investment Deposit', ?, ?, ?, 1, ?, ?)
  `).run(cashflowAmt, txDate, description, srcAcc.id, investmentId || null, userId);
}

// POST create
router.post('/', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const {
      asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
      is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
      tenure, payout_frequency, receiving_account_id, receiving_account_name,
      source_account_id, source_account_name, deduct_from_source, last_interest_date,
      previous_close
    } = req.body;

    const cleanName = typeof asset_name === 'string' ? asset_name.trim() : '';
    const cleanCategory = typeof category === 'string' ? category.trim() : '';
    if (!cleanName || !cleanCategory) return res.status(400).json({ error: 'Name and Category required' });

    const isFd = isFdorRd(cleanCategory);
    const parsedBuyPrice = parseFiniteNumber(buy_price === undefined || buy_price === '' || buy_price === null ? 0 : buy_price);
    const parsedQty = isFd ? 1 : parseFiniteNumber(quantity === undefined || quantity === '' || quantity === null ? 1 : quantity);
    const parsedCurPrice = (current_price !== undefined && current_price !== null && current_price !== '')
      ? parseFiniteNumber(current_price)
      : (isFd ? parsedBuyPrice : 0);
    const parsedSip = parseFiniteNumber(sip_monthly === undefined || sip_monthly === '' || sip_monthly === null ? 0 : sip_monthly);
    const parsedInterest = parseFiniteNumber(interest_rate === undefined || interest_rate === '' || interest_rate === null ? 0 : interest_rate);

    if (Number.isNaN(parsedBuyPrice) || parsedBuyPrice < 0 || Number.isNaN(parsedCurPrice) || parsedCurPrice < 0 || Number.isNaN(parsedSip) || parsedSip < 0 || Number.isNaN(parsedInterest) || parsedInterest < 0) {
      return res.status(400).json({ error: 'Prices, SIP, and interest rate must be non-negative numbers' });
    }
    if (!isFd && (Number.isNaN(parsedQty) || parsedQty <= 0)) {
      return res.status(400).json({ error: 'Quantity must be greater than 0' });
    }

    const finalQty = parsedQty;
    const finalTicker = isFd ? '' : (ticker ? String(ticker).trim() : '');
    const finalCurPrice = parsedCurPrice;
    const finalPayout = payout_frequency || (isFd ? 'Payment on Maturity' : '');

    let srcAcc = null;
    if (source_account_id !== undefined && source_account_id !== null && source_account_id !== '') {
      srcAcc = getOwnedAsset(db, source_account_id, userId);
      if (!srcAcc) return res.status(404).json({ error: 'Selected source account not found' });
    }
    const finalSourceName = srcAcc ? (source_account_name || srcAcc.name) : (source_account_name || '');

    let recAcc = null;
    if (receiving_account_id !== undefined && receiving_account_id !== null && receiving_account_id !== '') {
      recAcc = getOwnedAsset(db, receiving_account_id, userId);
      if (!recAcc) return res.status(404).json({ error: 'Selected receiving account not found' });
    }
    const finalReceivingName = recAcc ? (receiving_account_name || recAcc.name) : (receiving_account_name || '');

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const invCur = currency || baseCur;
    const txDate = buy_date && /^\d{4}-\d{2}-\d{2}/.test(String(buy_date)) ? String(buy_date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const overrideCost = req.body.total_cost_override !== undefined ? parseFiniteNumber(req.body.total_cost_override) : null;
    if (Number.isNaN(overrideCost) || (overrideCost !== null && overrideCost < 0)) {
      return res.status(400).json({ error: 'Invalid total_cost_override' });
    }
    const nativeCost = isFd ? parsedBuyPrice : (overrideCost !== null ? overrideCost : (parsedBuyPrice * finalQty));
    const shouldDeduct = Boolean(deduct_from_source && srcAcc && nativeCost > 0);

    const parsedPrevClose = (!isFixedIncomeCategory(cleanCategory) && previous_close !== undefined && previous_close !== null && previous_close !== '')
      ? parseFiniteNumber(previous_close)
      : null;
    if (parsedPrevClose !== null && (Number.isNaN(parsedPrevClose) || parsedPrevClose < 0)) {
      return res.status(400).json({ error: 'Previous close must be a non-negative number' });
    }
    const finalPrevClose = (parsedPrevClose !== null && parsedPrevClose > 0) ? parsedPrevClose : null;

    let insertedId;
    db.transaction(() => {
      const stmt = db.prepare(`
        INSERT INTO investments (
          asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
          is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
          tenure, payout_frequency, receiving_account_id, receiving_account_name,
          source_account_id, source_account_name, last_interest_date, previous_close, user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const result = stmt.run(
        cleanName, cleanCategory, parsedBuyPrice, finalCurPrice, finalQty,
        txDate, platform ? String(platform) : '', notes ? String(notes) : '',
        is_sip ? 1 : 0, parsedSip, parsedInterest, maturity_date || null, currency || null, finalTicker,
        tenure ? String(tenure) : '', finalPayout, recAcc ? recAcc.id : null, finalReceivingName,
        srcAcc ? srcAcc.id : null, finalSourceName, last_interest_date || null, finalPrevClose,
        userId
      );
      insertedId = result.lastInsertRowid;

      if (shouldDeduct) {
        const sipTag = is_sip ? 'SIP ' : '';
        const cfDesc = `Investment (${sipTag}Deposit): Bought ${cleanName} (${cleanCategory}${finalQty > 0 ? ` x ${finalQty}` : ''})${platform ? ` via ${platform}` : ''}`;
        recordBankDeduction(db, {
          userId,
          srcAcc,
          nativeAmount: nativeCost,
          invCur,
          baseCur,
          rates,
          txDate,
          description: cfDesc,
          investmentId: insertedId
        });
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
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const {
      asset_name, category, buy_price, current_price, quantity, buy_date, platform, notes,
      is_sip, sip_monthly, interest_rate, maturity_date, currency, ticker,
      tenure, payout_frequency, receiving_account_id, receiving_account_name,
      source_account_id, source_account_name, last_interest_date, previous_close,
      deduct_from_source, deduct_amount, deduct_date, deduct_description, total_cost_override
    } = req.body;

    const existing = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Not found' });

    const nextName = asset_name !== undefined ? (typeof asset_name === 'string' ? asset_name.trim() : '') : existing.asset_name;
    const nextCategory = category !== undefined ? (typeof category === 'string' ? category.trim() : '') : existing.category;
    if (!nextName || !nextCategory) return res.status(400).json({ error: 'Name and Category cannot be empty' });

    const isFd = isFdorRd(nextCategory);
    const nextBuyPrice = buy_price !== undefined ? parseFiniteNumber(buy_price) : existing.buy_price;
    const nextCurPrice = current_price !== undefined ? parseFiniteNumber(current_price) : existing.current_price;
    const nextQty = isFd ? 1 : (quantity !== undefined ? parseFiniteNumber(quantity) : existing.quantity);
    const nextSip = sip_monthly !== undefined ? parseFiniteNumber(sip_monthly) : existing.sip_monthly;
    const nextInterest = interest_rate !== undefined ? parseFiniteNumber(interest_rate) : existing.interest_rate;
    const parsedPrevClose = previous_close !== undefined
      ? ((previous_close === null || previous_close === '') ? null : parseFiniteNumber(previous_close))
      : existing.previous_close;

    if (nextBuyPrice === null || Number.isNaN(nextBuyPrice) || nextBuyPrice < 0 || nextCurPrice === null || Number.isNaN(nextCurPrice) || nextCurPrice < 0 || (nextSip !== null && (Number.isNaN(nextSip) || nextSip < 0)) || (nextInterest !== null && (Number.isNaN(nextInterest) || nextInterest < 0)) || (parsedPrevClose !== null && parsedPrevClose !== undefined && (Number.isNaN(parsedPrevClose) || parsedPrevClose < 0))) {
      return res.status(400).json({ error: 'Prices, SIP, and interest rate must be non-negative numbers' });
    }
    const nextPrevClose = isFixedIncomeCategory(nextCategory)
      ? null
      : (parsedPrevClose !== null && parsedPrevClose !== undefined && parsedPrevClose > 0 ? parsedPrevClose : null);
    if (!isFd && (nextQty === null || Number.isNaN(nextQty) || nextQty <= 0)) {
      return res.status(400).json({ error: 'Quantity must be greater than 0' });
    }

    const finalTicker = isFd ? '' : (ticker !== undefined ? String(ticker ?? '').trim() : (existing.ticker ?? ''));

    let srcId = existing.source_account_id;
    let srcAcc = null;
    let finalSourceName = source_account_name ?? existing.source_account_name ?? '';
    if (source_account_id !== undefined) {
      if (source_account_id === null || source_account_id === '') {
        srcId = null;
        finalSourceName = '';
      } else {
        srcAcc = getOwnedAsset(db, source_account_id, userId);
        if (!srcAcc) return res.status(404).json({ error: 'Selected source account not found' });
        srcId = srcAcc.id;
        if (!source_account_name) finalSourceName = srcAcc.name;
      }
    } else if (srcId) {
      srcAcc = getOwnedAsset(db, srcId, userId);
    }

    let recId = existing.receiving_account_id;
    let finalReceivingName = receiving_account_name ?? existing.receiving_account_name ?? '';
    if (receiving_account_id !== undefined) {
      if (receiving_account_id === null || receiving_account_id === '') {
        recId = null;
        finalReceivingName = '';
      } else {
        const recAcc = getOwnedAsset(db, receiving_account_id, userId);
        if (!recAcc) return res.status(404).json({ error: 'Selected receiving account not found' });
        recId = recAcc.id;
        if (!receiving_account_name) finalReceivingName = recAcc.name;
      }
    }

    const nextCurrency = currency !== undefined ? (currency || null) : existing.currency;
    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const invCur = nextCurrency || baseCur;

    const overrideCost = (total_cost_override !== undefined && total_cost_override !== null && total_cost_override !== '')
      ? parseFiniteNumber(total_cost_override)
      : null;
    if (overrideCost !== null && (Number.isNaN(overrideCost) || overrideCost < 0)) {
      return res.status(400).json({ error: 'Invalid total_cost_override' });
    }
    const prevNativeCost = isFdorRd(existing.category)
      ? Number(existing.buy_price || 0)
      : (Number(existing.buy_price || 0) * Number(existing.quantity || 1));
    const newNativeCost = isFd ? nextBuyPrice : (overrideCost !== null ? overrideCost : (nextBuyPrice * nextQty));
    const deltaNativeCost = newNativeCost - prevNativeCost;
    const parsedDeductAmt = (deduct_amount !== undefined && deduct_amount !== null && deduct_amount !== '')
      ? parseFiniteNumber(deduct_amount)
      : (deltaNativeCost > 0.009 ? Number(deltaNativeCost.toFixed(2)) : Number(newNativeCost.toFixed(2)));
    if (parsedDeductAmt === null || Number.isNaN(parsedDeductAmt) || parsedDeductAmt < 0) {
      return res.status(400).json({ error: 'Deduction amount must be a non-negative number' });
    }
    const shouldDeduct = Boolean(deduct_from_source && parsedDeductAmt > 0);
    if (shouldDeduct && !srcAcc) {
      return res.status(400).json({ error: 'Please select a source bank account to deduct from' });
    }

    const nextBuyDate = buy_date ?? existing.buy_date;
    const deductTxDate = deduct_date && /^\d{4}-\d{2}-\d{2}/.test(String(deduct_date))
      ? String(deduct_date).slice(0, 10)
      : new Date().toISOString().slice(0, 10);
    const nextIsSip = is_sip !== undefined ? (is_sip ? 1 : 0) : existing.is_sip;
    const nextPlatform = platform !== undefined ? String(platform ?? '') : existing.platform;

    db.transaction(() => {
      const stmt = db.prepare(`
        UPDATE investments SET 
          asset_name = ?, category = ?, buy_price = ?, current_price = ?, 
          quantity = ?, buy_date = ?, platform = ?, notes = ?, is_sip = ?, sip_monthly = ?, interest_rate = ?, maturity_date = ?, currency = ?, ticker = ?,
          tenure = ?, payout_frequency = ?, receiving_account_id = ?, receiving_account_name = ?,
          source_account_id = ?, source_account_name = ?, last_interest_date = ?, previous_close = ?, updated_at = datetime('now')
         WHERE id = ? AND user_id = ?
      `);
      stmt.run(
        nextName,
        nextCategory,
        nextBuyPrice,
        nextCurPrice,
        nextQty,
        nextBuyDate,
        nextPlatform,
        notes !== undefined ? String(notes ?? '') : existing.notes,
        nextIsSip,
        nextSip ?? 0,
        nextInterest ?? 0,
        maturity_date !== undefined ? (maturity_date || null) : existing.maturity_date,
        nextCurrency,
        finalTicker,
        tenure !== undefined ? String(tenure ?? '') : (existing.tenure ?? ''),
        payout_frequency ?? existing.payout_frequency ?? 'Payment on Maturity',
        recId,
        finalReceivingName,
        srcId,
        finalSourceName,
        last_interest_date !== undefined ? (last_interest_date || null) : (existing.last_interest_date ?? null),
        nextPrevClose,
        req.params.id,
        userId
      );

      // Sync current_price, previous_close, and ticker only across lots matching asset_name AND currency for this user
      if (current_price !== undefined && nextCurPrice !== existing.current_price) {
        db.prepare("UPDATE investments SET current_price=?, updated_at=datetime('now') WHERE asset_name=? AND COALESCE(currency, '') = COALESCE(?, '') AND user_id=?")
          .run(nextCurPrice, nextName, nextCurrency || '', userId);
      }
      if (previous_close !== undefined && nextPrevClose !== existing.previous_close) {
        db.prepare("UPDATE investments SET previous_close=?, updated_at=datetime('now') WHERE asset_name=? AND COALESCE(currency, '') = COALESCE(?, '') AND user_id=?")
          .run(nextPrevClose, nextName, nextCurrency || '', userId);
      }
      if (ticker !== undefined && finalTicker !== existing.ticker && !isFd) {
        db.prepare("UPDATE investments SET ticker=?, updated_at=datetime('now') WHERE asset_name=? AND COALESCE(currency, '') = COALESCE(?, '') AND user_id=?")
          .run(finalTicker, nextName, nextCurrency || '', userId);
      }

      if (shouldDeduct) {
        const sipTag = nextIsSip ? 'SIP ' : '';
        const cfDesc = (deduct_description && String(deduct_description).trim())
          ? String(deduct_description).trim()
          : `Investment (${sipTag}Deposit): ${nextName} (${nextCategory}${nextQty > 0 ? ` x ${nextQty}` : ''})${nextPlatform ? ` via ${nextPlatform}` : ''}`;
        recordBankDeduction(db, {
          userId,
          srcAcc,
          nativeAmount: parsedDeductAmt,
          invCur,
          baseCur,
          rates,
          txDate: deductTxDate,
          description: cfDesc,
          investmentId: Number(req.params.id)
        });
      }
    })();

    await takeSnapshot(userId);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    res.json(enrichInvestmentItem(item));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST record interest payout for FD/RD/Bonds
router.post('/:id/record-interest', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    const { amount, date, account_id, description, adjust_balance } = req.body;

    let amt = amount !== undefined && amount !== null && amount !== '' ? parseFiniteNumber(amount) : NaN;
    if (Number.isNaN(amt) || amt <= 0) {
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

    if (!Number.isFinite(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Interest amount must be greater than 0' });
    }

    const txDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const targetAccountId = account_id !== undefined && account_id !== null && account_id !== '' ? account_id : item.receiving_account_id;
    let recAcc = null;
    if (targetAccountId) {
      recAcc = getOwnedAsset(db, targetAccountId, userId);
      if (!recAcc && account_id) return res.status(404).json({ error: 'Selected receiving account not found' });
    }
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';
    const accountName = recAcc ? recAcc.name : '';

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const invCur = item.currency || baseCur;
    const cashflowAmt = Math.round(convertCurrency(amt, invCur, baseCur, rates, baseCur) * 100) / 100;
    const txDesc = description || `Interest payout from ${item.asset_name} (${item.payout_frequency || 'Monthly/Quarterly'})`;

    const txResult = db.transaction(() => {
      let didAdjustAccount = 0;
      if (recAcc && shouldAdjust) {
        const creditAmt = convertCurrency(amt, invCur, recAcc.currency || baseCur, rates, baseCur);
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(creditAmt, recAcc.id, userId);
        didAdjustAccount = 1;
      }

      const cfResult = db.prepare(`
        INSERT INTO cashflow (
          type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
        ) VALUES ('income', ?, 'Interest Income', ?, ?, 0, NULL, ?, ?, ?)
      `).run(cashflowAmt, txDate, txDesc, recAcc ? recAcc.id : null, didAdjustAccount, userId);

      db.prepare(`
        UPDATE investments SET 
          last_interest_date = ?, 
          receiving_account_id = COALESCE(?, receiving_account_id),
          receiving_account_name = CASE WHEN ? != '' THEN ? ELSE receiving_account_name END,
          updated_at = datetime('now') 
        WHERE id = ? AND user_id = ?
      `).run(txDate, recAcc ? recAcc.id : null, accountName, accountName, item.id, userId);

      return { cashflow_id: cfResult.lastInsertRowid };
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Recorded interest of ${amt.toFixed(2)} ${invCur} successfully${accountName ? ' into ' + accountName : ''}!`,
      amount: amt,
      date: txDate,
      account_id: recAcc ? recAcc.id : null,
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
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    const { amount, date, account_id, description, adjust_balance } = req.body;
    const amt = parseFiniteNumber(amount);
    if (amt === null || Number.isNaN(amt) || amt <= 0) {
      return res.status(400).json({ error: 'Dividend amount must be greater than 0' });
    }

    const txDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const targetAccountId = account_id !== undefined && account_id !== null && account_id !== '' ? account_id : item.receiving_account_id;
    let recAcc = null;
    if (targetAccountId) {
      recAcc = getOwnedAsset(db, targetAccountId, userId);
      if (!recAcc && account_id) return res.status(404).json({ error: 'Selected receiving account not found' });
    }
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';
    const accountName = recAcc ? recAcc.name : '';

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const invCur = item.currency || baseCur;
    const cashflowAmt = Math.round(convertCurrency(amt, invCur, baseCur, rates, baseCur) * 100) / 100;
    const txDesc = description || `Dividend / Distribution from ${item.asset_name} (${item.category})`;

    const txResult = db.transaction(() => {
      let didAdjustAccount = 0;
      if (recAcc && shouldAdjust) {
        const creditAmt = convertCurrency(amt, invCur, recAcc.currency || baseCur, rates, baseCur);
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(creditAmt, recAcc.id, userId);
        didAdjustAccount = 1;
      }

      const cfResult = db.prepare(`
        INSERT INTO cashflow (
          type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
        ) VALUES ('income', ?, 'Dividends', ?, ?, 0, NULL, ?, ?, ?)
      `).run(cashflowAmt, txDate, txDesc, recAcc ? recAcc.id : null, didAdjustAccount, userId);

      db.prepare(`
        UPDATE investments SET 
          last_interest_date = ?, 
          receiving_account_id = COALESCE(?, receiving_account_id),
          receiving_account_name = CASE WHEN ? != '' THEN ? ELSE receiving_account_name END,
          updated_at = datetime('now') 
        WHERE id = ? AND user_id = ?
      `).run(txDate, recAcc ? recAcc.id : null, accountName, accountName, item.id, userId);

      return { cashflow_id: cfResult.lastInsertRowid };
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Recorded dividend of ${amt.toFixed(2)} ${invCur} successfully${accountName ? ' into ' + accountName : ''}!`,
      amount: amt,
      date: txDate,
      account_id: recAcc ? recAcc.id : null,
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
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const item = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!item) return res.status(404).json({ error: 'Investment not found' });

    const { quantity_sold, sale_price, date, account_id, description, adjust_balance } = req.body;
    const isFd = isFdorRd(item.category);
    const availableQty = isFd ? 1 : Number(item.quantity || 1);
    const qtyToSell = isFd ? 1 : (quantity_sold !== undefined && quantity_sold !== '' && quantity_sold !== null ? parseFiniteNumber(quantity_sold) : availableQty);

    if (qtyToSell === null || Number.isNaN(qtyToSell) || qtyToSell <= 0 || qtyToSell > availableQty + 1e-8) {
      return res.status(400).json({ error: `Quantity to sell must be between 0 and ${availableQty}` });
    }

    const rawPrice = sale_price !== undefined && sale_price !== '' && sale_price !== null
      ? parseFiniteNumber(sale_price)
      : (Number(item.current_price) || Number(item.buy_price) || 0);
    if (rawPrice === null || Number.isNaN(rawPrice) || rawPrice < 0) {
      return res.status(400).json({ error: 'Sale price must be a non-negative number' });
    }

    const nativeProceeds = isFd ? rawPrice : (rawPrice * qtyToSell);
    const txDate = date && /^\d{4}-\d{2}-\d{2}/.test(String(date)) ? String(date).slice(0, 10) : new Date().toISOString().slice(0, 10);
    const targetAccountId = account_id !== undefined && account_id !== null && account_id !== ''
      ? account_id
      : (item.receiving_account_id || item.source_account_id);
    let recAcc = null;
    if (targetAccountId) {
      recAcc = getOwnedAsset(db, targetAccountId, userId);
      if (!recAcc && account_id) return res.status(404).json({ error: 'Selected receiving account not found' });
    }
    const shouldAdjust = adjust_balance !== false && adjust_balance !== 0 && adjust_balance !== '0';
    const accountName = recAcc ? recAcc.name : '';

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    const invCur = item.currency || baseCur;
    const cashflowAmt = Math.round(convertCurrency(nativeProceeds, invCur, baseCur, rates, baseCur) * 100) / 100;
    const txDesc = description || `Sold ${qtyToSell} ${isFd ? 'deposit' : 'unit(s)'} of ${item.asset_name} @ ${rawPrice} ${invCur}`;

    db.transaction(() => {
      let didAdjustAccount = 0;
      if (recAcc && shouldAdjust && nativeProceeds > 0) {
        const creditAmt = convertCurrency(nativeProceeds, invCur, recAcc.currency || baseCur, rates, baseCur);
        db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(creditAmt, recAcc.id, userId);
        didAdjustAccount = 1;
      }

      if (cashflowAmt > 0) {
        db.prepare(`
          INSERT INTO cashflow (
            type, amount, category, date, description, is_recurring, frequency, account_id, adjust_balance, user_id
          ) VALUES ('income', ?, 'Investment Redemption', ?, ?, 0, NULL, ?, ?, ?)
        `).run(cashflowAmt, txDate, txDesc, recAcc ? recAcc.id : null, didAdjustAccount, userId);
      }

      if (availableQty - qtyToSell <= 1e-8) {
        db.prepare('DELETE FROM investments WHERE id = ? AND user_id = ?').run(item.id, userId);
      } else {
        const remainingQty = Number((availableQty - qtyToSell).toFixed(6));
        db.prepare("UPDATE investments SET quantity = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
          .run(remainingQty, item.id, userId);
      }
    })();

    await takeSnapshot(userId);

    res.json({
      success: true,
      message: `Sold ${qtyToSell} unit(s) of ${item.asset_name} for ${nativeProceeds.toFixed(2)} ${invCur}${accountName ? ' into ' + accountName : ''}!`,
      totalProceeds: nativeProceeds,
      date: txDate,
      account_id: recAcc ? recAcc.id : null,
      account_name: accountName
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST sync prices
router.post('/sync-prices', async (req, res) => {
  try {
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    const allRows = db.prepare('SELECT id, asset_name, category, ticker, currency, current_price FROM investments WHERE user_id = ?').all(userId);
    const rows = allRows.filter(inv => !isFixedIncomeCategory(inv.category) && ((inv.ticker && String(inv.ticker).trim()) || (inv.asset_name && String(inv.asset_name).trim())));
    if (rows.length === 0) return res.json({ message: 'No market-linked holdings to sync', updated: 0, total: 0, failed: [] });

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);

    // Fast batch pre-fetch via Yahoo v7 quote (falls back to resolveLivePrice per item for MFs/unmatched)
    const batchCandidates = [];
    for (const inv of rows) {
      const isMf = inv.category && inv.category.toLowerCase().includes('mutual');
      const rawTicker = (inv.ticker || '').trim();
      if (!isMf && rawTicker && !/^\d{5,7}$/.test(rawTicker)) {
        const sym = cleanStockTicker(rawTicker, inv.currency || baseCur);
        if (sym) batchCandidates.push(sym);
      }
    }
    const batchMap = await fetchYahooBatchQuotes(batchCandidates).catch(() => new Map());

    let updatedCount = 0;
    const failedList = [];

    // Parallel fetch with concurrency 6
    await pMap(rows, async (inv) => {
      try {
        const isMf = inv.category && inv.category.toLowerCase().includes('mutual');
        const targetCur = (inv.currency || baseCur || 'INR').toUpperCase();
        const rawTicker = (inv.ticker || '').trim();
        let resolved = null;

        if (!isMf && rawTicker && !/^\d{5,7}$/.test(rawTicker)) {
          const sym = cleanStockTicker(rawTicker, targetCur);
          const batchHit = sym ? batchMap.get(sym.toUpperCase()) : null;
          if (batchHit?.meta) {
            const parsed = extractQuoteWithPrevClose(batchHit.meta, targetCur, rates, baseCur);
            if (parsed) {
              resolved = {
                price: parsed.price,
                previousClose: parsed.previousClose,
                resolvedTicker: batchHit.resolvedSymbol || sym
              };
            }
          }
        }

        if (!resolved) {
          resolved = await resolveLivePrice(inv, rates, baseCur);
        }

        if (resolved && resolved.price !== undefined && resolved.price !== null) {
          const validPrevClose = (resolved.previousClose !== undefined && resolved.previousClose !== null && Number.isFinite(Number(resolved.previousClose)) && Number(resolved.previousClose) > 0)
            ? Number(resolved.previousClose)
            : null;
          withSkipCloudSync(() => {
            if (resolved.resolvedTicker && resolved.resolvedTicker !== inv.ticker && !/^\d+$/.test(resolved.resolvedTicker)) {
              db.prepare("UPDATE investments SET current_price = ?, previous_close = COALESCE(?, previous_close), ticker = ?, updated_at = datetime('now') WHERE id = ? AND user_id = ?")
                .run(resolved.price, validPrevClose, resolved.resolvedTicker, inv.id, userId);
            } else {
              db.prepare("UPDATE investments SET current_price = ?, previous_close = COALESCE(?, previous_close), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
                .run(resolved.price, validPrevClose, inv.id, userId);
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
    const userId = requireUserId(req, res);
    if (!userId) return;
    const db = getDb();
    ensureInvestmentColumns(db);
    ensureCashflowColumns(db);
    const existing = db.prepare('SELECT * FROM investments WHERE id = ? AND user_id = ?').get(req.params.id, userId);
    if (!existing) return res.status(404).json({ error: 'Investment not found' });

    const { currency: baseCur, rates } = getUserSettingsAndRates(db, userId);
    let reversedCashflowCount = 0;

    db.transaction(() => {
      let linkedCashflows = db.prepare('SELECT * FROM cashflow WHERE investment_id = ? AND user_id = ?').all(existing.id, userId);

      // Legacy fallback for lots created before investment_id was linked
      if (linkedCashflows.length === 0 && existing.source_account_id) {
        const invCur = existing.currency || baseCur;
        const nativeCost = isFdorRd(existing.category)
          ? Number(existing.buy_price || 0)
          : (Number(existing.buy_price || 0) * Number(existing.quantity || 1));
        const expectedCashflowAmt = Math.round(convertCurrency(nativeCost, invCur, baseCur, rates, baseCur) * 100) / 100;
        const namePattern1 = `Investment%: Bought ${existing.asset_name} (${existing.category}%`;
        const namePattern2 = `Investment%: ${existing.asset_name} (${existing.category}%`;
        const candidates = db.prepare(`
          SELECT * FROM cashflow
           WHERE user_id = ?
             AND investment_id IS NULL
             AND type = 'expense'
             AND category = 'Investment Deposit'
             AND account_id = ?
             AND date = ?
             AND (description LIKE ? OR description LIKE ?)
           ORDER BY id DESC
        `).all(userId, existing.source_account_id, existing.buy_date || '', namePattern1, namePattern2);
        const exactMatch = candidates.find(c => Math.abs(Number(c.amount || 0) - expectedCashflowAmt) < 0.05) || (candidates.length === 1 ? candidates[0] : null);
        if (exactMatch) linkedCashflows = [exactMatch];
      }

      for (const cf of linkedCashflows) {
        if (cf.adjust_balance && cf.type === 'expense' && cf.account_id) {
          const acc = getOwnedAsset(db, cf.account_id, userId);
          if (acc) {
            const refundAmt = convertCurrency(Number(cf.amount || 0), baseCur, acc.currency || baseCur, rates, baseCur);
            db.prepare("UPDATE assets SET current_value = ROUND(current_value + ?, 2), updated_at = datetime('now') WHERE id = ? AND user_id = ?")
              .run(refundAmt, acc.id, userId);
          }
        }
        db.prepare('DELETE FROM cashflow WHERE id = ? AND user_id = ?').run(cf.id, userId);
        reversedCashflowCount++;
      }

      db.prepare('DELETE FROM investments WHERE id = ? AND user_id = ?').run(req.params.id, userId);
    })();

    await takeSnapshot(userId);
    res.json({
      message: reversedCashflowCount > 0 ? 'Investment deleted and linked bank deduction reversed' : 'Investment deleted',
      reversedCashflowCount
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;

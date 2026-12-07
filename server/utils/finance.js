const FALLBACK_RATES = {
  INR: { USD: 93.95, EUR: 102.5, GBP: 121.0, AED: 25.5, CAD: 66.5, SGD: 70.0, JPY: 0.60, AUD: 61.5, CHF: 106.0 },
  USD: { INR: 0.01064, EUR: 1.09, GBP: 1.28, AED: 0.27, CAD: 0.71, SGD: 0.74, JPY: 0.0064, AUD: 0.65, CHF: 1.13 },
  EUR: { USD: 0.917, INR: 0.00975, GBP: 1.17, AED: 0.25 },
  GBP: { USD: 0.781, EUR: 0.854, INR: 0.00826 },
  AED: { USD: 0.272, INR: 0.0392, EUR: 0.297 }
};

function getUserSettingsAndRates(db, userId) {
  const settings = db.prepare('SELECT currency, exchange_rates FROM settings WHERE user_id = ?').get(userId) || {};
  const baseCurrency = String(settings.currency || 'INR').trim().toUpperCase();
  let rates = {};
  try {
    const parsed = JSON.parse(settings.exchange_rates || '{}');
    if (parsed && typeof parsed === 'object') {
      for (const [k, v] of Object.entries(parsed)) {
        const key = String(k).trim().toUpperCase();
        const num = Number(v);
        if (Number.isFinite(num) && num > 0) rates[key] = num;
      }
    }
  } catch (_) {}
  return { currency: baseCurrency, rates };
}

/**
 * Converts `amount` from `fromCurrency` into `targetCurrency`, given rates expressed against `userBaseCurrency`.
 * Supports GBp/ILA sub-unit stock quote currencies gracefully.
 */
function convertCurrency(amount, fromCurrency, targetCurrency, rates = {}, userBaseCurrency = null) {
  let num = Number(amount);
  if (!Number.isFinite(num)) return 0;

  let from = String(fromCurrency || targetCurrency || userBaseCurrency || 'INR').trim();
  if (from === 'GBp' || from === 'ILA') {
    num = num / 100;
    from = from === 'GBp' ? 'GBP' : 'ILS';
  }
  from = from.toUpperCase();
  const to = String(targetCurrency || userBaseCurrency || 'INR').trim().toUpperCase();
  const base = String(userBaseCurrency || to).trim().toUpperCase();

  if (!from || from === to) return num;

  const toUserBase = (val, cur) => {
    if (cur === base) return val;
    if (rates[cur] && Number.isFinite(rates[cur]) && rates[cur] > 0) {
      return val * rates[cur];
    }
    if (FALLBACK_RATES[base] && FALLBACK_RATES[base][cur]) {
      return val * FALLBACK_RATES[base][cur];
    }
    if (cur !== 'USD' && FALLBACK_RATES.USD?.[cur] && (rates.USD || FALLBACK_RATES[base]?.USD)) {
      const usdPerCur = FALLBACK_RATES.USD[cur];
      const basePerUsd = rates.USD || FALLBACK_RATES[base].USD;
      return val * usdPerCur * basePerUsd;
    }
    return null;
  };

  if (to === base) {
    const res = toUserBase(num, from);
    return res !== null ? res : num;
  }

  // Convert from -> base -> to
  const inBase = toUserBase(num, from);
  const unitToInBase = toUserBase(1, to);
  if (inBase !== null && unitToInBase !== null && unitToInBase > 0) {
    return inBase / unitToInBase;
  }
  if (FALLBACK_RATES[to] && FALLBACK_RATES[to][from]) {
    return num * FALLBACK_RATES[to][from];
  }
  return num;
}

function getOwnedAsset(db, assetId, userId) {
  if (assetId === undefined || assetId === null || assetId === '') return null;
  const idNum = Number(assetId);
  if (!Number.isInteger(idNum) || idNum <= 0) return null;
  return db.prepare('SELECT * FROM assets WHERE id = ? AND user_id = ?').get(idNum, userId) || null;
}

function parseFiniteNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

module.exports = {
  FALLBACK_RATES,
  getUserSettingsAndRates,
  convertCurrency,
  getOwnedAsset,
  parseFiniteNumber
};

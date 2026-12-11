const initSqlJs = require('sql.js');
const fs = require('fs');
const path = require('path');
const { restoreFromGoogleDrive, pullNewerFromGoogleDriveIfAvailable, scheduleGoogleDriveSync } = require('./gdrive-sync');

const DB_DIR = (() => {
  if (process.env.DB_DIR) return process.env.DB_DIR;
  return __dirname;
})();
if (!fs.existsSync(DB_DIR)) fs.mkdirSync(DB_DIR, { recursive: true });
const DB_PATH = path.join(DB_DIR, 'networth.db');

let _rawDb = null;  // raw sql.js Database — used internally
let _db = null;     // wrapped db with better-sqlite3-like API
let txDepth = 0;
let suppressCloudTrigger = 0;
let writeSeq = 0;

function withSkipCloudSync(fn) {
  suppressCloudTrigger++;
  try {
    return fn();
  } finally {
    suppressCloudTrigger = Math.max(0, suppressCloudTrigger - 1);
  }
}

function getWriteSeq() {
  return writeSeq;
}

function atomicWriteFileSync(targetPath, buffer) {
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmpPath, 'w');
  try {
    fs.writeSync(fd, buffer, 0, buffer.length, 0);
    try { fs.fsyncSync(fd); } catch (_) {}
  } finally {
    fs.closeSync(fd);
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      fs.renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      if ((err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EEXIST') && attempt < 4) {
        const until = Date.now() + 30;
        while (Date.now() < until) {}
      } else {
        try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch (_) {}
        throw err;
      }
    }
  }
}

/** Called once at startup. Returns a wrapped db ready for synchronous use. */
async function initDb() {
  if (_db) return _db;

  // On boot (especially on cloud hosts with ephemeral storage like Render), restore from Google Drive if needed
  const dbMissingOrEmpty = !fs.existsSync(DB_PATH) || fs.statSync(DB_PATH).size === 0;
  if (dbMissingOrEmpty || (process.env.AUTO_RESTORE_ON_BOOT === 'true' && !hasPendingSync())) {
    try {
      await restoreFromGoogleDrive(DB_PATH);
    } catch (e) {
      console.warn('[DB] Google Drive boot restore note:', e.message);
    }
  }

  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0) {
    _rawDb = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    _rawDb = new SQL.Database();
  }
  _db = wrapDb();
  withSkipCloudSync(() => initSchema(_db));

  // Also pull newer cloud live DB on boot when local has no pending offline writes
  if (!dbMissingOrEmpty && !hasPendingSync()) {
    try {
      const pulled = await pullNewerFromGoogleDriveIfAvailable(DB_PATH);
      if (pulled) {
        await reloadDb();
      }
    } catch (e) {
      console.warn('[DB] Boot pull check warning:', e.message);
    }
  }

  return _db;
}

/** Re-reads DB_PATH from disk into sql.js in-memory database */
async function reloadDb() {
  const SQL = await initSqlJs();
  if (fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0) {
    _rawDb = new SQL.Database(fs.readFileSync(DB_PATH));
  } else {
    _rawDb = new SQL.Database();
  }
  _db = wrapDb();
  withSkipCloudSync(() => initSchema(_db));
  console.log('[DB] Database reloaded into memory successfully from disk.');
  return _db;
}

/** Synchronous getter — use only after initDb() has resolved. */
function getDb() {
  if (!_db) throw new Error('Database not initialised. Call initDb() first.');
  return _db;
}

const PENDING_SYNC_PATH = DB_PATH + '.pending_sync';

function markPendingSync() {
  try {
    fs.writeFileSync(PENDING_SYNC_PATH, String(Date.now()));
  } catch (_) {}
}

function clearPendingSync() {
  try {
    if (fs.existsSync(PENDING_SYNC_PATH)) fs.unlinkSync(PENDING_SYNC_PATH);
  } catch (_) {}
}

function hasPendingSync() {
  try {
    return fs.existsSync(PENDING_SYNC_PATH);
  } catch (_) {
    return false;
  }
}

/** Flush in-memory sql.js database to disk synchronously using atomic write+rename. */
function flushDbToDisk() {
  if (!_rawDb) return false;
  const data = _rawDb.export();
  atomicWriteFileSync(DB_PATH, Buffer.from(data));
  return true;
}

function saveDb() {
  if (!_rawDb || txDepth > 0) return;
  flushDbToDisk();
  if (suppressCloudTrigger > 0) return;
  writeSeq++;
  markPendingSync();
  scheduleGoogleDriveSync(DB_PATH);
}

// ── Compatibility wrappers (mirror better-sqlite3 API) ──
// Note: queryAll / queryOne use the raw sql.js Database.prepare(), not the wrapped db.prepare()

function queryAll(sql, params = []) {
  const stmt = _rawDb.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    const results = [];
    while (stmt.step()) results.push(stmt.getAsObject());
    return results;
  } finally {
    stmt.free();
  }
}

function queryOne(sql, params = []) {
  const stmt = _rawDb.prepare(sql);
  try {
    if (params.length > 0) stmt.bind(params);
    return stmt.step() ? stmt.getAsObject() : undefined;
  } finally {
    stmt.free();
  }
}

function prepareAndRun(sql, params = []) {
  _rawDb.run(sql, params);
  const changes = _rawDb.getRowsModified();
  const row = queryOne('SELECT last_insert_rowid() AS id');
  saveDb();
  return { changes, lastInsertRowid: row ? row.id : 0 };
}

function execRaw(sql) {
  _rawDb.run(sql);
  saveDb();
}

function wrapDb() {
  const db = {};
  db._raw = _rawDb;
  db.prepare = function (sql) {
    return {
      all: (...p) => queryAll(sql, p),
      get: (...p) => queryOne(sql, p),
      run: (...p) => prepareAndRun(sql, p),
    };
  };
  db.exec = (sql) => execRaw(sql);
  db.transaction = function (fn) {
    return function (...args) {
      const depth = txDepth;
      const savepoint = `sp_${depth}`;
      if (depth === 0) {
        _rawDb.exec('BEGIN TRANSACTION;');
      } else {
        _rawDb.exec(`SAVEPOINT ${savepoint};`);
      }
      txDepth++;
      try {
        const result = fn(...args);
        if (result && typeof result.then === 'function') {
          throw new Error('Async callbacks are not supported inside db.transaction');
        }
        txDepth--;
        if (depth === 0) {
          _rawDb.exec('COMMIT;');
          saveDb();
        } else {
          _rawDb.exec(`RELEASE SAVEPOINT ${savepoint};`);
        }
        return result;
      } catch (err) {
        txDepth = Math.max(0, txDepth - 1);
        try {
          if (depth === 0) {
            _rawDb.exec('ROLLBACK;');
          } else {
            _rawDb.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
          }
        } catch (rollbackErr) {
          console.error('Rollback failed:', rollbackErr.message);
        }
        throw err;
      }
    };
  };
  return db;
}

function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      current_value REAL NOT NULL DEFAULT 0,
      date_added TEXT NOT NULL DEFAULT (date('now')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS liabilities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      category TEXT NOT NULL,
      current_value REAL NOT NULL DEFAULT 0,
      date_added TEXT NOT NULL DEFAULT (date('now')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS cashflow (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL CHECK(type IN ('income','expense','transfer')),
      amount REAL NOT NULL DEFAULT 0,
      category TEXT NOT NULL,
      date TEXT NOT NULL DEFAULT (date('now')),
      description TEXT DEFAULT '',
      is_recurring INTEGER DEFAULT 0,
      frequency TEXT DEFAULT NULL,
      account_id INTEGER DEFAULT NULL,
      to_account_id INTEGER DEFAULT NULL,
      adjust_balance INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS investments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      asset_name TEXT NOT NULL,
      category TEXT NOT NULL,
      buy_price REAL NOT NULL DEFAULT 0,
      current_price REAL NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 1,
      buy_date TEXT NOT NULL DEFAULT (date('now')),
      platform TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      currency TEXT,
      ticker TEXT DEFAULT '',
      is_sip INTEGER DEFAULT 0,
      sip_monthly REAL DEFAULT 0,
      interest_rate REAL NOT NULL DEFAULT 0,
      maturity_date TEXT DEFAULT NULL,
      tenure TEXT DEFAULT '',
      payout_frequency TEXT DEFAULT 'Payment on Maturity',
      receiving_account_id INTEGER DEFAULT NULL,
      receiving_account_name TEXT DEFAULT '',
      source_account_id INTEGER DEFAULT NULL,
      source_account_name TEXT DEFAULT '',
      last_interest_date TEXT DEFAULT NULL,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('asset','liability','income','expense','investment','transfer')),
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      direct_assets REAL NOT NULL DEFAULT 0,
      total_assets REAL NOT NULL DEFAULT 0,
      total_liabilities REAL NOT NULL DEFAULT 0,
      net_worth REAL NOT NULL DEFAULT 0,
      investment_value REAL NOT NULL DEFAULT 0,
      investment_pnl REAL NOT NULL DEFAULT 0,
      monthly_income REAL NOT NULL DEFAULT 0,
      monthly_expenses REAL NOT NULL DEFAULT 0,
      snapshot_date TEXT NOT NULL DEFAULT (datetime('now')),
      is_manual INTEGER DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS budgets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category TEXT NOT NULL,
      monthly_limit REAL NOT NULL DEFAULT 0,
      month INTEGER,
      year INTEGER,
      start_date TEXT,
      end_date TEXT,
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS budget_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      budget_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      amount REAL NOT NULL DEFAULT 0,
      date TEXT NOT NULL DEFAULT (date('now')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (budget_id) REFERENCES budgets(id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER UNIQUE,
      currency TEXT DEFAULT 'INR',
      currency_symbol TEXT DEFAULT '₹',
      date_format TEXT DEFAULT 'DD/MM/YYYY',
      app_name TEXT DEFAULT 'Net Worth Tracker',
      theme TEXT DEFAULT 'dark',
      dashboard_layout TEXT DEFAULT NULL,
      exchange_rates TEXT DEFAULT NULL,
      gdrive_client_id TEXT DEFAULT NULL,
      gdrive_client_secret TEXT DEFAULT NULL,
      gdrive_refresh_token TEXT DEFAULT NULL,
      dropbox_client_id TEXT DEFAULT NULL,
      dropbox_client_secret TEXT DEFAULT NULL,
      dropbox_refresh_token TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS goals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      target_amount REAL NOT NULL,
      current_amount REAL NOT NULL DEFAULT 0,
      target_date TEXT,
      color TEXT DEFAULT '#14b8a6',
      icon TEXT DEFAULT '🎯',
      linked_asset_id INTEGER,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (linked_asset_id) REFERENCES assets(id)
    );

    CREATE TABLE IF NOT EXISTS goal_contributions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      goal_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      date TEXT NOT NULL DEFAULT (date('now')),
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (goal_id) REFERENCES goals(id)
    );

    CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      amount REAL NOT NULL,
      category TEXT NOT NULL,
      frequency TEXT NOT NULL DEFAULT 'monthly',
      next_due_date TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      created_at TEXT DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS insurance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      policy_name TEXT NOT NULL,
      provider TEXT NOT NULL,
      policy_type TEXT NOT NULL,
      policy_number TEXT DEFAULT '',
      sum_assured REAL NOT NULL DEFAULT 0,
      cash_value REAL DEFAULT 0,
      premium_amount REAL NOT NULL DEFAULT 0,
      premium_frequency TEXT NOT NULL DEFAULT 'annual',
      next_due_date TEXT DEFAULT NULL,
      start_date TEXT DEFAULT NULL,
      maturity_date TEXT DEFAULT NULL,
      account_id INTEGER DEFAULT NULL,
      nominee TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT DEFAULT '',
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);
  const exists = db.prepare('SELECT id FROM settings LIMIT 1').get();
  if (!exists) {
    db.prepare("INSERT INTO settings (currency, currency_symbol, date_format, app_name) VALUES ('INR', '₹', 'DD/MM/YYYY', 'Net Worth Tracker')").run();
  }

  ensureBudgetColumns(db);
  ensureSnapshotColumns(db);
  ensureInvestmentColumns(db);
  ensureSettingsColumns(db);
  ensureGoalColumns(db);
  ensureSubscriptionColumns(db);
  ensureAssetColumns(db);
  ensureLiabilityColumns(db);
  ensureCashflowColumns(db);

  // Auto-seed default categories if none exist (e.g., fresh Electron install)
  const catCount = db.prepare('SELECT COUNT(*) AS cnt FROM categories').get();
  if (!catCount || catCount.cnt === 0) {
    seedDefaultCategories(db);
  }
  ensureCategoriesColumns(db);
  ensureInsuranceTable(db);
  ensureMultiUserSchema(db);
  ensureUserColumns(db);
}

function ensureUserColumns(db) {
  try {
    const cols = db.prepare('PRAGMA table_info(users)').all().map(c => c.name);
    if (!cols.includes('email')) {
      db.exec("ALTER TABLE users ADD COLUMN email TEXT DEFAULT NULL");
    }
    if (!cols.includes('reset_token')) {
      db.exec("ALTER TABLE users ADD COLUMN reset_token TEXT DEFAULT NULL");
    }
    if (!cols.includes('reset_token_expiry')) {
      db.exec("ALTER TABLE users ADD COLUMN reset_token_expiry TEXT DEFAULT NULL");
    }
    if (!cols.includes('token_version')) {
      db.exec("ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0");
    }
  } catch (e) {
    console.warn('[DB] ensureUserColumns note:', e.message);
  }
}

function ensureMultiUserSchema(db) {
  // Determine default user ID for migrating legacy data
  let defaultUserId = null;
  try {
    const primaryUser = db.prepare("SELECT id FROM users WHERE username = 'DX101'").get()
      || db.prepare("SELECT id FROM users ORDER BY id ASC LIMIT 1").get();
    if (primaryUser && primaryUser.id) defaultUserId = primaryUser.id;
  } catch (e) {}

  // 1. Migrate settings table to remove CHECK(id = 1) if present
  try {
    const settingsSqlRow = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='settings'").get();
    const settingsSql = (settingsSqlRow?.sql || '').toLowerCase();
    if (settingsSql.includes('check') && (settingsSql.includes('id = 1') || settingsSql.includes('id=1') || settingsSql.includes('id =1') || settingsSql.includes('id= 1'))) {
      const rows = db.prepare("SELECT * FROM settings").all();
      db.exec(`
        CREATE TABLE settings_clean (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER UNIQUE,
          currency TEXT DEFAULT 'INR',
          currency_symbol TEXT DEFAULT '₹',
          date_format TEXT DEFAULT 'DD/MM/YYYY',
          app_name TEXT DEFAULT 'Net Worth Tracker',
          theme TEXT DEFAULT 'dark',
          dashboard_layout TEXT DEFAULT NULL,
          exchange_rates TEXT DEFAULT NULL,
          gdrive_client_id TEXT DEFAULT NULL,
          gdrive_client_secret TEXT DEFAULT NULL,
          gdrive_refresh_token TEXT DEFAULT NULL,
          dropbox_client_id TEXT DEFAULT NULL,
          dropbox_client_secret TEXT DEFAULT NULL,
          dropbox_refresh_token TEXT DEFAULT NULL
        );
      `);

      for (const row of rows) {
        const targetUid = row.user_id || defaultUserId || null;
        db.prepare(`
          INSERT OR IGNORE INTO settings_clean (
            user_id, currency, currency_symbol, date_format, app_name, theme,
            dashboard_layout, exchange_rates, gdrive_client_id, gdrive_client_secret,
            gdrive_refresh_token, dropbox_client_id, dropbox_client_secret, dropbox_refresh_token
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          targetUid,
          row.currency || 'INR',
          row.currency_symbol || '₹',
          row.date_format || 'DD/MM/YYYY',
          row.app_name || 'Net Worth Tracker',
          row.theme || 'dark',
          row.dashboard_layout || null,
          row.exchange_rates || null,
          row.gdrive_client_id || null,
          row.gdrive_client_secret || null,
          row.gdrive_refresh_token || null,
          row.dropbox_client_id || null,
          row.dropbox_client_secret || null,
          row.dropbox_refresh_token || null
        );
      }

      db.exec(`
        DROP TABLE settings;
        ALTER TABLE settings_clean RENAME TO settings;
      `);
      console.log('Successfully migrated settings table: removed CHECK(id = 1)');
    }
  } catch (err) {
    console.warn('Settings table migration note:', err.message);
  }

  // 2. Ensure user_id column on all tables and backfill legacy rows only if users exist
  const tables = [
    'assets', 'liabilities', 'cashflow', 'investments', 'snapshots',
    'budgets', 'budget_expenses', 'goals', 'goal_contributions',
    'subscriptions', 'insurance', 'categories', 'settings'
  ];

  for (const table of tables) {
    try {
      const columns = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
      if (!columns.includes('user_id')) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN user_id INTEGER DEFAULT NULL`);
        if (table !== 'categories' && defaultUserId !== null) {
          db.prepare(`UPDATE ${table} SET user_id = ? WHERE user_id IS NULL`).run(defaultUserId);
        }
      }
    } catch (e) {
      console.warn(`Could not add user_id to ${table}:`, e.message);
    }
  }

  // Ensure default index on user_id for high-speed queries
  for (const table of ['assets', 'liabilities', 'cashflow', 'investments', 'snapshots', 'budgets', 'goals', 'insurance', 'subscriptions']) {
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_user_id ON ${table}(user_id);`);
    } catch (e) {}
  }
}

function ensureBudgetColumns(db) {
  const columns = db.prepare('PRAGMA table_info(budgets)').all().map((column) => column.name);
  if (!columns.includes('start_date')) db.exec('ALTER TABLE budgets ADD COLUMN start_date TEXT');
  if (!columns.includes('end_date')) db.exec('ALTER TABLE budgets ADD COLUMN end_date TEXT');
  if (!columns.includes('notes')) db.exec("ALTER TABLE budgets ADD COLUMN notes TEXT DEFAULT ''");
}

function ensureSnapshotColumns(db) {
  const columns = db.prepare('PRAGMA table_info(snapshots)').all().map((column) => column.name);
  if (!columns.includes('direct_assets')) db.exec('ALTER TABLE snapshots ADD COLUMN direct_assets REAL NOT NULL DEFAULT 0');
}

function ensureInvestmentColumns(db) {
  const columns = db.prepare('PRAGMA table_info(investments)').all().map((column) => column.name);
  if (!columns.includes('interest_rate')) db.exec('ALTER TABLE investments ADD COLUMN interest_rate REAL NOT NULL DEFAULT 0');
  if (!columns.includes('maturity_date')) db.exec('ALTER TABLE investments ADD COLUMN maturity_date TEXT');
  if (!columns.includes('currency')) db.exec('ALTER TABLE investments ADD COLUMN currency TEXT');
  if (!columns.includes('ticker')) db.exec('ALTER TABLE investments ADD COLUMN ticker TEXT DEFAULT ""');
  if (!columns.includes('tenure')) db.exec("ALTER TABLE investments ADD COLUMN tenure TEXT DEFAULT ''");
  if (!columns.includes('payout_frequency')) db.exec("ALTER TABLE investments ADD COLUMN payout_frequency TEXT DEFAULT 'Payment on Maturity'");
  if (!columns.includes('receiving_account_id')) db.exec('ALTER TABLE investments ADD COLUMN receiving_account_id INTEGER DEFAULT NULL');
  if (!columns.includes('receiving_account_name')) db.exec("ALTER TABLE investments ADD COLUMN receiving_account_name TEXT DEFAULT ''");
  if (!columns.includes('source_account_id')) db.exec('ALTER TABLE investments ADD COLUMN source_account_id INTEGER DEFAULT NULL');
  if (!columns.includes('source_account_name')) db.exec("ALTER TABLE investments ADD COLUMN source_account_name TEXT DEFAULT ''");
  if (!columns.includes('last_interest_date')) db.exec('ALTER TABLE investments ADD COLUMN last_interest_date TEXT DEFAULT NULL');
  if (!columns.includes('previous_close')) db.exec('ALTER TABLE investments ADD COLUMN previous_close REAL DEFAULT NULL');
}

function ensureSettingsColumns(db) {
  const columns = db.prepare('PRAGMA table_info(settings)').all().map((column) => column.name);
  if (!columns.includes('app_name')) db.exec("ALTER TABLE settings ADD COLUMN app_name TEXT DEFAULT 'Net Worth Tracker'");
  if (!columns.includes('dashboard_layout')) db.exec("ALTER TABLE settings ADD COLUMN dashboard_layout TEXT DEFAULT NULL");
  if (!columns.includes('exchange_rates')) db.exec("ALTER TABLE settings ADD COLUMN exchange_rates TEXT DEFAULT NULL");
  if (!columns.includes('gdrive_client_id')) db.exec("ALTER TABLE settings ADD COLUMN gdrive_client_id TEXT DEFAULT NULL");
  if (!columns.includes('gdrive_client_secret')) db.exec("ALTER TABLE settings ADD COLUMN gdrive_client_secret TEXT DEFAULT NULL");
  if (!columns.includes('gdrive_refresh_token')) db.exec("ALTER TABLE settings ADD COLUMN gdrive_refresh_token TEXT DEFAULT NULL");
  if (!columns.includes('dropbox_client_id')) db.exec("ALTER TABLE settings ADD COLUMN dropbox_client_id TEXT DEFAULT NULL");
  if (!columns.includes('dropbox_client_secret')) db.exec("ALTER TABLE settings ADD COLUMN dropbox_client_secret TEXT DEFAULT NULL");
  if (!columns.includes('dropbox_refresh_token')) db.exec("ALTER TABLE settings ADD COLUMN dropbox_refresh_token TEXT DEFAULT NULL");
}

function ensureAssetColumns(db) {
  const columns = db.prepare('PRAGMA table_info(assets)').all().map((column) => column.name);
  if (!columns.includes('currency')) db.exec("ALTER TABLE assets ADD COLUMN currency TEXT DEFAULT NULL");
}

function ensureLiabilityColumns(db) {
  const columns = db.prepare('PRAGMA table_info(liabilities)').all().map((column) => column.name);
  if (!columns.includes('interest_rate')) db.exec("ALTER TABLE liabilities ADD COLUMN interest_rate REAL DEFAULT NULL");
  if (!columns.includes('minimum_payment')) db.exec("ALTER TABLE liabilities ADD COLUMN minimum_payment REAL DEFAULT NULL");
  if (!columns.includes('currency')) db.exec("ALTER TABLE liabilities ADD COLUMN currency TEXT DEFAULT NULL");
  if (!columns.includes('total_emis')) db.exec("ALTER TABLE liabilities ADD COLUMN total_emis INTEGER DEFAULT NULL");
  if (!columns.includes('remaining_emis')) db.exec("ALTER TABLE liabilities ADD COLUMN remaining_emis INTEGER DEFAULT NULL");
  if (!columns.includes('maturity_date')) db.exec("ALTER TABLE liabilities ADD COLUMN maturity_date TEXT DEFAULT NULL");
  if (!columns.includes('emi_day')) db.exec("ALTER TABLE liabilities ADD COLUMN emi_day INTEGER DEFAULT NULL");
}

function ensureGoalColumns(db) {
  // If we ever need to add columns to goals or contributions later, do it here.
}

function ensureSubscriptionColumns(db) {
  // Add columns to subscriptions later if needed
}

function ensureCashflowColumns(db) {
  const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='cashflow'").get();
  const sql = tableInfo?.sql || '';

  if (!sql.includes("'transfer'") || !sql.includes('account_id') || !sql.includes('to_account_id') || !sql.includes('adjust_balance')) {
    const oldCols = db.prepare('PRAGMA table_info(cashflow)').all().map(c => c.name);
    const hasAccountId = oldCols.includes('account_id');
    const hasToAccountId = oldCols.includes('to_account_id');
    const hasAdjust = oldCols.includes('adjust_balance');
    const hasUserId = oldCols.includes('user_id');

    db.exec(`
      CREATE TABLE IF NOT EXISTS cashflow_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL CHECK(type IN ('income','expense','transfer')),
        amount REAL NOT NULL DEFAULT 0,
        category TEXT NOT NULL,
        date TEXT NOT NULL DEFAULT (date('now')),
        description TEXT DEFAULT '',
        is_recurring INTEGER DEFAULT 0,
        frequency TEXT DEFAULT NULL,
        account_id INTEGER DEFAULT NULL,
        to_account_id INTEGER DEFAULT NULL,
        adjust_balance INTEGER DEFAULT 1,
        created_at TEXT DEFAULT (datetime('now')),
        updated_at TEXT DEFAULT (datetime('now'))${hasUserId ? ',\n        user_id INTEGER DEFAULT NULL' : ''}
      );
    `);

    const selectCols = `
      id, type, amount, category, date, description, is_recurring, frequency,
      ${hasAccountId ? 'account_id' : 'NULL AS account_id'},
      ${hasToAccountId ? 'to_account_id' : 'NULL AS to_account_id'},
      ${hasAdjust ? 'adjust_balance' : '1 AS adjust_balance'},
      created_at, updated_at${hasUserId ? ', user_id' : ''}
    `;

    db.exec(`
      INSERT INTO cashflow_new (id, type, amount, category, date, description, is_recurring, frequency, account_id, to_account_id, adjust_balance, created_at, updated_at${hasUserId ? ', user_id' : ''})
      SELECT ${selectCols} FROM cashflow;
      DROP TABLE cashflow;
      ALTER TABLE cashflow_new RENAME TO cashflow;
    `);
  }

  const cfCols = db.prepare('PRAGMA table_info(cashflow)').all().map(c => c.name);
  if (!cfCols.includes('investment_id')) {
    db.exec('ALTER TABLE cashflow ADD COLUMN investment_id INTEGER DEFAULT NULL');
  }
}

function ensureCategoriesColumns(db) {
  const catTable = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='categories'").get();
  if (catTable && catTable.sql && !catTable.sql.includes("'transfer'")) {
    const oldCols = db.prepare('PRAGMA table_info(categories)').all().map(c => c.name);
    const hasUserId = oldCols.includes('user_id');
    db.exec(`
      CREATE TABLE categories_new (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('asset','liability','income','expense','investment','transfer')),
        created_at TEXT DEFAULT (datetime('now'))${hasUserId ? ',\n        user_id INTEGER DEFAULT NULL' : ''}
      );
      INSERT INTO categories_new (id, name, type, created_at${hasUserId ? ', user_id' : ''})
      SELECT id, name, type, created_at${hasUserId ? ', user_id' : ''} FROM categories;
      DROP TABLE categories;
      ALTER TABLE categories_new RENAME TO categories;
    `);
  }

  // Ensure default transfer categories are seeded
  const transferCount = db.prepare("SELECT COUNT(*) AS cnt FROM categories WHERE type = 'transfer'").get();
  if (!transferCount || transferCount.cnt === 0) {
    const defaultTransfer = [
      'Transfer',
      'Trading Account Fund',
      'Stock Broker Deposit',
      'Investment Deposit',
      'ATM Cash Withdrawal',
      'Wallet Top-up',
      'Credit Card Payment',
      'Savings Transfer',
      'Other Transfer'
    ];
    const insertCat = db.prepare('INSERT INTO categories (name, type) VALUES (?, ?)');
    for (const cat of defaultTransfer) {
      insertCat.run(cat, 'transfer');
    }
  }

  // Ensure key asset categories exist
  const ensureCat = (name, type) => {
    const found = db.prepare('SELECT id FROM categories WHERE name = ? AND type = ?').get(name, type);
    if (!found) {
      db.prepare('INSERT INTO categories (name, type) VALUES (?, ?)').run(name, type);
    }
  };
  ensureCat('Trading / Brokerage Account', 'asset');
  ensureCat('ETF', 'asset');
  ensureCat('Fixed Deposit (FD)', 'investment');
  ensureCat('Recurring Deposit (RD)', 'investment');
  ensureCat('Bonds', 'investment');
  const legacyFdrdCat = db.prepare("SELECT id FROM categories WHERE name = 'FD/RD' AND type = 'investment' LIMIT 1").get();
  if (legacyFdrdCat) {
    db.prepare("DELETE FROM categories WHERE name = 'FD/RD' AND type = 'investment'").run();
  }
  const legacyFdrdInv = db.prepare("SELECT id FROM investments WHERE category = 'FD/RD' LIMIT 1").get();
  if (legacyFdrdInv) {
    db.prepare("UPDATE investments SET category = 'Fixed Deposit (FD)' WHERE category = 'FD/RD'").run();
  }
}

function ensureInsuranceTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS insurance (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      policy_name TEXT NOT NULL,
      provider TEXT NOT NULL,
      policy_type TEXT NOT NULL,
      policy_number TEXT DEFAULT '',
      sum_assured REAL NOT NULL DEFAULT 0,
      cash_value REAL DEFAULT 0,
      premium_amount REAL NOT NULL DEFAULT 0,
      premium_frequency TEXT NOT NULL DEFAULT 'annual',
      next_due_date TEXT DEFAULT NULL,
      start_date TEXT DEFAULT NULL,
      maturity_date TEXT DEFAULT NULL,
      account_id INTEGER DEFAULT NULL,
      nominee TEXT DEFAULT '',
      status TEXT NOT NULL DEFAULT 'active',
      notes TEXT DEFAULT '',
      policy_term TEXT DEFAULT '',
      maturity_payout_option TEXT DEFAULT 'Payment on Maturity (Lump Sum)',
      maturity_amount REAL DEFAULT 0,
      vested_bonus REAL DEFAULT 0,
      loyalty_addition REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
  `);

  const cols = db.prepare('PRAGMA table_info(insurance)').all().map(c => c.name);
  if (!cols.includes('policy_term')) db.exec("ALTER TABLE insurance ADD COLUMN policy_term TEXT DEFAULT ''");
  if (!cols.includes('maturity_payout_option')) db.exec("ALTER TABLE insurance ADD COLUMN maturity_payout_option TEXT DEFAULT 'Payment on Maturity (Lump Sum)'");
  if (!cols.includes('maturity_amount')) db.exec("ALTER TABLE insurance ADD COLUMN maturity_amount REAL DEFAULT 0");
  if (!cols.includes('vested_bonus')) db.exec("ALTER TABLE insurance ADD COLUMN vested_bonus REAL DEFAULT 0");
  if (!cols.includes('loyalty_addition')) db.exec("ALTER TABLE insurance ADD COLUMN loyalty_addition REAL DEFAULT 0");
}

function seedDefaultCategories(db) {
  const insertCat = (name, type) =>
    db.prepare('INSERT INTO categories (name, type) VALUES (?, ?)').run(name, type);

  // Asset categories
  insertCat('Cash', 'asset');
  insertCat('Bank Accounts', 'asset');
  insertCat('Trading / Brokerage Account', 'asset');
  insertCat('Real Estate', 'asset');
  insertCat('Vehicles', 'asset');
  insertCat('Crypto', 'asset');
  insertCat('Stocks', 'asset');
  insertCat('Mutual Funds', 'asset');
  insertCat('ETF', 'asset');
  insertCat('PF/PPF', 'asset');
  insertCat('Gold', 'asset');
  insertCat('Other', 'asset');
  // Liability categories
  insertCat('Home Loan', 'liability');
  insertCat('Car Loan', 'liability');
  insertCat('Personal Loan', 'liability');
  insertCat('Credit Card', 'liability');
  insertCat('Other Debt', 'liability');
  // Income categories
  insertCat('Salary', 'income');
  insertCat('Freelance', 'income');
  insertCat('Rental', 'income');
  insertCat('Dividends', 'income');
  insertCat('Interest', 'income');
  insertCat('Business', 'income');
  insertCat('Other', 'income');
  // Expense categories
  insertCat('Housing', 'expense');
  insertCat('Food', 'expense');
  insertCat('Transport', 'expense');
  insertCat('EMI/Loan Payments', 'expense');
  insertCat('Subscriptions', 'expense');
  insertCat('Medical', 'expense');
  insertCat('Utilities', 'expense');
  insertCat('Entertainment', 'expense');
  insertCat('Shopping', 'expense');
  insertCat('Education', 'expense');
  insertCat('Insurance', 'expense');
  insertCat('Other', 'expense');
  // Investment categories
  insertCat('Stocks', 'investment');
  insertCat('Mutual Funds', 'investment');
  insertCat('National Pension System (NPS)', 'investment');
  insertCat('Crypto', 'investment');
  insertCat('Fixed Deposit (FD)', 'investment');
  insertCat('Recurring Deposit (RD)', 'investment');
  insertCat('Bonds', 'investment');
  insertCat('Real Estate', 'investment');
  insertCat('Gold', 'investment');
  insertCat('SIP', 'investment');
  // Transfer categories
  insertCat('Transfer', 'transfer');
  insertCat('Trading Account Fund', 'transfer');
  insertCat('Stock Broker Deposit', 'transfer');
  insertCat('Investment Deposit', 'transfer');
  insertCat('ATM Cash Withdrawal', 'transfer');
  insertCat('Wallet Top-up', 'transfer');
  insertCat('Credit Card Payment', 'transfer');
  insertCat('Savings Transfer', 'transfer');
  insertCat('Other Transfer', 'transfer');

  console.log('Default categories seeded: ' +
    '10 asset, 5 liability, 7 income, 12 expense, 8 investment, 9 transfer');
}

module.exports = {
  initDb,
  reloadDb,
  getDb,
  flushDbToDisk,
  atomicWriteFileSync,
  getWriteSeq,
  withSkipCloudSync,
  markPendingSync,
  clearPendingSync,
  hasPendingSync,
  ensureBudgetColumns,
  ensureSnapshotColumns,
  ensureInvestmentColumns,
  ensureSettingsColumns,
  ensureCashflowColumns,
  ensureCategoriesColumns,
  ensureInsuranceTable,
  ensureUserColumns,
  DB_PATH
};
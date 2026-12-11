require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });

const express = require('express');
const cors = require('cors');
const path = require('path');
const { initDb, flushDbToDisk, DB_PATH } = require('./db');
const { startCloudSyncScheduler, isCloudSyncBusy } = require('./gdrive-sync');
const { authMiddleware } = require('./middleware/auth');

const assetsRoutes = require('./routes/assets');
const liabilitiesRoutes = require('./routes/liabilities');
const cashflowRoutes = require('./routes/cashflow');
const investmentsRoutes = require('./routes/investments');
const snapshotsRoutes = require('./routes/snapshots');
const settingsRoutes = require('./routes/settings');
const categoriesRoutes = require('./routes/categories');
const budgetsRoutes = require('./routes/budgets');
const authRoutes = require('./routes/auth');
const goalsRoutes = require('./routes/goals');
const subscriptionsRoutes = require('./routes/subscriptions');
const insuranceRoutes = require('./routes/insurance');
const backupRoutes = require('./routes/backup');

const app = express();
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3001;
const CLIENT_BUILD_PATH = process.env.CLIENT_BUILD_PATH || path.join(__dirname, '..', 'client', 'dist');

const isProduction = process.env.NODE_ENV === 'production';

app.use(cors({
  origin: true,
  credentials: true,
}));
app.use(express.json());

let dbReady = false;
let dbInitError = null;
let dbReadyPromise = null;

// Fast health check endpoint (responds immediately even while DB/cloud boot restore runs)
app.get('/api/health', (req, res) => {
  if (dbInitError) {
    return res.status(503).json({ ok: false, error: dbInitError.message, timestamp: Date.now() });
  }
  res.json({ ok: true, dbReady, timestamp: Date.now() });
});

// Ensure API routes wait for initDb() to finish before querying SQLite
app.use('/api', async (req, res, next) => {
  if (req.path === '/health') return next();
  if (dbReady) return next();
  if (dbInitError) {
    return res.status(503).json({ error: 'Database initialization failed: ' + dbInitError.message });
  }
  try {
    if (dbReadyPromise) await dbReadyPromise;
    if (dbInitError) {
      return res.status(503).json({ error: 'Database initialization failed: ' + dbInitError.message });
    }
    next();
  } catch (err) {
    res.status(503).json({ error: 'Server is still starting up, please try again in a few seconds.' });
  }
});

// Public auth routes (no middleware)
app.use('/api/auth', authRoutes);

// Protected API routes
app.use('/api/assets', authMiddleware, assetsRoutes);
app.use('/api/liabilities', authMiddleware, liabilitiesRoutes);
app.use('/api/cashflow', authMiddleware, cashflowRoutes);
app.use('/api/investments', authMiddleware, investmentsRoutes);
app.use('/api/snapshots', authMiddleware, snapshotsRoutes);
app.use('/api/settings', authMiddleware, settingsRoutes);
app.use('/api/categories', authMiddleware, categoriesRoutes);
app.use('/api/budgets', authMiddleware, budgetsRoutes);
app.use('/api/goals', authMiddleware, goalsRoutes);
app.use('/api/subscriptions', authMiddleware, subscriptionsRoutes);
app.use('/api/insurance', authMiddleware, insuranceRoutes);
app.use('/api/backup', backupRoutes);

// Catch-all for undefined API routes (ensure JSON is returned instead of HTML)
app.all('/api/*', (req, res) => {
  res.status(404).json({ error: `API endpoint not found: ${req.method} ${req.originalUrl}` });
});

// Global API error handler ensuring JSON responses
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  console.error('[server error]', err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error' });
});

// Serve static client build in production
const clientBuildPath = CLIENT_BUILD_PATH;
app.use(express.static(clientBuildPath));
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api')) return next();
  res.sendFile(path.join(clientBuildPath, 'index.html'), (err) => {
    if (err) next();
  });
});

// Initialise DB then start listening
let httpServer = null;
let isShuttingDown = false;

async function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;
  const waitStart = Date.now();
  while (isCloudSyncBusy() && Date.now() - waitStart < 2000) {
    await new Promise(r => setTimeout(r, 100));
  }
  try { flushDbToDisk(); } catch (_) {}
  if (httpServer) {
    await new Promise(resolve => {
      httpServer.close(() => resolve());
      setTimeout(resolve, 1000);
    });
  }
  if (typeof process.send === 'function') {
    try { process.send({ type: 'shutdown-complete' }); } catch (_) {}
  }
  process.exit(0);
}

process.on('message', (msg) => {
  if (msg && msg.type === 'shutdown') gracefulShutdown();
});
process.on('SIGTERM', gracefulShutdown);
process.on('SIGINT', gracefulShutdown);

httpServer = app.listen(PORT, '0.0.0.0', () => {
  console.log(`Server running on http://0.0.0.0:${PORT} (accessible locally and on LAN)`);
});

dbReadyPromise = initDb().then(() => {
  dbReady = true;
  startCloudSyncScheduler(DB_PATH);
}).catch(err => {
  dbInitError = err;
  console.error('Failed to initialise database:', err);
  if (!process.env.RENDER) {
    process.exit(1);
  }
});
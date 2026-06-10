import express from 'express';
import cors from 'cors';
import 'dotenv/config';
import api from './src/routes/index.js';
import { db } from './src/data/store.js';
import { schedulePersist, flushNow, closeDb } from './src/data/persistence.js';

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '5mb' }));

// Write-through persistence: after any successful mutation, snapshot to SQLite.
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'OPTIONS') {
    res.on('finish', () => { if (res.statusCode < 400) schedulePersist(db); });
  }
  next();
});

// Health check
app.get(['/api/health', '/api/v1/health'], (req, res) => {
  res.json({
    status: 'ok',
    service: 'Gym Management Platform API',
    version: 'v1',
    counts: {
      organizations: db.organizations.length,
      branches: db.branches.length,
      members: db.members.length,
      trainers: db.trainers.length,
    },
  });
});

// Mount the same API under an unversioned and a versioned path. Native apps
// should target /api/v1 so future breaking changes can ship as /api/v2 without
// disrupting existing clients.
app.use('/api/v1', api);
app.use('/api', api);

// 404
app.use((req, res) => res.status(404).json({ message: 'Route not found' }));

// Error handler
app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ message: err.message || 'Internal server error' });
});

const server = app.listen(PORT, () => {
  console.log(`\n🏋️  Gym Management Platform API running on http://localhost:${PORT}`);
  console.log(`    Health: http://localhost:${PORT}/api/health\n`);
});

// Flush pending writes and close cleanly on shutdown.
let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\n💾 Flushing data to SQLite before exit…');
  try { flushNow(db); closeDb(); } catch (e) { console.error(e); }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('beforeExit', () => { try { flushNow(db); } catch {} });

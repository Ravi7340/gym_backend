// SQLite write-through persistence for the in-memory store.
//
// Strategy: the app keeps working entirely against the in-memory `db` arrays
// (so no route code changes). This layer (1) loads those arrays from SQLite on
// boot and (2) snapshots them back after every mutation (debounced) and on
// shutdown. Each collection is one table of (id, json) rows; `master` is a
// single JSON row in a meta table.
import Database from 'better-sqlite3';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'gym.db');

// Persisted array collections (everything except ephemeral 2FA challenges).
export const ARRAY_COLLECTIONS = [
  'users', 'organizations', 'plans', 'branches', 'membershipPlans', 'members',
  'trainers', 'attendance', 'payments', 'leads', 'equipment', 'classes',
  'workoutPlans', 'dietPlans', 'progress', 'auditLogs',
  'notificationTemplates', 'notificationsSent', 'classBookings',
];

let sqlite = null;
let pending = null;

export function initDb() {
  sqlite = new Database(DB_PATH);
  sqlite.pragma('journal_mode = WAL');
  for (const c of ARRAY_COLLECTIONS) {
    sqlite.prepare(`CREATE TABLE IF NOT EXISTS "${c}" (id TEXT PRIMARY KEY, data TEXT NOT NULL)`).run();
  }
  sqlite.prepare('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, data TEXT NOT NULL)').run();
  return sqlite;
}

// True if the database already holds seeded data.
export function hasData() {
  return sqlite.prepare('SELECT COUNT(*) AS n FROM users').get().n > 0;
}

// Load all persisted rows into the in-memory db object (mutates in place).
export function loadInto(db) {
  for (const c of ARRAY_COLLECTIONS) {
    const rows = sqlite.prepare(`SELECT data FROM "${c}"`).all();
    db[c] = rows.map((r) => JSON.parse(r.data));
  }
  const m = sqlite.prepare("SELECT data FROM meta WHERE key = 'master'").get();
  if (m) db.master = JSON.parse(m.data);
}

// Snapshot the entire in-memory store into SQLite in a single transaction.
export function persist(db) {
  if (!sqlite) return;
  const tx = sqlite.transaction(() => {
    for (const c of ARRAY_COLLECTIONS) {
      sqlite.prepare(`DELETE FROM "${c}"`).run();
      const ins = sqlite.prepare(`INSERT INTO "${c}" (id, data) VALUES (?, ?)`);
      for (const row of db[c] || []) {
        if (row && row.id != null) ins.run(String(row.id), JSON.stringify(row));
      }
    }
    sqlite.prepare(
      "INSERT INTO meta (key, data) VALUES ('master', ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data"
    ).run(JSON.stringify(db.master || {}));
  });
  tx();
}

// Debounced write-through: coalesces bursts of mutations into one snapshot.
export function schedulePersist(db, delay = 400) {
  if (pending) clearTimeout(pending);
  pending = setTimeout(() => { pending = null; persist(db); }, delay);
}

// Flush immediately (used on shutdown) and close the handle.
export function flushNow(db) {
  if (pending) { clearTimeout(pending); pending = null; }
  persist(db);
}

export function closeDb() {
  if (sqlite) { sqlite.close(); sqlite = null; }
}

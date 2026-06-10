import { db, uid } from '../data/store.js';

// Record a single audit entry.
export function recordAudit(user, action, entity, entityId, summary) {
  db.auditLogs.push({
    id: uid(),
    orgId: user?.orgId ?? null,
    branchId: user?.branchId ?? null,
    userId: user?.id ?? null,
    userName: user?.name ?? 'System',
    role: user?.role ?? null,
    action,                 // CREATE | UPDATE | DELETE | LOGIN | STATUS | SEND
    entity,                 // members, payments, branches, ...
    entityId: entityId ?? null,
    summary,
    at: new Date().toISOString(),
  });
  // keep the log bounded in this in-memory demo
  if (db.auditLogs.length > 5000) db.auditLogs.splice(0, db.auditLogs.length - 5000);
}

const ACTION_MAP = { POST: 'CREATE', PUT: 'UPDATE', PATCH: 'UPDATE', DELETE: 'DELETE' };
const singular = (s) => s.replace(/-/g, ' ').replace(/s$/, '');

// Express middleware: auto-record every successful mutation.
export function autoAudit(req, res, next) {
  if (req.method === 'GET' || req.method === 'OPTIONS') return next();

  // Capture the path now — by the time 'finish' fires, req.path is the
  // sub-router-relative path (often just '/').
  const path = req.originalUrl.split('?')[0].replace(/^\/api\//, '');
  const seg = path.split('/').filter(Boolean)[0] || 'resource';

  // Security routes record their own meaningful audit entries.
  if (seg === 'security') return next();

  const origJson = res.json.bind(res);
  let payload;
  res.json = (body) => { payload = body; return origJson(body); };

  res.on('finish', () => {
    if (res.statusCode >= 400 || !req.user) return;
    // status changes carry their own verb
    let action = ACTION_MAP[req.method] || req.method;
    if (path.includes('/status')) action = 'STATUS';
    if (path.includes('/membership')) action = 'UPDATE';
    if (seg === 'notifications' && path.includes('/send')) action = 'SEND';

    const label = payload?.name || payload?.title || payload?.invoiceNo || payload?.code || '';
    const summary = `${action} ${singular(seg)}${label ? ` — ${label}` : ''}`;
    recordAudit(req.user, action, seg, payload?.id, summary);
  });

  next();
}

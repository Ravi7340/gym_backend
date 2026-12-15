import { db, uid } from '../data/store.js';

// Record a single audit entry.
export function recordAudit(user, action, entity, entityId, summary, extra = {}) {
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
    ...extra,               // changes, ip, device (when available)
  });
  // keep the log bounded in this in-memory demo
  if (db.auditLogs.length > 5000) db.auditLogs.splice(0, db.auditLogs.length - 5000);
}

// URL segment → db collection, so edits can be diffed against the record's previous values.
const COLLECTIONS = {
  members: 'members', payments: 'payments', branches: 'branches', trainers: 'trainers', leads: 'leads',
  equipment: 'equipment', classes: 'classes', 'membership-plans': 'membershipPlans', 'workout-plans': 'workoutPlans',
  'diet-plans': 'dietPlans', progress: 'progress', staff: 'users', organizations: 'organizations',
};
// Never store these in the audit trail (secrets, or large blobs)
const REDACT = new Set(['password', 'qrToken', 'photo', 'documents', 'avatar']);
// Display-only fields the UI sometimes sends back; not real changes
const IGNORE = new Set(['id', 'orgId', 'createdAt', 'memberName', 'memberCode', 'trainerName', 'managerName',
  'memberCount', 'trainerCount', 'branchName', 'planName', 'daysLeft', 'portalAccess', 'documentCount', 'roleLabel',
  'gstAmount', 'seatsLeft', 'isBooked', 'booked']);

const clip = (v) => {
  if (v === undefined) return null;
  const str = typeof v === 'string' ? v : JSON.stringify(v);
  return str && str.length > 140 ? `${str.slice(0, 137)}…` : v;
};
const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

// Short "Chrome on Windows" style label from a user-agent string
function deviceLabel(ua = '') {
  const browser = /Edg\//.test(ua) ? 'Edge' : /OPR\//.test(ua) ? 'Opera' : /Chrome\//.test(ua) ? 'Chrome'
    : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : /okhttp|Dalvik/i.test(ua) ? 'Android app'
    : /CFNetwork/i.test(ua) ? 'iOS app' : ua ? 'Other client' : null;
  const os = /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS'
    : /Mac OS X/.test(ua) ? 'macOS' : /Linux/.test(ua) ? 'Linux' : null;
  return browser ? (os ? `${browser} on ${os}` : browser) : null;
}
export const requestMeta = (req) => ({ ip: req.ip || null, device: deviceLabel(req.headers['user-agent']) });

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

  // Snapshot the target record before the change (PUT/PATCH/DELETE on /<seg>/<id>...)
  const parts = path.split('/').filter(Boolean);
  const collection = COLLECTIONS[seg];
  const before = collection && parts[1] && req.method !== 'POST'
    ? db[collection]?.find((r) => r.id === parts[1]) : null;
  const snapshot = before ? JSON.parse(JSON.stringify(before)) : null;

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
    // Field-level changes: for edits, before → after of the fields that actually changed
    let changes;
    if (snapshot && (action === 'UPDATE' || action === 'STATUS')) {
      const after = db[collection].find((r) => r.id === snapshot.id) || {};
      const keys = new Set([...Object.keys(req.body || {}), ...Object.keys(after)]);
      changes = [...keys]
        .filter((k) => !IGNORE.has(k) && !same(snapshot[k], after[k]))
        .map((k) => (REDACT.has(k) ? { field: k, redacted: true } : { field: k, from: clip(snapshot[k]), to: clip(after[k]) }));
    } else if (action === 'DELETE' && snapshot) {
      // Keep a small record of what was removed
      changes = Object.keys(snapshot)
        .filter((k) => !IGNORE.has(k) && !REDACT.has(k) && !/Id$/.test(k) && snapshot[k] != null && typeof snapshot[k] !== 'object')
        .slice(0, 12).map((k) => ({ field: k, from: clip(snapshot[k]), to: null }));
    }
    recordAudit(req.user, action, seg, payload?.id || snapshot?.id, summary, {
      ...requestMeta(req), ...(changes?.length ? { changes } : {}),
    });
  });

  next();
}

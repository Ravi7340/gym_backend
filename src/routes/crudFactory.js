import express from 'express';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, canAccess, stampTenant } from '../middleware/auth.js';
import { paginate } from '../utils/pagination.js';

// Builds a tenant-scoped CRUD router for a named collection in `db`.
// options:
//   collection   - key in db (e.g. 'members')
//   writeRoles   - roles allowed to create/update/delete
//   decorate(row, user) - optional hook to enrich a row on read
//   branchField  - field holding the row's branch for branch-scoped users (default 'branchId');
//                  null for org-wide records shared by every branch
export function crudRouter({ collection, writeRoles, decorate, branchField = 'branchId' }) {
  const router = express.Router();
  const data = () => db[collection];

  const enrich = (row, user) => (decorate ? decorate(row, user) : row);

  // List (tenant-scoped) with simple query filters
  router.get('/', (req, res) => {
    let rows = scopeFilter(data(), req.user, branchField);
    // generic equality filters from query string (e.g. ?branchId=..&status=..)
    for (const [key, value] of Object.entries(req.query)) {
      if (['page', 'limit', 'q', 'sort'].includes(key)) continue;
      rows = rows.filter((r) => String(r[key]) === String(value));
    }
    if (req.query.q) {
      const q = req.query.q.toLowerCase();
      rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
    }
    rows = rows
      .slice()
      .sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0))
      .map((r) => enrich(r, req.user));
    res.json(paginate(rows, req.query));
  });

  // Read one
  router.get('/:id', (req, res) => {
    const row = data().find((r) => r.id === req.params.id);
    if (!row || !canAccess(row, req.user, branchField)) return res.status(404).json({ message: 'Not found' });
    res.json(enrich(row, req.user));
  });

  // Create
  router.post('/', authorize(...writeRoles), (req, res) => {
    const row = { id: uid(), createdAt: new Date().toISOString(), ...stampTenant(req.body, req.user) };
    if (!row.orgId && req.user.role !== ROLES.PLATFORM_ADMIN) {
      return res.status(400).json({ message: 'Missing tenant context' });
    }
    data().push(row);
    res.status(201).json(enrich(row, req.user));
  });

  // Update
  router.put('/:id', authorize(...writeRoles), (req, res) => {
    const row = data().find((r) => r.id === req.params.id);
    if (!row || !canAccess(row, req.user, branchField)) return res.status(404).json({ message: 'Not found' });
    const { id, orgId, createdAt, ...rest } = req.body; // protect immutable fields
    Object.assign(row, rest);
    res.json(enrich(row, req.user));
  });

  // Delete
  router.delete('/:id', authorize(...writeRoles), (req, res) => {
    const idx = data().findIndex((r) => r.id === req.params.id);
    if (idx === -1 || !canAccess(data()[idx], req.user, branchField)) return res.status(404).json({ message: 'Not found' });
    const [removed] = data().splice(idx, 1);
    res.json(removed);
  });

  return router;
}

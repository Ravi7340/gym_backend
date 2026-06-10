import express from 'express';
import { db, ROLES } from '../data/store.js';
import { authorize } from '../middleware/auth.js';

const router = express.Router();

// Platform admin sees all; org admin sees their organization's trail.
router.get('/', authorize(ROLES.PLATFORM_ADMIN, ROLES.ORG_ADMIN), (req, res) => {
  let rows = db.auditLogs;
  if (req.user.role === ROLES.ORG_ADMIN) rows = rows.filter((l) => l.orgId === req.user.orgId);
  if (req.query.action) rows = rows.filter((l) => l.action === req.query.action);
  if (req.query.entity) rows = rows.filter((l) => l.entity === req.query.entity);
  if (req.query.q) {
    const q = req.query.q.toLowerCase();
    rows = rows.filter((l) => `${l.userName} ${l.summary} ${l.entity}`.toLowerCase().includes(q));
  }
  res.json(rows.slice().sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 300));
});

export default router;

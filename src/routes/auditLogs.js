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
  if (req.query.userId) rows = rows.filter((l) => l.userId === req.query.userId);
  if (req.query.q) {
    const q = req.query.q.toLowerCase();
    rows = rows.filter((l) => `${l.userName} ${l.summary} ${l.entity}`.toLowerCase().includes(q));
  }
  res.json(rows.slice().sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 300));
});

// One entry, plus the history of the same record (newest first) for the details panel
router.get('/:id', authorize(ROLES.PLATFORM_ADMIN, ROLES.ORG_ADMIN), (req, res) => {
  const l = db.auditLogs.find((x) => x.id === req.params.id);
  if (!l || (req.user.role === ROLES.ORG_ADMIN && l.orgId !== req.user.orgId)) return res.status(404).json({ message: 'Not found' });
  const history = l.entityId && l.entity !== 'auth'
    ? db.auditLogs.filter((x) => x.orgId === l.orgId && x.entity === l.entity && x.entityId === l.entityId)
      .sort((a, b) => new Date(b.at) - new Date(a.at)).slice(0, 50)
    : [];
  res.json({ ...l, history });
});

export default router;

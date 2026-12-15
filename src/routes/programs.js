import express from 'express';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, canAccess, stampTenant } from '../middleware/auth.js';

const WRITE = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.TRAINER];

// Member-centric resource: members see only their own rows, trainers see rows
// for their assigned members, everyone else is tenant/branch scoped.
function memberResourceRouter({ collection, writeRoles = WRITE, decorate }) {
  const router = express.Router();
  const data = () => db[collection];
  const enrich = (row) => {
    const member = db.members.find((m) => m.id === row.memberId);
    const trainer = db.trainers.find((t) => t.id === row.trainerId);
    const base = { ...row, memberName: member?.name || null, memberCode: member?.code || null, trainerName: trainer?.name || null };
    return decorate ? decorate(base) : base;
  };

  // Row-level rule shared by read-one / update / delete (the list applies the same rule):
  // members only their own rows; trainers only rows they own or for their assigned members.
  const canTouch = (row, user) => {
    if (!row || !canAccess(row, user)) return false;
    if (user.role === ROLES.MEMBER) return row.memberId === user.memberId;
    if (user.role === ROLES.TRAINER) {
      const member = db.members.find((m) => m.id === row.memberId);
      return row.trainerId === user.trainerId || member?.trainerId === user.trainerId;
    }
    return true;
  };

  router.get('/', (req, res) => {
    let rows = scopeFilter(data(), req.user);
    if (req.user.role === ROLES.MEMBER) rows = rows.filter((r) => r.memberId === req.user.memberId);
    if (req.user.role === ROLES.TRAINER) {
      const myMembers = new Set(db.members.filter((m) => m.trainerId === req.user.trainerId).map((m) => m.id));
      rows = rows.filter((r) => r.trainerId === req.user.trainerId || myMembers.has(r.memberId));
    }
    if (req.query.memberId) rows = rows.filter((r) => r.memberId === req.query.memberId);
    res.json(rows.map(enrich).sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date)));
  });

  router.get('/:id', (req, res) => {
    const row = data().find((r) => r.id === req.params.id);
    if (!canTouch(row, req.user)) return res.status(404).json({ message: 'Not found' });
    res.json(enrich(row));
  });

  router.post('/', authorize(...writeRoles), (req, res) => {
    const body = stampTenant(req.body, req.user);
    // Members may only create rows for themselves
    if (req.user.role === ROLES.MEMBER) body.memberId = req.user.memberId;
    const member = db.members.find((m) => m.id === body.memberId);
    if (!member) return res.status(400).json({ message: 'A valid member is required' });
    const row = {
      id: uid(), createdAt: new Date().toISOString(),
      ...body, orgId: member.orgId, branchId: member.branchId,
      trainerId: body.trainerId || (req.user.role === ROLES.TRAINER ? req.user.trainerId : member.trainerId),
    };
    data().push(row);
    res.status(201).json(enrich(row));
  });

  router.put('/:id', authorize(...writeRoles), (req, res) => {
    const row = data().find((r) => r.id === req.params.id);
    if (!canTouch(row, req.user)) return res.status(404).json({ message: 'Not found' });
    // Ownership fields are fixed once created (no moving a record to another member/branch)
    const { id, orgId, branchId, memberId, createdAt, memberName, memberCode, trainerName, ...rest } = req.body;
    Object.assign(row, rest);
    res.json(enrich(row));
  });

  router.delete('/:id', authorize(...writeRoles), (req, res) => {
    const idx = data().findIndex((r) => r.id === req.params.id);
    if (idx === -1 || !canTouch(data()[idx], req.user)) return res.status(404).json({ message: 'Not found' });
    res.json(data().splice(idx, 1)[0]);
  });

  return router;
}

export const workoutRouter = memberResourceRouter({ collection: 'workoutPlans' });
export const dietRouter = memberResourceRouter({ collection: 'dietPlans' });
export const progressRouter = memberResourceRouter({
  collection: 'progress',
  writeRoles: [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.TRAINER, ROLES.MEMBER],
});

import express from 'express';
import { ROLES, db } from '../data/store.js';
import { authenticate, authorize, canAccess, scopeFilter } from '../middleware/auth.js';
import { autoAudit } from '../middleware/audit.js';
import { crudRouter } from './crudFactory.js';

import authRoutes from './auth.js';
import organizationRoutes from './organizations.js';
import configRoutes from './config.js';
import memberRoutes from './members.js';
import attendanceRoutes from './attendance.js';
import paymentRoutes from './payments.js';
import reportRoutes from './reports.js';
import { workoutRouter, dietRouter, progressRouter } from './programs.js';
import auditRoutes from './auditLogs.js';
import notificationRoutes from './notifications.js';
import securityRoutes from './security.js';
import staffRoutes from './staff.js';
import classesRouter from './classes.js';

const api = express.Router();

// Public
api.use('/auth', authRoutes);

// Everything below requires a valid token
api.use(authenticate);
// Auto-record every successful mutation to the audit trail
api.use(autoAudit);

api.use('/organizations', organizationRoutes);
api.use('/config', configRoutes);
api.use('/members', memberRoutes);
api.use('/attendance', attendanceRoutes);
api.use('/payments', paymentRoutes);
api.use('/reports', reportRoutes);
api.use('/workout-plans', workoutRouter);
api.use('/diet-plans', dietRouter);
api.use('/progress', progressRouter);
api.use('/audit-logs', auditRoutes);
api.use('/notifications', notificationRoutes);
api.use('/security', securityRoutes);
api.use('/staff', staffRoutes);

// ---- Generic tenant-scoped collections via the CRUD factory -----------------
const ORG_WRITE = [ROLES.ORG_ADMIN];
const BRANCH_WRITE = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER];

// GET /api/branches/:id/summary — one-call snapshot for the branch details panel
api.get('/branches/:id/summary', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER), (req, res) => {
  const b = db.branches.find((x) => x.id === req.params.id);
  if (!b || !canAccess(b, req.user, 'id')) return res.status(404).json({ message: 'Not found' });
  const DAY = 86400000;
  const now = Date.now();
  const today = new Date().toISOString().slice(0, 10);
  const inBranch = (rows) => scopeFilter(rows, req.user).filter((r) => r.branchId === b.id);
  const isActive = (m) => m.status === 'active' && !(m.membershipEnd && new Date(m.membershipEnd) < now);

  const members = inBranch(db.members);
  const payments = inBranch(db.payments);
  const attendance = inBranch(db.attendance);
  const leads = inBranch(db.leads);
  const equipment = inBranch(db.equipment);
  const classes = inBranch(db.classes);
  const monthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).getTime();
  const collectedOn = (p) => new Date(p.paidAt || p.date).getTime();

  const ROLE_LABEL = { branch_manager: 'Branch Manager', receptionist: 'Receptionist', trainer: 'Trainer' };
  const team = db.users
    .filter((u) => u.orgId === b.orgId && u.branchId === b.id && ROLE_LABEL[u.role])
    .map((u) => ({ id: u.id, name: u.name, role: u.role, roleLabel: ROLE_LABEL[u.role], status: u.status || 'active' }));
  const trainers = db.trainers.filter((t) => t.branchId === b.id);
  const booked = classes.reduce((s, c) => s + db.classBookings.filter((k) => k.classId === c.id && k.status === 'booked').length, 0);
  const capacity = classes.reduce((s, c) => s + (Number(c.capacity) || 0), 0);

  res.json({
    members: {
      total: members.length,
      active: members.filter(isActive).length,
      expiring7: members.filter((m) => {
        if (!isActive(m) || !m.membershipEnd) return false;
        const d = Math.ceil((new Date(m.membershipEnd) - now) / DAY);
        return d >= 0 && d <= 7;
      }).length,
      newThisMonth: members.filter((m) => new Date(m.createdAt).getTime() >= monthStart).length,
    },
    money: {
      collectedThisMonth: payments.filter((p) => p.status === 'paid' && collectedOn(p) >= monthStart).reduce((s, p) => s + p.amount, 0),
      pendingDues: payments.filter((p) => p.status === 'pending').reduce((s, p) => s + p.amount, 0),
      pendingCount: payments.filter((p) => p.status === 'pending').length,
    },
    attendance: {
      today: attendance.filter((a) => a.date.startsWith(today)).length,
      last7: Array.from({ length: 7 }, (_, i) => {
        const d = new Date(now - (6 - i) * DAY).toISOString().slice(0, 10);
        return { date: d, count: attendance.filter((a) => a.date.startsWith(d)).length };
      }),
    },
    leads: { open: leads.filter((l) => !['Converted', 'Lost'].includes(l.status)).length },
    equipment: {
      total: equipment.length,
      serviceOverdue: equipment.filter((e) => e.nextServiceDue && new Date(e.nextServiceDue) < now).length,
      outOfOrder: equipment.filter((e) => e.status && e.status !== 'operational').length,
    },
    classes: { count: classes.length, booked, capacity },
    team, trainerCount: trainers.length,
  });
});

api.use('/branches', crudRouter({
  collection: 'branches', writeRoles: ORG_WRITE,
  branchField: 'id', // a branch-scoped user sees their own branch
  decorate: (b) => ({
    ...b,
    managerName: (db.users.find((u) => u.id === b.managerId) || {}).name || null,
    memberCount: db.members.filter((m) => m.branchId === b.id).length,
    trainerCount: db.trainers.filter((t) => t.branchId === b.id).length,
  }),
}));

// Don't let a plan be deleted while members are still on it (they would be left
// pointing at a missing plan). Deactivating it hides it from new sign-ups instead.
api.delete('/membership-plans/:id', authorize(...ORG_WRITE), (req, res, next) => {
  const plan = db.membershipPlans.find((p) => p.id === req.params.id);
  if (!plan || !canAccess(plan, req.user)) return next();
  const inUse = db.members.filter((m) => m.membershipPlanId === plan.id).length;
  if (inUse) {
    return res.status(409).json({
      message: `${inUse} member${inUse === 1 ? ' is' : 's are'} on "${plan.name}". Mark the plan inactive instead of deleting it.`,
    });
  }
  next();
});
// Plans are org-wide (no branchId): every branch sells the same plans, so no branch scoping
api.use('/membership-plans', crudRouter({ collection: 'membershipPlans', writeRoles: ORG_WRITE, branchField: null }));

api.use('/trainers', crudRouter({
  collection: 'trainers', writeRoles: BRANCH_WRITE,
  decorate: (t) => ({ ...t, memberCount: db.members.filter((m) => m.trainerId === t.id).length }),
}));

api.use('/leads', crudRouter({
  collection: 'leads',
  writeRoles: [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST],
}));

api.use('/equipment', crudRouter({ collection: 'equipment', writeRoles: BRANCH_WRITE }));

api.use('/classes', classesRouter);

export default api;

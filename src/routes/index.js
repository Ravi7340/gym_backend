import express from 'express';
import { ROLES, db } from '../data/store.js';
import { authenticate } from '../middleware/auth.js';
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

api.use('/branches', crudRouter({
  collection: 'branches', writeRoles: ORG_WRITE,
  decorate: (b) => ({
    ...b,
    managerName: (db.users.find((u) => u.id === b.managerId) || {}).name || null,
    memberCount: db.members.filter((m) => m.branchId === b.id).length,
    trainerCount: db.trainers.filter((t) => t.branchId === b.id).length,
  }),
}));

api.use('/membership-plans', crudRouter({ collection: 'membershipPlans', writeRoles: ORG_WRITE }));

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

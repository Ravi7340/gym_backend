import express from 'express';
import bcrypt from 'bcryptjs';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, canAccess } from '../middleware/auth.js';
import { recordAudit } from '../middleware/audit.js';
import { paginate } from '../utils/pagination.js';

const router = express.Router();

// Roles that appear in Staff Management. Platform admins are never org staff.
const STAFF_ROLES = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.TRAINER, ROLES.RECEPTIONIST, ROLES.MEMBER];
const BRANCH_BOUND = [ROLES.BRANCH_MANAGER, ROLES.TRAINER, ROLES.RECEPTIONIST, ROLES.MEMBER];
const ROLE_LABELS = {
  org_admin: 'Organization Admin', branch_manager: 'Branch Manager',
  trainer: 'Trainer', receptionist: 'Receptionist', member: 'Member',
};

const decorate = (u) => {
  const branch = u.branchId ? db.branches.find((b) => b.id === u.branchId) : null;
  const { password, ...safe } = u;
  return {
    ...safe,
    status: u.status || 'active',
    roleLabel: ROLE_LABELS[u.role] || u.role,
    branchName: branch ? branch.name : null,
  };
};

// Active organization admins other than `exceptId` — used to prevent the org
// from ever being locked out of its own admin access.
const otherActiveAdmins = (orgId, exceptId) =>
  db.users.filter((u) => u.orgId === orgId && u.role === ROLES.ORG_ADMIN && u.id !== exceptId && (u.status || 'active') !== 'inactive');

// GET /api/staff — staff directory for the caller's organization/branch
router.get('/', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER), (req, res) => {
  let rows = scopeFilter(db.users, req.user).filter((u) => STAFF_ROLES.includes(u.role));
  if (req.query.role) rows = rows.filter((u) => u.role === req.query.role);
  if (req.query.status) rows = rows.filter((u) => (u.status || 'active') === req.query.status);
  if (req.query.q) {
    const q = req.query.q.toLowerCase();
    rows = rows.filter((u) => `${u.name} ${u.email}`.toLowerCase().includes(q));
  }
  const list = rows.map(decorate).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(paginate(list, req.query));
});

// GET /api/staff/:id — one staff account (same visibility as the directory)
router.get('/:id', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER), (req, res) => {
  const u = db.users.find((x) => x.id === req.params.id);
  if (!u || !STAFF_ROLES.includes(u.role) || !canAccess(u, req.user)) return res.status(404).json({ message: 'Not found' });
  res.json(decorate(u));
});

// POST /api/staff — add a staff account
router.post('/', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const { name, email, password, role, branchId, phone } = req.body;
  if (!name || !email || !password || !role) {
    return res.status(400).json({ message: 'Name, email, password and role are required' });
  }
  if (!STAFF_ROLES.includes(role)) {
    return res.status(400).json({ message: 'Invalid role' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }
  if (db.users.some((u) => u.email.toLowerCase() === String(email).toLowerCase())) {
    return res.status(409).json({ message: 'An account with that email already exists' });
  }
  // Branch-bound roles must point at a branch within this organization.
  let resolvedBranch = null;
  if (BRANCH_BOUND.includes(role)) {
    resolvedBranch = db.branches.find((b) => b.id === branchId && b.orgId === req.user.orgId);
    if (!resolvedBranch) return res.status(400).json({ message: 'A valid branch is required for this role' });
  }

  const user = {
    id: uid(), name, email, phone: phone || '',
    password: bcrypt.hashSync(password, 8),
    role, orgId: req.user.orgId,
    branchId: resolvedBranch ? resolvedBranch.id : null,
    status: 'active', mustReset: true, avatar: null, createdAt: new Date().toISOString(),
  };
  db.users.push(user);
  recordAudit(req.user, 'CREATE', 'staff', user.id, `Added ${ROLE_LABELS[role] || role} "${name}"`);
  res.status(201).json(decorate(user));
});

// helper: locate a staff member the caller may manage
function findStaff(req, res) {
  const u = db.users.find((x) => x.id === req.params.id);
  if (!u || !STAFF_ROLES.includes(u.role) || !canAccess(u, req.user)) {
    res.status(404).json({ message: 'Staff member not found' });
    return null;
  }
  return u;
}

// PATCH /api/staff/:id — update details / role / branch
router.patch('/:id', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const u = findStaff(req, res);
  if (!u) return;
  const { name, email, phone, role, branchId, avatar } = req.body;

  if (email && email.toLowerCase() !== u.email.toLowerCase()) {
    if (db.users.some((x) => x.id !== u.id && x.email.toLowerCase() === String(email).toLowerCase())) {
      return res.status(409).json({ message: 'An account with that email already exists' });
    }
    u.email = email;
  }

  // Role change guards
  if (role && role !== u.role) {
    if (!STAFF_ROLES.includes(role)) return res.status(400).json({ message: 'Invalid role' });
    if (u.id === req.user.id) return res.status(400).json({ message: 'You cannot change your own role' });
    if (u.role === ROLES.ORG_ADMIN && !otherActiveAdmins(req.user.orgId, u.id).length) {
      return res.status(400).json({ message: 'This is the last active admin — promote another admin first' });
    }
    u.role = role;
  }

  // Branch assignment — required for branch-bound roles
  const effectiveRole = u.role;
  if (BRANCH_BOUND.includes(effectiveRole)) {
    const targetBranchId = branchId !== undefined ? branchId : u.branchId;
    const branch = db.branches.find((b) => b.id === targetBranchId && b.orgId === req.user.orgId);
    if (!branch) return res.status(400).json({ message: 'A valid branch is required for this role' });
    u.branchId = branch.id;
  } else if (branchId !== undefined) {
    u.branchId = null; // org-wide roles aren't branch scoped
  }

  if (name !== undefined) u.name = name;
  if (phone !== undefined) u.phone = phone;
  if (avatar !== undefined) u.avatar = avatar;

  recordAudit(req.user, 'UPDATE', 'staff', u.id, `Updated ${u.name}`);
  res.json(decorate(u));
});

// PATCH /api/staff/:id/status — activate / deactivate
router.patch('/:id/status', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const u = findStaff(req, res);
  if (!u) return;
  const status = req.body.status === 'inactive' ? 'inactive' : 'active';
  if (status === 'inactive') {
    if (u.id === req.user.id) return res.status(400).json({ message: 'You cannot deactivate your own account' });
    if (u.role === ROLES.ORG_ADMIN && !otherActiveAdmins(req.user.orgId, u.id).length) {
      return res.status(400).json({ message: 'This is the last active admin — you cannot deactivate it' });
    }
  }
  u.status = status;
  recordAudit(req.user, 'STATUS', 'staff', u.id, `${status === 'active' ? 'Activated' : 'Deactivated'} ${u.name}`);
  res.json(decorate(u));
});

// PATCH /api/staff/:id/password — admin resets a staff password
router.patch('/:id/password', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const u = findStaff(req, res);
  if (!u) return;
  const { password } = req.body;
  if (!password || String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }
  u.password = bcrypt.hashSync(password, 8);
  u.mustReset = true;
  recordAudit(req.user, 'UPDATE', 'staff', u.id, `Reset password for ${u.name}`);
  res.json({ ok: true });
});

// DELETE /api/staff/:id — remove a staff account
router.delete('/:id', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const u = findStaff(req, res);
  if (!u) return;
  if (u.id === req.user.id) return res.status(400).json({ message: 'You cannot delete your own account' });
  if (u.role === ROLES.ORG_ADMIN && !otherActiveAdmins(req.user.orgId, u.id).length) {
    return res.status(400).json({ message: 'This is the last active admin — you cannot delete it' });
  }
  // Detach from any branch they managed
  db.branches.filter((b) => b.managerId === u.id).forEach((b) => { b.managerId = null; });
  db.users.splice(db.users.findIndex((x) => x.id === u.id), 1);
  recordAudit(req.user, 'DELETE', 'staff', u.id, `Removed ${u.name}`);
  res.json({ ok: true });
});

export default router;

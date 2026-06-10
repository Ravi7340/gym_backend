import express from 'express';
import bcrypt from 'bcryptjs';
import { db, uid, ROLES } from '../data/store.js';
import { authorize } from '../middleware/auth.js';

const router = express.Router();

// counts helper
const countFor = (orgId) => ({
  branches: db.branches.filter((b) => b.orgId === orgId).length,
  members: db.members.filter((m) => m.orgId === orgId).length,
  trainers: db.trainers.filter((t) => t.orgId === orgId).length,
  revenue: db.payments.filter((p) => p.orgId === orgId && p.status === 'paid').reduce((s, p) => s + p.amount, 0),
});

const decorate = (org) => {
  const plan = db.plans.find((p) => p.id === org.planId);
  return { ...org, plan: plan ? { id: plan.id, name: plan.name, features: plan.features } : null, stats: countFor(org.id) };
};

// All organization routes are platform-admin only
router.use(authorize(ROLES.PLATFORM_ADMIN));

router.get('/', (req, res) => {
  res.json(db.organizations.map(decorate).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt)));
});

router.get('/:id', (req, res) => {
  const org = db.organizations.find((o) => o.id === req.params.id);
  if (!org) return res.status(404).json({ message: 'Not found' });
  res.json(decorate(org));
});

router.post('/', (req, res) => {
  const { name, ownerName, ownerEmail, ownerPassword, gst, address, contact, planId } = req.body;
  if (!name || !ownerEmail) return res.status(400).json({ message: 'Organization name and owner email are required' });
  if (db.users.some((u) => u.email.toLowerCase() === String(ownerEmail).toLowerCase())) {
    return res.status(409).json({ message: 'A user with that owner email already exists' });
  }
  const org = {
    id: uid(), name, logo: null, ownerName: ownerName || name,
    gst: gst || '', address: address || '', contact: contact || {},
    status: 'active', planId: planId || 'plan_free', createdAt: new Date().toISOString(),
  };
  db.organizations.push(org);
  // Auto-create the owner (org admin) account
  db.users.push({
    id: uid(), name: ownerName || name, email: ownerEmail,
    password: bcrypt.hashSync(ownerPassword || 'owner123', 8),
    role: ROLES.ORG_ADMIN, orgId: org.id, branchId: null, createdAt: new Date().toISOString(),
  });
  res.status(201).json(decorate(org));
});

router.put('/:id', (req, res) => {
  const org = db.organizations.find((o) => o.id === req.params.id);
  if (!org) return res.status(404).json({ message: 'Not found' });
  const { id, createdAt, ...rest } = req.body;
  Object.assign(org, rest);
  res.json(decorate(org));
});

// Suspend / activate
router.patch('/:id/status', (req, res) => {
  const org = db.organizations.find((o) => o.id === req.params.id);
  if (!org) return res.status(404).json({ message: 'Not found' });
  const { status } = req.body;
  if (!['active', 'suspended'].includes(status)) return res.status(400).json({ message: 'Invalid status' });
  org.status = status;
  res.json(decorate(org));
});

router.delete('/:id', (req, res) => {
  const idx = db.organizations.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ message: 'Not found' });
  const [removed] = db.organizations.splice(idx, 1);
  // cascade delete tenant data
  for (const key of ['users', 'branches', 'membershipPlans', 'members', 'trainers', 'attendance', 'payments', 'leads', 'equipment', 'classes']) {
    db[key] = db[key].filter((r) => r.orgId !== removed.id);
  }
  res.json(removed);
});

export default router;

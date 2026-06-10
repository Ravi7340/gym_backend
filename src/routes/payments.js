import express from 'express';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, stampTenant } from '../middleware/auth.js';

const router = express.Router();
const WRITE = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST];

const decorate = (p) => {
  const member = db.members.find((m) => m.id === p.memberId);
  const gstAmount = +(p.amount * (p.gst || 0) / (100 + (p.gst || 0))).toFixed(2);
  return { ...p, memberName: member ? member.name : 'Unknown', memberCode: member ? member.code : null, gstAmount };
};

router.get('/', (req, res) => {
  let rows = scopeFilter(db.payments, req.user);
  if (req.user.role === ROLES.MEMBER) rows = rows.filter((p) => p.memberId === req.user.memberId);
  if (req.query.memberId) rows = rows.filter((p) => p.memberId === req.query.memberId);
  if (req.query.status) rows = rows.filter((p) => p.status === req.query.status);
  res.json(rows.map(decorate).sort((a, b) => new Date(b.date) - new Date(a.date)));
});

router.get('/:id', (req, res) => {
  const p = db.payments.find((x) => x.id === req.params.id);
  if (!p) return res.status(404).json({ message: 'Not found' });
  // Full invoice payload: organization, branch and member billing details
  const org = db.organizations.find((o) => o.id === p.orgId);
  const branch = db.branches.find((b) => b.id === p.branchId);
  const member = db.members.find((m) => m.id === p.memberId);
  res.json({
    ...decorate(p),
    organization: org ? { name: org.name, address: org.address, gst: org.gst, contact: org.contact } : null,
    branch: branch ? { name: branch.name, address: branch.address, contact: branch.contact } : null,
    member: member ? { name: member.name, code: member.code, mobile: member.mobile, email: member.email, address: member.address } : null,
  });
});

router.post('/', authorize(...WRITE), (req, res) => {
  const body = stampTenant(req.body, req.user);
  const member = db.members.find((m) => m.id === body.memberId);
  if (!member) return res.status(404).json({ message: 'Member not found' });
  const seq = db.payments.filter((p) => p.orgId === body.orgId).length + 1;
  const p = {
    id: uid(), orgId: member.orgId, branchId: member.branchId, memberId: member.id,
    invoiceNo: `INV-${new Date().getFullYear()}-${seq.toString().padStart(4, '0')}`,
    amount: Number(body.amount) || 0, gst: body.gst ?? 18,
    mode: body.mode || 'Cash', status: body.status || 'paid',
    date: new Date().toISOString(), note: body.note || 'Membership payment',
  };
  db.payments.push(p);
  res.status(201).json(decorate(p));
});

export default router;

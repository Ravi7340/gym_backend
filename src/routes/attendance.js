import express from 'express';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, stampTenant } from '../middleware/auth.js';

const router = express.Router();
const WRITE = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST, ROLES.TRAINER];

const decorate = (a) => {
  const member = db.members.find((m) => m.id === a.memberId);
  return { ...a, memberName: member ? member.name : 'Unknown', memberCode: member ? member.code : null };
};

router.get('/', (req, res) => {
  let rows = scopeFilter(db.attendance, req.user);
  if (req.user.role === ROLES.MEMBER) rows = rows.filter((a) => a.memberId === req.user.memberId);
  if (req.query.memberId) rows = rows.filter((a) => a.memberId === req.query.memberId);
  if (req.query.date) rows = rows.filter((a) => a.date.startsWith(req.query.date));
  res.json(rows.map(decorate).sort((a, b) => new Date(b.date) - new Date(a.date)));
});

// Check-in
router.post('/checkin', authorize(...WRITE), (req, res) => {
  const { memberId, method } = req.body;
  const member = db.members.find((m) => m.id === memberId);
  if (!member) return res.status(404).json({ message: 'Member not found' });
  const today = new Date().toISOString().slice(0, 10);
  const already = db.attendance.find((a) => a.memberId === memberId && a.date.startsWith(today));
  if (already) return res.status(409).json({ message: 'Member already checked in today' });
  const record = {
    id: uid(), orgId: member.orgId, branchId: member.branchId, memberId,
    date: new Date().toISOString(),
    checkIn: new Date().toTimeString().slice(0, 5),
    method: method || 'Manual',
    recordedBy: req.user.name, // staff member who checked them in
  };
  db.attendance.push(record);
  res.status(201).json(decorate(record));
});

// QR check-in: resolve a member's QR token, then check in (same dedupe rules).
router.post('/qr', authorize(...WRITE), (req, res) => {
  const { token } = req.body;
  const raw = (token || '').trim();
  const member = db.members.find((m) => m.qrToken === raw || m.code === raw);
  if (!member) return res.status(404).json({ message: 'Invalid QR code — member not found' });
  if (req.user.role !== ROLES.PLATFORM_ADMIN && member.orgId !== req.user.orgId) {
    return res.status(403).json({ message: 'This member belongs to another organization' });
  }
  // Branch-bound staff may only check in members of their own branch (otherwise the
  // record would land in another branch and be invisible in their log).
  const branchBound = [ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST, ROLES.TRAINER].includes(req.user.role);
  if (branchBound && member.branchId !== req.user.branchId) {
    return res.status(403).json({ message: `${member.name} belongs to a different branch` });
  }
  const today = new Date().toISOString().slice(0, 10);
  if (db.attendance.find((a) => a.memberId === member.id && a.date.startsWith(today))) {
    return res.status(409).json({ message: `${member.name} already checked in today`, memberName: member.name });
  }
  const record = {
    id: uid(), orgId: member.orgId, branchId: member.branchId, memberId: member.id,
    date: new Date().toISOString(), checkIn: new Date().toTimeString().slice(0, 5), method: 'QR Code',
    recordedBy: req.user.name,
  };
  db.attendance.push(record);
  res.status(201).json(decorate(record));
});

export default router;

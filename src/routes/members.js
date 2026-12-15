import express from 'express';
import bcrypt from 'bcryptjs';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, canAccess, stampTenant } from '../middleware/auth.js';
import { paginate } from '../utils/pagination.js';

const router = express.Router();
const WRITE = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST];

// The member's linked login account, if portal access has been granted.
const memberLogin = (memberId) => db.users.find((u) => u.role === ROLES.MEMBER && u.memberId === memberId);

// Max stored file size (~3MB as a base64 data URL).
const MAX_DATAURL = 3 * 1024 * 1024 * 1.4;

// Staff with tenant access, OR the member acting on their own record.
function canEditMember(member, user) {
  if (user.role === ROLES.MEMBER) return member.id === user.memberId;
  return WRITE.includes(user.role) && canAccess(member, user);
}

const decorate = (m) => {
  const plan = db.membershipPlans.find((p) => p.id === m.membershipPlanId);
  const trainer = db.trainers.find((t) => t.id === m.trainerId);
  const branch = db.branches.find((b) => b.id === m.branchId);
  const daysLeft = m.membershipEnd ? Math.ceil((new Date(m.membershipEnd) - Date.now()) / 86400000) : null;
  const login = memberLogin(m.id);
  return {
    ...m,
    planName: plan ? plan.name : null,
    trainerName: trainer ? trainer.name : null,
    branchName: branch ? branch.name : null,
    daysLeft,
    status: daysLeft !== null && daysLeft < 0 ? 'expired' : m.status,
    portalAccess: { hasAccess: !!login, email: login ? login.email : null },
  };
};

router.get('/', (req, res) => {
  let rows = scopeFilter(db.members, req.user);
  // Members only see themselves
  if (req.user.role === ROLES.MEMBER) rows = rows.filter((m) => m.id === req.user.memberId);
  // Trainers see assigned members
  if (req.user.role === ROLES.TRAINER) rows = rows.filter((m) => m.trainerId === req.user.trainerId);
  if (req.query.status) rows = rows.filter((m) => decorate(m).status === req.query.status);
  if (req.query.branchId) rows = rows.filter((m) => m.branchId === req.query.branchId);
  if (req.query.q) {
    const q = req.query.q.toLowerCase();
    rows = rows.filter((m) => `${m.name} ${m.mobile} ${m.email} ${m.code}`.toLowerCase().includes(q));
  }
  // Strip heavy document blobs from the list; they load on the detail fetch.
  const list = rows.map(decorate)
    .map(({ documents, ...r }) => ({ ...r, documentCount: (documents || []).length }))
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  res.json(paginate(list, req.query));
});

router.get('/:id', (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Not found' });
  if (req.user.role === ROLES.MEMBER && m.id !== req.user.memberId) return res.status(403).json({ message: 'Forbidden' });
  // include related records
  res.json({
    ...decorate(m),
    payments: db.payments.filter((p) => p.memberId === m.id),
    attendance: db.attendance.filter((a) => a.memberId === m.id).slice(0, 30),
  });
});

router.post('/', authorize(...WRITE), (req, res) => {
  const body = stampTenant(req.body, req.user);
  if (!body.branchId) return res.status(400).json({ message: 'A branch is required' });
  const count = db.members.filter((m) => m.orgId === body.orgId).length + 1;
  const m = {
    id: uid(), code: `MBR-${count.toString().padStart(4, '0')}`,
    qrToken: uid(),
    status: 'active', createdAt: new Date().toISOString(),
    membershipStart: new Date().toISOString(),
    health: body.health || {}, ...body,
  };
  db.members.push(m);
  res.status(201).json(decorate(m));
});

router.put('/:id', authorize(...WRITE), (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Not found' });
  const { id, orgId, createdAt, code, ...rest } = req.body;
  Object.assign(m, rest);
  res.json(decorate(m));
});

// Membership lifecycle: renew / upgrade / downgrade / freeze / cancel
router.post('/:id/membership', authorize(...WRITE), (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Not found' });
  const { action, membershipPlanId, months } = req.body;
  const plan = db.membershipPlans.find((p) => p.id === (membershipPlanId || m.membershipPlanId));
  switch (action) {
    case 'renew':
    case 'upgrade':
    case 'downgrade': {
      const base = m.membershipEnd && new Date(m.membershipEnd) > Date.now() ? new Date(m.membershipEnd) : new Date();
      const dur = months || (plan ? plan.durationMonths : 1);
      base.setMonth(base.getMonth() + dur);
      m.membershipPlanId = plan ? plan.id : m.membershipPlanId;
      m.membershipType = plan ? plan.type : m.membershipType;
      m.membershipEnd = base.toISOString();
      m.status = 'active';
      // record a payment
      if (plan) {
        db.payments.push({
          id: uid(), orgId: m.orgId, branchId: m.branchId, memberId: m.id,
          invoiceNo: `INV-${Date.now().toString().slice(-6)}`,
          amount: (action === 'renew' ? 0 : plan.joiningFee) + plan.monthlyFee * dur,
          gst: 18, mode: req.body.mode || 'Cash', status: 'paid',
          date: new Date().toISOString(), note: `${action} - ${plan.name}`,
        });
      }
      break;
    }
    case 'freeze':
      m.status = 'frozen';
      break;
    case 'cancel':
      m.status = 'cancelled';
      break;
    default:
      return res.status(400).json({ message: 'Unknown membership action' });
  }
  res.json(decorate(m));
});

// ---- Portal access / Member login (Org Admin only) -------------------------
// The Org Admin provisions a member's login account ("Member ID") and grants
// portal permission. Members cannot self-register an account.
router.post('/:id/access', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Member not found' });
  if (memberLogin(m.id)) return res.status(409).json({ message: 'This member already has portal access' });

  const email = String(req.body.email || m.email || '').trim();
  const password = req.body.password;
  if (!email) return res.status(400).json({ message: 'An email is required for the login' });
  if (!password || password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });
  if (db.users.some((u) => u.email.toLowerCase() === email.toLowerCase())) {
    return res.status(409).json({ message: 'A user with that email already exists' });
  }
  db.users.push({
    id: uid(), name: m.name, email,
    password: bcrypt.hashSync(password, 8),
    role: ROLES.MEMBER, orgId: m.orgId, branchId: m.branchId, memberId: m.id,
    createdAt: new Date().toISOString(),
  });
  res.status(201).json({ hasAccess: true, email });
});

// Reset a member's login password (Org Admin)
router.patch('/:id/access', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Member not found' });
  const login = memberLogin(m.id);
  if (!login) return res.status(404).json({ message: 'This member has no portal access yet' });
  const { password } = req.body;
  if (!password || password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });
  login.password = bcrypt.hashSync(password, 8);
  res.json({ hasAccess: true, email: login.email });
});

// Revoke a member's portal access (Org Admin)
router.delete('/:id/access', authorize(ROLES.ORG_ADMIN), (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Member not found' });
  const idx = db.users.findIndex((u) => u.role === ROLES.MEMBER && u.memberId === m.id);
  if (idx === -1) return res.status(404).json({ message: 'This member has no portal access' });
  db.users.splice(idx, 1);
  res.json({ hasAccess: false });
});

// ---- Photo (staff or the member themselves) --------------------------------
router.patch('/:id/photo', (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m) return res.status(404).json({ message: 'Not found' });
  if (!canEditMember(m, req.user)) return res.status(403).json({ message: 'Forbidden' });
  const { photo } = req.body;
  if (photo && photo.length > MAX_DATAURL) return res.status(413).json({ message: 'Image too large (max ~2MB)' });
  m.photo = photo || null;
  res.json(decorate(m));
});

// ---- Documents (ID proof, address proof, medical certificates) -------------
router.post('/:id/documents', (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m) return res.status(404).json({ message: 'Not found' });
  if (!canEditMember(m, req.user)) return res.status(403).json({ message: 'Forbidden' });
  const { type, name, mime, dataUrl, size } = req.body;
  if (!dataUrl) return res.status(400).json({ message: 'No file provided' });
  if (dataUrl.length > MAX_DATAURL) return res.status(413).json({ message: 'File too large (max ~2MB)' });
  if (!Array.isArray(m.documents)) m.documents = [];
  const doc = { id: uid(), type: type || 'Other', name: name || 'Document', mime: mime || '', size: size || 0, dataUrl, uploadedAt: new Date().toISOString() };
  m.documents.push(doc);
  // return the doc without the heavy payload in the list-friendly shape
  res.status(201).json({ ...doc, dataUrl: undefined });
});

router.delete('/:id/documents/:docId', (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m) return res.status(404).json({ message: 'Not found' });
  if (!canEditMember(m, req.user)) return res.status(403).json({ message: 'Forbidden' });
  m.documents = (m.documents || []).filter((d) => d.id !== req.params.docId);
  res.json({ ok: true });
});

router.delete('/:id', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER), (req, res) => {
  const idx = db.members.findIndex((x) => x.id === req.params.id);
  if (idx === -1 || !canAccess(db.members[idx], req.user)) return res.status(404).json({ message: 'Not found' });
  const [removed] = db.members.splice(idx, 1);
  res.json(removed);
});

// ---- Payment reminder over WhatsApp ----------------------------------------
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;
const DEFAULT_REMINDER =
  'Hi {{name}}, this is a reminder from {{gym}}: a payment of {{amount}} for your {{plan}} membership is due{{due}}. Please clear it at the front desk or reply here to pay online. Thank you! 💪';

// Digits only, with India's country code added to bare 10-digit numbers.
const waNumber = (mobile = '') => {
  const d = String(mobile).replace(/\D/g, '');
  return d.length === 10 ? `91${d}` : d;
};

// Sends through the WhatsApp Business Cloud API when the server is configured
// with WHATSAPP_TOKEN + WHATSAPP_PHONE_NUMBER_ID; returns false otherwise.
async function sendViaCloudApi(to, text) {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  if (!token || !phoneId) return false;
  const r = await fetch(`https://graph.facebook.com/v20.0/${phoneId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } }),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err?.error?.message || `WhatsApp API error (${r.status})`);
  }
  return true;
}

// POST /api/members/:id/payment-reminder
// Builds the reminder, logs it to notification history and delivers it:
// via the Cloud API if configured, else returns a wa.me link for staff to send.
router.post('/:id/payment-reminder', authorize(...WRITE), async (req, res) => {
  const m = db.members.find((x) => x.id === req.params.id);
  if (!m || !canAccess(m, req.user)) return res.status(404).json({ message: 'Not found' });

  const org = db.organizations.find((o) => o.id === m.orgId);
  const orgPlan = db.plans.find((p) => p.id === org?.planId);
  if (orgPlan && !orgPlan.features?.whatsapp) {
    return res.status(403).json({ message: 'WhatsApp reminders are not included in your subscription plan.' });
  }
  const to = waNumber(m.mobile);
  if (to.length < 10) return res.status(400).json({ message: `${m.name} has no valid mobile number.` });

  // Amount: outstanding pending payments, else the plan's renewal cost.
  const plan = db.membershipPlans.find((p) => p.id === m.membershipPlanId);
  const pending = db.payments.filter((p) => p.memberId === m.id && p.status === 'pending');
  const amount = pending.length
    ? pending.reduce((sum, p) => sum + Number(p.amount || 0), 0)
    : plan ? plan.monthlyFee * plan.durationMonths : 0;

  const daysLeft = m.membershipEnd ? Math.ceil((new Date(m.membershipEnd) - Date.now()) / 86400000) : null;
  const due = daysLeft === null ? '' : daysLeft < 0 ? ` (membership expired on ${new Date(m.membershipEnd).toLocaleDateString('en-IN')})`
    : daysLeft === 0 ? ' today' : ` in ${daysLeft} day${daysLeft === 1 ? '' : 's'}`;

  const tpl = db.notificationTemplates.find((t) => t.key === 'payment_reminder' && t.channel === 'WhatsApp');
  const vars = { name: m.name, gym: org?.name || 'your gym', amount: inr(amount), plan: plan?.name || m.membershipType || 'gym', due };
  const message = (req.body?.message || tpl?.body || DEFAULT_REMINDER).replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? '');

  let delivery = 'link';
  try {
    if (await sendViaCloudApi(to, message)) delivery = 'api';
  } catch (e) {
    return res.status(502).json({ message: `WhatsApp delivery failed: ${e.message}` });
  }

  const record = {
    id: uid(), orgId: m.orgId, branchId: m.branchId, memberId: m.id, memberName: m.name,
    type: 'payment_reminder', channel: 'WhatsApp', message,
    status: delivery === 'api' ? 'sent' : 'opened_in_whatsapp',
    sentBy: req.user.name, sentAt: new Date().toISOString(),
  };
  db.notificationsSent.push(record);

  res.status(201).json({
    delivery, to, amount, message, record,
    waLink: `https://wa.me/${to}?text=${encodeURIComponent(message)}`,
  });
});

export default router;

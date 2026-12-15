import express from 'express';
import { db, uid, ROLES } from '../data/store.js';
import { authorize, scopeFilter, canAccess } from '../middleware/auth.js';

const router = express.Router();
const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

function render(body, vars) {
  return body.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? `{{${k}}}`));
}
function templateFor(key, channel) {
  return db.notificationTemplates.find((t) => t.key === key && (!channel || t.channel === channel))
    || db.notificationTemplates.find((t) => t.key === key);
}

const STAFF = [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST];

// GET /api/notifications -> automated, actionable notifications for the tenant
router.get('/', authorize(...STAFF), (req, res) => {
  const user = req.user;
  const org = db.organizations.find((o) => o.id === user.orgId);
  const gym = org?.name || 'your gym';
  const members = scopeFilter(db.members, user);
  const payments = scopeFilter(db.payments, user);
  const items = [];
  const today = new Date();

  members.forEach((m) => {
    // Expiry reminders
    if (m.membershipEnd) {
      const days = Math.ceil((new Date(m.membershipEnd) - today) / 86400000);
      if (days >= 0 && days <= 7 && m.status === 'active') {
        const t = templateFor('membership_expiry', 'WhatsApp');
        items.push({
          id: `exp-${m.id}`, type: 'membership_expiry', severity: days <= 2 ? 'high' : 'medium',
          channel: t?.channel || 'WhatsApp', memberId: m.id, memberName: m.name, memberMobile: m.mobile,
          title: `${m.name}'s membership expires in ${days} day${days === 1 ? '' : 's'}`,
          message: render(t?.body || '', { name: m.name, plan: m.membershipType || 'gym', gym, days }),
        });
      }
    }
    // Birthdays today
    if (m.dob) {
      const d = new Date(m.dob);
      if (d.getDate() === today.getDate() && d.getMonth() === today.getMonth()) {
        const t = templateFor('birthday', 'WhatsApp');
        items.push({
          id: `bday-${m.id}`, type: 'birthday', severity: 'low', channel: t?.channel || 'WhatsApp',
          memberId: m.id, memberName: m.name, memberMobile: m.mobile,
          title: `🎂 It's ${m.name}'s birthday today`,
          message: render(t?.body || '', { name: m.name, gym }),
        });
      }
    }
  });

  // Pending payments
  payments.filter((p) => p.status === 'pending').forEach((p) => {
    const m = db.members.find((x) => x.id === p.memberId);
    const t = templateFor('payment_due', 'Email');
    items.push({
      id: `pay-${p.id}`, type: 'payment_due', severity: 'high', channel: t?.channel || 'Email',
      memberId: p.memberId, memberName: m?.name || 'Member', memberMobile: m?.mobile,
      title: `Payment of ${inr(p.amount)} pending — ${m?.name || 'member'}`,
      message: render(t?.body || '', { name: m?.name || 'Member', amount: inr(p.amount), gym }),
    });
  });

  const order = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => order[a.severity] - order[b.severity]);
  res.json({ count: items.length, items });
});

// History of sent notifications
router.get('/sent', authorize(...STAFF), (req, res) => {
  res.json(scopeFilter(db.notificationsSent, req.user)
    .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt)).slice(0, 100)
    .map((n) => ({ ...n, memberMobile: db.members.find((m) => m.id === n.memberId)?.mobile || null })));
});

// One sent notification (same visibility as the history list)
router.get('/sent/:id', authorize(...STAFF), (req, res) => {
  const n = db.notificationsSent.find((x) => x.id === req.params.id);
  if (!n || !canAccess(n, req.user)) return res.status(404).json({ message: 'Not found' });
  res.json({ ...n, memberMobile: db.members.find((m) => m.id === n.memberId)?.mobile || null });
});

// Send (simulated) a notification
router.post('/send', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST), (req, res) => {
  const { memberId, channel, message, type } = req.body;
  const member = db.members.find((m) => m.id === memberId);
  // Only members this user can see (no messaging/logging another gym's or branch's members)
  if (!member || !canAccess(member, req.user)) return res.status(404).json({ message: 'Member not found' });
  if (!String(message || '').trim()) return res.status(400).json({ message: 'Message is empty' });
  const record = {
    id: uid(), orgId: req.user.orgId, branchId: member?.branchId || req.user.branchId,
    memberId, memberName: member?.name || 'Member', type: type || 'manual',
    channel: channel || 'WhatsApp', message: message || '', status: 'sent',
    sentBy: req.user.name, sentAt: new Date().toISOString(),
  };
  db.notificationsSent.push(record);
  res.status(201).json(record);
});

// Send all of a given type at once
router.post('/send-bulk', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER), (req, res) => {
  const { items } = req.body; // [{memberId, channel, message, type}]
  const sent = (items || []).filter((it) => {
    const m = db.members.find((x) => x.id === it.memberId);
    return m && canAccess(m, req.user);
  }).map((it) => {
    const member = db.members.find((m) => m.id === it.memberId);
    const record = {
      id: uid(), orgId: req.user.orgId, branchId: member?.branchId || req.user.branchId,
      memberId: it.memberId, memberName: member?.name || 'Member', type: it.type || 'manual',
      channel: it.channel || 'WhatsApp', message: it.message || '', status: 'sent',
      sentBy: req.user.name, sentAt: new Date().toISOString(),
    };
    db.notificationsSent.push(record);
    return record;
  });
  res.status(201).json({ sent: sent.length });
});

// ---- Templates (platform-managed) ------------------------------------------
router.get('/templates', (req, res) => res.json(db.notificationTemplates));

router.post('/templates', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  const t = { id: uid(), createdAt: new Date().toISOString(), ...req.body };
  db.notificationTemplates.push(t);
  res.status(201).json(t);
});

router.put('/templates/:id', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  const t = db.notificationTemplates.find((x) => x.id === req.params.id);
  if (!t) return res.status(404).json({ message: 'Not found' });
  const { id, ...rest } = req.body;
  Object.assign(t, rest);
  res.json(t);
});

router.delete('/templates/:id', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  const idx = db.notificationTemplates.findIndex((x) => x.id === req.params.id);
  if (idx === -1) return res.status(404).json({ message: 'Not found' });
  res.json(db.notificationTemplates.splice(idx, 1)[0]);
});

export default router;

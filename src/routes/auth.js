import express from 'express';
import bcrypt from 'bcryptjs';
import { db, uid, ROLES } from '../data/store.js';
import { signToken, authenticate } from '../middleware/auth.js';
import { recordAudit, requestMeta } from '../middleware/audit.js';
import { createChallenge, verifyChallenge } from './security.js';
import { provisionOrgDefaults } from '../data/provisioning.js';

const router = express.Router();

// Attach organization + branch context to a user for the client
function profile(user) {
  const org = user.orgId ? db.organizations.find((o) => o.id === user.orgId) : null;
  const branch = user.branchId ? db.branches.find((b) => b.id === user.branchId) : null;
  const plan = org ? db.plans.find((p) => p.id === org.planId) : null;
  const { password, ...safe } = user;
  return {
    ...safe,
    organization: org ? { id: org.id, name: org.name, status: org.status, logo: org.logo } : null,
    branch: branch ? { id: branch.id, name: branch.name } : null,
    features: plan ? plan.features : null,
    planName: plan ? plan.name : null,
  };
}

// POST /api/auth/login
router.post('/login', (req, res) => {
  const { email, password } = req.body;
  const user = db.users.find((u) => u.email.toLowerCase() === String(email || '').toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password)) {
    return res.status(401).json({ message: 'Invalid email or password' });
  }
  // Block deactivated staff accounts
  if (user.status === 'inactive') {
    return res.status(403).json({ message: 'Your account has been deactivated. Contact your gym administrator.' });
  }
  // Block login if the org is suspended (platform admin & owners excepted check)
  if (user.orgId) {
    const org = db.organizations.find((o) => o.id === user.orgId);
    if (org && org.status === 'suspended') {
      return res.status(403).json({ message: 'Your organization is currently suspended. Contact the platform administrator.' });
    }
  }
  // Step up to 2FA if the account has it enabled
  if (user.twoFactorEnabled) {
    const ch = createChallenge(user.id, 'login');
    return res.json({
      twoFactorRequired: true,
      challengeId: ch.id,
      devCode: ch.code, // demo only — would be delivered via SMS/email in production
      maskedEmail: user.email.replace(/(.{2}).*(@.*)/, '$1•••$2'),
    });
  }

  recordAudit(user, 'LOGIN', 'auth', user.id, `${user.name} signed in`, requestMeta(req));
  res.json({ token: signToken(user), user: profile(user) });
});

// POST /api/auth/verify-2fa  — complete a 2FA login
router.post('/verify-2fa', (req, res) => {
  const { challengeId, code } = req.body;
  const result = verifyChallenge(challengeId, code, 'login');
  if (!result.ok) return res.status(401).json({ message: result.message });
  const user = db.users.find((u) => u.id === result.userId);
  if (!user) return res.status(401).json({ message: 'User no longer exists' });
  recordAudit(user, 'LOGIN', 'auth', user.id, `${user.name} signed in (2FA verified)`, requestMeta(req));
  res.json({ token: signToken(user), user: profile(user) });
});

// GET /api/auth/plans — public plan catalogue for the signup page
router.get('/plans', (req, res) => res.json(db.plans));

// POST /api/auth/register — self-service onboarding.
// Creates and ACTIVATES a new organization on the chosen plan, provisions the
// owner (org_admin) account, and signs them straight in.
router.post('/register', (req, res) => {
  const { orgName, ownerName, email, password, gst, address, phone, planId } = req.body;
  if (!orgName || !ownerName || !email || !password) {
    return res.status(400).json({ message: 'Organization name, your name, email and password are all required' });
  }
  if (String(password).length < 6) {
    return res.status(400).json({ message: 'Password must be at least 6 characters' });
  }
  if (db.users.some((u) => u.email.toLowerCase() === String(email).toLowerCase())) {
    return res.status(409).json({ message: 'An account with that email already exists. Try signing in.' });
  }
  const plan = db.plans.find((p) => p.id === planId) || db.plans.find((p) => p.id === 'plan_free');

  const orgId = uid();
  db.organizations.push({
    id: orgId, name: orgName, logo: null, ownerName,
    gst: gst || '', address: address || '',
    contact: { phone: phone || '', email },
    status: 'active', planId: plan.id,
    // In production this would be set after a real payment-gateway charge.
    subscription: { planId: plan.id, status: 'active', startedAt: new Date().toISOString() },
    createdAt: new Date().toISOString(),
  });

  const owner = {
    id: uid(), name: ownerName, email,
    password: bcrypt.hashSync(password, 8),
    role: ROLES.ORG_ADMIN, orgId, branchId: null,
    status: 'active', createdAt: new Date().toISOString(),
  };
  db.users.push(owner);

  // Bootstrap the org with a default branch and the standard staff line-up
  // (Branch Manager, Trainer, Receptionist, Member) — managed afterwards under
  // the Staff Management module.
  const org = db.organizations.find((o) => o.id === orgId);
  const { credentials } = provisionOrgDefaults(org);

  recordAudit(owner, 'CREATE', 'organizations', orgId, `Self-registered "${orgName}" on the ${plan.name} plan with default staff`);
  res.status(201).json({ token: signToken(owner), user: profile(owner), defaultStaff: credentials });
});

// GET /api/auth/me
router.get('/me', authenticate, (req, res) => {
  res.json(profile(req.user));
});

export default router;
export { profile };

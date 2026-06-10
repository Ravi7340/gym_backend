import express from 'express';
import bcrypt from 'bcryptjs';
import { db, uid } from '../data/store.js';
import { authenticate } from '../middleware/auth.js';
import { recordAudit } from '../middleware/audit.js';

const router = express.Router();

// ---- 2FA challenge helpers (shared with auth login) -------------------------
const CODE_TTL_MS = 5 * 60 * 1000;

export function createChallenge(userId, purpose = 'login') {
  // 6-digit numeric code
  const code = String(Math.floor(100000 + Math.random() * 900000));
  const challenge = { id: uid(), userId, code, purpose, expiresAt: Date.now() + CODE_TTL_MS, attempts: 0 };
  db.twoFactorChallenges.push(challenge);
  // prune expired challenges
  const now = Date.now();
  db.twoFactorChallenges = db.twoFactorChallenges.filter((c) => c.expiresAt > now);
  // In production this code would be delivered by SMS/email/authenticator.
  // For this demo we return it so the UI can display it.
  return challenge;
}

export function verifyChallenge(challengeId, code, purpose = 'login') {
  const c = db.twoFactorChallenges.find((x) => x.id === challengeId && x.purpose === purpose);
  if (!c) return { ok: false, message: 'Challenge expired or not found. Please try again.' };
  if (Date.now() > c.expiresAt) return { ok: false, message: 'Code expired. Please request a new one.' };
  c.attempts += 1;
  if (c.attempts > 5) return { ok: false, message: 'Too many attempts. Please start over.' };
  if (String(code) !== c.code) return { ok: false, message: 'Incorrect code.' };
  // consume
  db.twoFactorChallenges = db.twoFactorChallenges.filter((x) => x.id !== challengeId);
  return { ok: true, userId: c.userId };
}

// ---- 2FA management (authenticated) -----------------------------------------
router.use(authenticate);

// Start enabling 2FA: send a verification code to confirm setup
router.post('/2fa/setup', (req, res) => {
  const ch = createChallenge(req.user.id, 'enable');
  res.json({ challengeId: ch.id, devCode: ch.code, channel: req.user.email });
});

// Confirm and enable 2FA
router.post('/2fa/enable', (req, res) => {
  const { challengeId, code } = req.body;
  const result = verifyChallenge(challengeId, code, 'enable');
  if (!result.ok) return res.status(400).json({ message: result.message });
  req.user.twoFactorEnabled = true;
  recordAudit(req.user, 'UPDATE', 'security', req.user.id, 'Enabled two-factor authentication');
  res.json({ twoFactorEnabled: true });
});

// Disable 2FA
router.post('/2fa/disable', (req, res) => {
  req.user.twoFactorEnabled = false;
  recordAudit(req.user, 'UPDATE', 'security', req.user.id, 'Disabled two-factor authentication');
  res.json({ twoFactorEnabled: false });
});

// Current 2FA status
router.get('/2fa/status', (req, res) => {
  res.json({ twoFactorEnabled: !!req.user.twoFactorEnabled });
});

// ---- Self-service profile (any authenticated user) -------------------------
const MAX_AVATAR = 2 * 1024 * 1024 * 1.4; // ~2MB image as a data URL

router.patch('/profile', (req, res) => {
  const { name, phone, avatar } = req.body;
  if (name !== undefined) {
    if (!String(name).trim()) return res.status(400).json({ message: 'Name cannot be empty' });
    req.user.name = String(name).trim();
  }
  if (phone !== undefined) req.user.phone = String(phone).trim();
  if (avatar !== undefined) {
    if (avatar && avatar.length > MAX_AVATAR) return res.status(413).json({ message: 'Image too large (max ~2MB)' });
    req.user.avatar = avatar || null;
  }
  recordAudit(req.user, 'UPDATE', 'security', req.user.id, 'Updated their profile');
  res.json({ name: req.user.name, phone: req.user.phone || null, avatar: req.user.avatar || null });
});

// ---- Change password (verify the current one, set a new one) ----------------
router.post('/password/change', (req, res) => {
  const { currentPassword, newPassword } = req.body;
  if (!currentPassword || !newPassword) {
    return res.status(400).json({ message: 'Current and new password are required' });
  }
  if (!bcrypt.compareSync(currentPassword, req.user.password)) {
    return res.status(400).json({ message: 'Current password is incorrect' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ message: 'New password must be at least 6 characters' });
  }
  if (bcrypt.compareSync(newPassword, req.user.password)) {
    return res.status(400).json({ message: 'New password must be different from the current one' });
  }
  req.user.password = bcrypt.hashSync(newPassword, 8);
  recordAudit(req.user, 'UPDATE', 'security', req.user.id, 'Changed account password');
  res.json({ ok: true });
});

export default router;

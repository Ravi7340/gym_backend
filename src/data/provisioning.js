import bcrypt from 'bcryptjs';
import { db, uid, ROLES } from './store.js';

// Default password assigned to every auto-created staff account. The owner is
// shown these credentials once and accounts are flagged `mustReset` so the
// staff member is nudged to change it on first sign-in.
export const DEFAULT_STAFF_PASSWORD = 'pulse123';

const hash = (p) => bcrypt.hashSync(p, 8);
const now = () => new Date().toISOString();
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 16) || 'gym';

// The standard staff line-up every new organization starts with.
const DEFAULT_STAFF = [
  { role: ROLES.BRANCH_MANAGER, name: 'Branch Manager', local: 'manager' },
  { role: ROLES.TRAINER, name: 'Lead Trainer', local: 'trainer' },
  { role: ROLES.RECEPTIONIST, name: 'Receptionist', local: 'reception' },
  { role: ROLES.MEMBER, name: 'Sample Member', local: 'member' },
];

// Provision a brand-new organization with a default branch and the four
// standard staff accounts (Branch Manager, Trainer, Receptionist, Member).
// The trainer gets a linked trainer profile and the member a linked member
// record, so every account is fully functional from day one. The accounts are
// managed afterwards in the Staff Management module.
//
// Returns { branch, credentials } — credentials is a list the caller can show
// the owner so they know the initial logins.
export function provisionOrgDefaults(org) {
  const frag = String(org.id).replace(/-/g, '').slice(0, 4);
  const domain = `${slug(org.name)}-${frag}.pulsegym.app`;

  // Default "Main Branch" so branch-scoped staff have somewhere to operate.
  const branch = {
    id: uid(), orgId: org.id, name: 'Main Branch',
    address: org.address || '',
    contact: { phone: org.contact?.phone || '', email: org.contact?.email || '' },
    workingHours: '6:00 AM - 10:00 PM', managerId: null, createdAt: now(),
  };
  db.branches.push(branch);

  const credentials = [];

  for (const spec of DEFAULT_STAFF) {
    const extra = {};

    // Trainer accounts get a matching coaching profile.
    if (spec.role === ROLES.TRAINER) {
      const trainer = {
        id: uid(), orgId: org.id, branchId: branch.id, name: spec.name,
        certifications: 'NASM-CPT', experience: '1 year',
        specialization: 'Strength Training', category: 'Personal Trainer',
        createdAt: now(),
      };
      db.trainers.push(trainer);
      extra.trainerId = trainer.id;
    }

    // The sample member account is backed by a real member record.
    if (spec.role === ROLES.MEMBER) {
      const member = {
        id: uid(), orgId: org.id, branchId: branch.id,
        code: `MBR-${frag.toUpperCase()}001`, qrToken: uid(),
        name: spec.name, photo: null, mobile: '', email: `${spec.local}@${domain}`,
        gender: 'Other', dob: null, emergencyContact: '', address: '',
        health: {}, goals: 'General Fitness',
        membershipPlanId: null, membershipType: null,
        membershipStart: null, membershipEnd: null,
        status: 'active', trainerId: null, createdAt: now(),
      };
      db.members.push(member);
      extra.memberId = member.id;
    }

    const user = {
      id: uid(), name: spec.name, email: `${spec.local}@${domain}`,
      password: hash(DEFAULT_STAFF_PASSWORD),
      role: spec.role, orgId: org.id, branchId: branch.id,
      status: 'active', mustReset: true, avatar: null, createdAt: now(),
      ...extra,
    };
    db.users.push(user);

    // Wire the manager as the branch manager.
    if (spec.role === ROLES.BRANCH_MANAGER) branch.managerId = user.id;

    credentials.push({ role: spec.role, name: spec.name, email: user.email, password: DEFAULT_STAFF_PASSWORD });
  }

  return { branch, credentials };
}

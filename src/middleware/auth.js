import jwt from 'jsonwebtoken';
import { db, ROLES } from '../data/store.js';

export const JWT_SECRET = process.env.JWT_SECRET || 'gym-platform-dev-secret-change-me';

export function signToken(user) {
  return jwt.sign(
    { id: user.id, role: user.role, orgId: user.orgId, branchId: user.branchId },
    JWT_SECRET,
    { expiresIn: '7d' }
  );
}

// Verify JWT and attach the live user record to req.user
export function authenticate(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : null;
  if (!token) return res.status(401).json({ message: 'Authentication required' });
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    const user = db.users.find((u) => u.id === payload.id);
    if (!user) return res.status(401).json({ message: 'User no longer exists' });
    req.user = user;
    next();
  } catch {
    return res.status(401).json({ message: 'Invalid or expired token' });
  }
}

// Restrict a route to specific roles
export function authorize(...roles) {
  return (req, res, next) => {
    if (!roles.includes(req.user.role)) {
      return res.status(403).json({ message: 'You do not have permission to perform this action' });
    }
    next();
  };
}

// Multi-tenant data isolation.
// Returns the orgId/branchId filter that applies to the current user, or
// `null` for a platform admin (who can see across all organizations).
export function tenantScope(user) {
  if (user.role === ROLES.PLATFORM_ADMIN) return {}; // sees everything
  const scope = { orgId: user.orgId };
  // Branch-bound roles only see their own branch
  if ([ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST, ROLES.TRAINER, ROLES.MEMBER].includes(user.role)) {
    scope.branchId = user.branchId;
  }
  return scope;
}

// Filter a collection down to what the current user is allowed to see.
// branchField: which field holds the row's branch. Normally 'branchId'; for the
// branches collection itself it is 'id' (a branch belongs to itself). Pass null for
// org-wide records (e.g. membership plans) that every branch of the org shares.
export function scopeFilter(collection, user, branchField = 'branchId') {
  const scope = tenantScope(user);
  return collection.filter((row) => {
    if (scope.orgId !== undefined && row.orgId !== scope.orgId) return false;
    if (branchField && scope.branchId !== undefined && row[branchField] !== scope.branchId) return false;
    return true;
  });
}

// Guard a single record: returns true if the user may access it.
export function canAccess(row, user, branchField = 'branchId') {
  if (user.role === ROLES.PLATFORM_ADMIN) return true;
  if (row.orgId !== user.orgId) return false;
  if (branchField && [ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST, ROLES.TRAINER, ROLES.MEMBER].includes(user.role)) {
    return row[branchField] === user.branchId;
  }
  return true;
}

// Stamp a new record with the creator's tenant context.
export function stampTenant(body, user) {
  if (user.role === ROLES.PLATFORM_ADMIN) return body; // must provide its own scope
  return {
    ...body,
    orgId: user.orgId,
    branchId: body.branchId || user.branchId || undefined,
  };
}

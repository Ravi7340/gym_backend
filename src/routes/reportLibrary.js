// Report library: a catalog of tabular reports grouped by module.
// Every report declares its filters and columns; the client renders them generically
// (filters → table → CSV / print). All data is tenant/branch scoped via scopeFilter.
import express from 'express';
import { db, ROLES } from '../data/store.js';
import { authorize, scopeFilter } from '../middleware/auth.js';

const router = express.Router();
router.use(authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER));

// ---- helpers ----------------------------------------------------------------
const DAY = 86400000;
const iso = (d) => new Date(d).toISOString().slice(0, 10);
const daysAgoIso = (n) => iso(Date.now() - n * DAY);
const daysBetween = (a, b) => Math.floor((new Date(b) - new Date(a)) / DAY);

// Inclusive date range check on an ISO/date string; missing bounds are open.
function inRange(value, from, to) {
  if (!value) return false;
  const v = iso(value);
  if (from && v < from) return false;
  if (to && v > to) return false;
  return true;
}

// Membership status as the rest of the app shows it (expiry overrides stored status).
const memberStatus = (m) =>
  m.membershipEnd && new Date(m.membershipEnd) < Date.now() && m.status === 'active' ? 'expired' : m.status;

// Org-level lookups (branches, plans) — a branch-scoped user still needs their names.
const orgRows = (rows, user) => (user.role === ROLES.PLATFORM_ADMIN ? rows : rows.filter((r) => r.orgId === user.orgId));
const userBranches = (user) => orgRows(db.branches, user).filter((b) => !user.branchId || b.id === user.branchId);

// When money was actually collected: the settle date if it was paid later, else the invoice date.
// Pending payments have no collection date; they are dated by when they were raised.
const collectedOn = (p) => (p.status === 'paid' ? p.paidAt || p.date : p.date);

const by = (list) => Object.fromEntries(list.map((x) => [x.id, x]));
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

// Common filter definitions
const F = {
  dateRange: (label = 'Date', defaultDays = 30) => ({ name: 'range', label, type: 'dateRange', defaultDays }),
  branch: { name: 'branchId', label: 'Branch', type: 'branch' },
  select: (name, label, options, def = '') => ({ name, label, type: 'select', options, default: def }),
};

// ---- report definitions -----------------------------------------------------
// run(ctx, q) returns { columns, rows, totals? }. ctx holds pre-scoped collections.
const REPORTS = [
  // ===== Members =====
  {
    key: 'member-register', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'members', title: 'Member Register',
    description: 'Every member with plan, branch, trainer and membership dates.',
    filters: [F.branch, F.select('status', 'Status', ['active', 'expired', 'frozen', 'cancelled']), { name: 'planId', label: 'Plan', type: 'plan' }],
    run: (c, q) => {
      const rows = c.members
        .filter((m) => !q.status || memberStatus(m) === q.status)
        .filter((m) => !q.planId || m.membershipPlanId === q.planId)
        .map((m) => ({
          _id: m.id, code: m.code, name: m.name, mobile: m.mobile, gender: m.gender,
          branch: c.branchName(m.branchId), plan: c.planName(m.membershipPlanId), trainer: c.trainerName(m.trainerId),
          start: m.membershipStart, end: m.membershipEnd, status: memberStatus(m),
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' }, { key: 'mobile', label: 'Mobile' },
          { key: 'gender', label: 'Gender' }, { key: 'branch', label: 'Branch' }, { key: 'plan', label: 'Plan' },
          { key: 'trainer', label: 'Trainer' }, { key: 'start', label: 'Start', type: 'date' },
          { key: 'end', label: 'Expiry', type: 'date' }, { key: 'status', label: 'Status', type: 'status' },
        ],
        rows,
      };
    },
  },
  {
    key: 'new-joinings', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'members', title: 'New Joinings',
    description: 'Members who joined in the selected period.',
    filters: [F.dateRange('Joined', 30), F.branch],
    run: (c, q) => {
      const rows = c.members
        .filter((m) => inRange(m.createdAt, q.from, q.to))
        .map((m) => ({
          _id: m.id, joined: m.createdAt, code: m.code, name: m.name, mobile: m.mobile,
          branch: c.branchName(m.branchId), plan: c.planName(m.membershipPlanId),
          paid: c.payments.filter((p) => p.memberId === m.id && p.status === 'paid').reduce((s, p) => s + p.amount, 0),
        }))
        .sort((a, b) => new Date(b.joined) - new Date(a.joined));
      return {
        columns: [
          { key: 'joined', label: 'Joined', type: 'date' }, { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' },
          { key: 'mobile', label: 'Mobile' }, { key: 'branch', label: 'Branch' }, { key: 'plan', label: 'Plan' },
          { key: 'paid', label: 'Total paid', type: 'money' },
        ],
        rows, totals: { paid: rows.reduce((s, r) => s + r.paid, 0) },
      };
    },
  },
  {
    key: 'expiring-memberships', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'members', title: 'Expiring Memberships',
    description: 'Active members due for renewal in the coming days.',
    filters: [F.select('days', 'Expiring within', ['7', '15', '30', '60'], '15'), F.branch],
    run: (c, q) => {
      const window = Number(q.days || 15);
      const rows = c.members
        .map((m) => ({ m, left: m.membershipEnd ? Math.ceil((new Date(m.membershipEnd) - Date.now()) / DAY) : null }))
        .filter(({ left }) => left !== null && left >= 0 && left <= window)
        .map(({ m, left }) => {
          const plan = c.plans[m.membershipPlanId];
          return {
            _id: m.id, code: m.code, name: m.name, mobile: m.mobile, branch: c.branchName(m.branchId),
            plan: plan?.name || '—', end: m.membershipEnd, daysLeft: left,
            renewal: plan ? plan.monthlyFee * plan.durationMonths : 0,
          };
        })
        .sort((a, b) => a.daysLeft - b.daysLeft);
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' }, { key: 'mobile', label: 'Mobile' },
          { key: 'branch', label: 'Branch' }, { key: 'plan', label: 'Plan' }, { key: 'end', label: 'Expiry', type: 'date' },
          { key: 'daysLeft', label: 'Days left', type: 'number' }, { key: 'renewal', label: 'Renewal value', type: 'money' },
        ],
        rows, totals: { renewal: rows.reduce((s, r) => s + r.renewal, 0) },
      };
    },
  },
  {
    key: 'expired-members', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'members', title: 'Expired Members',
    description: 'Lapsed memberships — your renewal win-back list.',
    filters: [F.select('within', 'Expired within', ['30', '90', '180', '365', '730'], '180'), F.branch],
    run: (c, q) => {
      const within = Number(q.within || 180);
      const rows = c.members
        .filter((m) => m.membershipEnd && new Date(m.membershipEnd) < Date.now())
        .map((m) => ({ m, since: daysBetween(m.membershipEnd, Date.now()) }))
        .filter(({ since }) => since <= within)
        .map(({ m, since }) => ({
          _id: m.id, code: m.code, name: m.name, mobile: m.mobile, branch: c.branchName(m.branchId),
          plan: c.planName(m.membershipPlanId), end: m.membershipEnd, since, lastVisit: c.lastVisit(m.id),
        }))
        .sort((a, b) => a.since - b.since);
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' }, { key: 'mobile', label: 'Mobile' },
          { key: 'branch', label: 'Branch' }, { key: 'plan', label: 'Last plan' }, { key: 'end', label: 'Expired on', type: 'date' },
          { key: 'since', label: 'Days lapsed', type: 'number' }, { key: 'lastVisit', label: 'Last visit', type: 'date' },
        ],
        rows,
      };
    },
  },

  // ===== Payments =====
  {
    key: 'collection-register', rowType: 'payment', // rows open the payment details panel (each row carries _id)
    module: 'payments', title: 'Collection Register',
    description: 'Every payment, dated by when it was collected (or raised, if pending).',
    filters: [F.dateRange('Collected / raised', 30), F.branch, { name: 'mode', label: 'Mode', type: 'select', options: 'paymentModes' }, F.select('status', 'Status', ['paid', 'pending'])],
    run: (c, q) => {
      const rows = c.payments
        .filter((p) => inRange(collectedOn(p), q.from, q.to))
        .filter((p) => !q.mode || p.mode === q.mode)
        .filter((p) => !q.status || p.status === q.status)
        .map((p) => ({
          _id: p.id, date: collectedOn(p), invoiceDate: p.date, invoice: p.invoiceNo, member: c.memberName(p.memberId), branch: c.branchName(p.branchId),
          mode: p.mode, status: p.status, note: p.note || '', amount: p.amount,
        }))
        .sort((a, b) => new Date(b.date) - new Date(a.date));
      return {
        columns: [
          { key: 'date', label: 'Collected / raised', type: 'date' }, { key: 'invoice', label: 'Invoice' },
          { key: 'invoiceDate', label: 'Invoice date', type: 'date' }, { key: 'member', label: 'Member' },
          { key: 'branch', label: 'Branch' }, { key: 'mode', label: 'Mode' }, { key: 'status', label: 'Status', type: 'status' },
          { key: 'note', label: 'Note' }, { key: 'amount', label: 'Amount', type: 'money' },
        ],
        rows, totals: { amount: rows.reduce((s, r) => s + r.amount, 0) },
      };
    },
  },
  {
    key: 'pending-dues', rowType: 'payment', // rows open the payment details panel (each row carries _id)
    module: 'payments', title: 'Pending Dues',
    description: 'Outstanding payments and how long they have been due.',
    filters: [F.branch],
    run: (c) => {
      const rows = c.payments
        .filter((p) => p.status === 'pending')
        .map((p) => {
          const m = c.membersById[p.memberId];
          return {
            _id: p.id, date: p.date, invoice: p.invoiceNo, member: m?.name || '—', mobile: m?.mobile || '—',
            branch: c.branchName(p.branchId), overdue: Math.max(0, daysBetween(p.date, Date.now())), note: p.note || '', amount: p.amount,
          };
        })
        .sort((a, b) => b.overdue - a.overdue);
      return {
        columns: [
          { key: 'date', label: 'Raised', type: 'date' }, { key: 'invoice', label: 'Invoice' }, { key: 'member', label: 'Member' },
          { key: 'mobile', label: 'Mobile' }, { key: 'branch', label: 'Branch' }, { key: 'overdue', label: 'Days due', type: 'number' },
          { key: 'note', label: 'Note' }, { key: 'amount', label: 'Amount', type: 'money' },
        ],
        rows, totals: { amount: rows.reduce((s, r) => s + r.amount, 0) },
      };
    },
  },
  {
    key: 'mode-summary', module: 'payments', title: 'Payment Mode Summary',
    description: 'Collections grouped by Cash, UPI, Card and more.',
    filters: [F.dateRange('Collected', 90), F.branch],
    run: (c, q) => {
      const paid = c.payments.filter((p) => p.status === 'paid' && inRange(collectedOn(p), q.from, q.to));
      const total = paid.reduce((s, p) => s + p.amount, 0);
      const groups = {};
      paid.forEach((p) => { (groups[p.mode] ||= { count: 0, amount: 0 }); groups[p.mode].count++; groups[p.mode].amount += p.amount; });
      const rows = Object.entries(groups)
        .map(([mode, g]) => ({ mode, count: g.count, avg: Math.round(g.amount / g.count), share: pct(g.amount, total), amount: g.amount }))
        .sort((a, b) => b.amount - a.amount);
      return {
        columns: [
          { key: 'mode', label: 'Mode' }, { key: 'count', label: 'Transactions', type: 'number' },
          { key: 'avg', label: 'Avg ticket', type: 'money' }, { key: 'share', label: 'Share', type: 'percent' },
          { key: 'amount', label: 'Collected', type: 'money' },
        ],
        rows, totals: { count: paid.length, amount: total },
      };
    },
  },
  {
    key: 'plan-revenue', rowType: 'plan', // rows open the plan details panel (each row carries _id)
    module: 'payments', title: 'Plan-wise Revenue',
    description: 'Members and collections for each membership plan.',
    filters: [F.dateRange('Collected', 365), F.branch],
    run: (c, q) => {
      const paid = c.payments.filter((p) => p.status === 'paid' && inRange(collectedOn(p), q.from, q.to));
      const rows = Object.values(c.plans).map((pl) => {
        const ms = c.members.filter((m) => m.membershipPlanId === pl.id);
        const ids = new Set(ms.map((m) => m.id));
        return {
          _id: pl.id, plan: pl.name, type: pl.type, duration: pl.durationMonths, members: ms.length,
          active: ms.filter((m) => memberStatus(m) === 'active').length,
          revenue: paid.filter((p) => ids.has(p.memberId)).reduce((s, p) => s + p.amount, 0),
        };
      }).sort((a, b) => b.revenue - a.revenue);
      return {
        columns: [
          { key: 'plan', label: 'Plan' }, { key: 'type', label: 'Type' }, { key: 'duration', label: 'Months', type: 'number' },
          { key: 'members', label: 'Members', type: 'number' }, { key: 'active', label: 'Active', type: 'number' },
          { key: 'revenue', label: 'Revenue', type: 'money' },
        ],
        rows, totals: { members: rows.reduce((s, r) => s + r.members, 0), active: rows.reduce((s, r) => s + r.active, 0), revenue: rows.reduce((s, r) => s + r.revenue, 0) },
      };
    },
  },
  {
    key: 'branch-collection', rowType: 'branch', // rows open the branch details panel (each row carries _id)
    module: 'payments', title: 'Branch-wise Collection',
    description: 'Members, collections and dues for each branch.',
    filters: [F.dateRange('Collected', 90)],
    run: (c, q) => {
      const rows = c.branches.map((b) => {
        const ms = c.members.filter((m) => m.branchId === b.id);
        const ps = c.payments.filter((p) => p.branchId === b.id && inRange(collectedOn(p), q.from, q.to));
        return {
          _id: b.id, branch: b.name, members: ms.length, active: ms.filter((m) => memberStatus(m) === 'active').length,
          collected: ps.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0),
          pending: ps.filter((p) => p.status === 'pending').reduce((s, p) => s + p.amount, 0),
        };
      });
      return {
        columns: [
          { key: 'branch', label: 'Branch' }, { key: 'members', label: 'Members', type: 'number' },
          { key: 'active', label: 'Active', type: 'number' }, { key: 'collected', label: 'Collected', type: 'money' },
          { key: 'pending', label: 'Pending', type: 'money' },
        ],
        rows,
        totals: Object.fromEntries(['members', 'active', 'collected', 'pending'].map((k) => [k, rows.reduce((s, r) => s + r[k], 0)])),
      };
    },
  },

  // ===== Attendance =====
  {
    key: 'attendance-register', rowType: 'attendance', // rows open the check-in details panel (each row carries _id + _memberId)
    module: 'attendance', title: 'Attendance Register',
    description: 'Every check-in with time and method.',
    filters: [F.dateRange('Date', 7), F.branch, F.select('method', 'Method', ['QR Code', 'RFID Card', 'Manual', 'Biometric'])],
    run: (c, q) => {
      const rows = c.attendance
        .filter((a) => inRange(a.date, q.from, q.to))
        .filter((a) => !q.method || a.method === q.method)
        .map((a) => {
          const m = c.membersById[a.memberId];
          return { _id: a.id, _memberId: a.memberId, date: a.date, time: a.checkIn || '—', code: m?.code || '—', member: m?.name || '—', branch: c.branchName(a.branchId), method: a.method || '—' };
        })
        .sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
      return {
        columns: [
          { key: 'date', label: 'Date', type: 'date' }, { key: 'time', label: 'Check-in' }, { key: 'code', label: 'Code' },
          { key: 'member', label: 'Member' }, { key: 'branch', label: 'Branch' }, { key: 'method', label: 'Method' },
        ],
        rows,
      };
    },
  },
  {
    key: 'daily-footfall', module: 'attendance', title: 'Daily Footfall',
    description: 'Check-ins and unique visitors per day.',
    filters: [F.dateRange('Date', 30), F.branch],
    run: (c, q) => {
      const days = {};
      c.attendance.filter((a) => inRange(a.date, q.from, q.to)).forEach((a) => {
        const d = iso(a.date);
        (days[d] ||= { count: 0, members: new Set() });
        days[d].count++; days[d].members.add(a.memberId);
      });
      const rows = Object.entries(days)
        .map(([date, v]) => ({ date, day: new Date(date).toLocaleDateString('en-IN', { weekday: 'long' }), count: v.count, unique: v.members.size }))
        .sort((a, b) => b.date.localeCompare(a.date));
      return {
        columns: [
          { key: 'date', label: 'Date', type: 'date' }, { key: 'day', label: 'Day' },
          { key: 'count', label: 'Check-ins', type: 'number' }, { key: 'unique', label: 'Unique members', type: 'number' },
        ],
        rows, totals: { count: rows.reduce((s, r) => s + r.count, 0) },
      };
    },
  },
  {
    key: 'member-attendance', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'attendance', title: 'Member-wise Attendance',
    description: 'Visits per member and their last check-in.',
    filters: [F.dateRange('Date', 30), F.branch],
    run: (c, q) => {
      const span = Math.max(1, daysBetween(q.from || daysAgoIso(30), q.to || iso(Date.now())) + 1);
      const rows = c.members.map((m) => {
        const visits = c.attendance.filter((a) => a.memberId === m.id && inRange(a.date, q.from, q.to)).length;
        return {
          _id: m.id, code: m.code, name: m.name, plan: c.planName(m.membershipPlanId), branch: c.branchName(m.branchId),
          visits, perWeek: Math.round((visits / span) * 7 * 10) / 10, lastVisit: c.lastVisit(m.id),
        };
      }).sort((a, b) => b.visits - a.visits);
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' }, { key: 'plan', label: 'Plan' },
          { key: 'branch', label: 'Branch' }, { key: 'visits', label: 'Visits', type: 'number' },
          { key: 'perWeek', label: 'Visits / week', type: 'number' }, { key: 'lastVisit', label: 'Last visit', type: 'date' },
        ],
        rows, totals: { visits: rows.reduce((s, r) => s + r.visits, 0) },
      };
    },
  },
  {
    key: 'inactive-members', rowType: 'member', // rows open the member quick view (each row carries _id)
    module: 'attendance', title: 'Inactive Members',
    description: 'Active members who have not visited recently.',
    filters: [F.select('days', 'Not seen for', ['3', '7', '14', '30'], '7'), F.branch],
    run: (c, q) => {
      const gap = Number(q.days || 7);
      const rows = c.members
        .filter((m) => memberStatus(m) === 'active')
        .map((m) => {
          const last = c.lastVisit(m.id);
          return { m, last, since: last ? daysBetween(last, Date.now()) : null };
        })
        .filter(({ since }) => since === null || since >= gap)
        .map(({ m, last, since }) => ({
          _id: m.id, code: m.code, name: m.name, mobile: m.mobile, branch: c.branchName(m.branchId),
          trainer: c.trainerName(m.trainerId), lastVisit: last, since: since ?? 'Never',
        }))
        .sort((a, b) => (b.since === 'Never' ? 1e9 : b.since) - (a.since === 'Never' ? 1e9 : a.since));
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Member' }, { key: 'mobile', label: 'Mobile' },
          { key: 'branch', label: 'Branch' }, { key: 'trainer', label: 'Trainer' },
          { key: 'lastVisit', label: 'Last visit', type: 'date' }, { key: 'since', label: 'Days away', type: 'number' },
        ],
        rows,
      };
    },
  },

  // ===== Staff =====
  {
    key: 'trainer-performance', rowType: 'trainer', // rows open the trainer panel (_id); _staffId links their login, if any
    module: 'staff', title: 'Trainer Performance',
    description: 'Assigned members, active members, check-ins and classes per trainer.',
    filters: [F.dateRange('Check-ins', 30), F.branch],
    run: (c, q) => {
      const rows = c.trainers.map((t) => {
        const ms = c.members.filter((m) => m.trainerId === t.id);
        const ids = new Set(ms.map((m) => m.id));
        return {
          _id: t.id, _staffId: c.users.find((u) => u.trainerId === t.id)?.id || null,
          trainer: t.name, branch: c.branchName(t.branchId), specialization: t.specialization || '—',
          assigned: ms.length, active: ms.filter((m) => memberStatus(m) === 'active').length,
          checkins: c.attendance.filter((a) => ids.has(a.memberId) && inRange(a.date, q.from, q.to)).length,
          classes: c.classes.filter((cl) => cl.trainerId === t.id).length,
        };
      }).sort((a, b) => b.assigned - a.assigned);
      return {
        columns: [
          { key: 'trainer', label: 'Trainer' }, { key: 'branch', label: 'Branch' }, { key: 'specialization', label: 'Specialization' },
          { key: 'assigned', label: 'Members', type: 'number' }, { key: 'active', label: 'Active', type: 'number' },
          { key: 'checkins', label: 'Member check-ins', type: 'number' }, { key: 'classes', label: 'Classes', type: 'number' },
        ],
        rows,
      };
    },
  },
  {
    key: 'staff-directory', rowType: 'staff', // rows open the staff details panel (each row carries _id)
    module: 'staff', title: 'Staff Directory',
    description: 'Managers, receptionists and trainers with their branch.',
    filters: [F.branch, F.select('role', 'Role', ['branch_manager', 'receptionist', 'trainer'])],
    run: (c, q) => {
      const LABEL = { org_admin: 'Organization Admin', branch_manager: 'Branch Manager', receptionist: 'Receptionist', trainer: 'Trainer' };
      const rows = c.users
        .filter((u) => LABEL[u.role] && (!q.role || u.role === q.role))
        .map((u) => ({
          _id: u.id, name: u.name, email: u.email, phone: u.phone || '—', role: LABEL[u.role],
          branch: u.branchId ? c.branchName(u.branchId) : 'All branches', status: u.status || 'active', since: u.createdAt,
        }))
        .sort((a, b) => a.role.localeCompare(b.role) || a.name.localeCompare(b.name));
      return {
        columns: [
          { key: 'name', label: 'Name' }, { key: 'role', label: 'Role' }, { key: 'branch', label: 'Branch' },
          { key: 'email', label: 'Email' }, { key: 'phone', label: 'Phone' }, { key: 'status', label: 'Status', type: 'status' },
          { key: 'since', label: 'Since', type: 'date' },
        ],
        rows,
      };
    },
  },

  // ===== Leads =====
  {
    key: 'lead-register', module: 'leads', title: 'Lead Register',
    rowType: 'lead', // rows open the lead details panel (each row carries _id)
    description: 'All enquiries with source, status and notes.',
    filters: [F.dateRange('Created', 90), F.branch, F.select('status', 'Status', ['Open', 'New', 'Follow-Up', 'Trial', 'Converted', 'Lost']), { name: 'source', label: 'Source', type: 'select', options: 'leadSources' }],
    run: (c, q) => {
      const rows = c.leads
        .filter((l) => inRange(l.createdAt, q.from, q.to))
        .filter((l) => !q.status || (q.status === 'Open' ? !['Converted', 'Lost'].includes(l.status) : l.status === q.status))
        .filter((l) => !q.source || l.source === q.source)
        .map((l) => ({ _id: l.id, date: l.createdAt, name: l.name, mobile: l.mobile, source: l.source, status: l.status, branch: c.branchName(l.branchId), notes: l.notes || '' }))
        .sort((a, b) => new Date(b.date) - new Date(a.date));
      return {
        columns: [
          { key: 'date', label: 'Date', type: 'date' }, { key: 'name', label: 'Name' }, { key: 'mobile', label: 'Mobile' },
          { key: 'source', label: 'Source' }, { key: 'status', label: 'Status', type: 'status' },
          { key: 'branch', label: 'Branch' }, { key: 'notes', label: 'Notes' },
        ],
        rows,
      };
    },
  },
  {
    key: 'lead-conversion', module: 'leads', title: 'Source-wise Conversion',
    description: 'Leads, conversions and conversion rate by source.',
    filters: [F.dateRange('Created', 180), F.branch],
    run: (c, q) => {
      const leads = c.leads.filter((l) => inRange(l.createdAt, q.from, q.to));
      const groups = {};
      leads.forEach((l) => {
        const g = (groups[l.source || 'Unknown'] ||= { total: 0, converted: 0, lost: 0 });
        g.total++; if (l.status === 'Converted') g.converted++; if (l.status === 'Lost') g.lost++;
      });
      const rows = Object.entries(groups)
        .map(([source, g]) => ({ source, total: g.total, converted: g.converted, lost: g.lost, open: g.total - g.converted - g.lost, rate: pct(g.converted, g.total) }))
        .sort((a, b) => b.total - a.total);
      const conv = rows.reduce((s, r) => s + r.converted, 0);
      return {
        columns: [
          { key: 'source', label: 'Source' }, { key: 'total', label: 'Leads', type: 'number' }, { key: 'open', label: 'Open', type: 'number' },
          { key: 'converted', label: 'Converted', type: 'number' }, { key: 'lost', label: 'Lost', type: 'number' },
          { key: 'rate', label: 'Conversion', type: 'percent' },
        ],
        rows, totals: { total: leads.length, converted: conv, rate: pct(conv, leads.length) },
      };
    },
  },

  // ===== Classes =====
  {
    key: 'class-occupancy', rowType: 'class', // rows open the class details panel (each row carries _id)
    module: 'classes', title: 'Class Occupancy',
    description: 'Capacity vs bookings for every class.',
    filters: [F.branch],
    run: (c) => {
      const rows = c.classes.map((cl) => {
        const booked = db.classBookings.filter((b) => b.classId === cl.id && b.status === 'booked').length;
        return {
          _id: cl.id, name: cl.name, type: cl.type, time: cl.time, branch: c.branchName(cl.branchId), trainer: c.trainerName(cl.trainerId),
          capacity: cl.capacity, booked, occupancy: pct(booked, cl.capacity),
        };
      }).sort((a, b) => b.occupancy - a.occupancy);
      return {
        columns: [
          { key: 'name', label: 'Class' }, { key: 'type', label: 'Type' }, { key: 'time', label: 'Time' },
          { key: 'branch', label: 'Branch' }, { key: 'trainer', label: 'Trainer' }, { key: 'capacity', label: 'Capacity', type: 'number' },
          { key: 'booked', label: 'Booked', type: 'number' }, { key: 'occupancy', label: 'Occupancy', type: 'percent' },
        ],
        rows, totals: { capacity: rows.reduce((s, r) => s + r.capacity, 0), booked: rows.reduce((s, r) => s + r.booked, 0) },
      };
    },
  },

  // ===== Equipment =====
  {
    key: 'equipment-register', rowType: 'equipment', // rows open the equipment details panel (each row carries _id)
    module: 'equipment', title: 'Equipment Register',
    description: 'Assets with purchase cost and service dates.',
    filters: [F.branch, F.select('status', 'Status', ['operational', 'maintenance', 'out-of-order'])],
    run: (c, q) => {
      const rows = c.equipment
        .filter((e) => !q.status || e.status === q.status)
        .map((e) => ({
          _id: e.id, code: e.code, name: e.name, brand: e.brand || '—', branch: c.branchName(e.branchId), purchased: e.purchaseDate,
          serviced: e.serviceDate, nextDue: e.nextServiceDue, status: e.status, cost: Number(e.cost) || 0,
        }));
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Equipment' }, { key: 'brand', label: 'Brand' },
          { key: 'branch', label: 'Branch' }, { key: 'purchased', label: 'Purchased', type: 'date' },
          { key: 'serviced', label: 'Last service', type: 'date' }, { key: 'nextDue', label: 'Next service', type: 'date' },
          { key: 'status', label: 'Status', type: 'status' }, { key: 'cost', label: 'Cost', type: 'money' },
        ],
        rows, totals: { cost: rows.reduce((s, r) => s + r.cost, 0) },
      };
    },
  },
  {
    key: 'service-due', rowType: 'equipment', // rows open the equipment details panel (each row carries _id)
    module: 'equipment', title: 'Service Due',
    description: 'Equipment due (or overdue) for maintenance.',
    filters: [F.select('days', 'Due within', ['15', '30', '60', '90'], '30'), F.branch],
    run: (c, q) => {
      const within = Number(q.days || 30);
      const rows = c.equipment
        .filter((e) => e.nextServiceDue)
        .map((e) => ({ e, left: Math.ceil((new Date(e.nextServiceDue) - Date.now()) / DAY) }))
        .filter(({ left }) => left <= within)
        .map(({ e, left }) => ({
          _id: e.id, code: e.code, name: e.name, branch: c.branchName(e.branchId), vendor: e.vendor || '—',
          serviced: e.serviceDate, nextDue: e.nextServiceDue, left,
        }))
        .sort((a, b) => a.left - b.left);
      return {
        columns: [
          { key: 'code', label: 'Code' }, { key: 'name', label: 'Equipment' }, { key: 'branch', label: 'Branch' },
          { key: 'vendor', label: 'Vendor' }, { key: 'serviced', label: 'Last service', type: 'date' },
          { key: 'nextDue', label: 'Due on', type: 'date' }, { key: 'left', label: 'Days left', type: 'number' },
        ],
        rows,
      };
    },
  },

  // ===== Communication =====
  {
    key: 'communication-log', rowType: 'notification', // rows open the sent-message panel (each row carries _id)
    module: 'communication', title: 'Communication Log',
    description: 'Reminders and messages sent to members.',
    filters: [F.dateRange('Sent', 30), F.branch, F.select('channel', 'Channel', ['WhatsApp', 'SMS', 'Email']), F.select('type', 'Type', ['payment_reminder', 'membership_expiry', 'payment_due', 'birthday', 'manual'])],
    run: (c, q) => {
      const rows = c.notificationsSent
        .filter((n) => inRange(n.sentAt, q.from, q.to))
        .filter((n) => !q.channel || n.channel === q.channel)
        .filter((n) => !q.type || n.type === q.type)
        .map((n) => ({
          _id: n.id, sentAt: n.sentAt, member: n.memberName, type: String(n.type || '').replace(/_/g, ' '), channel: n.channel,
          status: String(n.status || '').replace(/_/g, ' '), sentBy: n.sentBy || '—', message: n.message,
        }))
        .sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt));
      return {
        columns: [
          { key: 'sentAt', label: 'Sent', type: 'datetime' }, { key: 'member', label: 'Member' }, { key: 'type', label: 'Type' },
          { key: 'channel', label: 'Channel' }, { key: 'status', label: 'Status', type: 'status' },
          { key: 'sentBy', label: 'Sent by' }, { key: 'message', label: 'Message', wide: true },
        ],
        rows,
      };
    },
  },

  // ===== Training =====
  {
    key: 'workout-plans', rowType: 'workout', // rows open the workout plan panel (each row carries _id)
    module: 'training', title: 'Workout Plan Register',
    description: 'Every assigned workout program with member, coach and volume.',
    filters: [
      F.dateRange('Created', 365), F.branch,
      F.select('category', 'Category', ['Weight Loss', 'Muscle Gain', 'Cardio', 'Strength Training', 'Rehabilitation']),
    ],
    run: (c, q) => {
      const rows = c.workoutPlans
        .filter((w) => inRange(w.createdAt, q.from, q.to))
        .filter((w) => !q.category || w.category === q.category)
        .map((w) => {
          const m = c.membersById[w.memberId];
          const ex = w.exercises || [];
          return {
            _id: w.id, created: w.createdAt, title: w.title, member: m?.name || '—', code: m?.code || '—',
            trainer: c.trainerName(w.trainerId), branch: c.branchName(w.branchId), category: w.category || '—', goal: w.goal || '—',
            exercises: ex.length, sets: ex.reduce((sum, e) => sum + (parseInt(e.sets, 10) || 0), 0),
          };
        })
        .sort((a, b) => new Date(b.created) - new Date(a.created));
      return {
        columns: [
          { key: 'created', label: 'Created', type: 'date' }, { key: 'title', label: 'Plan' }, { key: 'member', label: 'Member' },
          { key: 'code', label: 'Code' }, { key: 'trainer', label: 'Coach' }, { key: 'branch', label: 'Branch' },
          { key: 'category', label: 'Category' }, { key: 'goal', label: 'Goal' },
          { key: 'exercises', label: 'Exercises', type: 'number' }, { key: 'sets', label: 'Sets', type: 'number' },
        ],
        rows,
      };
    },
  },

  {
    key: 'diet-plans', rowType: 'diet', // rows open the diet plan panel (each row carries _id)
    module: 'training', title: 'Diet Plan Register',
    description: 'Every assigned diet with daily calories and macros.',
    filters: [
      F.dateRange('Created', 365), F.branch,
      F.select('goal', 'Goal', ['Weight Loss', 'Muscle Gain', 'Endurance', 'General Fitness', 'Flexibility']),
    ],
    run: (c, q) => {
      const rows = c.dietPlans
        .filter((d) => inRange(d.createdAt, q.from, q.to))
        .filter((d) => !q.goal || d.goal === q.goal)
        .map((d) => {
          const m = c.membersById[d.memberId];
          const meals = d.meals || [];
          const sum = (k) => meals.reduce((t, x) => t + Number(x[k] || 0), 0);
          return {
            _id: d.id, created: d.createdAt, title: d.title, member: m?.name || '—', code: m?.code || '—',
            trainer: c.trainerName(d.trainerId), branch: c.branchName(d.branchId), goal: d.goal || '—',
            meals: meals.length, calories: sum('calories'), protein: sum('protein'), carbs: sum('carbs'), fats: sum('fats'),
          };
        })
        .sort((a, b) => new Date(b.created) - new Date(a.created));
      return {
        columns: [
          { key: 'created', label: 'Created', type: 'date' }, { key: 'title', label: 'Plan' }, { key: 'member', label: 'Member' },
          { key: 'code', label: 'Code' }, { key: 'trainer', label: 'Coach' }, { key: 'branch', label: 'Branch' },
          { key: 'goal', label: 'Goal' }, { key: 'meals', label: 'Meals', type: 'number' },
          { key: 'calories', label: 'kcal / day', type: 'number' }, { key: 'protein', label: 'Protein g', type: 'number' },
          { key: 'carbs', label: 'Carbs g', type: 'number' }, { key: 'fats', label: 'Fats g', type: 'number' },
        ],
        rows,
      };
    },
  },

  {
    key: 'progress-log', rowType: 'progress', // rows open the measurement panel (each row carries _id + _memberId)
    module: 'training', title: 'Progress Log',
    description: 'Body measurements with change since each member\'s previous log.',
    filters: [F.dateRange('Measured', 365), F.branch],
    run: (c, q) => {
      // Previous measurement per entry (any date), so the change column is right even at the range edge
      const byMember = {};
      c.progress.forEach((p) => { (byMember[p.memberId] = byMember[p.memberId] || []).push(p); });
      const prevOf = {};
      Object.values(byMember).forEach((list) => {
        list.sort((a, b) => new Date(a.date) - new Date(b.date))
          .forEach((p, i) => { prevOf[p.id] = list[i - 1] || null; });
      });
      const diff = (a, b) => (a == null || b == null || a === '' || b === '' ? '—' : +(Number(a) - Number(b)).toFixed(1));
      const rows = c.progress
        .filter((p) => inRange(p.date, q.from, q.to))
        .map((p) => {
          const m = c.membersById[p.memberId];
          const prev = prevOf[p.id];
          return {
            _id: p.id, _memberId: p.memberId, date: p.date, member: m?.name || '—', code: m?.code || '—',
            branch: c.branchName(p.branchId), weight: p.weight ?? '—', weightChange: prev ? diff(p.weight, prev.weight) : '—',
            bodyFat: p.bodyFat ?? '—', fatChange: prev ? diff(p.bodyFat, prev.bodyFat) : '—',
            bmi: p.bmi ?? '—', muscle: p.muscleMass ?? '—', notes: p.notes || '',
          };
        })
        .sort((a, b) => new Date(b.date) - new Date(a.date));
      return {
        columns: [
          { key: 'date', label: 'Date', type: 'date' }, { key: 'member', label: 'Member' }, { key: 'code', label: 'Code' },
          { key: 'branch', label: 'Branch' }, { key: 'weight', label: 'Weight kg', type: 'number' },
          { key: 'weightChange', label: 'Δ kg', type: 'number' }, { key: 'bodyFat', label: 'Body fat %', type: 'number' },
          { key: 'fatChange', label: 'Δ fat %', type: 'number' }, { key: 'bmi', label: 'BMI', type: 'number' },
          { key: 'muscle', label: 'Muscle kg', type: 'number' }, { key: 'notes', label: 'Notes', wide: true },
        ],
        rows,
      };
    },
  },

  // ===== Audit & Security =====
  {
    key: 'audit-trail', rowType: 'audit', // rows open the audit entry panel (each row carries _id)
    module: 'audit', title: 'Audit Trail', roles: ['org_admin'],
    description: 'Who changed what and when — logins, edits, deletions, with device and IP.',
    filters: [
      F.dateRange('When', 30),
      F.select('action', 'Action', ['CREATE', 'UPDATE', 'DELETE', 'STATUS', 'LOGIN', 'SEND']),
      F.select('entity', 'Area', ['members', 'payments', 'leads', 'attendance', 'classes', 'equipment', 'trainers', 'staff', 'branches', 'membership-plans', 'workout-plans', 'diet-plans', 'progress', 'auth', 'security', 'organizations', 'config']),
    ],
    run: (c, q) => {
      const ROLE = { org_admin: 'Owner', branch_manager: 'Manager', receptionist: 'Reception', trainer: 'Trainer', member: 'Member', platform_admin: 'Platform Admin' };
      const rows = c.auditLogs
        .filter((l) => inRange(l.at, q.from, q.to))
        .filter((l) => !q.action || l.action === q.action)
        .filter((l) => !q.entity || l.entity === q.entity)
        .sort((a, b) => new Date(b.at) - new Date(a.at))
        .map((l) => ({
          _id: l.id, at: l.at, user: l.userName, role: ROLE[l.role] || l.role || '—', action: l.action,
          entity: l.entity, summary: l.summary || '', changes: l.changes ? Object.keys(l.changes).length : 0,
          device: l.device || '—', ip: l.ip || '—',
        }));
      return {
        columns: [
          { key: 'at', label: 'When', type: 'datetime' }, { key: 'user', label: 'User' }, { key: 'role', label: 'Role' },
          { key: 'action', label: 'Action' }, { key: 'entity', label: 'Area' }, { key: 'summary', label: 'What happened', wide: true },
          { key: 'changes', label: 'Fields changed', type: 'number' }, { key: 'device', label: 'Device' }, { key: 'ip', label: 'IP' },
        ],
        rows,
      };
    },
  },
];

const MODULES = [
  { key: 'members', label: 'Members' },
  { key: 'payments', label: 'Payments' },
  { key: 'attendance', label: 'Attendance' },
  { key: 'staff', label: 'Staff & Trainers' },
  { key: 'leads', label: 'Leads' },
  { key: 'classes', label: 'Classes' },
  { key: 'equipment', label: 'Equipment' },
  { key: 'communication', label: 'Communication' },
  { key: 'training', label: 'Training' },
  { key: 'audit', label: 'Audit & Security' },
];

// Build scoped collections + lookups once per request; narrow to one branch if asked.
function context(user, branchId) {
  const scoped = (name) => {
    const rows = scopeFilter(db[name] || [], user);
    return branchId ? rows.filter((r) => r.branchId === branchId) : rows;
  };
  const branches = userBranches(user).filter((b) => !branchId || b.id === branchId);
  const members = scoped('members');
  const attendance = scoped('attendance');
  const branchMap = by(orgRows(db.branches, user));
  const plans = by(orgRows(db.membershipPlans, user));
  const trainers = scoped('trainers');
  const trainerMap = by(scopeFilter(db.trainers, user));
  const membersById = by(scopeFilter(db.members, user));
  // last check-in per member (ISO date)
  const last = {};
  attendance.forEach((a) => { if (!last[a.memberId] || a.date > last[a.memberId]) last[a.memberId] = a.date; });
  return {
    branches, members, attendance, trainers, plans, membersById,
    payments: scoped('payments'), leads: scoped('leads'), classes: scoped('classes'),
    equipment: scoped('equipment'), notificationsSent: scoped('notificationsSent'), workoutPlans: scoped('workoutPlans'), dietPlans: scoped('dietPlans'), progress: scoped('progress'),
    auditLogs: user.role === ROLES.ORG_ADMIN ? db.auditLogs.filter((l) => l.orgId === user.orgId) : [],
    users: scopeFilter(db.users, user).filter((u) => !branchId || u.branchId === branchId),
    branchName: (id) => branchMap[id]?.name || '—',
    planName: (id) => plans[id]?.name || '—',
    trainerName: (id) => trainerMap[id]?.name || '—',
    memberName: (id) => membersById[id]?.name || '—',
    lastVisit: (id) => last[id] || null,
  };
}

// GET /api/reports/library -> modules, report metadata and filter option lists
router.get('/', (req, res) => {
  const branches = userBranches(req.user).map((b) => ({ value: b.id, label: b.name }));
  const plans = orgRows(db.membershipPlans, req.user).map((p) => ({ value: p.id, label: p.name }));
  const reports = REPORTS
    .filter((r) => !r.roles || r.roles.includes(req.user.role))
    // A one-branch scope makes a branch comparison pointless
    .filter((r) => r.key !== 'branch-collection' || branches.length > 1)
    .map(({ run, ...meta }) => ({
      ...meta,
      filters: meta.filters
        .filter((f) => f.type !== 'branch' || branches.length > 1)
        .map((f) => (typeof f.options === 'string' ? { ...f, options: db.master[f.options] || [] } : f)),
    }));
  res.json({
    modules: MODULES.map((m) => ({ ...m, count: reports.filter((r) => r.module === m.key).length })).filter((m) => m.count),
    reports,
    options: { branches, plans },
  });
});

// GET /api/reports/library/:key?from=&to=&branchId=&... -> { columns, rows, totals }
router.get('/:key', (req, res) => {
  const report = REPORTS.find((r) => r.key === req.params.key);
  if (!report || (report.roles && !report.roles.includes(req.user.role))) return res.status(404).json({ message: 'Unknown report' });
  const q = { ...req.query };
  if (q.branchId && !userBranches(req.user).some((b) => b.id === q.branchId)) {
    return res.status(404).json({ message: 'Branch not found' });
  }
  const result = report.run(context(req.user, q.branchId), q);
  res.json({
    key: report.key, title: report.title, rowType: report.rowType || null,
    generatedAt: new Date().toISOString(), count: result.rows.length, ...result,
  });
});

export default router;

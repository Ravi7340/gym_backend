import express from 'express';
import { db, ROLES } from '../data/store.js';
import { scopeFilter } from '../middleware/auth.js';
import libraryRouter from './reportLibrary.js';

const router = express.Router();

// Tabular report library (module → report → filters → CSV / print)
router.use('/library', libraryRouter);

const monthKey = (d) => new Date(d).toLocaleString('en-US', { month: 'short' });

// GET /api/reports/dashboard  -> role-aware KPIs + chart data
router.get('/dashboard', (req, res) => {
  const user = req.user;

  if (user.role === ROLES.PLATFORM_ADMIN) {
    const orgs = db.organizations;
    const revenue = db.payments.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0);
    // revenue by plan
    const byPlan = db.plans.map((pl) => ({
      name: pl.name,
      orgs: orgs.filter((o) => o.planId === pl.id).length,
    }));
    // revenue trend (last 6 months)
    const trend = revenueTrend(db.payments);
    return res.json({
      role: user.role,
      kpis: {
        totalOrganizations: orgs.length,
        activeOrganizations: orgs.filter((o) => o.status === 'active').length,
        totalMembers: db.members.length,
        platformRevenue: revenue,
      },
      charts: { byPlan, trend },
      recentOrganizations: orgs.slice(-5).reverse().map((o) => ({
        id: o.id, name: o.name, status: o.status,
        members: db.members.filter((m) => m.orgId === o.id).length,
      })),
    });
  }

  // Members get a personal dashboard built only from their own records:
  // never branch totals, revenue, leads or other members.
  if (user.role === ROLES.MEMBER) return res.json(memberDashboard(user));

  // Org / branch scoped dashboards
  const members = scopeFilter(db.members, user);
  const payments = scopeFilter(db.payments, user);
  const attendance = scopeFilter(db.attendance, user);
  const leads = scopeFilter(db.leads, user);
  const trainers = scopeFilter(db.trainers, user);

  const today = new Date().toISOString().slice(0, 10);
  // Expiry overrides the stored status, same as the Members page and the report library
  const isActive = (m) => m.status === 'active' && !(m.membershipEnd && new Date(m.membershipEnd) < Date.now());
  const activeMembers = members.filter(isActive);
  const expiringSoon = members.filter((m) => {
    if (!m.membershipEnd) return false;
    const days = Math.ceil((new Date(m.membershipEnd) - Date.now()) / 86400000);
    return days >= 0 && days <= 7;
  });
  const revenue = payments.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0);
  const now = new Date();
  const newThisMonth = members.filter((m) => {
    const c = new Date(m.createdAt);
    return c.getMonth() === now.getMonth() && c.getFullYear() === now.getFullYear();
  }).length;

  // attendance last 7 days
  const attendanceTrend = Array.from({ length: 7 }).map((_, i) => {
    const d = new Date(Date.now() - (6 - i) * 86400000).toISOString().slice(0, 10);
    return {
      name: new Date(d).toLocaleDateString('en-US', { weekday: 'short' }),
      count: attendance.filter((a) => a.date.startsWith(d)).length,
    };
  });

  // lead pipeline
  const pipelineStages = ['New', 'Follow-Up', 'Trial', 'Converted', 'Lost'];
  const pipeline = pipelineStages.map((s) => ({ name: s, count: leads.filter((l) => l.status === s).length }));

  res.json({
    role: user.role,
    kpis: {
      activeMembers: activeMembers.length,
      totalMembers: members.length,
      newThisMonth,
      revenue,
      checkedInToday: attendance.filter((a) => a.date.startsWith(today)).length,
      trainers: trainers.length,
      openLeads: leads.filter((l) => !['Converted', 'Lost'].includes(l.status)).length,
      expiringSoon: expiringSoon.length,
    },
    charts: { trend: revenueTrend(payments), attendanceTrend, pipeline },
    expiringSoon: expiringSoon.slice(0, 8).map((m) => ({
      id: m.id, name: m.name, code: m.code, membershipEnd: m.membershipEnd,
    })),
  });
});

// GET /api/reports/analytics -> deeper breakdowns for the Reports page
router.get('/analytics', (req, res) => {
  const user = req.user;
  const members = scopeFilter(db.members, user);
  const payments = scopeFilter(db.payments, user);
  const attendance = scopeFilter(db.attendance, user);
  const trainers = scopeFilter(db.trainers, user);
  const leads = scopeFilter(db.leads, user);

  // members by status
  const statusOrder = ['active', 'expired', 'frozen', 'cancelled'];
  const membersByStatus = statusOrder.map((s) => ({ name: s, count: members.filter((m) => statusOf(m) === s).length }))
    .filter((x) => x.count > 0);

  // new members per month (last 6)
  const newMembers = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(); d.setMonth(d.getMonth() - i);
    newMembers.push({
      name: monthKey(d),
      count: members.filter((m) => {
        const c = new Date(m.createdAt);
        return c.getMonth() === d.getMonth() && c.getFullYear() === d.getFullYear();
      }).length,
    });
  }

  // revenue by payment mode
  const modes = {};
  payments.filter((p) => p.status === 'paid').forEach((p) => { modes[p.mode] = (modes[p.mode] || 0) + p.amount; });
  const revenueByMode = Object.entries(modes).map(([name, value]) => ({ name, value }));

  // trainer performance
  const trainerPerformance = trainers.map((t) => {
    const assigned = members.filter((m) => m.trainerId === t.id);
    const ids = new Set(assigned.map((m) => m.id));
    return {
      name: t.name,
      members: assigned.length,
      checkins: attendance.filter((a) => ids.has(a.memberId)).length,
    };
  }).sort((a, b) => b.members - a.members).slice(0, 8);

  // top membership plans
  const planCounts = {};
  members.forEach((m) => { const k = m.planName || m.membershipType || 'Other'; planCounts[k] = (planCounts[k] || 0) + 1; });
  const topPlans = Object.entries(planCounts).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);

  // lead conversion
  const converted = leads.filter((l) => l.status === 'Converted').length;
  const conversionRate = leads.length ? Math.round((converted / leads.length) * 100) : 0;

  res.json({
    summary: {
      totalMembers: members.length,
      activeMembers: members.filter((m) => statusOf(m) === 'active').length,
      renewals: payments.filter((p) => /renew|upgrade/i.test(p.note || '')).length,
      totalRevenue: payments.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0),
      totalCheckins: attendance.length,
      conversionRate,
    },
    membersByStatus,
    newMembers,
    revenueByMode,
    revenueTrend: revenueTrend(payments),
    trainerPerformance,
    topPlans,
  });
});

// Expiry overrides the stored status (matches the Members page and report library)
function statusOf(m) {
  return m.status === 'active' && m.membershipEnd && new Date(m.membershipEnd) < Date.now() ? 'expired' : m.status;
}

// Last 6 months of collections, bucketed by year+month of when the money came in
// (settle date if paid later, else invoice date).
const DAY = 86400000;
const dayKey = (d) => new Date(d).toISOString().slice(0, 10); // UTC day, as check-ins are stored
const newest = (rows) => [...rows].sort((a, b) => new Date(b.createdAt || b.date) - new Date(a.createdAt || a.date))[0] || null;

function memberDashboard(user) {
  const m = db.members.find((x) => x.id === user.memberId && x.orgId === user.orgId);
  if (!m) return { role: user.role, member: null };
  const plan = db.membershipPlans.find((p) => p.id === m.membershipPlanId);
  const trainer = db.trainers.find((t) => t.id === m.trainerId);
  const branch = db.branches.find((b) => b.id === m.branchId);
  const daysLeft = m.membershipEnd ? Math.ceil((new Date(m.membershipEnd) - Date.now()) / DAY) : null;
  const status = daysLeft !== null && daysLeft < 0 ? 'expired' : m.status;

  // payments: own only
  const pays = db.payments.filter((p) => p.memberId === m.id);
  const pending = pays.filter((p) => p.status === 'pending');
  const lastPaid = pays.filter((p) => p.status === 'paid').sort((a, b) => new Date(b.paidAt || b.date) - new Date(a.paidAt || a.date))[0];

  // check-ins: own only
  const visits = db.attendance.filter((a) => a.memberId === m.id);
  const days = new Set(visits.map((a) => dayKey(a.date)));
  const today = dayKey(Date.now());
  let streak = 0;
  let cursor = days.has(today) ? Date.now() : Date.now() - DAY;
  while (days.has(dayKey(cursor))) { streak++; cursor -= DAY; }
  const now = new Date();
  const last7 = Array.from({ length: 7 }, (_, i) => {
    const d = dayKey(Date.now() - (6 - i) * DAY);
    return { name: new Date(d).toLocaleDateString('en-US', { weekday: 'short' }), date: d, count: visits.filter((a) => dayKey(a.date) === d).length };
  });
  const lastVisit = visits.reduce((max, a) => (!max || a.date > max ? a.date : max), null);

  // programs: latest of each, own only
  const workout = newest(db.workoutPlans.filter((w) => w.memberId === m.id));
  const diet = newest(db.dietPlans.filter((d) => d.memberId === m.id));
  const logs = db.progress.filter((p) => p.memberId === m.id).sort((a, b) => new Date(a.date) - new Date(b.date));
  const first = logs[0];
  const latest = logs[logs.length - 1];
  const change = (k) => (first && latest && first !== latest && latest[k] != null && first[k] != null ? +(latest[k] - first[k]).toFixed(1) : null);

  return {
    role: user.role,
    member: {
      id: m.id, name: m.name, code: m.code, photo: m.photo || null, status, daysLeft,
      membershipStart: m.membershipStart, membershipEnd: m.membershipEnd,
      planName: plan?.name || null, renewalPrice: plan ? (Number(plan.monthlyFee) || 0) * (Number(plan.durationMonths) || 1) : null,
      trainerName: trainer?.name || null, branchName: branch?.name || null, branchPhone: branch?.contact?.phone || null,
    },
    payments: {
      dueAmount: pending.reduce((sum, p) => sum + p.amount, 0), dueCount: pending.length,
      lastPaid: lastPaid ? { amount: lastPaid.amount, date: lastPaid.paidAt || lastPaid.date, invoiceNo: lastPaid.invoiceNo } : null,
    },
    attendance: {
      total: visits.length,
      thisMonth: visits.filter((a) => { const d = new Date(a.date); return d.getMonth() === now.getMonth() && d.getFullYear() === now.getFullYear(); }).length,
      last30: visits.filter((a) => Date.now() - new Date(a.date) <= 30 * DAY).length,
      streak, lastVisit, checkedInToday: days.has(today), last7,
    },
    programs: {
      workout: workout ? { id: workout.id, title: workout.title, category: workout.category, exercises: (workout.exercises || []).length } : null,
      diet: diet ? { id: diet.id, title: diet.title, goal: diet.goal, calories: (diet.meals || []).reduce((sum, x) => sum + Number(x.calories || 0), 0) } : null,
      progress: latest ? {
        id: latest.id, date: latest.date, weight: latest.weight ?? null, bodyFat: latest.bodyFat ?? null, logs: logs.length,
        weightChange: change('weight'), fatChange: change('bodyFat'),
      } : null,
    },
  };
}

function revenueTrend(payments) {
  const ym = (d) => { const x = new Date(d); return `${x.getFullYear()}-${x.getMonth()}`; };
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const now = new Date();
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1); // day 1 avoids month-end rollover
    months.push({ key: ym(d), name: monthKey(d), amount: 0 });
  }
  payments.filter((p) => p.status === 'paid').forEach((p) => {
    const slot = months.find((m) => m.key === ym(p.paidAt || p.date));
    if (slot) slot.amount += p.amount;
  });
  return months.map((m) => ({ name: m.name, amount: m.amount }));
}

export default router;

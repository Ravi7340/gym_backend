import express from 'express';
import { db, ROLES } from '../data/store.js';
import { scopeFilter } from '../middleware/auth.js';

const router = express.Router();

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

  // Org / branch scoped dashboards
  const members = scopeFilter(db.members, user);
  const payments = scopeFilter(db.payments, user);
  const attendance = scopeFilter(db.attendance, user);
  const leads = scopeFilter(db.leads, user);
  const trainers = scopeFilter(db.trainers, user);

  const today = new Date().toISOString().slice(0, 10);
  const activeMembers = members.filter((m) => m.status === 'active');
  const expiringSoon = members.filter((m) => {
    if (!m.membershipEnd) return false;
    const days = Math.ceil((new Date(m.membershipEnd) - Date.now()) / 86400000);
    return days >= 0 && days <= 7;
  });
  const revenue = payments.filter((p) => p.status === 'paid').reduce((s, p) => s + p.amount, 0);
  const newThisMonth = members.filter((m) => new Date(m.createdAt).getMonth() === new Date().getMonth()).length;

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
  const membersByStatus = statusOrder.map((s) => ({ name: s, count: members.filter((m) => m.status === s).length }))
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
      activeMembers: members.filter((m) => m.status === 'active').length,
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

function revenueTrend(payments) {
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date();
    d.setMonth(d.getMonth() - i);
    months.push({ key: monthKey(d), amount: 0 });
  }
  payments.filter((p) => p.status === 'paid').forEach((p) => {
    const k = monthKey(p.date);
    const slot = months.find((m) => m.key === k);
    if (slot) slot.amount += p.amount;
  });
  return months.map((m) => ({ name: m.key, amount: m.amount }));
}

export default router;

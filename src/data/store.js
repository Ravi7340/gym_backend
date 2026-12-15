// In-memory multi-tenant data store, backed by SQLite for persistence.
// Every tenant-scoped record carries orgId (and branchId where relevant).
import { randomUUID } from 'crypto';
import bcrypt from 'bcryptjs';
import { initDb, hasData, loadInto, persist } from './persistence.js';

const hash = (pwd) => bcrypt.hashSync(pwd, 8);

// ---- ID helpers -------------------------------------------------------------
export const uid = () => randomUUID();

// ---- Roles ------------------------------------------------------------------
export const ROLES = {
  PLATFORM_ADMIN: 'platform_admin',
  ORG_ADMIN: 'org_admin',
  BRANCH_MANAGER: 'branch_manager',
  TRAINER: 'trainer',
  RECEPTIONIST: 'receptionist',
  MEMBER: 'member',
};

// ---- Subscription plans (platform level) ------------------------------------
const PLANS = [
  {
    id: 'plan_free', name: 'Free Trial', price: 0, durationDays: 14,
    maxBranches: 1, maxTrainers: 2, maxMembers: 50,
    features: { attendance: true, workoutPlans: false, dietPlans: false, mobileApp: false, franchise: false, whatsapp: false, sms: false, reports: false },
  },
  {
    id: 'plan_basic', name: 'Basic', price: 1499,
    maxBranches: 1, maxTrainers: 5, maxMembers: 300,
    features: { attendance: true, workoutPlans: false, dietPlans: false, mobileApp: false, franchise: false, whatsapp: false, sms: true, reports: true },
  },
  {
    id: 'plan_standard', name: 'Standard', price: 3999,
    maxBranches: 3, maxTrainers: 15, maxMembers: 1500,
    features: { attendance: true, workoutPlans: true, dietPlans: true, mobileApp: false, franchise: false, whatsapp: true, sms: true, reports: true },
  },
  {
    id: 'plan_premium', name: 'Premium', price: 7999,
    maxBranches: 10, maxTrainers: 100, maxMembers: 10000,
    features: { attendance: true, workoutPlans: true, dietPlans: true, mobileApp: true, franchise: true, whatsapp: true, sms: true, reports: true },
  },
  {
    id: 'plan_enterprise', name: 'Enterprise', price: 19999,
    maxBranches: 9999, maxTrainers: 9999, maxMembers: 999999,
    features: { attendance: true, workoutPlans: true, dietPlans: true, mobileApp: true, franchise: true, whatsapp: true, sms: true, reports: true },
  },
];

// ---- Master configuration (platform level) ----------------------------------
const MASTER = {
  membershipTypes: ['Gym Only', 'Personal Training', 'Gym + Diet', 'Premium Membership'],
  workoutCategories: ['Weight Loss', 'Muscle Gain', 'Cardio', 'Strength Training', 'Rehabilitation'],
  dietCategories: ['Breakfast', 'Lunch', 'Snacks', 'Dinner'],
  paymentModes: ['Cash', 'UPI', 'Card', 'Net Banking'],
  leadSources: ['Website', 'Walk-In', 'Facebook', 'Instagram', 'Referral'],
  fitnessGoals: ['Weight Loss', 'Muscle Gain', 'Endurance', 'General Fitness', 'Flexibility'],
  trainerCategories: ['Personal Trainer', 'Yoga Trainer', 'Zumba Trainer', 'Cardio Trainer', 'CrossFit Trainer'],
};

// ---- The store --------------------------------------------------------------
export const db = {
  users: [],
  organizations: [],
  plans: PLANS,
  master: MASTER,
  branches: [],
  membershipPlans: [],
  members: [],
  trainers: [],
  attendance: [],
  payments: [],
  leads: [],
  equipment: [],
  classes: [],
  workoutPlans: [],
  dietPlans: [],
  progress: [],
  auditLogs: [],
  notificationTemplates: [],
  notificationsSent: [],
  twoFactorChallenges: [],
  classBookings: [],
};

// ---- Seeding ----------------------------------------------------------------
const daysFromNow = (n) => new Date(Date.now() + n * 86400000).toISOString();
const daysAgo = (n) => new Date(Date.now() - n * 86400000).toISOString();
const pick = (arr, i) => arr[i % arr.length];

function seed() {
  // Platform super admin
  db.users.push({
    id: uid(), name: 'Platform Admin', email: 'admin@gymplatform.com',
    password: hash('admin123'), role: ROLES.PLATFORM_ADMIN, orgId: null, branchId: null,
    avatar: null, createdAt: daysAgo(400),
  });

  const orgSpecs = [
    { name: 'IronCore Fitness', owner: 'Rahul Sharma', plan: 'plan_premium', status: 'active', city: 'Mumbai' },
    { name: 'PowerHouse Gym', owner: 'Anita Desai', plan: 'plan_standard', status: 'active', city: 'Pune' },
    { name: 'FlexZone Studio', owner: 'Karan Mehta', plan: 'plan_basic', status: 'suspended', city: 'Delhi' },
  ];

  orgSpecs.forEach((spec, oi) => {
    const orgId = uid();
    db.organizations.push({
      id: orgId, name: spec.name, logo: null, ownerName: spec.owner,
      gst: `27ABCDE${1000 + oi}F1Z5`, address: `${spec.city}, India`,
      contact: { phone: `+91 98${oi}0011${oi}22`, email: `owner@${spec.name.toLowerCase().replace(/\W+/g, '')}.com` },
      status: spec.status, planId: spec.plan, createdAt: daysAgo(300 - oi * 40),
    });

    // Org owner account
    db.users.push({
      id: uid(), name: spec.owner, email: `owner${oi + 1}@gym.com`,
      password: hash('owner123'), role: ROLES.ORG_ADMIN, orgId, branchId: null,
      avatar: null, createdAt: daysAgo(300),
    });

    // Membership plans for the org
    const planDefs = [
      { name: 'Monthly Gym', durationMonths: 1, joiningFee: 1000, monthlyFee: 1500, type: 'Gym Only' },
      { name: 'Quarterly Pro', durationMonths: 3, joiningFee: 1000, monthlyFee: 1300, type: 'Gym + Diet' },
      { name: 'Annual Elite', durationMonths: 12, joiningFee: 0, monthlyFee: 1000, type: 'Premium Membership' },
    ];
    const orgMembershipPlans = planDefs.map((p) => {
      const mp = { id: uid(), orgId, ...p, status: 'active', createdAt: daysAgo(250) };
      db.membershipPlans.push(mp);
      return mp;
    });

    // Branches
    const branchCount = oi === 0 ? 2 : 1;
    for (let b = 0; b < branchCount; b++) {
      const branchId = uid();
      const branchName = `${spec.city} ${b === 0 ? 'Central' : 'West'}`;
      db.branches.push({
        id: branchId, orgId, name: branchName,
        address: `${branchName}, ${spec.city}`,
        contact: { phone: `+91 90${oi}${b}00${oi}${b}11`, email: `${branchName.toLowerCase().replace(/\W+/g, '')}@gym.com` },
        workingHours: '6:00 AM - 10:00 PM', managerId: null, createdAt: daysAgo(280),
      });

      // Branch manager
      const mgrId = uid();
      db.users.push({
        id: mgrId, name: `Manager ${spec.city} ${b + 1}`, email: `manager${oi + 1}${b + 1}@gym.com`,
        password: hash('manager123'), role: ROLES.BRANCH_MANAGER, orgId, branchId,
        avatar: null, createdAt: daysAgo(280),
      });
      db.branches.find((x) => x.id === branchId).managerId = mgrId;

      // Receptionist
      db.users.push({
        id: uid(), name: `Reception ${spec.city} ${b + 1}`, email: `reception${oi + 1}${b + 1}@gym.com`,
        password: hash('reception123'), role: ROLES.RECEPTIONIST, orgId, branchId,
        avatar: null, createdAt: daysAgo(270),
      });

      // Trainers
      const trainerNames = ['Vikram Singh', 'Priya Nair', 'Arjun Reddy', 'Sneha Kapoor'];
      const branchTrainers = [];
      for (let t = 0; t < 2; t++) {
        const trainerId = uid();
        const tName = pick(trainerNames, oi * 2 + b + t);
        db.trainers.push({
          id: trainerId, orgId, branchId, name: tName,
          certifications: ['ACE Certified', 'NASM-CPT'][t % 2],
          experience: `${3 + t} years`,
          specialization: pick(MASTER.workoutCategories, t),
          category: pick(MASTER.trainerCategories, t),
          createdAt: daysAgo(260),
        });
        branchTrainers.push(trainerId);
        // Trainer login (first trainer of first branch of first org)
        if (oi === 0 && b === 0) {
          db.users.push({
            id: uid(), name: tName, email: `trainer@gym.com`,
            password: hash('trainer123'), role: ROLES.TRAINER, orgId, branchId,
            trainerId, avatar: null, createdAt: daysAgo(260),
          });
        }
      }

      // Members
      const memberNames = ['Aman Gupta', 'Riya Shah', 'Dev Patel', 'Isha Verma', 'Rohan Joshi', 'Neha Iyer', 'Sahil Khan', 'Tara Menon'];
      const goals = MASTER.fitnessGoals;
      const memberCount = 6;
      for (let m = 0; m < memberCount; m++) {
        const memberId = uid();
        const mp = pick(orgMembershipPlans, m);
        const startDaysAgo = 20 + m * 10;
        const endDays = mp.durationMonths * 30 - startDaysAgo;
        const mName = pick(memberNames, m);
        db.members.push({
          id: memberId, orgId, branchId,
          code: `MBR-${oi + 1}${b + 1}${(m + 1).toString().padStart(3, '0')}`,
          qrToken: uid(),
          name: mName, photo: null,
          mobile: `+91 9${oi}${b}${m}543210${m}`,
          email: `${mName.toLowerCase().replace(/\W+/g, '.')}@mail.com`,
          gender: m % 2 === 0 ? 'Male' : 'Female',
          dob: daysAgo(8000 + m * 400),
          emergencyContact: `+91 90000000${m}${m}`,
          address: `${spec.city}, India`,
          health: { height: 165 + m, weight: 60 + m * 2, bmi: +(22 + m * 0.3).toFixed(1), medicalConditions: m % 4 === 0 ? 'None' : 'None' },
          goals: pick(goals, m),
          membershipPlanId: mp.id,
          membershipType: mp.type,
          membershipStart: daysAgo(startDaysAgo),
          membershipEnd: endDays > 0 ? daysFromNow(endDays) : daysAgo(-endDays),
          status: endDays > 0 ? 'active' : 'expired',
          trainerId: pick(branchTrainers, m),
          createdAt: daysAgo(startDaysAgo),
        });

        // A member login (first member overall)
        if (oi === 0 && b === 0 && m === 0) {
          db.users.push({
            id: uid(), name: mName, email: 'member@gym.com',
            password: hash('member123'), role: ROLES.MEMBER, orgId, branchId,
            memberId, avatar: null, createdAt: daysAgo(startDaysAgo),
          });
        }

        // Payment for joining
        db.payments.push({
          id: uid(), orgId, branchId, memberId,
          invoiceNo: `INV-${oi + 1}${b + 1}-${(m + 1).toString().padStart(4, '0')}`,
          amount: mp.joiningFee + mp.monthlyFee * mp.durationMonths,
          gst: 18, mode: pick(MASTER.paymentModes, m),
          status: 'paid', date: daysAgo(startDaysAgo), note: `${mp.name} membership`,
        });

        // Attendance history (last 7 days, some present)
        for (let d = 0; d < 7; d++) {
          if ((m + d) % 3 !== 0) {
            db.attendance.push({
              id: uid(), orgId, branchId, memberId,
              date: daysAgo(d), checkIn: `0${6 + (m % 4)}:${(m * 7) % 60}`.replace(/:(\d)$/, ':0$1'),
              method: pick(['QR Code', 'RFID Card', 'Manual', 'Biometric'], m),
            });
          }
        }
      }

      // Leads
      const leadStatuses = ['New', 'Follow-Up', 'Trial', 'Converted', 'Lost'];
      for (let l = 0; l < 5; l++) {
        db.leads.push({
          id: uid(), orgId, branchId,
          name: `Prospect ${spec.city} ${l + 1}`,
          mobile: `+91 88${oi}${b}${l}00${l}11`,
          source: pick(MASTER.leadSources, l),
          status: pick(leadStatuses, l),
          notes: 'Interested in membership',
          createdAt: daysAgo(l * 3),
        });
      }

      // Equipment
      const equip = ['Treadmill', 'Bench Press', 'Leg Press', 'Cable Machine', 'Dumbbell Set'];
      for (let e = 0; e < 3; e++) {
        db.equipment.push({
          id: uid(), orgId, branchId,
          code: `EQ-${oi + 1}${b + 1}-${e + 1}`,
          name: pick(equip, e), brand: pick(['Technogym', 'Life Fitness', 'Cybex'], e),
          purchaseDate: daysAgo(500 + e * 50), cost: 80000 + e * 20000,
          serviceDate: daysAgo(30), nextServiceDue: daysFromNow(60 - e * 10),
          vendor: 'FitServ Pvt Ltd', status: 'operational', createdAt: daysAgo(500),
        });
      }

      // Group classes
      const classDefs = [
        { name: 'Morning Yoga', type: 'Yoga', time: '06:30', capacity: 20 },
        { name: 'Power Zumba', type: 'Zumba', time: '18:00', capacity: 25 },
        { name: 'HIIT Blast', type: 'HIIT', time: '19:30', capacity: 15 },
      ];
      classDefs.forEach((c) => {
        db.classes.push({
          id: uid(), orgId, branchId, ...c,
          trainerId: pick(branchTrainers, 0), booked: Math.floor(Math.random() * c.capacity),
          createdAt: daysAgo(100),
        });
      });
    }
  });
}

// ---- Seed fitness programs (workout / diet / progress) ----------------------
const EXERCISE_BANK = {
  'Weight Loss': [
    { name: 'Treadmill Run', sets: 1, reps: '—', duration: '20 min', rest: '—' },
    { name: 'Burpees', sets: 3, reps: '15', duration: '—', rest: '45s' },
    { name: 'Mountain Climbers', sets: 3, reps: '20', duration: '—', rest: '30s' },
    { name: 'Jump Rope', sets: 4, reps: '—', duration: '3 min', rest: '60s' },
  ],
  'Muscle Gain': [
    { name: 'Bench Press', sets: 4, reps: '8-10', duration: '—', rest: '90s' },
    { name: 'Deadlift', sets: 4, reps: '6-8', duration: '—', rest: '120s' },
    { name: 'Barbell Squat', sets: 4, reps: '8-10', duration: '—', rest: '120s' },
    { name: 'Bicep Curls', sets: 3, reps: '12', duration: '—', rest: '60s' },
  ],
  'Strength Training': [
    { name: 'Overhead Press', sets: 5, reps: '5', duration: '—', rest: '120s' },
    { name: 'Pull Ups', sets: 4, reps: '8', duration: '—', rest: '90s' },
    { name: 'Romanian Deadlift', sets: 4, reps: '8', duration: '—', rest: '120s' },
  ],
  Cardio: [
    { name: 'Cycling', sets: 1, reps: '—', duration: '30 min', rest: '—' },
    { name: 'Rowing Machine', sets: 3, reps: '—', duration: '5 min', rest: '60s' },
    { name: 'Stair Climber', sets: 1, reps: '—', duration: '15 min', rest: '—' },
  ],
};

const MEAL_BANK = [
  { type: 'Breakfast', items: 'Oats, 4 egg whites, banana, black coffee', calories: 420, protein: 32, carbs: 48, fats: 9 },
  { type: 'Lunch', items: 'Grilled chicken, brown rice, salad', calories: 620, protein: 48, carbs: 62, fats: 14 },
  { type: 'Snacks', items: 'Greek yogurt, almonds, apple', calories: 280, protein: 18, carbs: 24, fats: 12 },
  { type: 'Dinner', items: 'Paneer/fish, quinoa, steamed veggies', calories: 540, protein: 40, carbs: 38, fats: 18 },
];

function seedPrograms() {
  db.members.forEach((m, idx) => {
    // Only give programs to roughly 2/3 of members so the UI shows "no plan" states too
    if (idx % 3 === 2) return;
    const category = pick(['Weight Loss', 'Muscle Gain', 'Strength Training', 'Cardio'], idx);

    db.workoutPlans.push({
      id: uid(), orgId: m.orgId, branchId: m.branchId, memberId: m.id, trainerId: m.trainerId,
      title: `${category} Program`, category, goal: m.goals,
      exercises: EXERCISE_BANK[category] || EXERCISE_BANK['Muscle Gain'],
      notes: 'Progressive overload weekly. Stay hydrated.',
      createdAt: daysAgo(20 - (idx % 10)),
    });

    db.dietPlans.push({
      id: uid(), orgId: m.orgId, branchId: m.branchId, memberId: m.id, trainerId: m.trainerId,
      title: `${m.goals} Diet`, goal: m.goals,
      meals: MEAL_BANK,
      totals: MEAL_BANK.reduce((t, meal) => ({
        calories: t.calories + meal.calories, protein: t.protein + meal.protein,
        carbs: t.carbs + meal.carbs, fats: t.fats + meal.fats,
      }), { calories: 0, protein: 0, carbs: 0, fats: 0 }),
      createdAt: daysAgo(18 - (idx % 8)),
    });

    // Progress entries over the last ~12 weeks (weekly)
    const startWeight = 60 + (idx % 6) * 3;
    for (let w = 11; w >= 0; w--) {
      const drift = category === 'Weight Loss' ? w * 0.5 : -w * 0.3; // lose or gain
      const weight = +(startWeight + drift).toFixed(1);
      const height = m.health?.height || 170;
      db.progress.push({
        id: uid(), orgId: m.orgId, branchId: m.branchId, memberId: m.id,
        date: daysAgo(w * 7),
        weight,
        bodyFat: +(22 - (11 - w) * 0.3 + (idx % 3)).toFixed(1),
        bmi: +(weight / ((height / 100) ** 2)).toFixed(1),
        muscleMass: +(30 + (11 - w) * 0.2).toFixed(1),
        notes: w === 0 ? 'Latest assessment' : '',
      });
    }
  });
}

// ---- Seed notification templates (platform-managed) -------------------------
const TEMPLATES = [
  { key: 'membership_expiry', name: 'Membership Expiry', channel: 'WhatsApp', subject: 'Your membership is expiring',
    body: 'Hi {{name}}, your {{plan}} membership at {{gym}} expires in {{days}} days. Renew now to keep your streak going! 💪' },
  { key: 'membership_expiry', name: 'Membership Expiry', channel: 'SMS', subject: '',
    body: '{{gym}}: Hi {{name}}, your membership expires in {{days}} days. Renew today!' },
  { key: 'payment_due', name: 'Payment Due', channel: 'Email', subject: 'Payment reminder',
    body: 'Dear {{name}}, a payment of {{amount}} is pending on your account at {{gym}}. Please clear it at your earliest convenience.' },
  { key: 'payment_reminder', name: 'Payment Reminder', channel: 'WhatsApp', subject: 'Payment reminder',
    body: 'Hi {{name}}, this is a reminder from {{gym}}: a payment of {{amount}} for your {{plan}} membership is due{{due}}. Please clear it at the front desk or reply here to pay online. Thank you! 💪' },
  { key: 'birthday', name: 'Birthday Wish', channel: 'WhatsApp', subject: 'Happy Birthday!',
    body: 'Happy Birthday {{name}}! 🎉 Wishing you a strong and healthy year ahead from all of us at {{gym}}.' },
  { key: 'class_reminder', name: 'Class Reminder', channel: 'SMS', subject: '',
    body: '{{gym}}: Reminder — your {{class}} class starts at {{time}}. See you there!' },
];

function seedNotifications() {
  TEMPLATES.forEach((t) => db.notificationTemplates.push({ id: uid(), ...t, createdAt: daysAgo(200) }));
}

// ---- Seed a few edge cases so the notifications feed is lively --------------
function seedEdgeCases() {
  const firstOrg = db.organizations[0];
  if (!firstOrg) return;
  const orgMembers = db.members.filter((m) => m.orgId === firstOrg.id);
  if (orgMembers.length < 4) return;

  // Two memberships expiring within the week
  orgMembers[0].membershipEnd = daysFromNow(3); orgMembers[0].status = 'active';
  orgMembers[1].membershipEnd = daysFromNow(6); orgMembers[1].status = 'active';

  // One birthday today
  const today = new Date();
  const bday = new Date(today); bday.setFullYear(today.getFullYear() - 28);
  orgMembers[2].dob = bday.toISOString();

  // One pending payment
  db.payments.push({
    id: uid(), orgId: orgMembers[3].orgId, branchId: orgMembers[3].branchId, memberId: orgMembers[3].id,
    invoiceNo: `INV-${new Date().getFullYear()}-9001`, amount: 4500, gst: 18,
    mode: 'UPI', status: 'pending', date: daysAgo(2), note: 'Quarterly renewal due',
  });
}

// Seed a few class bookings so capacity bars look realistic.
function seedBookings() {
  const firstOrg = db.organizations[0];
  if (!firstOrg) return;
  const classes = db.classes.filter((c) => c.orgId === firstOrg.id);
  classes.forEach((cls, ci) => {
    const branchMembers = db.members.filter((m) => m.branchId === cls.branchId);
    if (!branchMembers.length) return;
    // Rotate the booked subset per class so no single member fills every class.
    const start = ci % branchMembers.length;
    const subset = branchMembers.slice(start, start + (ci % 3) + 1);
    subset.forEach((m) => {
      db.classBookings.push({
        id: uid(), orgId: cls.orgId, branchId: cls.branchId, classId: cls.id,
        memberId: m.id, status: 'booked', bookedAt: daysAgo(ci),
      });
    });
  });
}

// Backfill fields added after the database was first seeded (lightweight migration).
function migrate() {
  let changed = false;
  db.members.forEach((m) => { if (!m.qrToken) { m.qrToken = uid(); changed = true; } });
  if (!Array.isArray(db.classBookings)) { db.classBookings = []; changed = true; }
  // First time the booking feature lands on an existing DB, add demo bookings.
  if (db.classBookings.length === 0 && db.classes.length > 0) { seedBookings(); changed = true; }
  // WhatsApp payment-reminder template (added after initial release)
  if (!db.notificationTemplates.some((t) => t.key === 'payment_reminder')) {
    const t = TEMPLATES.find((x) => x.key === 'payment_reminder');
    db.notificationTemplates.push({ id: uid(), ...t, createdAt: new Date().toISOString() });
    changed = true;
  }
  return changed;
}

// ---- Boot: load from SQLite, or seed on first run ---------------------------
initDb();
if (hasData()) {
  loadInto(db);
  const changed = migrate();
  if (changed) persist(db);
  console.log('📦 Loaded existing data from SQLite');
} else {
  seed();
  seedPrograms();
  seedNotifications();
  seedEdgeCases();
  seedBookings();
  persist(db);
  console.log('🌱 Seeded fresh database and saved to SQLite');
}

export default db;

import express from 'express';
import { db, ROLES } from '../data/store.js';
import { authorize } from '../middleware/auth.js';

const router = express.Router();

// Subscription plans (public to any authenticated user; editable by platform admin)
router.get('/plans', (req, res) => res.json(db.plans));

router.put('/plans/:id', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  const plan = db.plans.find((p) => p.id === req.params.id);
  if (!plan) return res.status(404).json({ message: 'Not found' });
  const { id, ...rest } = req.body;
  Object.assign(plan, rest);
  res.json(plan);
});

// Toggle a single feature on a plan (Feature Control Management)
router.patch('/plans/:id/feature', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  const plan = db.plans.find((p) => p.id === req.params.id);
  if (!plan) return res.status(404).json({ message: 'Not found' });
  const { feature, value } = req.body;
  if (!(feature in plan.features)) return res.status(400).json({ message: 'Unknown feature' });
  plan.features[feature] = !!value;
  res.json(plan);
});

// Master configuration (lookup lists)
router.get('/master', (req, res) => res.json(db.master));

router.put('/master', authorize(ROLES.PLATFORM_ADMIN), (req, res) => {
  Object.assign(db.master, req.body);
  res.json(db.master);
});

export default router;

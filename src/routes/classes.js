import { db, uid, ROLES } from '../data/store.js';
import { authorize, canAccess } from '../middleware/auth.js';
import { crudRouter } from './crudFactory.js';

const bookingsFor = (classId) => db.classBookings.filter((b) => b.classId === classId && b.status === 'booked');

const decorate = (c, user) => {
  const booked = bookingsFor(c.id);
  return {
    ...c,
    trainerName: (db.trainers.find((t) => t.id === c.trainerId) || {}).name || null,
    booked: booked.length,
    seatsLeft: Math.max(0, c.capacity - booked.length),
    isBooked: user?.memberId ? booked.some((b) => b.memberId === user.memberId) : false,
  };
};

// Base CRUD (managers/owners manage classes), then booking actions on top.
const router = crudRouter({
  collection: 'classes',
  writeRoles: [ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER],
  decorate,
});

const BOOK_ROLES = [ROLES.MEMBER, ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST];

// Book a seat
router.post('/:id/book', authorize(...BOOK_ROLES), (req, res) => {
  const cls = db.classes.find((c) => c.id === req.params.id);
  if (!cls || !canAccess(cls, req.user)) return res.status(404).json({ message: 'Class not found' });
  const memberId = req.user.role === ROLES.MEMBER ? req.user.memberId : req.body.memberId;
  if (!memberId) return res.status(400).json({ message: 'A member is required' });

  if (bookingsFor(cls.id).some((b) => b.memberId === memberId)) {
    return res.status(409).json({ message: 'Already booked into this class' });
  }
  if (bookingsFor(cls.id).length >= cls.capacity) {
    return res.status(409).json({ message: 'This class is full' });
  }
  db.classBookings.push({
    id: uid(), orgId: cls.orgId, branchId: cls.branchId, classId: cls.id,
    memberId, status: 'booked', bookedAt: new Date().toISOString(),
  });
  res.status(201).json(decorate(cls, req.user));
});

// Cancel a booking
router.post('/:id/cancel', authorize(...BOOK_ROLES), (req, res) => {
  const cls = db.classes.find((c) => c.id === req.params.id);
  if (!cls || !canAccess(cls, req.user)) return res.status(404).json({ message: 'Class not found' });
  const memberId = req.user.role === ROLES.MEMBER ? req.user.memberId : req.body.memberId;
  const booking = db.classBookings.find((b) => b.classId === cls.id && b.memberId === memberId && b.status === 'booked');
  if (!booking) return res.status(404).json({ message: 'No active booking found' });
  booking.status = 'cancelled';
  res.json(decorate(cls, req.user));
});

// Roster for a class (staff)
router.get('/:id/roster', authorize(ROLES.ORG_ADMIN, ROLES.BRANCH_MANAGER, ROLES.RECEPTIONIST, ROLES.TRAINER), (req, res) => {
  const cls = db.classes.find((c) => c.id === req.params.id);
  if (!cls || !canAccess(cls, req.user)) return res.status(404).json({ message: 'Class not found' });
  const roster = bookingsFor(cls.id).map((b) => {
    const m = db.members.find((x) => x.id === b.memberId);
    return { bookingId: b.id, memberId: b.memberId, memberName: m?.name || 'Member', memberCode: m?.code, bookedAt: b.bookedAt };
  });
  res.json(roster);
});

export default router;

import { Router } from 'express';
import 'express-async-errors';
import { z } from 'zod';
import { validateRequest } from 'zod-express-middleware';
import prisma from '../../prisma/prisma';
import { gate, MIN_GROUP_SIZE } from '../services/privacy';
import { authenticate } from '../utils/auth-utils';

const contactController = Router();

const contactMessageSchema = z.object({
	bioguideId: z.string().min(1),
	billId: z.string().min(1),
	body: z.string().trim().min(1).max(10000),
});

/**
 * THE CWC VERIFICATION GATE — the policy that makes us an honest vendor,
 * as code. A message may only be recorded (and later, delivered) when:
 *  1. the sender is authenticated,
 *  2. their email is verified (they control a real inbox),
 *  3. their district was Census-verified (they are a real constituent),
 *  4. the target member is actually IN their delegation.
 */
contactController.post('/contact/messages', authenticate, validateRequest({ body: contactMessageSchema }), async (req, res) => {
	const user = await prisma.user.findUnique({
		where: { id: req.user!.id },
		// Current members only: past reps stay in history but aren't contactable as yours.
		include: { members: { where: { currentMember: true }, select: { id: true } } },
	});
	if (!user) return res.status(401).json({ message: 'User not found' });

	if (!user.emailVerified) {
		return res.status(403).json({ code: 'email_unverified', message: 'Verify your email before contacting members.' });
	}
	if (!user.verificationSource?.startsWith('census')) {
		return res.status(403).json({
			code: 'district_unverified',
			message: 'Your address has not been verified to a congressional district yet.',
		});
	}
	if (!user.members.some((m) => m.id === req.body.bioguideId)) {
		return res.status(403).json({ code: 'not_constituent', message: 'That member is not in your delegation.' });
	}

	const bill = await prisma.bill.findUnique({ where: { id: req.body.billId }, select: { id: true } });
	if (!bill) return res.status(404).json({ message: 'Bill not found' });

	const message = await prisma.contactMessage.create({
		data: {
			userId: user.id,
			bioguideId: req.body.bioguideId,
			billId: req.body.billId,
			body: req.body.body,
			deliveryMethod: 'draft-copy', // becomes "cwc"/"scwc" when direct delivery lands
		},
	});

	return res.status(201).json({ id: message.id, deliveryMethod: message.deliveryMethod, createdAt: message.createdAt });
});

const presidentContactSchema = z.object({ billId: z.string().min(1) });

/**
 * POST /contact/president { billId } → 201 { createdAt }: the reader says they wrote to or called the White House
 * about this bill (Delegator only drafts and copies; whitehouse.gov does the sending). Stores who, which bill and
 * when, nothing else; a repeat updates the time. Verified email required; no district check, since the
 * President isn't a constituency matter. No stage check either: a bill can be signed while the window is open,
 * and the reader still contacted the White House.
 */
contactController.post('/contact/president', authenticate, validateRequest({ body: presidentContactSchema }), async (req, res) => {
	if (!req.user!.emailVerified) {
		return res.status(403).json({ code: 'email_unverified', message: 'Verify your email before contacting the White House.' });
	}
	const bill = await prisma.bill.findUnique({ where: { id: req.body.billId }, select: { id: true } });
	if (!bill) return res.status(404).json({ message: 'Bill not found' });
	const now = new Date();
	const row = await prisma.presidentContact.upsert({
		where: { userId_billId: { userId: req.user!.id, billId: bill.id } },
		create: { userId: req.user!.id, billId: bill.id, createdAt: now },
		update: { createdAt: now },
		select: { createdAt: true },
	});
	res.setHeader('Cache-Control', 'private, no-store');
	return res.status(201).json({ createdAt: row.createdAt });
});

/**
 * Aggregate: how many constituents contacted each member about a bill. Members
 * Counts messages from email-verified users only. Members
 * with fewer than MIN_GROUP_SIZE messages return { bioguideId, suppressed: true }.
 */
contactController.get('/bills/:id/contact-counts', async (req, res) => {
	const counts = await prisma.contactMessage.groupBy({
		by: ['bioguideId'],
		where: { billId: req.params.id, user: { emailVerified: true } }, // verified senders only
		_count: { _all: true },
	});
	return res.json({
		billId: req.params.id,
		minGroupSize: MIN_GROUP_SIZE,
		counts: counts.map((c) => gate({ bioguideId: c.bioguideId }, c._count._all, { messages: c._count._all })),
	});
});

export { contactController };

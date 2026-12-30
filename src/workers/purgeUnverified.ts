import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { deleteUserData } from '../services/accounts';
import { errSummary } from '../utils/safeError';

/**
 * One-off: delete accounts whose email was never verified (from before code-based signup, when nobody could
 * verify). Prints counts only: never ids, usernames or emails.
 *
 *   npm run purge:unverified               # dry run (default): what would be deleted
 *   npm run purge:unverified -- --confirm  # delete, one transaction per user (same as DELETE /account)
 */
async function main() {
	const confirm = process.argv.includes('--confirm');
	const users = await prisma.user.findMany({ where: { emailVerified: false }, select: { id: true } });
	const userId = { in: users.map((u) => u.id) };
	const [votes, comments, contactMessages, presidentContacts, follows, topics, cards] = await Promise.all([
		prisma.vote.count({ where: { userId } }),
		prisma.billComment.count({ where: { userId } }),
		prisma.contactMessage.count({ where: { userId } }),
		prisma.presidentContact.count({ where: { userId } }),
		prisma.billFollow.count({ where: { userId } }),
		prisma.userTopic.count({ where: { userId } }),
		prisma.dashboardCard.count({ where: { userId } }),
	]);
	console.log(`[purge] unverified users: ${users.length}`, { votes, comments, contactMessages, presidentContacts, follows, topics, cards });
	if (!confirm) {
		console.log('[purge] dry run: nothing deleted. Re-run with --confirm to delete.');
		return;
	}
	let deleted = 0;
	let failed = 0;
	for (const u of users) {
		try {
			await deleteUserData(u.id);
			deleted++;
		} catch (err) {
			failed++;
			console.error('[purge] one user failed:', errSummary(err)); // no id: counts only
		}
	}
	console.log(`[purge] deleted ${deleted} users; ${failed} failed`);
}

main()
	.catch((err) => {
		console.error('[purge] failed', errSummary(err));
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());

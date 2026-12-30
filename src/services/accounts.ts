import prisma from '../../prisma/prisma';

/**
 * Everything that deletes one user and their data, as one transaction: votes, comments (deleted, not
 * anonymized), contact messages, White House contacts, rep history, the delegation link, follows, topic prefs, dashboard cards, any pending password reset, then the User row.
 * Shared by DELETE /account and the unverified-account purge so the two never drift apart.
 */
export const deleteUserData = (userId: number) =>
	prisma.$transaction([
		prisma.vote.deleteMany({ where: { userId } }),
		prisma.billComment.deleteMany({ where: { userId } }),
		prisma.contactMessage.deleteMany({ where: { userId } }),
		prisma.presidentContact.deleteMany({ where: { userId } }),
		prisma.userRepTerm.deleteMany({ where: { userId } }), // these three also cascade; explicit for clarity
		prisma.billFollow.deleteMany({ where: { userId } }),
		prisma.userTopic.deleteMany({ where: { userId } }),
		prisma.dashboardCard.deleteMany({ where: { userId } }),
		prisma.passwordReset.deleteMany({ where: { userId } }),
		prisma.user.update({ where: { id: userId }, data: { members: { set: [] } } }), // implicit m2m join rows
		prisma.user.delete({ where: { id: userId } }),
	]);

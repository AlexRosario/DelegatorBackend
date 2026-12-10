import prisma from '../../prisma/prisma';
import { errBrief } from '../utils/safeError';

/** A source counts as stale after this long without a success. */
export const STALE_AFTER_MS = 3 * 24 * 3600_000;

/** Record one attempt for a source (congressMostViewed, gdeltReport:CNN, newsFeed:politico, …). Never throws. */
export async function markSource(name: string, ok: boolean, error?: string): Promise<void> {
	const now = new Date();
	try {
		await prisma.sourceStatus.upsert({
			where: { name },
			create: { name, lastAttemptAt: now, lastSuccessAt: ok ? now : null, lastError: ok ? null : (error ?? 'failed').slice(0, 500) },
			update: ok ? { lastAttemptAt: now, lastSuccessAt: now, lastError: null } : { lastAttemptAt: now, lastError: (error ?? 'failed').slice(0, 500) },
		});
	} catch (err) {
		console.warn(`[sources] could not record status for ${name}: ${errBrief(err)}`);
	}
}

/** Log a warning for every source under `prefix` with no success in 3+ days. Call at the end of each run. */
export async function warnStaleSources(prefix: string, now = new Date()): Promise<void> {
	const rows = await prisma.sourceStatus.findMany({ where: { name: { startsWith: prefix } } });
	for (const r of rows) {
		const last = r.lastSuccessAt?.getTime() ?? 0;
		if (now.getTime() - last >= STALE_AFTER_MS) {
			console.warn(`[sources] ${r.name} has had no success since ${r.lastSuccessAt?.toISOString() ?? 'ever'} (last error: ${r.lastError ?? 'none'})`);
		}
	}
}

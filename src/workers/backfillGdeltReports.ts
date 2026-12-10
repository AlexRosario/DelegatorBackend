import 'dotenv/config';
import prisma from '../../prisma/prisma';
import { etYesterday, runGdeltReports } from '../services/gdeltReports';
import { runNewsFeeds } from '../services/newsFeeds';
import { runLinkVerification } from '../services/linkVerify';

/**
 * One-time fill so Trending isn't empty at launch: process GDELT reports for the last N days
 * (default 7, oldest first) and run the news feeds once. Safe to rerun: stored reports are skipped,
 * so Claude is only billed for missing ones (~$0.005 per report, ~$0.15 for a week).
 *
 *   npm run backfill:gdelt                 # last 7 days + news feeds
 *   npm run backfill:gdelt -- --days 3
 *   npm run backfill:gdelt -- --no-news
 *   npm run backfill:gdelt -- --no-links          # skip news-link verification (Claude)
 */
async function main() {
	const args = process.argv.slice(2);
	const daysArg = args.indexOf('--days');
	const days = daysArg >= 0 ? Number(args[daysArg + 1]) : 7;
	if (!Number.isInteger(days) || days < 1 || days > 31) throw new Error('--days must be 1-31');
	const last = etYesterday();
	for (let i = days - 1; i >= 0; i--) {
		const day = new Date(last.getTime() - i * 86_400_000);
		console.log(await runGdeltReports({ day }));
	}
	if (!args.includes('--no-news')) console.log('news:', await runNewsFeeds());
	if (!args.includes('--no-links')) console.log('links:', await runLinkVerification());
}

main()
	.catch((err) => {
		console.error(err);
		process.exitCode = 1;
	})
	.finally(() => prisma.$disconnect());

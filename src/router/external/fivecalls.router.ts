import { Router } from 'express';
import dotenv from 'dotenv';
import fetch from 'node-fetch';
import { Response } from 'express';
import { authenticate } from '../../utils/auth-utils';
import { errSummary } from '../../utils/safeError';

dotenv.config();

const router = Router();
const fiveCallsKey = process.env.FIVECALLS_API_KEY;

async function fetchFiveCallsReps(location: string, res: Response) {
	const url = `https://api.5calls.org/v1/representatives?location=${encodeURIComponent(location)}`;
	try {
		const response = await fetch(url, {
			headers: {
				'X-5Calls-Token': fiveCallsKey ?? '',
			},
		});

		const data = await response.json();
		res.json(data);
	} catch (err) {
		console.error('5Calls error:', errSummary(err));
		res.status(500).json({ error: 'Failed to fetch reps' });
	}
}

// The caller's own reps, located by the zipcode on their account — the client
// never holds the zipcode (PII stays server-side).
router.get('/representatives/mine', authenticate, async (req, res) => {
	const zipcode = req.user?.zipcode;
	if (!zipcode) return res.status(404).json({ error: 'No location on file for this account' });
	return fetchFiveCallsReps(zipcode, res);
});

export default router;

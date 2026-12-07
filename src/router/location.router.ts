import { Response, Router } from 'express';
import 'express-async-errors';
import { resolveDistrict } from '../services/districtResolver';

const router = Router();

type AddressFields = { street: string; city: string; state: string; zipcode: string };

/** Non-empty strings for all four fields, or null. Never echoes the values. */
function readAddress(src: Record<string, unknown> | undefined): AddressFields | null {
	const { street, city, state, zipcode } = src ?? {};
	const ok = [street, city, state, zipcode].every((v) => typeof v === 'string' && v.trim() !== '');
	return ok ? ({ street, city, state, zipcode } as AddressFields) : null;
}

async function verify(address: AddressFields | null, res: Response) {
	if (!address) {
		// Fixed message: the error path never repeats what the user typed.
		return res.status(400).json({ valid: false, message: 'street, city, state, zipcode are required' });
	}
	const { street, city, state, zipcode } = address;
	const resolution = await resolveDistrict(`${street}, ${city}, ${state} ${zipcode}`);
	if (!resolution) {
		return res.json({ valid: false });
	}
	return res.json({
		valid: true,
		matchedAddress: resolution.matchedAddress,
		state: resolution.state,
		district: resolution.district,
	});
}

/**
 * Address verification for signup — replaces the old positionstack geocode
 * (rate-limited, paid, non-authoritative). The Census geocoder both validates
 * the address (it must match a real one) and returns the congressional
 * district, so the frontend can show "Verified — you're in NY-7" pre-submit.
 *
 * POST /location/verify  { street, city, state, zipcode }
 * The address travels in the body so it never lands in URL/request logs.
 */
router.post('/verify', async (req, res) => verify(readAddress(req.body), res));

/**
 * DEPRECATED: same check via query string (the address ends up in platform
 * request logs). Kept only until the frontend that uses POST is deployed;
 * delete afterwards.
 */
router.get('/verify', async (req, res) => verify(readAddress(req.query as Record<string, unknown>), res));

export default router;

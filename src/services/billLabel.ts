/** Display prefix per congress.gov bill type. */
const PREFIX: Record<string, string> = {
	hr: 'H.R.',
	s: 'S.',
	hres: 'H.Res.',
	sres: 'S.Res.',
	hjres: 'H.J.Res.',
	sjres: 'S.J.Res.',
	hconres: 'H.Con.Res.',
	sconres: 'S.Con.Res.',
};

/** "119-hr-1234" → "H.R. 1234". */
export function billLabel(billId: string): string {
	const [, type = '', number = ''] = billId.split('-');
	return `${PREFIX[type] ?? type.toUpperCase()} ${number}`.trim();
}

export const billTypeOf = (billId: string) => billId.split('-')[1] ?? '';

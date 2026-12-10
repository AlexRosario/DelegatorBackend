import { PDFParse } from 'pdf-parse';

/** Join words split across lines at a hyphen ("near-\nbankruptcy") and collapse whitespace. */
export const normalizeExtracted = (s: string) =>
	s
		.replace(/-\n(?=[a-z])/g, '-')
		.replace(/\s+/g, ' ')
		.trim();

/**
 * Plain text of a PDF (pure JS, so no poppler needed in the Railway image). Checked against
 * `pdftotext -raw` on 28 GDELT reports (2026-12-10): 419/420 AI quotes verify either way.
 */
export async function pdfToText(data: Uint8Array): Promise<string> {
	const parser = new PDFParse({ data });
	try {
		const { text } = await parser.getText();
		return normalizeExtracted(text);
	} finally {
		await parser.destroy();
	}
}

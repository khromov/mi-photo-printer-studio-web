/**
 * Printer error codes, from the official Xiaomi 1S plugin and Hannto's SDK.
 * Used to turn `mixed_status.error` and JSON `error` replies into something readable.
 * The raw code is always shown next to the text.
 */
export interface ErrorCodeInfo {
	code: number;
	/** What it means. */
	title: string;
	/** What the user can do about it, if anything. */
	advice?: string;
}

const PAPER_REMOVED = { title: 'Paper removed', advice: 'Reload the paper.' };
const CALIBRATION_CARD = 'Place the orange calibration card under the photo paper.';

const CODES: readonly ErrorCodeInfo[] = [
	// Requests
	{ code: -5001, title: 'Unsupported method' },
	{ code: -5002, title: 'Bad parameters' },
	{ code: -5003, title: 'Length overflow' },
	{ code: -5004, title: 'Out of memory' },
	{ code: -6001, title: 'Attribute unsupported' },
	{ code: -6002, title: 'System error' },
	{ code: -6003, title: 'Image decode error', advice: 'The printer could not read the JPEG.' },

	// Cover, head, paper
	{ code: -7001, title: 'Cover open', advice: 'Close the cover.' },
	{ code: -7002, title: 'Print head overheating', advice: 'Let the printer cool down.' },
	{ code: -7101, title: 'Out of paper', advice: 'Load paper.' },
	{ code: -7102, title: 'Paper mismatch', advice: 'Load the 2 × 3 in paper made for this printer.' },
	{ code: -7103, title: 'Paper load problem', advice: 'Reload the paper.' },
	{ code: -7104, title: 'Paper jam', advice: 'Clear the jam.' },
	{ code: -7105, title: 'Paper length error' },
	{ code: -7106, title: 'Paper eject error' },
	{ code: -7107, title: 'Paper error' },
	{ code: -7108, title: 'No paper tray' },
	{ code: -7109, title: 'No Smart Sheet', advice: CALIBRATION_CARD },
	{ code: -7110, ...PAPER_REMOVED },
	{ code: -7111, ...PAPER_REMOVED },
	{ code: -7112, ...PAPER_REMOVED },
	{ code: -7114, ...PAPER_REMOVED },

	// Hardware
	{ code: -7301, title: 'Hardware error' },
	{ code: -7302, title: 'Broken print head dots' },
	{ code: -7308, title: 'Printer overheated', advice: 'Let the printer cool down.' },
	{ code: -7309, title: 'Printer too cold', advice: 'Let the printer warm up to room temperature.' },
	{ code: -7310, title: 'Battery critical', advice: 'Charge the printer.' },
	{ code: -7311, title: 'Battery off', advice: 'Charge the printer.' },

	// Jobs
	{ code: -8001, title: 'No such job' },
	{ code: -8002, title: 'Print queue full' },
	{ code: -8003, title: 'Print queue empty' },
	{ code: -8004, title: 'Over the size limit' },
	{ code: -8005, title: 'Transfer error' },
	{ code: -8006, title: 'Battery too low', advice: 'Charge the printer.' },
	{ code: -8108, title: 'Overheated', advice: 'Let the printer cool down.' },
	{ code: -8109, title: 'Too cold', advice: 'Let the printer warm up to room temperature.' },
	{
		code: -8201,
		title: "Printer can't parse messages",
		advice:
			"Over Bluetooth it means the printer could not read the command. One that isn't added to the Mi Home app only takes commands keyed from its Bluetooth address: check the address, if you entered one. USB is not affected."
	}
];

const BY_CODE = new Map(CODES.map((info) => [info.code, info]));

/** Look a code up. The SDK lists them negative; a positive twin is accepted as well. */
export function lookupErrorCode(code: unknown): ErrorCodeInfo | null {
	if (typeof code !== 'number' || !Number.isFinite(code) || code === 0) return null;
	return BY_CODE.get(-Math.abs(code)) ?? null;
}

/** "Out of paper (-7101). Load paper." or, for an unknown code, "error 12". */
export function describeErrorCode(code: unknown): string {
	const info = lookupErrorCode(code);
	if (!info) return `error ${typeof code === 'object' ? JSON.stringify(code) : String(code)}`;
	return `${info.title} (${code})${info.advice ? `. ${info.advice}` : ''}`;
}

/** The code inside a JSON `error` reply, whether it is `-5001` or `{"code":-5001,…}`. */
export function errorCodeOf(error: unknown): number | null {
	if (typeof error === 'number') return error;
	if (typeof error === 'object' && error !== null && 'code' in error) {
		const { code } = error as { code: unknown };
		return typeof code === 'number' ? code : null;
	}
	return null;
}

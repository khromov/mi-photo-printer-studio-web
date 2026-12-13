/**
 * What the app and the Pocket Print bridge (`bridge/`, `npx pocket-print-bridge`) say to each
 * other over a WebSocket on 127.0.0.1. Shared by both sides; pure and dependency-free.
 *
 * Why a bridge: browsers can only open Bluetooth serial ports by service type, and on the 1S
 * that lookup lands on the printer's Apple accessory channel (22), never on the channel that
 * speaks the print protocol (1, not advertised). The bridge opens RFCOMM channel 1 directly.
 *
 *   app → bridge   text  {"type":"list"}                          paired photo printers?
 *                  text  {"type":"open","address":…,"channel":1}  open the RFCOMM link
 *                  binary Hannto frames (after "opened"), checked by the bridge too: legacy
 *                         (type 2) from every version, plaintext (type 0) from 0.2.0 on
 *   bridge → app   text  hello · printers · opened · error · closed (below)
 *                  binary whatever the printer sends
 *
 * The bridge only lists and opens printers already paired with the computer (the user
 * approved those in the OS); it never scans for devices.
 */

export const BRIDGE = {
	/** npm package and CLI name. */
	name: 'pocket-print-bridge',
	host: '127.0.0.1',
	defaultPort: 47320,
	path: '/v1',
	/** RFCOMM channel of the print protocol on the 1S (verified; channel 2 answers too). */
	defaultChannel: 1,
	/** Largest message either side accepts. Frames are at most 1045 bytes; writes batch a few. */
	maxMessageBytes: 64 * 1024,
	/**
	 * The first version whose floor passes plaintext (type 0) frames. Older ones (0.1.x, still
	 * in npx caches) end the session on one, so the app keeps to the legacy path with them.
	 */
	plaintextSince: '0.2.0'
} as const;

/** "1.2.3", "1.2.3-beta.1" or "1.2.3+build" → its number and whether it is a prerelease; null otherwise. */
function parseVersion(version: string): { core: [number, number, number]; prerelease: boolean } | null {
	const match = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z.-]+)?$/.exec(version);
	if (!match) return null;
	return { core: [Number(match[1]), Number(match[2]), Number(match[3])], prerelease: match[4] !== undefined };
}

/**
 * Does a bridge reporting `version` in its hello pass plaintext frames? By semver precedence
 * against BRIDGE.plaintextSince (a release): a prerelease of that same version (0.2.0-beta.1)
 * comes before it, so it does not count. Unknown versions: no.
 */
export function bridgeTakesPlaintext(version: string): boolean {
	const have = parseVersion(version);
	const need = parseVersion(BRIDGE.plaintextSince);
	if (!have || !need) return false;
	for (let i = 0; i < 3; i++) {
		if (have.core[i] !== need.core[i]) return have.core[i] > need.core[i];
	}
	return !have.prerelease;
}

export interface PairedPrinter {
	/** As the OS shows it, e.g. "Xiaomi...Photo Printer 1S-B146". */
	name: string;
	/** "AA:BB:CC:DD:EE:FF". The legacy key is derived from it. */
	address: string;
}

export type BridgeRequest =
	| { type: 'list' }
	| { type: 'open'; address: string; channel: number };

export type BridgeEvent =
	| { type: 'hello'; bridge: string; version: string; platform: string }
	| { type: 'printers'; printers: PairedPrinter[] }
	| { type: 'opened'; address: string; channel: number }
	/**
	 * The request failed, or the session is over (the socket closes after a fatal one). `busy`
	 * (0.2.0 on): another session still holds the printer, or its link is still closing; the
	 * session stays usable, so the open may be retried.
	 */
	| { type: 'error'; message: string; code?: 'busy' }
	/** The Bluetooth link ended. */
	| { type: 'closed'; reason: string };

/** Paired devices the bridge offers: Xiaomi photo printers, by the name they pair with. */
export function isPhotoPrinterName(name: string): boolean {
	return /photo\s*printer/i.test(name);
}

/** Parse one text message from the bridge; null if it is not a known event. */
export function parseBridgeEvent(text: string): BridgeEvent | null {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return null;
	}
	if (typeof value !== 'object' || value === null) return null;
	const event = value as Record<string, unknown>;
	switch (event.type) {
		case 'hello':
			return typeof event.version === 'string' ? (event as BridgeEvent) : null;
		case 'printers':
			return Array.isArray(event.printers) &&
				event.printers.every(
					(p: unknown) =>
						typeof p === 'object' &&
						p !== null &&
						typeof (p as PairedPrinter).name === 'string' &&
						typeof (p as PairedPrinter).address === 'string'
				)
				? (event as BridgeEvent)
				: null;
		case 'opened':
			return typeof event.address === 'string' ? (event as BridgeEvent) : null;
		case 'error':
		case 'closed':
			return typeof event.message === 'string' || typeof event.reason === 'string'
				? (event as BridgeEvent)
				: null;
		default:
			return null;
	}
}

/**
 * Hard floor under everything else. The USB transport runs every outgoing frame through
 * `assertSafeFrame`, whatever built it, so no code path (and no settings-registry entry,
 * verified or not) can ever put one of these on the wire:
 *
 *   - anything whose command text matches DENYLIST (firmware, OTA, reset, factory, reboot,
 *     service/manufacturing modes, log upload, …) or names a method in DENIED_METHODS
 *   - a debug-shell line (the interface also accepts newline-terminated shell commands such
 *     as `help`, `bt …`, `producttest`, `otp`): only "cmd json" and "cmd data" frames pass
 *   - a `job_type` other than 0 (job_type 100 is a firmware upload)
 *
 * Over Bluetooth the Web Serial transport runs every write through `assertSafeLegacyFrames`
 * instead: only well-formed legacy (type-2) Hannto frames, JSON commands on channel 1 and image
 * data on channel 2, and the decrypted command inside gets exactly the same checks.
 *
 * This is a denylist, not the policy. The policy (which commands are sent at all) is the
 * allowlist in protocol.ts plus the `status: 'verified'` gate of the settings registry.
 */
import { BLUETOOTH, TRANSFER } from './config';
import { PrinterError } from './errors';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	INTERACTIVE,
	decodeLegacyResponse,
	parseFrames,
	type Frame
} from './hannto';

export const DENYLIST =
	/ota|upgrade|firmware|update|reset|factory|restore|erase|format|producttest|otp|i2c|calib|reboot|mfg|service_mode|engine_init|log_file|upload/i;

/**
 * Methods from Hannto's SDK that must never be sent. The pattern above already matches every
 * one of them; they are listed by name so the intent survives a future edit of the pattern.
 */
export const DENIED_METHODS: readonly string[] = [
	'factory_reset',
	'user_reset',
	'miIO.reboot',
	'set_mfg_mode',
	'service_mode',
	'engine_init',
	'reset_timing',
	'log_file',
	'upload_log'
];

/** `print_job` with this job_type uploads firmware. Only job_type 0 (a photo) is allowed. */
export const FIRMWARE_JOB_TYPE = 100;

const JSON_PREFIX = 'cmd json\n';
const DATA_HEADER = /^cmd data EXTLEN=(\d{1,6})\n/;

export function isDenylisted(text: string): boolean {
	const lower = text.toLowerCase();
	return DENYLIST.test(text) || DENIED_METHODS.some((method) => lower.includes(method.toLowerCase()));
}

function refuse(reason: string, detail?: unknown): never {
	throw new PrinterError('forbidden', `Blocked before reaching the printer: ${reason}.`, detail);
}

/**
 * True if `value` contains a `job_type` key (at any depth, in any case: the printer's parser
 * may match keys case-insensitively) that is not exactly 0.
 */
function hasForbiddenJobType(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasForbiddenJobType);
	if (typeof value !== 'object' || value === null) return false;
	return Object.entries(value).some(([key, inner]) =>
		key.toLowerCase() === 'job_type' ? inner !== 0 : hasForbiddenJobType(inner)
	);
}

/** True if some object in `value` has two keys that differ only in case. */
function hasCaseTwinKeys(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasCaseTwinKeys);
	if (typeof value !== 'object' || value === null) return false;
	const keys = Object.keys(value);
	return (
		new Set(keys.map((key) => key.toLowerCase())).size !== keys.length ||
		Object.values(value).some(hasCaseTwinKeys)
	);
}

/** Throws unless `method` + `params` stay clear of the denylist and the job_type rule. */
export function assertNotDenylisted(method: string, params: unknown): void {
	const text = `${method} ${JSON.stringify(params) ?? ''}`;
	if (isDenylisted(text)) refuse(`${JSON.stringify(method)} is on the hard denylist`, { method, params });
	if (method === 'print_job' && !(typeof params === 'object' && params !== null && 'job_type' in params)) {
		refuse('print_job without job_type 0', { method, params });
	}
	if (hasForbiddenJobType(params)) refuse('job_type must be 0', { method, params });
}

function asciiPrefix(frame: Uint8Array, length: number): string {
	let text = '';
	for (let i = 0; i < Math.min(length, frame.length); i++) text += String.fromCharCode(frame[i]);
	return text;
}

/**
 * The checks every JSON command gets, whatever carries it: one line of UTF-8, a JSON object
 * with a method and an integer id, and clear of the denylist and the job_type rule.
 */
function assertSafeJsonCommand(bytes: Uint8Array, what: string): void {
	let json: string;
	try {
		json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		refuse(`a ${what} that is not text`);
	}
	// A second line would be read by the printer's debug shell (USB); over Bluetooth there is
	// no reason for one either.
	if (/[\r\n]/.test(json)) refuse(`a ${what} with more than one line`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		refuse(`a ${what} that is not valid JSON`);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		refuse(`a ${what} that is not a JSON object`);
	}
	// Read the text exactly as the printer's (C, cJSON-style) parser will. Only what
	// JSON.stringify makes, which is all the app ever sends: JSON.parse keeps the last of two
	// equal keys and the printer may take the first, so `"job_type":100,"job_type":0` would
	// otherwise pass as 0. Printable ASCII only and no escapes at all: a C parser may cut a
	// string at an escaped NUL ("re\u0000boot"), which the denylist would not see. And no keys
	// that differ only in case: lookups there may ignore case ("JOB_TYPE").
	if (JSON.stringify(parsed) !== json) refuse(`a ${what} that is not in canonical JSON form`);
	if (!/^[\x20-\x7e]*$/.test(json) || json.includes('\\')) {
		refuse(`a ${what} with escapes or characters outside printable ASCII`);
	}
	if (hasCaseTwinKeys(parsed)) refuse(`a ${what} with keys that differ only in case`);
	const { method, params, id } = parsed as Record<string, unknown>;
	if (typeof method !== 'string' || method === '') refuse('a command without a method');
	if (typeof id !== 'number' || !Number.isInteger(id)) refuse('a command without a numeric id');
	if (isDenylisted(json)) refuse(`${JSON.stringify(method)} is on the hard denylist`, parsed);
	assertNotDenylisted(method, params);
}

/** Throws a `forbidden` PrinterError unless `frame` is a well-formed, non-denylisted frame. */
export function assertSafeFrame(frame: Uint8Array): void {
	const head = asciiPrefix(frame, 32);

	if (head.startsWith(JSON_PREFIX)) {
		assertSafeJsonCommand(frame.subarray(JSON_PREFIX.length), '"cmd json" frame');
		return;
	}

	const data = DATA_HEADER.exec(head);
	if (data) {
		const extLen = Number(data[1]);
		const body = frame.length - data[0].length;
		if (extLen < 5 || extLen > TRANSFER.chunkSize + 4) refuse(`a data packet with EXTLEN=${extLen}`);
		if (body !== extLen) refuse(`a data packet whose length (${body}) is not its EXTLEN (${extLen})`);
		return;
	}

	refuse('not a "cmd json" or "cmd data" frame (raw debug-shell text is never sent)');
}

/* ---------------------------------------------------------------- Bluetooth */

function assertLegacyFrame(frame: Frame, key: Uint8Array): void {
	const where = `channel ${frame.channel}`;
	if (frame.encryption !== ENCRYPTION.legacyRc4) {
		refuse(`a Bluetooth frame with encryption type ${frame.encryption} (only the legacy type 2 is sent)`);
	}
	if (frame.interactive !== INTERACTIVE.request) refuse(`a Bluetooth ${where} frame that is not a request`);
	if (frame.raw[2] !== 0 || (frame.attribute & 0xc000) !== 0) refuse('a Bluetooth frame with reserved bits set');

	if (frame.channel === CHANNEL.json) {
		if (frame.encoding !== ENCODING.json) refuse('a Bluetooth JSON frame without JSON encoding');
		if (frame.split || frame.packageTotal !== 1 || frame.packageNumber !== 1 || frame.arcMsgSn !== 0) {
			refuse('a Bluetooth JSON command that is not a single package');
		}
		assertSafeJsonCommand(decodeLegacyResponse(frame, key), 'Bluetooth JSON command');
		return;
	}

	if (frame.channel === CHANNEL.file) {
		if (frame.encoding !== ENCODING.file) refuse('a Bluetooth file frame without file encoding');
		if (!frame.split || frame.packageNumber < 1 || frame.packageNumber > frame.packageTotal) {
			refuse('a Bluetooth file frame with impossible package numbers');
		}
		if (frame.body.length < 5 || frame.body.length > BLUETOOTH.fileChunkSize + 4) {
			refuse(`a Bluetooth file frame with a ${frame.body.length}-byte body`);
		}
		return;
	}

	// 255 is the DH handshake, 3 and 4 the registration-gated AES channels, 0 is unused.
	refuse(`a Bluetooth frame on ${where} (only JSON on 1 and image data on 2 are sent)`);
}

/**
 * Throws a `forbidden` PrinterError unless `bytes` is nothing but whole, well-formed legacy
 * (type-2) Hannto frames: a JSON command on channel 1, whose decrypted body passes exactly the
 * checks a USB "cmd json" frame gets, or image data on channel 2. `key` is the legacy key of
 * the printer the transport is talking to.
 */
export function assertSafeLegacyFrames(bytes: Uint8Array, key: Uint8Array): void {
	let frames: Frame[];
	try {
		frames = parseFrames(bytes);
	} catch (error) {
		refuse(`malformed Bluetooth frames (${error instanceof Error ? error.message : String(error)})`);
	}
	if (frames.length === 0) refuse('an empty Bluetooth write');
	for (const frame of frames) assertLegacyFrame(frame, key);
}

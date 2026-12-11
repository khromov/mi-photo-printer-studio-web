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
 * This is a denylist, not the policy. The policy (which commands are sent at all) is the
 * allowlist in protocol.ts plus the `status: 'verified'` gate of the settings registry.
 */
import { TRANSFER } from './config';
import { PrinterError } from './errors';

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

/** True if `value` contains a `job_type` key (at any depth) that is not exactly 0. */
function hasForbiddenJobType(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasForbiddenJobType);
	if (typeof value !== 'object' || value === null) return false;
	return Object.entries(value).some(([key, inner]) =>
		key === 'job_type' ? inner !== 0 : hasForbiddenJobType(inner)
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

/** Throws a `forbidden` PrinterError unless `frame` is a well-formed, non-denylisted frame. */
export function assertSafeFrame(frame: Uint8Array): void {
	const head = asciiPrefix(frame, 32);

	if (head.startsWith(JSON_PREFIX)) {
		let json: string;
		try {
			json = new TextDecoder('utf-8', { fatal: true }).decode(frame.subarray(JSON_PREFIX.length));
		} catch {
			refuse('a "cmd json" frame that is not text');
		}
		// A second line would be read by the printer's debug shell.
		if (/[\r\n]/.test(json)) refuse('a "cmd json" frame with more than one line');
		let parsed: unknown;
		try {
			parsed = JSON.parse(json);
		} catch {
			refuse('a "cmd json" frame that is not valid JSON');
		}
		if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
			refuse('a "cmd json" frame that is not a JSON object');
		}
		const { method, params, id } = parsed as Record<string, unknown>;
		if (typeof method !== 'string' || method === '') refuse('a command without a method');
		if (typeof id !== 'number' || !Number.isInteger(id)) refuse('a command without a numeric id');
		if (isDenylisted(json)) refuse(`${JSON.stringify(method)} is on the hard denylist`, parsed);
		assertNotDenylisted(method, params);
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

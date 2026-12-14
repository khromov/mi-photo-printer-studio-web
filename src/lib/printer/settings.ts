/**
 * Typed registry of everything the "Advanced" panel shows or changes.
 *
 * The registry drives the UI, and the protocol layer enforces it:
 *
 *   - a row is only read or written if its `status` is 'verified'
 *   - `PrinterClient.writeSetting` throws for an 'unverified' row before anything reaches the
 *     transport. Keep such rows `hidden`: the UI does not say what is tested (a test checks)
 *
 * TO ENABLE AN ENTRY LATER: once its exact call is confirmed on a real 1S, correct the
 * `write` (and `read`) definition if the confirmed call differs, then change its `status` to
 * 'verified'. That one line is the switch; nothing else needs wiring.
 *
 * Sources: replies seen on a real 1S over USB and Bluetooth; the official Xiaomi 1S plugin
 * (xiaomi.printer.mintg), whose client methods are mixed_status, get_prop, print_job,
 * job_info, cancel_job, confirm_job, resume_printer, clean, clean_data and a firmware
 * upgrade; and Hannto's SDK.
 *
 * Firmware / OTA / reset-type methods do not belong here at all. guard.ts refuses them at
 * the transport whatever this file says.
 */
import { describeErrorCode } from './error-codes';
import { PrinterError } from './errors';

export type SettingKind =
	| 'info'
	| 'toggle'
	| 'select'
	| 'number'
	/** A one-shot command (a button), e.g. "cancel current print". */
	| 'action';

export type SettingStatus = 'verified' | 'unverified';

export type SettingValue = string | number | boolean | null;

export interface SettingRead {
	method: string;
	params: unknown;
	/** Extract this entry's value from the printer's full JSON reply (`{"result":…,"id":n}`). */
	parse(reply: unknown): SettingValue;
}

export interface SettingWrite {
	method: string;
	params(value: SettingValue): unknown;
}

export interface SettingOption {
	value: string | number;
	label: string;
}

export interface SettingEntry {
	id: string;
	label: string;
	group: string;
	kind: SettingKind;
	read?: SettingRead;
	write?: SettingWrite;
	/** For 'select'. */
	options?: readonly SettingOption[];
	/** For 'number'. */
	range?: { min: number; max: number; step?: number };
	unit?: string;
	status: SettingStatus;
	/** Short caveat shown under the row. */
	note?: string;
	/**
	 * Set for anything that physically does something to the printer. Shown with the row, and
	 * the UI asks for confirmation with this text before running it.
	 */
	caution?: string;
	/**
	 * For an action the printer runs as a job of its own (a cleaning): it is only sent while
	 * the printer is idle with error 0, which the client checks in the same turn on the wire,
	 * and the UI keeps the control locked otherwise. The official app has the same rule.
	 */
	needsIdle?: boolean;
	/**
	 * For an action on one print job (cancel): the value is that job's id (`isJobId`, the same
	 * rule as for printing), and anything else is refused before it is sent.
	 */
	needsJob?: boolean;
	/**
	 * A control for the current print job (cancel, resume): refused once the client has seen
	 * that job end, even if it was pressed just before.
	 */
	jobControl?: boolean;
	/**
	 * Another action the client sends right after this one succeeds, as the official app does
	 * (after a cleaning starts, it resets the cleaning reminder). Its failure is only logged.
	 */
	followUp?: string;
	/** How to show the value. Default: the value followed by `unit`. */
	format?(value: SettingValue): string;
	/** Set when the printer does not have this setting. The row shows this text, no control. */
	unavailable?: string;
	/**
	 * Where the row appears. Default: the settings panel. 'hidden' entries have no UI at all:
	 * they only document a known call (and keep it behind the status gate).
	 */
	placement?: 'settings' | 'print-progress' | 'hidden';
}

export type SettingValues = Record<string, SettingValue | undefined>;

export const UNVERIFIED_LABEL = 'not yet verified on the 1S';

/** From the official app's help text. */
export const CALIBRATION_HELP =
	'Keep the orange calibration card. If prints show white lines or scratches, place the orange card under the photo paper to calibrate.';

/* ----------------------------------------------------------- read helpers */

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function scalar(value: unknown): SettingValue {
	return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
		? value
		: null;
}

/**
 * Field of a reply's `result`. Verified shapes are `{"result":[{…}]}` (get_prop) and
 * `{"result":{…}}` (mixed_status); both are accepted for every read.
 */
function field(command: { method: string; params: unknown }, key: string): SettingRead {
	return {
		method: command.method,
		params: command.params,
		parse(reply) {
			const result = isRecord(reply) ? reply.result : undefined;
			const object = Array.isArray(result) ? result[0] : result;
			return isRecord(object) ? scalar(object[key]) : null;
		}
	};
}

const DEVICE_INFO = { method: 'get_prop', params: ['device_info'] };
const MIXED_STATUS = { method: 'mixed_status', params: {} };
const BIG_DATA = { method: 'get_prop', params: ['big_data'] };
const DEVICE_STATUS = { method: 'device_status', params: {} };

function info(
	id: string,
	label: string,
	group: string,
	command: { method: string; params: unknown },
	extra: Partial<SettingEntry> = {}
): SettingEntry {
	return { id, label, group, kind: 'info', read: field(command, id), status: 'verified', ...extra };
}

/** One lifetime counter from `get_prop ["big_data"]`. */
function counter(key: string, label: string): SettingEntry {
	return {
		id: `big_data.${key}`,
		label,
		group: 'Lifetime counters',
		kind: 'info',
		read: field(BIG_DATA, key),
		status: 'verified'
	};
}

/* --------------------------------------------------------------- registry */

export const SETTINGS: readonly SettingEntry[] = [
	// ---- Verified on the 1S over USB, read-only: get_prop ["device_info"]
	info('fw_ver', 'Firmware', 'Device', DEVICE_INFO),
	info('hw_ver', 'Hardware revision', 'Device', DEVICE_INFO),
	info('sku', 'SKU', 'Device', DEVICE_INFO),
	info('mac', 'MAC address', 'Device', DEVICE_INFO),

	// ---- Verified, read-only: mixed_status {}
	info('category', 'State', 'Status', MIXED_STATUS),
	info('sub_category', 'Sub-state', 'Status', MIXED_STATUS),
	info('error', 'Error code', 'Status', MIXED_STATUS, {
		format: (value) =>
			typeof value === 'number' && value !== 0 ? describeErrorCode(value) : String(value)
	}),
	info('battery-level', 'Battery', 'Status', MIXED_STATUS, { unit: '%' }),
	// The official app recommends a cleaning every 20 prints and warns when this reaches 0. Seen
	// on a 1S: 2 after 18 prints, down by one per print. A cleaning pass alone leaves it; the
	// `clean_data` sent after it (below) sets it back to 20.
	info('clean_remain', 'Prints until cleaning', 'Status', MIXED_STATUS, {
		note: 'Counts down by one per print. The official app suggests cleaning at 0; a cleaning sets it back to 20.'
	}),

	// ---- Verified, read-only: device_status {} (the mixed_status fields plus time_left)
	info('time_left', 'time_left', 'Status', DEVICE_STATUS, {
		note: 'Raw value. Likely milliseconds until auto power-off.',
		format: (value) =>
			typeof value === 'number' ? `${value} (about ${Math.round(value / 6000) / 10} min if ms)` : String(value)
	}),

	// ---- Verified, read-only: get_prop ["big_data"]
	counter('printed', 'Printed'),
	counter('finished', 'Finished'),
	counter('cancelled', 'Cancelled'),
	counter('cleaned', 'Cleaned'),
	counter('no_smartsheet', 'No Smart Sheet'),
	counter('paper_empty', 'Paper empty'),
	counter('paper_load', 'Paper load'),
	counter('paper_jam', 'Paper jam'),
	counter('paper_mismatch', 'Paper mismatch'),
	counter('hw_error', 'Hardware error'),
	counter('cover_open', 'Cover open'),
	counter('decode_error', 'Decode error'),

	// ---- Not on the 1S: get_prop ["off_interval"] answers {} and the official 1S client has
	// no auto-off method. Listed so the absence is visible; there is nothing to read or send.
	{
		id: 'off_interval',
		label: 'Auto power-off',
		group: 'Power',
		kind: 'info',
		status: 'verified',
		unavailable: 'Not available on the 1S'
	},

	// ---- Verified on a real 1S (over Bluetooth, the Mac's direct route), the call of the
	// official app's "Print head cleaning". It answers {"job_id":n} at once; the printer then
	// reports processing / cleaning (job_type 500) for about 35 s and goes back to idle once it
	// has ejected the card. The official steps: photo paper out, only the orange card in.
	{
		id: 'clean',
		label: 'Clean print head',
		group: 'Maintenance',
		kind: 'action',
		write: { method: 'clean', params: () => ['mint'] },
		status: 'verified',
		needsIdle: true,
		followUp: 'clean_data',
		caution:
			'This runs a print-head cleaning pass. Take the photo paper out first, then load only the orange calibration card, barcode facing down. Cleaning is done when the printer ejects the card.'
	},

	// ---- The official 1S plugin's job controls, shown under a running (or stopped) print only.
	// Checked against the printer's firmware (2.1.2_0015): `cancel_job [id]` cancels that job;
	// `resume_printer {}` only sets the engine's "continue" flag and answers "OK". A job
	// waiting for paper shows as `pending` (seen on a 1S: yellow light, print_time 0). The app
	// never sends either on its own: only these buttons do.
	{
		id: 'cancel_job',
		label: 'Cancel current print',
		group: 'Print job',
		kind: 'action',
		placement: 'print-progress',
		// The UI passes the current job id as value.
		write: { method: 'cancel_job', params: (jobId) => [jobId] },
		needsJob: true,
		jobControl: true,
		status: 'verified'
	},
	{
		id: 'resume_printer',
		label: 'Resume after paper/error',
		group: 'Print job',
		kind: 'action',
		placement: 'print-progress',
		write: { method: 'resume_printer', params: () => ({}) },
		jobControl: true,
		status: 'verified'
	},

	// ---- The official app's "set cleaning count": it sends this right after a cleaning starts
	// and when a due cleaning is skipped. Firmware (2.1.2_0015): it sets /PrintCount/next_clean
	// to the lifetime print total plus `delay_times`, so "Prints until cleaning" reads 20 again.
	// Nothing physical happens. Sent after every cleaning (`followUp` above), or from here.
	{
		id: 'clean_data',
		label: 'Reset cleaning reminder',
		group: 'Maintenance',
		kind: 'action',
		write: { method: 'clean_data', params: () => ({ delay_times: 20 }) },
		status: 'verified',
		note: 'Sets "Prints until cleaning" back to 20 without cleaning. A cleaning does this on its own.'
	},

	// ---- Documented only: no UI, unverified, never sent.
	{
		// The official app's print flow never sends it (only its developer page has a button).
		// Firmware: it checks the printer got all of the job's data and answers "OK", or marks
		// the job failed with "receive error". The printer starts printing without it.
		id: 'confirm_job',
		label: 'Confirm job',
		group: 'Print job',
		kind: 'action',
		placement: 'hidden',
		write: { method: 'confirm_job', params: (jobId) => [jobId] },
		status: 'unverified'
	}
	// Not listed: `clean_eng {}` from Hannto's generic SDK. It is not in the official 1S
	// client, which cleans with `clean ["mint"]` instead.
];

/* ---------------------------------------------------------------- helpers */

export function getSetting(
	id: string,
	registry: readonly SettingEntry[] = SETTINGS
): SettingEntry | undefined {
	return registry.find((entry) => entry.id === id);
}

/** True if the UI may offer this control: verified, and it has something to send. */
export function isSettingEnabled(entry: SettingEntry): boolean {
	return entry.status === 'verified' && entry.write !== undefined;
}

/** Key for "the same read command", so one reply can feed several rows. */
export function commandKey(command: { method: string; params: unknown }): string {
	return `${command.method} ${JSON.stringify(command.params)}`;
}

/** Parse every verified, readable row out of the replies collected so far. */
export function parseSettingValues(
	replies: ReadonlyMap<string, unknown>,
	registry: readonly SettingEntry[] = SETTINGS
): SettingValues {
	const values: SettingValues = {};
	for (const entry of registry) {
		if (entry.status !== 'verified' || !entry.read) continue;
		const reply = replies.get(commandKey(entry.read));
		if (reply === undefined) continue;
		try {
			values[entry.id] = entry.read.parse(reply);
		} catch {
			values[entry.id] = null;
		}
	}
	return values;
}

/** A print job id as the printer gives it: an unsigned 32-bit integer (0 included). */
export function isJobId(value: unknown): value is number {
	return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function isValidValue(entry: SettingEntry, value: SettingValue): boolean {
	switch (entry.kind) {
		case 'toggle':
			return typeof value === 'boolean';
		case 'select':
			return entry.options?.some((option) => option.value === value) ?? false;
		case 'number':
			return (
				typeof value === 'number' &&
				Number.isFinite(value) &&
				(!entry.range || (value >= entry.range.min && value <= entry.range.max))
			);
		case 'action':
			return !entry.needsJob || isJobId(value);
		case 'info':
			return false;
	}
}

/**
 * The gate for every write. Returns the entry's `write` definition only if the entry exists,
 * is marked 'verified', is writable and the value fits; throws otherwise. Pure: it never
 * touches the transport.
 */
export function assertWritable(
	entry: SettingEntry | undefined,
	id: string,
	value: SettingValue
): SettingWrite {
	if (!entry) {
		throw new PrinterError('forbidden', `Unknown setting ${JSON.stringify(id)}. Nothing was sent.`);
	}
	if (entry.status !== 'verified') {
		throw new PrinterError('unverified', `"${entry.label}" is ${UNVERIFIED_LABEL}. Nothing was sent.`);
	}
	if (!entry.write || entry.kind === 'info') {
		throw new PrinterError('forbidden', `"${entry.label}" is read-only. Nothing was sent.`);
	}
	if (!isValidValue(entry, value)) {
		throw new PrinterError(
			'forbidden',
			`${JSON.stringify(value)} is not a valid value for "${entry.label}". Nothing was sent.`
		);
	}
	return entry.write;
}

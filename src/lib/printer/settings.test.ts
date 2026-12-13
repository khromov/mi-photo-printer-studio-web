import { describe, expect, it } from 'vitest';
import { isDenylisted } from './guard';
import {
	CALIBRATION_HELP,
	SETTINGS,
	UNVERIFIED_LABEL,
	assertWritable,
	commandKey,
	getSetting,
	isSettingEnabled,
	parseSettingValues
} from './settings';

// Replies as captured from the printer (MAC and did replaced with placeholders).
const DEVICE_INFO_REPLY = JSON.parse(
	'{"result":[{"fw_ver":"2.1.2_0015","hw_ver":"REVB","sku":"BHR9974GL","mac":"00:00:5E:00:53:1A","did":"000000000"}],"id":1}'
);
const MIXED_STATUS_REPLY = JSON.parse(
	'{"result":{"category":"idle","sub_category":"idle","error":0,"battery":18,"battery-level":67,"clean_remain":19},"id":2}'
);
// Field names as reported for the 1S; the numbers are examples.
const DEVICE_STATUS_REPLY = {
	result: { ...MIXED_STATUS_REPLY.result, time_left: 540000 },
	id: 3
};
const COUNTERS = {
	no_smartsheet: 0,
	cleaned: 2,
	printed: 41,
	finished: 38,
	cancelled: 1,
	paper_empty: 3,
	paper_load: 0,
	paper_jam: 4,
	paper_mismatch: 0,
	hw_error: 0,
	cover_open: 1,
	decode_error: 0
};

const parse = (id: string, reply: unknown) => getSetting(id)!.read!.parse(reply);

describe('settings registry', () => {
	it('parses the verified device_info rows from the sample reply', () => {
		expect(parse('fw_ver', DEVICE_INFO_REPLY)).toBe('2.1.2_0015');
		expect(parse('hw_ver', DEVICE_INFO_REPLY)).toBe('REVB');
		expect(parse('sku', DEVICE_INFO_REPLY)).toBe('BHR9974GL');
		expect(parse('mac', DEVICE_INFO_REPLY)).toBe('00:00:5E:00:53:1A');
	});

	it('parses the verified mixed_status rows from the sample reply', () => {
		expect(parse('category', MIXED_STATUS_REPLY)).toBe('idle');
		expect(parse('sub_category', MIXED_STATUS_REPLY)).toBe('idle');
		expect(parse('error', MIXED_STATUS_REPLY)).toBe(0);
		expect(parse('battery-level', MIXED_STATUS_REPLY)).toBe(67);
		expect(parse('clean_remain', MIXED_STATUS_REPLY)).toBe(19);
		expect(getSetting('battery-level')?.unit).toBe('%');
	});

	it('reads time_left from device_status and labels it cautiously', () => {
		const entry = getSetting('time_left')!;
		expect(entry.status).toBe('verified');
		expect(commandKey(entry.read!)).toBe('device_status {}');
		expect(entry.read!.parse(DEVICE_STATUS_REPLY)).toBe(540000);
		expect(entry.note).toMatch(/Likely milliseconds until auto power-off/);
		expect(entry.format!(540000)).toBe('540000 (about 9 min if ms)');
	});

	it('reads the twelve lifetime counters from get_prop ["big_data"]', () => {
		const counters = SETTINGS.filter((entry) => entry.id.startsWith('big_data.'));
		expect(counters.map((entry) => entry.id.slice('big_data.'.length)).sort()).toEqual(
			Object.keys(COUNTERS).sort()
		);
		for (const entry of counters) {
			expect(entry).toMatchObject({ kind: 'info', status: 'verified' });
			expect(commandKey(entry.read!)).toBe('get_prop ["big_data"]');
		}
		// Either envelope: the object itself, or wrapped in an array like device_info.
		expect(parse('big_data.printed', { result: COUNTERS, id: 4 })).toBe(41);
		expect(parse('big_data.paper_jam', { result: [COUNTERS], id: 4 })).toBe(4);
		expect(parse('big_data.printed', { result: {}, id: 4 })).toBeNull();
	});

	it('returns null instead of throwing on replies in another shape', () => {
		for (const reply of [null, 'x', {}, { result: null }, { result: [] }, { result: 'idle' }]) {
			expect(parse('fw_ver', reply)).toBeNull();
			expect(parse('category', reply)).toBeNull();
			expect(parse('time_left', reply)).toBeNull();
		}
	});

	it('parses every verified row at once from the collected replies', () => {
		const replies = new Map<string, unknown>([
			['get_prop ["device_info"]', DEVICE_INFO_REPLY],
			['mixed_status {}', MIXED_STATUS_REPLY],
			['device_status {}', DEVICE_STATUS_REPLY],
			['get_prop ["big_data"]', { result: [COUNTERS], id: 4 }]
		]);
		const values = parseSettingValues(replies);
		expect(values).toMatchObject({
			fw_ver: '2.1.2_0015',
			hw_ver: 'REVB',
			sku: 'BHR9974GL',
			mac: '00:00:5E:00:53:1A',
			category: 'idle',
			sub_category: 'idle',
			error: 0,
			'battery-level': 67,
			clean_remain: 19,
			time_left: 540000,
			'big_data.printed': 41,
			'big_data.cover_open': 1
		});
		expect(Object.keys(values)).toHaveLength(9 + 1 + 12);
		expect(parseSettingValues(new Map())).toEqual({});
	});

	it('shows the error row with its meaning', () => {
		const format = getSetting('error')!.format!;
		expect(format(0)).toBe('0');
		expect(format(-7104)).toBe('Paper jam (-7104). Clear the jam.');
		expect(format(77)).toBe('error 77');
	});

	it('has unique ids; info rows are never writable', () => {
		const ids = SETTINGS.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
		for (const entry of SETTINGS.filter((candidate) => candidate.kind === 'info')) {
			expect(entry.write).toBeUndefined();
		}
	});

	it('reads only with the four calls verified on the 1S', () => {
		const verified = SETTINGS.filter((entry) => entry.status === 'verified');
		// Every verified entry is a read, except the actions: cleaning, the job controls and the
		// cleaning reminder reset.
		expect(verified.filter((entry) => entry.kind !== 'info').map((entry) => entry.id)).toEqual([
			'clean',
			'cancel_job',
			'resume_printer',
			'clean_data'
		]);
		const reads = new Set(verified.flatMap((entry) => (entry.read ? [commandKey(entry.read)] : [])));
		expect(reads).toEqual(
			new Set(['get_prop ["device_info"]', 'mixed_status {}', 'device_status {}', 'get_prop ["big_data"]'])
		);
	});

	it('lists auto power-off as not available on the 1S, with nothing to read or send', () => {
		const autoOff = getSetting('off_interval')!;
		expect(autoOff.unavailable).toBe('Not available on the 1S');
		expect(autoOff.read).toBeUndefined();
		expect(autoOff.write).toBeUndefined();
		expect(isSettingEnabled(autoOff)).toBe(false);
		expect(() => assertWritable(autoOff, autoOff.id, 600)).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);
		expect(getSetting('auto-off-interval')).toBeUndefined();
	});

	it('offers the official job controls under a print, with their exact parameters', () => {
		const cancel = getSetting('cancel_job')!;
		expect(cancel).toMatchObject({
			kind: 'action',
			status: 'verified',
			placement: 'print-progress',
			needsJob: true
		});
		expect(cancel.write?.method).toBe('cancel_job');
		expect(cancel.write?.params(7)).toEqual([7]);
		expect(isSettingEnabled(cancel)).toBe(true);
		// Only a real job id goes out: the same rule as for printing, 0 included.
		expect(() => assertWritable(cancel, cancel.id, 7)).not.toThrow();
		expect(() => assertWritable(cancel, cancel.id, 0)).not.toThrow();
		for (const bad of [null, -3, 2.5, '7', false, 2 ** 32]) {
			expect(() => assertWritable(cancel, cancel.id, bad)).toThrowError(
				expect.objectContaining({ code: 'forbidden' })
			);
		}

		const resume = getSetting('resume_printer')!;
		expect(resume).toMatchObject({ kind: 'action', status: 'verified', placement: 'print-progress' });
		expect(resume.write?.method).toBe('resume_printer');
		expect(resume.write?.params(null)).toEqual({}); // {} on the 1S, not []
		expect(() => assertWritable(resume, resume.id, null)).not.toThrow();
	});

	it('keeps only documented-only entries unverified, none of them in the UI', () => {
		const unverified = SETTINGS.filter((entry) => entry.status !== 'verified');
		expect(unverified.map((entry) => entry.id)).toEqual(['confirm_job']);
		for (const entry of unverified) expect(entry.placement).toBe('hidden');
	});

	it('offers the print-head cleaning verified on a 1S, only while idle and after a caution', () => {
		const clean = getSetting('clean')!;
		expect(clean).toMatchObject({ kind: 'action', status: 'verified', needsIdle: true });
		expect(clean.placement ?? 'settings').toBe('settings');
		expect(clean.write?.method).toBe('clean');
		expect(clean.write?.params(null)).toEqual(['mint']);
		// The official steps: photo paper out, only the orange card in, barcode down.
		expect(clean.caution).toMatch(/Take the photo paper out first/);
		expect(clean.caution).toMatch(/only the orange calibration card, barcode facing down/);
		// Then the official app's "set cleaning count", which resets the reminder.
		expect(clean.followUp).toBe('clean_data');
	});

	it('offers the cleaning reminder reset under Maintenance, with the official parameters', () => {
		const cleanData = getSetting('clean_data')!;
		expect(cleanData).toMatchObject({ kind: 'action', status: 'verified', group: 'Maintenance' });
		expect(cleanData.placement ?? 'settings').toBe('settings');
		expect(cleanData.needsIdle).toBeUndefined();
		expect(cleanData.write?.method).toBe('clean_data');
		expect(cleanData.write?.params(null)).toEqual({ delay_times: 20 });
		// Every follow-up names an enabled action.
		for (const entry of SETTINGS) {
			if (entry.followUp) expect(isSettingEnabled(getSetting(entry.followUp)!)).toBe(true);
		}
	});

	it('documents confirm_job without giving it any UI', () => {
		const confirm = getSetting('confirm_job')!;
		expect(confirm).toMatchObject({ status: 'unverified', placement: 'hidden' });
		expect(confirm.write?.params(7)).toEqual([7]);

		// clean_eng (generic SDK) is not in the official 1S client and not in the registry.
		expect(SETTINGS.some((entry) => entry.write?.method === 'clean_eng')).toBe(false);
	});

	it('enables exactly the cleaning, the job controls and the reminder reset', () => {
		expect(SETTINGS.filter(isSettingEnabled).map((entry) => entry.id)).toEqual([
			'clean',
			'cancel_job',
			'resume_printer',
			'clean_data'
		]);
	});

	it('contains nothing from the firmware / OTA / reset family', () => {
		for (const entry of SETTINGS) {
			for (const command of [entry.read, entry.write]) {
				if (command) expect(isDenylisted(command.method)).toBe(false);
			}
		}
	});

	it('keeps the official calibration tip', () => {
		expect(CALIBRATION_HELP).toBe(
			'Keep the orange calibration card. If prints show white lines or scratches, place the orange card under the photo paper to calibrate.'
		);
	});

	it('gates writes on status, writability and value', () => {
		const confirm = getSetting('confirm_job')!;
		expect(() => assertWritable(confirm, confirm.id, 7)).toThrowError(
			expect.objectContaining({ code: 'unverified', message: expect.stringContaining(UNVERIFIED_LABEL) })
		);
		expect(() => assertWritable(getSetting('sku'), 'sku', 'x')).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);
		expect(() => assertWritable(undefined, 'nope', 1)).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);

		// Flipping `status` is the one switch: the same entry, verified, passes the gate.
		const flipped = { ...confirm, status: 'verified' as const };
		expect(assertWritable(flipped, flipped.id, 7)).toBe(confirm.write);

		// Values are checked against a select's options.
		const select = {
			id: 's',
			label: 'S',
			group: 'G',
			kind: 'select' as const,
			options: [{ value: 600, label: '10 min' }],
			write: { method: 'x', params: (value: unknown) => [value] },
			status: 'verified' as const
		};
		expect(() => assertWritable(select, 's', 600)).not.toThrow();
		expect(() => assertWritable(select, 's', 601)).toThrowError(
			expect.objectContaining({ code: 'forbidden' })
		);
	});
});

import { describe, expect, it } from 'vitest';
import { JOB } from './config';
import {
	DENIED_METHODS,
	DENYLIST,
	FIRMWARE_JOB_TYPE,
	assertNotDenylisted,
	assertSafeFrame
} from './guard';
import { encodeDataPacket, encodeJsonCommand } from './protocol';

const text = (value: string) => new TextEncoder().encode(value);
const forbidden = expect.objectContaining({ code: 'forbidden' });

describe('transport denylist', () => {
	it('lets the verified frames through', () => {
		expect(() => assertSafeFrame(encodeJsonCommand('get_prop', ['device_info'], 1))).not.toThrow();
		expect(() => assertSafeFrame(encodeJsonCommand('mixed_status', {}, 2))).not.toThrow();
		expect(() =>
			assertSafeFrame(encodeJsonCommand('print_job', { ...JOB, file_size: 150000 }, 3))
		).not.toThrow();
		expect(() => assertSafeFrame(encodeJsonCommand('job_info', [1], 4))).not.toThrow();
		expect(() => assertSafeFrame(encodeDataPacket(1, new Uint8Array(10208)))).not.toThrow();
		expect(() => assertSafeFrame(encodeDataPacket(1, Uint8Array.from([0xff])))).not.toThrow();
	});

	it('does not scan image bytes for denylisted words', () => {
		// "format" and "ota" inside the JPEG payload are just pixels.
		expect(() => assertSafeFrame(encodeDataPacket(1, text('format ota reset')))).not.toThrow();
	});

	it.each([
		'upgrade-firmware',
		'ota-info',
		'ota_start',
		'start_update',
		'reset',
		'factory_reset',
		'restore_defaults',
		'erase_flash',
		'format',
		'producttest',
		'otp',
		'i2c_write',
		'set_calibration',
		'UPGRADE-FIRMWARE'
	])('refuses the method "%s"', (method) => {
		expect(DENYLIST.test(method)).toBe(true);
		expect(() => assertSafeFrame(encodeJsonCommand(method, {}, 1))).toThrowError(forbidden);
		expect(() => assertNotDenylisted(method, {})).toThrowError(forbidden);
	});

	it.each([
		'factory_reset',
		'user_reset',
		'miIO.reboot',
		'set_mfg_mode',
		'service_mode',
		'engine_init',
		'reset_timing',
		'log_file',
		'upload_log'
	])('refuses the SDK method "%s"', (method) => {
		expect(DENIED_METHODS).toContain(method);
		expect(DENYLIST.test(method)).toBe(true);
		expect(() => assertSafeFrame(encodeJsonCommand(method, {}, 1))).toThrowError(forbidden);
		expect(() => assertSafeFrame(encodeJsonCommand(method, [], 1))).toThrowError(forbidden);
		expect(() => assertNotDenylisted(method, {})).toThrowError(forbidden);
	});

	it('refuses print_job with job_type 100 (firmware upload)', () => {
		expect(FIRMWARE_JOB_TYPE).toBe(100);
		expect(() =>
			assertSafeFrame(
				encodeJsonCommand('print_job', { ...JOB, job_type: FIRMWARE_JOB_TYPE, file_size: 1000 }, 1)
			)
		).toThrowError(forbidden);
		expect(() =>
			assertNotDenylisted('print_job', { ...JOB, job_type: FIRMWARE_JOB_TYPE, file_size: 1000 })
		).toThrowError(forbidden);
	});

	it('refuses denylisted words in the parameters too', () => {
		expect(() => assertSafeFrame(encodeJsonCommand('set_prop', ['factory-reset', 1], 1))).toThrowError(
			forbidden
		);
		expect(() => assertNotDenylisted('set_prop', { action: 'ota' })).toThrowError(forbidden);
	});

	it.each(['help\n', 'bt scan\n', 'producttest\n', 'otp\n', 'cmd', '', 'cmd shell\nhelp\n'])(
		'refuses the debug-shell line %j',
		(line) => {
			expect(() => assertSafeFrame(text(line))).toThrowError(forbidden);
		}
	);

	it('refuses a JSON command with a second line smuggled behind it', () => {
		expect(() =>
			assertSafeFrame(text('cmd json\n{"method":"mixed_status","params":{},"id":1}\nhelp\n'))
		).toThrowError(forbidden);
	});

	it('refuses malformed JSON commands', () => {
		expect(() => assertSafeFrame(text('cmd json\nhelp'))).toThrowError(forbidden);
		expect(() => assertSafeFrame(text('cmd json\n[1,2]'))).toThrowError(forbidden);
		expect(() => assertSafeFrame(text('cmd json\n{"params":{},"id":1}'))).toThrowError(forbidden);
		expect(() => assertSafeFrame(text('cmd json\n{"method":"mixed_status","params":{}}'))).toThrowError(
			forbidden
		);
	});

	it('refuses any job_type other than 0', () => {
		for (const job_type of [1, 2, -1, '0', null]) {
			expect(() =>
				assertSafeFrame(encodeJsonCommand('print_job', { ...JOB, job_type, file_size: 1000 }, 1))
			).toThrowError(forbidden);
		}
		const { job_type: _omitted, ...withoutType } = JOB;
		expect(() =>
			assertSafeFrame(encodeJsonCommand('print_job', { ...withoutType, file_size: 1000 }, 1))
		).toThrowError(forbidden);
		expect(() => assertSafeFrame(encodeJsonCommand('other', [{ job_type: 3 }], 1))).toThrowError(
			forbidden
		);
	});

	it('refuses data packets whose length does not match their header', () => {
		const good = encodeDataPacket(1, new Uint8Array(100));
		expect(() => assertSafeFrame(good.subarray(0, good.length - 1))).toThrowError(forbidden);
		expect(() => assertSafeFrame(text('cmd data EXTLEN=4\n\x01\x00\x00\x00'))).toThrowError(forbidden);
		expect(() => assertSafeFrame(encodeDataPacket(1, new Uint8Array(10209)))).toThrowError(forbidden);
	});

	it('leaves the registry\'s unverified calls to the registry gate, not to this denylist', () => {
		// These are blocked one layer up while their registry entries are 'unverified'
		// (see protocol.test.ts). The denylist is only the floor that can never be lifted,
		// so it must not swallow calls that may be enabled later.
		const later: Array<[string, unknown]> = [
			['cancel_job', [1]],
			['resume_printer', {}],
			['confirm_job', [1]],
			['clean', ['mint']],
			['clean_data', { delay_times: 20 }],
			['get_prop', ['big_data']],
			['device_status', {}]
		];
		for (const [method, params] of later) {
			expect(() => assertSafeFrame(encodeJsonCommand(method, params, 1))).not.toThrow();
		}
	});
});

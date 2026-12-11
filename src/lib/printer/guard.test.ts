import { describe, expect, it } from 'vitest';
import { bluetoothWireFormat } from './bluetooth';
import { BLUETOOTH, JOB } from './config';
import {
	DENIED_METHODS,
	DENYLIST,
	FIRMWARE_JOB_TYPE,
	assertNotDenylisted,
	assertSafeFrame,
	assertSafeLegacyFrames
} from './guard';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	INTERACTIVE,
	buildLegacyFileFrames,
	buildLegacyJsonFrame,
	deriveLegacyKey,
	encodeFrame,
	legacyRc4,
	type FrameFields
} from './hannto';
import { encodeDataPacket, encodeJsonCommand } from './protocol';
import { TEST_BLUETOOTH_MAC } from './test-utils';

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

	it('refuses JSON that is not exactly what JSON.stringify makes: duplicate keys, escapes, spacing', () => {
		for (const json of [
			// JSON.parse keeps the last key; a printer's parser may read the first.
			'{"method":"print_job","params":{"job_type":100,"job_type":0,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":1}',
			'{"method":"reboot","method":"mixed_status","params":{},"id":2}',
			'{"method":"mixed_status","params":{},"params":{"x":1},"id":3}',
			'{"method":"mixed_\\u0073tatus","params":{},"id":4}',
			'{"method": "mixed_status","params":{},"id":5}',
			'{"method":"mixed_status","params":{},"id":6} ',
			// Canonical, but read differently by a C parser: case-insensitive keys, cut at NUL.
			'{"method":"print_job","params":{"JOB_TYPE":100,"job_type":0,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":7}',
			'{"method":"print_job","params":{"Job_Type":100,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":8}',
			'{"method":"print_job","params":{"job_type\\u0000":100,"job_type":0,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":9}',
			'{"method":"re\\u0000boot","params":{},"id":10}',
			'{"method":"mixed_status","params":{"x":"\u00e9"},"id":11}'
		]) {
			expect(() => assertSafeFrame(text(`cmd json\n${json}`)), json).toThrowError(forbidden);
		}
		expect(() => assertSafeFrame(text('cmd json\n{"method":"mixed_status","params":{},"id":7}'))).not.toThrow();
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

describe('Bluetooth floor (legacy frames)', () => {
	const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
	const json = (method: string, params: unknown, id = 1) =>
		buildLegacyJsonFrame(JSON.stringify({ method, params, id }), key);
	const frame = (fields: Partial<FrameFields> & { plain?: string }) => {
		const { plain = '{"method":"mixed_status","params":{},"id":1}', ...rest } = fields;
		return encodeFrame({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.json,
			arcMsgSn: 0,
			msgSn: 1,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.legacyRc4,
			split: false,
			body: legacyRc4(key, text(plain)),
			...rest
		});
	};

	it('lets the allowlisted commands and image frames through, alone or batched', () => {
		const wire = bluetoothWireFormat(TEST_BLUETOOTH_MAC);
		for (const [method, params] of [
			['mixed_status', {}],
			['get_prop', ['device_info']],
			['print_job', { ...JOB, channel: BLUETOOTH.printJobChannel, file_size: 1000 }],
			['job_info', [7]]
		] as const) {
			expect(() => assertSafeLegacyFrames(wire.command(method, params, 9), key)).not.toThrow();
		}
		for (const write of wire.imageWrites(7, new Uint8Array(5000))) {
			expect(() => assertSafeLegacyFrames(write.bytes, key)).not.toThrow();
		}
	});

	it('applies the denylist and the job_type rule to the decrypted command', () => {
		for (const method of DENIED_METHODS) {
			expect(() => assertSafeLegacyFrames(json(method, {}), key)).toThrowError(forbidden);
		}
		expect(() =>
			assertSafeLegacyFrames(json('print_job', { ...JOB, job_type: FIRMWARE_JOB_TYPE, file_size: 1 }), key)
		).toThrowError(forbidden);
		expect(() => assertSafeLegacyFrames(json('set_prop', ['ota', 1]), key)).toThrowError(forbidden);
	});

	it('refuses commands that are not one-line JSON objects with a method and an id', () => {
		for (const plain of ['help', 'bt reset', '[1,2]', '{"params":{},"id":1}', '{"method":"mixed_status"}', '{"method":"a",\n"id":1}']) {
			expect(() => assertSafeLegacyFrames(frame({ plain }), key), plain).toThrowError(forbidden);
		}
	});

	it('refuses a command with a duplicate key, which the printer may read differently', () => {
		const plain =
			'{"method":"print_job","params":{"job_type":100,"job_type":0,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":1}';
		expect(() => assertSafeLegacyFrames(frame({ plain }), key)).toThrowError(forbidden);
	});

	it('refuses a command encrypted for another printer (it would not decrypt)', () => {
		const other = deriveLegacyKey('02:11:22:33:44:55');
		const foreign = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', other);
		expect(() => assertSafeLegacyFrames(foreign, key)).toThrowError(forbidden);
	});

	it('only sends legacy type 2, requests, on channels 1 and 2', () => {
		for (const fields of [
			{ encryption: ENCRYPTION.none },
			{ encryption: 5 }, // AES-ECB: the registration-gated path
			{ channel: 255 }, // DH handshake
			{ channel: 3 },
			{ channel: 4 },
			{ channel: 0 },
			{ interactive: INTERACTIVE.response },
			{ interactive: 16 },
			{ encoding: ENCODING.file },
			{ split: true },
			{ packageTotal: 2 },
			{ arcMsgSn: 5 }
		] as const) {
			expect(() => assertSafeLegacyFrames(frame(fields), key), JSON.stringify(fields)).toThrowError(forbidden);
		}
	});

	it('checks image frames: split flag, package numbers, body size', () => {
		const file = (fields: Partial<FrameFields>) =>
			frame({
				channel: CHANNEL.file,
				encoding: ENCODING.file,
				split: true,
				packageTotal: 3,
				packageNumber: 1,
				body: legacyRc4(key, new Uint8Array(100)),
				...fields
			});
		expect(() => assertSafeLegacyFrames(file({}), key)).not.toThrow();
		for (const fields of [
			{ split: false },
			{ packageNumber: 0 },
			{ packageNumber: 4 },
			{ body: new Uint8Array(4) },
			{ body: new Uint8Array(BLUETOOTH.fileChunkSize + 5) }
		]) {
			expect(() => assertSafeLegacyFrames(file(fields), key)).toThrowError(forbidden);
		}
		expect(buildLegacyFileFrames(1, new Uint8Array(2000), key).every((bytes) => {
			assertSafeLegacyFrames(bytes, key);
			return true;
		})).toBe(true);
	});

	it('refuses malformed bytes, leftovers, reserved bits and USB text', () => {
		const good = json('mixed_status', {});
		const badSum = good.slice();
		badSum[badSum.length - 2] ^= 1;
		const reserved = good.slice();
		reserved[2] = 1;
		reserved[reserved.length - 2] = (reserved[reserved.length - 2] + 1) & 0xff;
		for (const bytes of [
			new Uint8Array(0),
			badSum,
			reserved,
			good.subarray(0, 30),
			new Uint8Array([...good, 0x00]),
			encodeJsonCommand('mixed_status', {}, 1),
			text('help\n')
		]) {
			expect(() => assertSafeLegacyFrames(bytes, key)).toThrowError(forbidden);
		}
	});
});

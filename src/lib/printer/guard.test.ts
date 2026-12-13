import { describe, expect, it } from 'vitest';
import { legacyWireFormat, plainWireFormat } from './bluetooth';
import { BLUETOOTH, JOB } from './config';
import {
	DENIED_METHODS,
	DENYLIST,
	FIRMWARE_JOB_TYPE,
	IAP2_DEVICE_MESSAGES,
	assertNotDenylisted,
	assertSafeFrame,
	assertSafeBluetoothFrames,
	assertSafeIap2Packet,
	type Iap2FloorContext
} from './guard';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	INTERACTIVE,
	buildLegacyFileFrames,
	buildLegacyJsonFrame,
	buildPlainFileFrames,
	buildPlainJsonFrame,
	deriveLegacyKey,
	encodeFrame,
	legacyRc4,
	parseFrames,
	type FrameFields
} from './hannto';
import {
	IAP2_DETECT,
	LINK_CONTROL,
	MESSAGE,
	encodeControlMessage,
	encodeEaPayload,
	encodeLinkPacket,
	iap2Checksum,
	parseLinkPacket,
	startSessionParams,
	stopSessionParams,
	type Iap2Param
} from './iap2';
import { encodeDataPacket, encodeJsonCommand } from './protocol';
import { ACCESSORY_SYN, TEST_BLUETOOTH_MAC } from './test-utils';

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
		const wire = legacyWireFormat(TEST_BLUETOOTH_MAC);
		for (const [method, params] of [
			['mixed_status', {}],
			['get_prop', ['device_info']],
			['print_job', { ...JOB, channel: BLUETOOTH.printJobChannel, file_size: 1000 }],
			['job_info', [7]]
		] as const) {
			expect(() => assertSafeBluetoothFrames(wire.command(method, params, 9), key)).not.toThrow();
		}
		for (const write of wire.imageWrites(7, new Uint8Array(5000))) {
			expect(() => assertSafeBluetoothFrames(write.bytes, key)).not.toThrow();
		}
	});

	it('applies the denylist and the job_type rule to the decrypted command', () => {
		for (const method of DENIED_METHODS) {
			expect(() => assertSafeBluetoothFrames(json(method, {}), key)).toThrowError(forbidden);
		}
		expect(() =>
			assertSafeBluetoothFrames(json('print_job', { ...JOB, job_type: FIRMWARE_JOB_TYPE, file_size: 1 }), key)
		).toThrowError(forbidden);
		expect(() => assertSafeBluetoothFrames(json('set_prop', ['ota', 1]), key)).toThrowError(forbidden);
	});

	it('refuses commands that are not one-line JSON objects with a method and an id', () => {
		for (const plain of ['help', 'bt reset', '[1,2]', '{"params":{},"id":1}', '{"method":"mixed_status"}', '{"method":"a",\n"id":1}']) {
			expect(() => assertSafeBluetoothFrames(frame({ plain }), key), plain).toThrowError(forbidden);
		}
	});

	it('refuses a command with a duplicate key, which the printer may read differently', () => {
		const plain =
			'{"method":"print_job","params":{"job_type":100,"job_type":0,"media_size":1,"media_type":1,"copies":1,"channel":1,"file_size":9},"id":1}';
		expect(() => assertSafeBluetoothFrames(frame({ plain }), key)).toThrowError(forbidden);
	});

	it('refuses a command encrypted for another printer (it would not decrypt)', () => {
		const other = deriveLegacyKey('02:11:22:33:44:55');
		const foreign = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', other);
		expect(() => assertSafeBluetoothFrames(foreign, key)).toThrowError(forbidden);
	});

	it('only sends type 2 (or real plaintext, below), requests, on channels 1 and 2', () => {
		for (const fields of [
			// An encrypted body labelled plaintext is not JSON (and its arc_msg_sn is not its msg_sn).
			{ encryption: ENCRYPTION.none },
			{ encryption: ENCRYPTION.none, arcMsgSn: 1 },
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
			expect(() => assertSafeBluetoothFrames(frame(fields), key), JSON.stringify(fields)).toThrowError(forbidden);
		}
	});

	it('refuses every legacy frame when the address is not known (no key to read it with)', () => {
		expect(() => assertSafeBluetoothFrames(json('mixed_status', {}), null)).toThrowError(forbidden);
		const [image] = buildLegacyFileFrames(1, new Uint8Array(100), key);
		expect(() => assertSafeBluetoothFrames(image, null)).toThrowError(forbidden);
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
		expect(() => assertSafeBluetoothFrames(file({}), key)).not.toThrow();
		for (const fields of [
			{ split: false },
			{ packageNumber: 0 },
			{ packageNumber: 4 },
			{ body: new Uint8Array(4) },
			{ body: new Uint8Array(BLUETOOTH.legacyFileChunkSize + 5) },
			// The plaintext path's larger frames are not for this one.
			{ body: new Uint8Array(BLUETOOTH.plainFileChunkSize + 4) },
			// arc_msg_sn is 0 on every legacy frame, as Hannto's SDK sends it.
			{ arcMsgSn: 1, msgSn: 1 },
			{ encoding: ENCODING.json }
		]) {
			expect(() => assertSafeBluetoothFrames(file(fields), key)).toThrowError(forbidden);
		}
		expect(buildLegacyFileFrames(1, new Uint8Array(2000), key).every((bytes) => {
			assertSafeBluetoothFrames(bytes, key);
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
			expect(() => assertSafeBluetoothFrames(bytes, key)).toThrowError(forbidden);
		}
	});
});

describe('Bluetooth floor (plaintext frames)', () => {
	const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
	const json = (method: string, params: unknown, id = 1) =>
		buildPlainJsonFrame(JSON.stringify({ method, params, id }), id);
	const frame = (fields: Partial<FrameFields> & { plain?: string }) => {
		const { plain = '{"method":"mixed_status","params":{},"id":1}', ...rest } = fields;
		return encodeFrame({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.json,
			arcMsgSn: 1,
			msgSn: 1,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.none,
			split: false,
			body: text(plain),
			...rest
		});
	};

	it('lets the allowlisted commands and image frames through, with or without the address', () => {
		const wire = plainWireFormat();
		for (const [method, params] of [
			['mixed_status', {}],
			['get_prop', ['device_info']],
			['print_job', { ...JOB, channel: BLUETOOTH.printJobChannel, file_size: 1000 }],
			['job_info', [7]]
		] as const) {
			const bytes = wire.command(method, params, wire.nextId!());
			expect(() => assertSafeBluetoothFrames(bytes, null)).not.toThrow();
			expect(() => assertSafeBluetoothFrames(bytes, key)).not.toThrow();
		}
		for (const write of wire.imageWrites(7, new Uint8Array(5000))) {
			expect(() => assertSafeBluetoothFrames(write.bytes, null)).not.toThrow();
		}
		// One image frame alone: no split flag.
		expect(() => assertSafeBluetoothFrames(wire.imageWrites(7, new Uint8Array(10))[0].bytes, null)).not.toThrow();
	});

	it('checks each frame on its own, plaintext or legacy (keeping a link to one mode is the wires\' job)', () => {
		const plain = plainWireFormat();
		const probe = plain.command('get_prop', ['device_info'], plain.nextId!());
		const status = legacyWireFormat(TEST_BLUETOOTH_MAC).command('mixed_status', {}, 1234);
		expect(() => assertSafeBluetoothFrames(probe, key)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(status, key)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(new Uint8Array([...probe, ...status]), key)).not.toThrow();
		// Without the address, the legacy half cannot be read: refused.
		expect(() => assertSafeBluetoothFrames(new Uint8Array([...probe, ...status]), null)).toThrowError(forbidden);
	});

	it('applies the denylist and the job_type rule to the command, exactly as for legacy', () => {
		for (const method of DENIED_METHODS) {
			expect(() => assertSafeBluetoothFrames(json(method, {}), null), method).toThrowError(forbidden);
		}
		expect(() =>
			assertSafeBluetoothFrames(json('print_job', { ...JOB, job_type: FIRMWARE_JOB_TYPE, file_size: 1 }), null)
		).toThrowError(forbidden);
		expect(() => assertSafeBluetoothFrames(json('set_prop', ['ota', 1]), null)).toThrowError(forbidden);
		expect(() => assertSafeBluetoothFrames(json('print_job', { ...JOB, JOB_TYPE: 100, file_size: 1 }), null)).toThrowError(
			forbidden
		);
	});

	it('refuses bodies that are not exactly one canonical JSON object with a method and an id', () => {
		for (const plain of [
			'help',
			'bt reset',
			'[1,2]',
			'{"params":{},"id":1}',
			'{"method":"mixed_status"}',
			'{"method":"a",\n"id":1}',
			'{"method":"mixed_status","params":{},"id":1}\n',
			// A NUL terminator: the printer might read the text up to it, the floor cannot.
			'{"method":"mixed_status","params":{},"id":1}\u0000',
			'{"method":"reboot","method":"mixed_status","params":{},"id":1}',
			'{"method": "mixed_status","params":{},"id":1}',
			'cmd json\n{"method":"mixed_status","params":{},"id":1}'
		]) {
			expect(() => assertSafeBluetoothFrames(frame({ plain }), null), JSON.stringify(plain)).toThrowError(forbidden);
		}
	});

	it('requires arc_msg_sn to equal msg_sn on every plaintext frame', () => {
		expect(() => assertSafeBluetoothFrames(frame({ arcMsgSn: 9, msgSn: 9 }), null)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(frame({ arcMsgSn: 0xffffffff, msgSn: 0xffffffff }), null)).not.toThrow();
		for (const fields of [{ arcMsgSn: 0, msgSn: 1 }, { arcMsgSn: 2, msgSn: 1 }, { arcMsgSn: 1, msgSn: 0 }]) {
			expect(() => assertSafeBluetoothFrames(frame(fields), null), JSON.stringify(fields)).toThrowError(forbidden);
		}
		const [image] = buildPlainFileFrames(1, new Uint8Array(100), 5);
		const shifted = encodeFrame({ ...parseFrames(image)[0], arcMsgSn: 4 });
		expect(() => assertSafeBluetoothFrames(image, null)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(shifted, null)).toThrowError(forbidden);
	});

	it('only sends types 0 and 2, requests, on channels 1 and 2', () => {
		for (const fields of [
			{ encryption: 1 },
			{ encryption: 3 },
			{ encryption: 4 },
			{ encryption: 5 }, // AES-ECB: the DH-negotiated path
			{ encryption: 6 },
			{ encryption: 7 },
			{ channel: 255 }, // DH handshake
			{ channel: 3 },
			{ channel: 4 },
			{ channel: 0 },
			{ interactive: INTERACTIVE.response },
			{ interactive: 16 },
			{ encoding: ENCODING.file },
			{ split: true },
			{ packageTotal: 2 },
			{ packageNumber: 2 }
		] as const) {
			expect(() => assertSafeBluetoothFrames(frame(fields), key), JSON.stringify(fields)).toThrowError(forbidden);
		}
	});

	it('checks image frames: split flag only with several packages, package numbers, body size', () => {
		const file = (fields: Partial<FrameFields>) =>
			frame({
				channel: CHANNEL.file,
				encoding: ENCODING.file,
				split: true,
				packageTotal: 3,
				packageNumber: 1,
				body: new Uint8Array(100),
				...fields
			});
		expect(() => assertSafeBluetoothFrames(file({}), null)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(file({ body: new Uint8Array(BLUETOOTH.plainFileChunkSize + 4) }), null)).not.toThrow();
		expect(() => assertSafeBluetoothFrames(file({ split: false, packageTotal: 1 }), null)).not.toThrow();
		for (const fields of [
			{ split: false },
			{ split: true, packageTotal: 1 },
			{ packageNumber: 0 },
			{ packageNumber: 4 },
			{ body: new Uint8Array(4) },
			{ body: new Uint8Array(BLUETOOTH.plainFileChunkSize + 5) },
			{ encoding: ENCODING.json }
		]) {
			expect(() => assertSafeBluetoothFrames(file(fields), null), JSON.stringify({ ...fields, body: undefined })).toThrowError(
				forbidden
			);
		}
		const frames = buildPlainFileFrames(1, new Uint8Array(5000), 3);
		expect(() => frames.forEach((bytes) => assertSafeBluetoothFrames(bytes, null))).not.toThrow();
	});

	it('refuses malformed bytes, leftovers and reserved bits', () => {
		const good = json('mixed_status', {});
		const reserved = good.slice();
		reserved[2] = 1;
		reserved[reserved.length - 2] = (reserved[reserved.length - 2] + 1) & 0xff;
		const highBits = good.slice();
		highBits[19] |= 0x40;
		highBits[highBits.length - 2] = (highBits[highBits.length - 2] + 0x40) & 0xff;
		for (const bytes of [new Uint8Array(0), reserved, highBits, good.subarray(0, 30), new Uint8Array([...good, 0x00])]) {
			expect(() => assertSafeBluetoothFrames(bytes, null)).toThrowError(forbidden);
		}
	});
});

describe('a Bluetooth link limited to one path', () => {
	const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
	const json = '{"method":"mixed_status","params":{},"id":1}';
	const plain = buildPlainJsonFrame(json, 1);
	const legacy = buildLegacyJsonFrame(json, key, 1);

	it('legacy only (the iAP2 route): legacy frames under the key pass, plaintext ones never', () => {
		expect(() => assertSafeBluetoothFrames(legacy, key, 'legacy')).not.toThrow();
		expect(() => assertSafeBluetoothFrames(plain, key, 'legacy')).toThrow(forbidden);
		expect(() => assertSafeBluetoothFrames(Uint8Array.from([...legacy, ...plain]), key, 'legacy')).toThrow(forbidden);
		// Under another printer's key the body is not JSON: refused as before.
		expect(() => assertSafeBluetoothFrames(buildLegacyJsonFrame(json, deriveLegacyKey('02:11:22:33:44:55'), 1), key, 'legacy')).toThrow(
			forbidden
		);
	});

	it('file frames are opaque image data: their shape is checked, by path, but not their key', () => {
		const image = new Uint8Array(892 * 2 + 10).fill(0x5a);
		const legacyFiles = buildLegacyFileFrames(7, image, key);
		const plainFiles = buildPlainFileFrames(7, image, 2);
		// Under only 'legacy', legacy file frames pass; a plaintext (type-0) file frame never does.
		for (const frame of legacyFiles) expect(() => assertSafeBluetoothFrames(frame, key, 'legacy')).not.toThrow();
		for (const frame of plainFiles) expect(() => assertSafeBluetoothFrames(frame, key, 'legacy')).toThrow(forbidden);
		// Without a key, legacy file frames are refused like legacy commands.
		expect(() => assertSafeBluetoothFrames(legacyFiles[0], null)).toThrow(forbidden);
		expect(() => assertSafeBluetoothFrames(legacyFiles[0], null, 'legacy')).toThrow(forbidden);
		// Under only 'plaintext', the other way round.
		expect(() => assertSafeBluetoothFrames(plainFiles[0], null, 'plaintext')).not.toThrow();
		expect(() => assertSafeBluetoothFrames(legacyFiles[0], key, 'plaintext')).toThrow(forbidden);
		// Not key-checked: a legacy file frame made under another key passes (the image is opaque),
		// while its shape rules still hold (legacy file frames always split, arc_msg_sn 0).
		const otherKey = buildLegacyFileFrames(7, image, deriveLegacyKey('02:11:22:33:44:55'));
		expect(() => assertSafeBluetoothFrames(otherKey[0], key, 'legacy')).not.toThrow();
		const unsplit = encodeFrame({ ...parseFrames(legacyFiles[0])[0], split: false });
		expect(() => assertSafeBluetoothFrames(unsplit, key, 'legacy')).toThrow(forbidden);
		const numbered = encodeFrame({ ...parseFrames(legacyFiles[0])[0], arcMsgSn: 1 });
		expect(() => assertSafeBluetoothFrames(numbered, key, 'legacy')).toThrow(forbidden);
	});

	it('plaintext only refuses legacy; without a limit both pass, as before', () => {
		expect(() => assertSafeBluetoothFrames(legacy, key, 'plaintext')).toThrow(forbidden);
		expect(() => assertSafeBluetoothFrames(plain, key, 'plaintext')).not.toThrow();
		expect(() => assertSafeBluetoothFrames(Uint8Array.from([...legacy, ...plain]), key)).not.toThrow();
	});
});

describe('the iAP2 floor (macOS direct route)', () => {
	const synParams = parseLinkPacket(ACCESSORY_SYN).payload;
	/** During the External Accessory session, for protocol 5 (com.hannto.mint on the 1S). */
	const context: Iap2FloorContext = {
		synParams,
		controlSession: 10,
		eaSession: 12,
		maxPacketLength: 960,
		eaSessionId: 1,
		eaProtocolId: 5,
		eaStarted: true
	};
	/** Identified, session not started yet. */
	const identified: Iap2FloorContext = { ...context, eaStarted: false };
	const before: Iap2FloorContext = {
		synParams: null,
		controlSession: null,
		eaSession: null,
		maxPacketLength: null,
		eaSessionId: 1,
		eaProtocolId: null,
		eaStarted: false
	};
	const packet = (session: number, payload?: Uint8Array, control: number = LINK_CONTROL.ack) =>
		encodeLinkPacket({ control, psn: 0x2c, pan: 1, session, payload });
	const control = (id: number, params: Iap2Param[] = []) => packet(10, encodeControlMessage(id, params));
	const challenge = new Uint8Array(32);
	const pass = (bytes: Uint8Array, at = context) => expect(() => assertSafeIap2Packet(bytes, at)).not.toThrow();
	const refuse = (bytes: Uint8Array, at = context) => expect(() => assertSafeIap2Packet(bytes, at)).toThrow(forbidden);

	it('allows exactly the seven control messages the device side needs', () => {
		expect([...IAP2_DEVICE_MESSAGES.keys()].sort()).toEqual(
			[
				MESSAGE.requestAuthenticationCertificate,
				MESSAGE.requestAuthenticationChallengeResponse,
				MESSAGE.authenticationSucceeded,
				MESSAGE.startIdentification,
				MESSAGE.identificationAccepted,
				MESSAGE.startExternalAccessoryProtocolSession,
				MESSAGE.stopExternalAccessoryProtocolSession
			].sort()
		);
	});

	it('lets the link set-up through: the detect, and a SYN+ACK that echoes the printer’s parameters', () => {
		pass(IAP2_DETECT, before);
		pass(IAP2_DETECT);
		pass(encodeLinkPacket({ control: 0xc0, psn: 0x2b, pan: 0, session: 0, payload: synParams }));
	});

	it('lets bare ACKs, the allowlisted messages and the app’s own External Accessory data through', () => {
		pass(packet(0));
		pass(control(MESSAGE.requestAuthenticationCertificate));
		pass(control(MESSAGE.requestAuthenticationChallengeResponse, [[0, challenge]]));
		pass(control(MESSAGE.authenticationSucceeded));
		pass(control(MESSAGE.startIdentification));
		pass(control(MESSAGE.identificationAccepted));
		pass(control(MESSAGE.startExternalAccessoryProtocolSession, startSessionParams(5, 1)), identified);
		pass(control(MESSAGE.stopExternalAccessoryProtocolSession, stopSessionParams(1)));
		pass(packet(12, encodeEaPayload(1, Uint8Array.of(0x7e, 0x64))));
		pass(packet(12, encodeEaPayload(1, new Uint8Array(948))));
	});

	it('refuses a SYN+ACK before the printer proposed the link, or with anything but its parameters', () => {
		refuse(encodeLinkPacket({ control: 0xc0, psn: 0x2b, pan: 0, session: 0, payload: synParams }), before);
		const changed = synParams.slice();
		changed[1] = 8; // more packets in flight than the printer offered
		refuse(encodeLinkPacket({ control: 0xc0, psn: 0x2b, pan: 0, session: 0, payload: changed }));
		refuse(encodeLinkPacket({ control: 0xc0, psn: 0x2b, pan: 0, session: 10, payload: synParams }));
	});

	it.each([
		['SYN', LINK_CONTROL.syn],
		['RST', LINK_CONTROL.rst],
		['RST+ACK', LINK_CONTROL.rst | LINK_CONTROL.ack],
		['EAK', LINK_CONTROL.eak | LINK_CONTROL.ack],
		['SLP', LINK_CONTROL.slp | LINK_CONTROL.ack],
		['no flags', 0]
	])('refuses %s packets', (_name, flags) => {
		refuse(packet(0, undefined, flags));
		refuse(packet(12, encodeEaPayload(1, Uint8Array.of(1)), flags));
	});

	it.each([
		['AuthenticationFailed', MESSAGE.authenticationFailed, []],
		['IdentificationRejected', MESSAGE.identificationRejected, []],
		['the accessory’s own AuthenticationCertificate', MESSAGE.authenticationCertificate, [[0, new Uint8Array(8)]]],
		['RequestAppLaunch', 0xea02, []],
		['StartPowerUpdates', 0xae00, []],
		['an unknown message', 0x4e01, []]
	] as [string, number, Iap2Param[]][])('refuses %s', (_name, id, params) => {
		refuse(control(id, params));
	});

	it('refuses allowlisted messages with other parameters', () => {
		refuse(control(MESSAGE.requestAuthenticationCertificate, [[0, Uint8Array.of(1)]]));
		refuse(control(MESSAGE.requestAuthenticationChallengeResponse, [[0, new Uint8Array(16)]]));
		refuse(control(MESSAGE.requestAuthenticationChallengeResponse, [[1, challenge]]));
		refuse(control(MESSAGE.requestAuthenticationChallengeResponse, [[0, challenge], [1, Uint8Array.of(0)]]));
		refuse(control(MESSAGE.startExternalAccessoryProtocolSession, startSessionParams(5, 2)), identified);
		refuse(control(MESSAGE.startExternalAccessoryProtocolSession, [...startSessionParams(5, 1)].reverse()), identified);
		refuse(control(MESSAGE.stopExternalAccessoryProtocolSession, stopSessionParams(2)));
		// Trailing bytes hidden inside an otherwise valid message.
		const message = encodeControlMessage(MESSAGE.startIdentification);
		const padded = Uint8Array.from([...message, 0, 0]);
		padded[3] = padded.length;
		refuse(packet(10, padded));
	});

	it('starts only the protocol identified as com.hannto.mint, once, and only after identification', () => {
		const start = (protocol: number) => control(MESSAGE.startExternalAccessoryProtocolSession, startSessionParams(protocol, 1));
		pass(start(5), identified);
		refuse(start(6), identified);
		refuse(start(5), { ...identified, eaProtocolId: null });
		refuse(start(5), context); // already started
	});

	it('sends External Accessory data and the stop only while the session is started', () => {
		refuse(packet(12, encodeEaPayload(1, Uint8Array.of(0x7e, 0x64))), identified);
		refuse(control(MESSAGE.stopExternalAccessoryProtocolSession, stopSessionParams(1)), identified);
		pass(packet(12, encodeEaPayload(1, Uint8Array.of(0x7e, 0x64))), context);
	});

	it('refuses two control messages in one packet, and anything that is not one', () => {
		const one = encodeControlMessage(MESSAGE.startIdentification);
		refuse(packet(10, Uint8Array.from([...one, ...one])));
		refuse(packet(10, Uint8Array.of(1, 2, 3, 4, 5, 6)));
	});

	it('refuses data on other sessions, for another External Accessory session, or without data', () => {
		refuse(packet(11, Uint8Array.of(1, 2, 3)));
		refuse(packet(12, encodeEaPayload(2, Uint8Array.of(0x7e))));
		refuse(packet(12, encodeEaPayload(1, new Uint8Array(0))));
		refuse(packet(0, encodeEaPayload(1, Uint8Array.of(0x7e))));
		refuse(packet(3, Uint8Array.of(1)));
	});

	it('refuses data before the link is set up, and packets longer than the printer takes', () => {
		refuse(control(MESSAGE.startIdentification), before);
		refuse(packet(12, encodeEaPayload(1, new Uint8Array(949))));
		refuse(packet(0), before);
	});

	it('refuses malformed writes: bad checksums, truncated, two packets, raw bytes', () => {
		const good = packet(12, encodeEaPayload(1, Uint8Array.of(0x7e, 0x64)));
		const header = good.slice();
		header[8] = (header[8] + 1) & 0xff;
		const body = good.slice();
		body[body.length - 1] ^= 1;
		refuse(header);
		refuse(body);
		refuse(good.subarray(0, good.length - 1));
		refuse(Uint8Array.from([...good, ...packet(0)]));
		refuse(Uint8Array.from([...IAP2_DETECT, 0]));
		refuse(text('cmd json\n{"method":"mixed_status","params":{},"id":1}'));
		refuse(buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1));
		const bareHeader = packet(0);
		bareHeader[8] = iap2Checksum(bareHeader, 0, 8);
		pass(bareHeader);
	});
});

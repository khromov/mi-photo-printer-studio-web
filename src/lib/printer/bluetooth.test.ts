/**
 * PrinterClient over the Bluetooth wires, against the fake printer in Bluetooth mode: legacy
 * (type-2 frames both ways) and plaintext (type 0, a printer added to Mi Home), each on a link
 * of its own, since the printer fixes a link's mode with its first frame. Nothing here touches
 * a real port. The address is the made-up TEST_BLUETOOTH_MAC.
 */
import { describe, expect, it } from 'vitest';
import { NOT_ACTIVATED_CODE, isNotActivatedRefusal, legacyWireFormat, plainWireFormat } from './bluetooth';
import { BLUETOOTH, JOB } from './config';
import { PrinterError, isPrinterError } from './errors';
import { assertSafeBluetoothFrames } from './guard';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	FrameReader,
	INTERACTIVE,
	buildLegacyJsonFrame,
	buildPlainJsonFrame,
	decodeLegacyResponse,
	deriveLegacyKey,
	encodeFrame,
	parseFrames
} from './hannto';
import { PrinterClient, type WireFormat } from './protocol';
import type { Transport } from './transport';
import { FakePrinter, SAMPLE_DEVICE_INFO, SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from './test-utils';
import type { WireLogEntry } from './types';

const OTHER_MAC = '02:11:22:33:44:55';
const FAST = { rpcMs: 300, jobInfoMs: 300, pollIntervalMs: 5, writeMs: 1000 };

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

/** Deliver `bytes` from the printer right after it takes the next write, before any reply. */
function injectAfterNextSend(printer: FakePrinter, bytes: Uint8Array): void {
	const send = printer.send.bind(printer);
	printer.send = async (data) => {
		printer.send = send;
		await send(data);
		printer.inject(bytes);
	};
}

function setup(
	options: ConstructorParameters<typeof FakePrinter>[0] = {},
	clientMac = TEST_BLUETOOTH_MAC
) {
	const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, ...options });
	const log: WireLogEntry[] = [];
	const client = new PrinterClient(printer, {
		wire: legacyWireFormat(clientMac),
		timing: FAST,
		firstId: 1,
		log: (entry) => log.push(entry)
	});
	return { printer, client, log };
}

describe('PrinterClient over Bluetooth', () => {
	it('sends mixed_status as one type-2 frame on channel 1 and reads the type-2 reply', async () => {
		const { printer, client } = setup();
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);

		expect(printer.frames).toHaveLength(1);
		const [frame] = parseFrames(printer.frames[0]);
		expect(frame).toMatchObject({
			channel: CHANNEL.json,
			encryption: ENCRYPTION.legacyRc4,
			msgSn: 1,
			packageTotal: 1,
			packageNumber: 1,
			split: false
		});
		expect(printer.commands).toEqual([{ method: 'mixed_status', params: {}, id: 1 }]);
	});

	it('numbers frames, correlates ids, and reads the other verified commands', async () => {
		const { printer, client } = setup();
		await client.getStatus();
		await expect(client.getDeviceInfo()).resolves.toEqual({ ...SAMPLE_DEVICE_INFO, mac: TEST_BLUETOOTH_MAC });
		await client.refreshSettings();
		const ids = printer.commands.map((command) => command.id);
		expect(ids.length).toBeGreaterThan(2);
		expect(ids).toEqual(ids.map((_, i) => i + 1));
		expect(printer.frames.map((bytes) => parseFrames(bytes)[0].msgSn)).toEqual(ids);
		expect(printer.commands.map((command) => command.method)).toContain('device_status');
		expect(client.settingValues()).not.toEqual({});
	});

	it('reassembles replies that arrive a few bytes at a time', async () => {
		const { client } = setup({ fragmentBytes: 5 });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
	});

	it('skips junk on the line and notes it in the log', async () => {
		const { printer, client, log } = setup({ replyDelayMs: 10 });
		const pending = client.getStatus();
		printer.inject(Uint8Array.of(0x00, 0x7e, 0x01, 0x41));
		await expect(pending).resolves.toEqual(SAMPLE_STATUS);
		expect(log.some((entry) => entry.dir === 'note' && /skipped/.test(entry.text))).toBe(true);
	});

	it('fails at once on event.rpt_err instead of waiting for the timeout', async () => {
		const { client } = setup({ errorEventMethods: ['mixed_status'] });
		const started = Date.now();
		const error = await client.getStatus().catch((e: unknown) => e);
		expect(isPrinterError(error, 'rpc')).toBe(true);
		expect(String((error as Error).message)).toMatch(/-8201.*json parse error/);
		expect(Date.now() - started).toBeLessThan(FAST.rpcMs);
	});

	it('with the wrong address, fails at once and says to check the address', async () => {
		// The printer cannot decrypt the command and refuses it with a plaintext -8201 (seen live).
		const { printer, client } = setup({}, OTHER_MAC);
		const started = Date.now();
		const error = await client.getStatus().catch((e: unknown) => e);
		expect(isPrinterError(error, 'rpc')).toBe(true);
		expect((error as Error).message).toMatch(/-8201.*check the address/);
		expect(Date.now() - started).toBeLessThan(FAST.rpcMs);
		expect(printer.commands).toEqual([]);
	});

	it('fails at once on a first reply that does not decrypt, and says to check the address', async () => {
		const { printer, client, log } = setup({ silentMethods: ['mixed_status'] });
		injectAfterNextSend(
			printer,
			encodeFrame({
				channel: CHANNEL.json,
				interactive: INTERACTIVE.response,
				encoding: ENCODING.json,
				arcMsgSn: 0,
				msgSn: 0,
				packageTotal: 1,
				packageNumber: 1,
				encryption: ENCRYPTION.legacyRc4,
				split: false,
				body: Uint8Array.from({ length: 40 }, (_, i) => (i * 97 + 13) & 0xff)
			})
		);
		const error = await client.getStatus().catch((e: unknown) => e);
		expect(isPrinterError(error, 'unexpected-reply')).toBe(true);
		expect((error as Error).message).toMatch(/could not be decrypted.*Check the Bluetooth address/);
		expect(log.some((entry) => /unreadable frame/.test(entry.text))).toBe(true);
	});

	it('reads events the printer sends in plain text inside a type-2 frame (seen live mid-print)', async () => {
		const { printer, client, log } = setup({ replyDelayMs: 20 });
		const plain = '{"method":"event.job_state","params":{"job_id":10,"job_state":"printing"}}';
		const pending = client.getStatus();
		printer.inject(
			encodeFrame({
				channel: CHANNEL.json,
				interactive: 7,
				encoding: 3,
				arcMsgSn: 0,
				msgSn: 0x43,
				packageTotal: 1,
				packageNumber: 1,
				encryption: ENCRYPTION.legacyRc4,
				split: false,
				body: new TextEncoder().encode(plain)
			})
		);
		await expect(pending).resolves.toEqual(SAMPLE_STATUS);
		expect(log.some((entry) => entry.dir === 'rx' && entry.text.includes('event.job_state'))).toBe(true);
		expect(log.some((entry) => /unreadable/.test(entry.text))).toBe(false);
	});

	it('once a frame has decrypted, a stray unreadable one is only noted, never fatal', async () => {
		const { printer, client, log } = setup({ replyDelayMs: 20 });
		await client.getStatus(); // proves the key
		const pending = client.getStatus();
		printer.inject(
			encodeFrame({
				channel: CHANNEL.json,
				interactive: 7,
				encoding: 3,
				arcMsgSn: 0,
				msgSn: 0,
				packageTotal: 1,
				packageNumber: 1,
				encryption: ENCRYPTION.legacyRc4,
				split: false,
				body: Uint8Array.from({ length: 40 }, (_, i) => (i * 97 + 13) & 0xff)
			})
		);
		await expect(pending).resolves.toEqual(SAMPLE_STATUS);
		expect(log.some((entry) => entry.dir === 'note' && /unreadable frame/.test(entry.text))).toBe(true);
	});

	it('fails the job with the error the printer reports between two job_info polls', async () => {
		const { printer, client } = setup({ jobStates: ['printing'] });
		let injected = false;
		const result = client.print(jpeg(3000), (progress) => {
			if (progress.phase === 'printing' && !injected) {
				injected = true;
				// Lands in the pause between polls, where it used to be dropped as late data.
				printer.inject(
					printer.bluetoothFrame('{"method":"event.rpt_err","params":{"code":-8005,"message":"transfer error"}}')
				);
			}
		});
		await expect(result).rejects.toMatchObject({ code: 'job-failed', message: expect.stringMatching(/while printing/) });
	});

	it('fails the job with an error report that arrives in the same read as a job_info reply', async () => {
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, jobStates: ['printing'] });
		let prefix: Uint8Array | null = null;
		// Glue the error frame in front of the next chunk the printer sends: one read, two frames.
		const joined: Transport = {
			send: (data) => printer.send(data),
			close: () => printer.close(),
			start: (onData, onClose) =>
				printer.start((chunk) => {
					const head = prefix;
					prefix = null;
					onData(head ? Uint8Array.from([...head, ...chunk]) : chunk);
				}, onClose)
		};
		const client = new PrinterClient(joined, { wire: legacyWireFormat(TEST_BLUETOOTH_MAC), timing: FAST, firstId: 1 });
		const result = client.print(jpeg(3000), (progress) => {
			if (progress.phase === 'printing' && !prefix) {
				prefix = printer.bluetoothFrame('{"method":"event.rpt_err","params":{"code":-7104,"message":"jam"}}');
			}
		});
		await expect(result).rejects.toMatchObject({ code: 'job-failed', message: expect.stringMatching(/-7104|while printing/) });
	});

	it('times out on silence', async () => {
		const { client } = setup({ silentMethods: ['mixed_status'] });
		await expect(client.getStatus()).rejects.toMatchObject({ code: 'timeout' });
	});

	it('keeps the allowlist: unverified settings and unknown methods never reach the printer', async () => {
		const { printer, client } = setup();
		await expect(client.writeSetting('confirm_job', 1)).rejects.toMatchObject({ code: 'unverified' });
		await expect(client.writeSetting('no_such_setting', 1)).rejects.toMatchObject({ code: 'forbidden' });
		await expect(client.writeSetting('cancel_job', null)).rejects.toMatchObject({ code: 'forbidden' });
		expect(printer.frames).toHaveLength(0);
	});
});

describe('Bluetooth pacing', () => {
	/** The fake printer, but writes number `stallFrom` onwards are held for `holdMs` (or forever). */
	function slowPrinter(stallFrom: number, holdMs: number | null) {
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC });
		let writes = 0;
		const send = printer.send.bind(printer);
		printer.send = async (data) => {
			writes++;
			if (writes >= stallFrom) {
				if (holdMs === null) return new Promise<void>(() => {});
				await new Promise((resolve) => setTimeout(resolve, holdMs));
			}
			return send(data);
		};
		return printer;
	}

	it('gives Bluetooth writes their own, longer timeout than USB', () => {
		expect(legacyWireFormat(TEST_BLUETOOTH_MAC).writeTimeoutMs).toBe(BLUETOOTH.writeTimeoutMs);
		expect(BLUETOOTH.writeTimeoutMs).toBeGreaterThan(10000);
	});

	it('uses the wire format timeout for a write the printer never takes', async () => {
		const printer = slowPrinter(4, null);
		const client = new PrinterClient(printer, {
			wire: { ...legacyWireFormat(TEST_BLUETOOTH_MAC), writeTimeoutMs: 80 },
			timing: { ...FAST, writeMs: 60000 },
			firstId: 1
		});
		const error = await client.print(jpeg(20000)).catch((e: unknown) => e);
		expect(isPrinterError(error, 'timeout')).toBe(true);
		expect((error as Error).message).toMatch(/did not accept data within 0\.1 s/);
	});

	it('notes image writes that wait for the printer, and carries on', async () => {
		// Writes 1 and 2 are mixed_status and print_job; image writes start at 3.
		const printer = slowPrinter(3, 60);
		const log: WireLogEntry[] = [];
		const client = new PrinterClient(printer, {
			wire: legacyWireFormat(TEST_BLUETOOTH_MAC),
			timing: { ...FAST, slowWriteNoteMs: 40, ackSettleMs: 5 },
			firstId: 1,
			log: (entry) => log.push(entry)
		});
		await expect(client.print(jpeg(5000))).resolves.toMatchObject({ jobState: 'finished' });
		expect(log.some((e) => e.dir === 'note' && /chunk \d+\/\d+ waited 0\.\d s for the printer/.test(e.text))).toBe(true);
	});
});

describe('printing over Bluetooth', () => {
	it('checks idle, creates the job with the Bluetooth channel, streams file frames, polls job_info', async () => {
		const { printer, client } = setup({ jobId: 42, jobStates: ['printing', 'finished'] });
		const image = jpeg(5000);
		const progress: number[] = [];
		const result = await client.print(image, (p) => {
			if (p.phase === 'sending') progress.push(p.bytesSent);
		});

		const methods = printer.commands.map((command) => command.method);
		expect(methods.slice(0, 2)).toEqual(['mixed_status', 'print_job']);
		expect(methods.filter((method) => method === 'job_info').length).toBeGreaterThanOrEqual(2);
		expect(printer.commands[1].params).toEqual({
			...JOB,
			channel: BLUETOOTH.printJobChannel,
			file_size: 5000
		});

		const frames = printer.fileFrames;
		const total = Math.ceil(5000 / BLUETOOTH.legacyFileChunkSize);
		expect(frames).toHaveLength(total);
		frames.forEach(({ frame, jobId }, i) => {
			expect(jobId).toBe(42);
			expect(frame).toMatchObject({ channel: CHANNEL.file, split: true, packageNumber: i + 1, packageTotal: total });
		});
		expect(printer.receivedImage).toEqual(image);

		// Frames go out a few per write.
		const writes = Math.ceil(total / BLUETOOTH.framesPerWrite);
		expect(result).toMatchObject({ jobId: 42, jobState: 'finished', bytes: 5000, chunks: writes });
		expect(progress.at(-1)).toBe(5000);
	});

	it('does not create a job unless the printer is idle with error 0', async () => {
		const { printer, client } = setup({ status: { ...SAMPLE_STATUS, category: 'printing' } });
		await expect(client.print(jpeg(100))).rejects.toMatchObject({ code: 'not-ready' });
		expect(printer.commands.map((command) => command.method)).toEqual(['mixed_status']);
		expect(printer.fileFrames).toHaveLength(0);
	});

	it('keeps the print going when the printer refuses Resume pressed under it', async () => {
		// The refusal is the Resume's answer, not the job's: it must not end the print.
		const { printer, client } = setup({
			jobStates: [...Array<string>(8).fill('pending'), 'printing', 'finished'],
			errorEventMethods: ['resume_printer']
		});
		let pressed: Promise<unknown> | null = null;
		const result = client.print(jpeg(3000), (progress) => {
			if (progress.phase === 'printing' && progress.jobState === 'pending' && !pressed) {
				pressed = client.writeSetting('resume_printer', null);
				pressed.catch(() => {});
			}
		});
		await expect(result).resolves.toMatchObject({ jobState: 'finished' });
		await expect(pressed).rejects.toMatchObject({ code: 'rpc', message: expect.stringMatching(/resume_printer/) });
		expect(printer.commands.map((command) => command.method)).toContain('resume_printer');
	});

	it('keeps a jam the printer reports while a Resume waits: it is the job\'s error too', async () => {
		const { printer, client } = setup({
			jobStates: Array<string>(50).fill('pending'),
			silentMethods: ['resume_printer']
		});
		let pressed: Promise<unknown> | null = null;
		const result = client.print(jpeg(3000), (progress) => {
			if (progress.phase === 'printing' && progress.jobState === 'pending' && !pressed) {
				// No answer to the Resume; the printer reports a paper jam instead.
				injectAfterNextSend(
					printer,
					printer.bluetoothFrame('{"method":"event.rpt_err","params":{"code":-7104,"message":"jam"}}')
				);
				pressed = client.writeSetting('resume_printer', null);
				pressed.catch(() => {});
			}
		});
		await expect(result).rejects.toMatchObject({ code: 'job-failed', message: expect.stringMatching(/-7104|jam/i) });
		await expect(pressed).rejects.toMatchObject({ code: 'rpc', message: expect.stringMatching(/resume_printer/) });
	});

	it('stops the transfer at the first error report and cancels nothing', async () => {
		const { printer, client } = setup({ errorEventAfterFileFrames: 3 });
		const error = await client.print(jpeg(20000)).catch((e: unknown) => e);
		expect(isPrinterError(error, 'rpc')).toBe(true);
		expect((error as Error).message).toMatch(/-8005.*nothing was cancelled/);
		expect(printer.fileFrames.length).toBeLessThan(Math.ceil(20000 / BLUETOOTH.legacyFileChunkSize));
		const methods = printer.commands.map((command) => command.method);
		expect(methods).not.toContain('cancel_job');
		expect(methods).not.toContain('resume_printer');
	});
});

describe('PrinterClient over Bluetooth plaintext (a printer added to Mi Home)', () => {
	function plainSetup(options: ConstructorParameters<typeof FakePrinter>[0] = {}) {
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, activated: true, ...options });
		const log: WireLogEntry[] = [];
		const client = new PrinterClient(printer, {
			wire: plainWireFormat(),
			timing: FAST,
			firstId: 5000,
			log: (entry) => log.push(entry)
		});
		return { printer, client, log };
	}

	it('sends device_info as one type-0 frame whose id, msg_sn and arc_msg_sn are all 1', async () => {
		const { printer, client, log } = plainSetup();
		await expect(client.getDeviceInfo()).resolves.toEqual({ ...SAMPLE_DEVICE_INFO, mac: TEST_BLUETOOTH_MAC });
		expect(printer.commands).toEqual([{ method: 'get_prop', params: ['device_info'], id: 1 }]);
		expect(printer.bluetoothFrames[0]).toMatchObject({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.json,
			encryption: ENCRYPTION.none,
			arcMsgSn: 1,
			msgSn: 1,
			packageTotal: 1,
			packageNumber: 1,
			split: false
		});
		expect(new TextDecoder().decode(printer.bluetoothFrames[0].body)).toBe(
			'{"method":"get_prop","params":["device_info"],"id":1}'
		);
		expect(log.some((entry) => entry.dir === 'tx' && entry.text.startsWith('bt plain {"method":"get_prop"'))).toBe(true);
	});

	it('numbers every request with one running sequence, used as the JSON id too', async () => {
		const { printer, client } = plainSetup();
		await client.getDeviceInfo();
		await client.getStatus();
		await client.refreshSettings();
		const ids = printer.commands.map((command) => command.id);
		expect(ids).toEqual(ids.map((_, i) => i + 1));
		expect(printer.bluetoothFrames.map((frame) => [frame.arcMsgSn, frame.msgSn])).toEqual(ids.map((id) => [id, id]));
	});

	it('reads replies that end in NUL bytes, and replies in pieces', async () => {
		await expect(plainSetup({ nulTerminatedReplies: true }).client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		await expect(plainSetup({ fragmentBytes: 7 }).client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
	});

	it('only notes a frame it cannot read (no address to blame): the request times out', async () => {
		const { printer, client, log } = plainSetup({ silentMethods: ['mixed_status'] });
		const pending = client.getStatus();
		// Something encrypted (an AES type), which this path cannot read.
		printer.inject(
			encodeFrame({
				channel: CHANNEL.json,
				interactive: INTERACTIVE.response,
				encoding: ENCODING.json,
				arcMsgSn: 1,
				msgSn: 1,
				packageTotal: 1,
				packageNumber: 1,
				encryption: 5,
				split: false,
				body: Uint8Array.from({ length: 32 }, (_, i) => (i * 97 + 13) & 0xff)
			})
		);
		await expect(pending).rejects.toMatchObject({ code: 'timeout' });
		expect(log.some((entry) => entry.dir === 'note' && /unreadable frame.*encryption 5/.test(entry.text))).toBe(true);
	});

	it('prints: 988-byte chunks, the sequence running on through the file frames, three per write', async () => {
		const { printer, client } = plainSetup({ jobId: 14, jobStates: ['printing', 'finished'] });
		const image = jpeg(10000);
		const result = await client.print(image);

		const methods = printer.commands.map((command) => command.method);
		expect(methods.slice(0, 2)).toEqual(['mixed_status', 'print_job']);
		expect(printer.commands[1]).toMatchObject({
			params: { ...JOB, channel: BLUETOOTH.printJobChannel, file_size: 10000 },
			id: 2
		});

		const total = Math.ceil(10000 / BLUETOOTH.plainFileChunkSize);
		expect(total).toBe(11);
		const frames = printer.fileFrames;
		expect(frames).toHaveLength(total);
		frames.forEach(({ frame, jobId, payload }, i) => {
			expect(jobId).toBe(14);
			expect(frame).toMatchObject({
				channel: CHANNEL.file,
				interactive: INTERACTIVE.request,
				encoding: ENCODING.file,
				encryption: ENCRYPTION.none,
				split: true,
				packageTotal: total,
				packageNumber: i + 1,
				// mixed_status was 1, print_job 2: the file frames take 3..13.
				msgSn: 3 + i,
				arcMsgSn: 3 + i
			});
			expect(payload.length).toBe(i < total - 1 ? 988 : 10000 - 988 * (total - 1));
			expect(frame.body.length).toBe(payload.length + 4);
		});
		expect(printer.receivedImage).toEqual(image);

		// job_info carries on after the last file frame.
		const polls = printer.commands.filter((command) => command.method === 'job_info');
		expect(polls[0]).toMatchObject({ params: [14], id: 3 + total });

		// Three frames to a write; the writes are exactly what the floor lets through.
		const writes = printer.frames.filter((bytes) => parseFrames(bytes)[0].channel === CHANNEL.file);
		expect(writes.map((bytes) => parseFrames(bytes).length)).toEqual([3, 3, 3, 2]);
		expect(result).toMatchObject({ jobId: 14, jobState: 'finished', bytes: 10000, chunks: 4 });
		for (const bytes of printer.frames) expect(() => assertSafeBluetoothFrames(bytes, null)).not.toThrow();
	});

	it('handles job_info answered as a list, the way the 1S answers it', async () => {
		const { printer, client } = plainSetup({ jobId: 3, jobStates: ['downloading', 'printing', 'finished'] });
		const states: Array<string | null> = [];
		await client.print(jpeg(500), (progress) => {
			if (progress.phase === 'printing') states.push(progress.jobState);
		});
		expect(states).toEqual(['downloading', 'printing', 'finished']);
		// A one-frame image: no split flag.
		expect(printer.fileFrames).toHaveLength(1);
		expect(printer.fileFrames[0].frame.split).toBe(false);
	});

	it('stops the transfer at the first error report and cancels nothing', async () => {
		const { printer, client } = plainSetup({ errorEventAfterFileFrames: 3 });
		const error = await client.print(jpeg(20000)).catch((e: unknown) => e);
		expect((error as Error).message).toMatch(/-8005.*nothing was cancelled/);
		expect(printer.commands.map((command) => command.method)).not.toContain('cancel_job');
	});
});

describe('one mode per link: plaintext and legacy never share one', () => {
	const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
	const plainStatus = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1);
	const plainDeviceInfo = buildPlainJsonFrame('{"method":"get_prop","params":["device_info"],"id":2}', 2);
	const legacyStatus = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":3}', key, 1);
	const wrongKeyStatus = buildLegacyJsonFrame(
		'{"method":"mixed_status","params":{},"id":4}',
		deriveLegacyKey(OTHER_MAC),
		1
	);

	/** Send `frames` to one fake connection, in order; what came back to each, and how. */
	async function exchange(printer: FakePrinter, frames: Uint8Array<ArrayBuffer>[]) {
		const reader = new FrameReader();
		const answers: Array<{ encryption: number; json: Record<string, unknown> }> = [];
		printer.start(
			(chunk) => {
				for (const event of reader.push(chunk)) {
					if (event.kind !== 'frame') continue;
					const body = decodeLegacyResponse(event.frame, key);
					answers.push({ encryption: event.frame.encryption, json: JSON.parse(new TextDecoder().decode(body)) });
				}
			},
			() => {}
		);
		const out: Array<'answered' | 'refused' | 'silent'> = [];
		for (const frame of frames) {
			const before = answers.length;
			await printer.send(frame);
			const answer = answers[before];
			if (!answer) out.push('silent');
			else if (answer.json.method === 'event.rpt_err') {
				// Every refusal, whatever the mode or the reason, is a plaintext -8201.
				expect(answer).toMatchObject({ encryption: ENCRYPTION.none, json: { params: { code: -8201 } } });
				out.push('refused');
			} else out.push('answered');
		}
		return out;
	}

	it('the fake printer locks each link to the mode of its first frame, as the 1S does', async () => {
		const activated = () => new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, activated: true });
		// Seen live on a 1S added to Mi Home, one fresh link each:
		expect(await exchange(activated(), [plainStatus, legacyStatus, plainStatus])).toEqual([
			'answered',
			'refused',
			'answered'
		]);
		expect(await exchange(activated(), [wrongKeyStatus, plainStatus, legacyStatus, plainDeviceInfo])).toEqual([
			'refused',
			'refused',
			'answered',
			'refused'
		]);
		// Nothing carries over to the next link.
		expect(await exchange(activated(), [plainStatus])).toEqual(['answered']);
		// Not added to Mi Home: plaintext is refused, and it still claims the link.
		const unactivated = () => new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC });
		expect(await exchange(unactivated(), [plainDeviceInfo, legacyStatus])).toEqual(['refused', 'refused']);
		expect(await exchange(unactivated(), [legacyStatus, plainStatus])).toEqual(['answered', 'refused']);
	});

	/** The fallback this app used to have: legacy on the link the plaintext probe used. */
	function sameLinkSwitch(): WireFormat & { toLegacy(): void } {
		let current = plainWireFormat();
		return {
			link: 'bluetooth',
			errorEvents: true,
			get job() {
				return current.job;
			},
			get commandLabel() {
				return current.commandLabel;
			},
			get nextId() {
				return current.nextId;
			},
			command: (method, params, id) => current.command(method, params, id),
			receive: (chunk) => current.receive(chunk),
			imageWrites: (jobId, jpeg) => current.imageWrites(jobId, jpeg),
			toLegacy: () => (current = legacyWireFormat(TEST_BLUETOOTH_MAC))
		};
	}

	for (const silentToPlaintext of [false, true]) {
		const how = silentToPlaintext ? 'a silent probe' : 'a -8201 to the probe';

		it(`after ${how}, legacy on the same link is refused; a fresh link in legacy works`, async () => {
			const options = { bluetoothMac: TEST_BLUETOOTH_MAC, silentToPlaintext };
			const wire = sameLinkSwitch();
			const sameLink = new PrinterClient(new FakePrinter(options), { wire, timing: FAST });
			const probe = await sameLink.getDeviceInfo().catch((e: unknown) => e);
			expect(isPrinterError(probe, silentToPlaintext ? 'timeout' : 'rpc')).toBe(true);
			wire.toLegacy();
			const refused = await sameLink.getStatus().catch((e: unknown) => e);
			expect(isNotActivatedRefusal(refused)).toBe(true);

			const fresh = new PrinterClient(new FakePrinter(options), { wire: legacyWireFormat(TEST_BLUETOOTH_MAC), timing: FAST });
			await expect(fresh.getStatus()).resolves.toEqual(SAMPLE_STATUS);
			await expect(fresh.print(jpeg(3000))).resolves.toMatchObject({ jobState: 'finished' });
		});
	}

	it('an unactivated printer refuses the plaintext probe at once, readably', async () => {
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC });
		const client = new PrinterClient(printer, { wire: plainWireFormat(), timing: FAST });
		const started = Date.now();
		expect(isNotActivatedRefusal(await client.getDeviceInfo().catch((e: unknown) => e))).toBe(true);
		expect(Date.now() - started).toBeLessThan(FAST.rpcMs);
		expect(printer.commands).toEqual([]); // the printer did not take it
	});

	it('tells the -8201 refusal apart from every other failure', () => {
		const event = (code: number) => ({ method: 'event.rpt_err', params: { code, message: 'x' } });
		expect(NOT_ACTIVATED_CODE).toBe(-8201);
		expect(isNotActivatedRefusal(new PrinterError('rpc', 'rejected', event(-8201)))).toBe(true);
		expect(isNotActivatedRefusal(new PrinterError('rpc', 'rejected', event(-8005)))).toBe(false);
		expect(isNotActivatedRefusal(new PrinterError('rpc', 'rejected', { error: { code: -8201 }, id: 1 }))).toBe(false);
		expect(isNotActivatedRefusal(new PrinterError('timeout', 'silence', event(-8201)))).toBe(false);
		expect(isNotActivatedRefusal(new Error('-8201'))).toBe(false);
	});
});

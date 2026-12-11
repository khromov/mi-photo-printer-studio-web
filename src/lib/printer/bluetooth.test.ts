/**
 * PrinterClient over the legacy Bluetooth wire, against the fake printer in Bluetooth mode
 * (type-2 frames both ways). Nothing here touches a real port. The address is the made-up
 * TEST_BLUETOOTH_MAC.
 */
import { describe, expect, it } from 'vitest';
import { bluetoothWireFormat } from './bluetooth';
import { BLUETOOTH, JOB } from './config';
import { isPrinterError } from './errors';
import { CHANNEL, ENCRYPTION, parseFrames } from './hannto';
import { PrinterClient } from './protocol';
import { FakePrinter, SAMPLE_DEVICE_INFO, SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from './test-utils';
import type { WireLogEntry } from './types';

const OTHER_MAC = '02:11:22:33:44:55';
const FAST = { rpcMs: 300, jobInfoMs: 300, pollIntervalMs: 5, writeMs: 1000 };

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

function setup(
	options: ConstructorParameters<typeof FakePrinter>[0] = {},
	clientMac = TEST_BLUETOOTH_MAC
) {
	const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, ...options });
	const log: WireLogEntry[] = [];
	const client = new PrinterClient(printer, {
		wire: bluetoothWireFormat(clientMac),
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
		await expect(client.getDeviceInfo()).resolves.toEqual(SAMPLE_DEVICE_INFO);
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
		// The printer cannot decrypt the command and answers -8201, under its own key, which the
		// client cannot decrypt either.
		const { printer, client, log } = setup({}, OTHER_MAC);
		const started = Date.now();
		const error = await client.getStatus().catch((e: unknown) => e);
		expect(isPrinterError(error, 'unexpected-reply')).toBe(true);
		expect((error as Error).message).toMatch(/could not be decrypted.*Check the Bluetooth address/);
		expect(Date.now() - started).toBeLessThan(FAST.rpcMs);
		expect(printer.commands).toEqual([]);
		expect(log.some((entry) => /unreadable frame/.test(entry.text))).toBe(true);
	});

	it('times out on silence', async () => {
		const { client } = setup({ silentMethods: ['mixed_status'] });
		await expect(client.getStatus()).rejects.toMatchObject({ code: 'timeout' });
	});

	it('keeps the allowlist: unverified settings and unknown methods never reach the printer', async () => {
		const { printer, client } = setup();
		await expect(client.writeSetting('cancel_job', null)).rejects.toMatchObject({ code: 'unverified' });
		expect(printer.frames).toHaveLength(0);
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
		const total = Math.ceil(5000 / BLUETOOTH.fileChunkSize);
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

	it('stops the transfer at the first error report and cancels nothing', async () => {
		const { printer, client } = setup({ errorEventAfterFileFrames: 3 });
		const error = await client.print(jpeg(20000)).catch((e: unknown) => e);
		expect(isPrinterError(error, 'rpc')).toBe(true);
		expect((error as Error).message).toMatch(/-8005.*nothing was cancelled/);
		expect(printer.fileFrames.length).toBeLessThan(Math.ceil(20000 / BLUETOOTH.fileChunkSize));
		const methods = printer.commands.map((command) => command.method);
		expect(methods).not.toContain('cancel_job');
		expect(methods).not.toContain('resume_printer');
	});
});

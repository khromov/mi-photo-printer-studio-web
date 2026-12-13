/**
 * The iAP2 route end to end, offline: PrinterClient → plaintext wire → Iap2Transport → a mock
 * Web Serial port → the fake accessory → the fake printer behind it, and back. Covers the open
 * retry, the timeouts that send the app to the bridge, a full print (channel 16, one frame per
 * message, frame sequence numbers, pacing), the printer's quirks (two frames in one packet, a
 * request too soon after an ACK, choking on fast file frames), the floor and closing.
 */
import { describe, expect, it } from 'vitest';
import { isNotActivatedRefusal } from './bluetooth';
import { IAP2 } from './config';
import { isPrinterError } from './errors';
import { CHANNEL, ENCRYPTION, buildLegacyJsonFrame, buildPlainJsonFrame, deriveLegacyKey } from './hannto';
import { Iap2Transport, iap2WireFormat, type Iap2Timing } from './iap2-transport';
import { PrinterClient } from './protocol';
import { SAMPLE_STATUS, TEST_BLUETOOTH_MAC, fakeAccessoryPort, type FakeAccessoryPortOptions } from './test-utils';
import type { SerialPortLike } from './webserial';

const FAST_IAP2: Partial<Iap2Timing> = {
	detectMs: 80,
	synMs: 80,
	synAckMs: 80,
	controlReplyMs: 150,
	settleMs: 1,
	retransmitMs: 30,
	maxRetransmissions: 3,
	frameGapMs: 1,
	fileFrameIntervalMs: 0,
	slowAckMs: 1000,
	maxFileFrameIntervalMs: 100,
	speedUpAfterFrames: 2,
	closeMs: 100
};
const FAST_CLIENT = { rpcMs: 500, jobInfoMs: 500, pollIntervalMs: 5, ackSettleMs: 5 };

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

async function open(options: FakeAccessoryPortOptions = {}, timing: Partial<Iap2Timing> = {}) {
	const mock = fakeAccessoryPort(options);
	const log: string[] = [];
	const steps: string[] = [];
	const transport = await Iap2Transport.open(mock.port as unknown as SerialPortLike, {
		timing: { ...FAST_IAP2, ...timing },
		log: (text) => log.push(text),
		onStep: (step) => steps.push(step)
	});
	return { ...mock, accessory: mock.accessories[0], transport, log, steps };
}

async function connect(options: FakeAccessoryPortOptions = {}, timing: Partial<Iap2Timing> = {}) {
	const opened = await open(options, timing);
	const client = new PrinterClient(opened.transport, {
		wire: iap2WireFormat(),
		timing: FAST_CLIENT,
		log: (entry) => opened.log.push(entry.text)
	});
	return { ...opened, client };
}

async function openError(options: FakeAccessoryPortOptions, timing: Partial<Iap2Timing> = {}) {
	const mock = fakeAccessoryPort(options);
	const error = await Iap2Transport.open(mock.port as unknown as SerialPortLike, { timing: { ...FAST_IAP2, ...timing } }).catch(
		(caught: unknown) => caught
	);
	return { ...mock, error };
}

describe('opening the iAP2 route', () => {
	it('opens the port, sets up iAP2 and the External Accessory session, and sends no Hannto frame', async () => {
		const { accessory, calls, steps, transport } = await open();
		expect(calls.opens).toBe(1);
		expect(steps).toEqual(['linking']);
		expect(accessory.ea).toEqual({ protocolId: 5, sessionId: IAP2.eaSessionId });
		expect(accessory.frames).toEqual([]);
		expect(accessory.violations).toEqual([]);
		await transport.close();
	});

	it('tries a failed first open once more at once, as macOS needs', async () => {
		const { calls, log, steps, transport } = await open({ failOpens: 1 });
		expect(calls.opens).toBe(2);
		expect(steps).toEqual(['retrying', 'linking']);
		expect(log.some((line) => /opening the Bluetooth port failed after .* \(NetworkError: Failed to open serial port\.\); trying again at once/.test(line))).toBe(true);
		expect(log.some((line) => /on the second try/.test(line))).toBe(true);
		await transport.close();
	});

	it('gives up after the second failed open: stage "open", nothing sent', async () => {
		const { accessories, calls, error } = await openError({ failOpens: 2 });
		expect(error).toMatchObject({ stage: 'open', code: 'transport' });
		expect((error as Error).message).toMatch(/could not open the printer's Bluetooth port \(NetworkError: Failed to open serial port\.\)\. Nothing was sent\./);
		expect(calls.opens).toBe(2);
		expect(accessories).toEqual([]);
	});

	it('nothing iAP2 on the port within the wait: stage "detect", and the port is closed again', async () => {
		const { calls, error } = await openError({ accessory: { sendsDetect: false, answersDetect: false } });
		expect(error).toMatchObject({ stage: 'detect', code: 'timeout' });
		expect(calls.closes).toBe(1);
	});

	it('a port that opens without streams: stage "open", but marked as opened (closed again)', async () => {
		const { calls, error } = await openError({ noStreams: true });
		expect(error).toMatchObject({ stage: 'open', portOpened: true });
		expect(calls.closes).toBe(1);
		const failed = await openError({ failOpens: 2 });
		expect(failed.error).toMatchObject({ stage: 'open', portOpened: false });
	});

	it('the printer identifies without com.hannto.mint: stage "setup", port closed', async () => {
		const { calls, error } = await openError({ accessory: { protocols: [{ id: 2, name: 'com.example.other' }] } });
		expect(error).toMatchObject({ stage: 'setup' });
		expect(calls.closes).toBe(1);
	});
});

describe('printing over iAP2', () => {
	it('prints in plaintext: print_job channel 16, one frame per message, the sequence running on, the image intact', async () => {
		const { accessory, client, log, transport } = await connect({}, { fileFrameIntervalMs: 15 });
		await expect(client.getDeviceInfo()).resolves.toMatchObject({ mac: TEST_BLUETOOTH_MAC });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		const image = jpeg(988 * 5 + 100);
		const result = await client.print(image);
		expect(result).toMatchObject({ jobState: 'finished', chunks: 6 });

		const printer = accessory.printer;
		expect(printer.commands.find((command) => command.method === 'print_job')?.params).toMatchObject({
			job_type: 0,
			channel: IAP2.printJobChannel,
			file_size: image.length
		});
		expect(IAP2.printJobChannel).toBe(16);
		expect(printer.receivedImage).toEqual(image);

		// Every frame plaintext, numbered 1, 2, 3, … across JSON and file frames alike.
		const frames = accessory.frames.map(({ frame }) => frame);
		expect(frames.every((frame) => frame.encryption === ENCRYPTION.none)).toBe(true);
		expect(frames.map((frame) => frame.msgSn)).toEqual(frames.map((_, i) => i + 1));
		expect(frames.every((frame) => frame.arcMsgSn === frame.msgSn)).toBe(true);

		// One frame per message: requests in one packet, 1,014-byte file frames in two.
		const files = accessory.frames.filter(({ frame }) => frame.channel === CHANNEL.file);
		expect(files.map(({ packets }) => packets)).toEqual([2, 2, 2, 2, 2, 1]);
		expect(accessory.frames.filter(({ frame }) => frame.channel === CHANNEL.json).every(({ packets }) => packets === 1)).toBe(true);
		// File frames at least the pacing interval apart.
		for (let i = 1; i < files.length; i++) expect(files[i].at - files[i - 1].at).toBeGreaterThanOrEqual(14);

		expect(accessory.ignoredFrames).toEqual([]);
		expect(accessory.violations).toEqual([]);
		expect(log.some((line) => /iap2: 6 file frames in .* \(11 packets, 0 resent/.test(line))).toBe(true);
		await transport.close();
	});

	it('never puts two frames in one packet, even when they are written together', async () => {
		const { accessory, transport } = await open();
		const received: Uint8Array[] = [];
		transport.start(
			(chunk) => received.push(chunk),
			() => {}
		);
		const a = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1);
		const b = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":2}', 2);
		await transport.send(Uint8Array.from([...a, ...b]));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(accessory.frames.map(({ frame }) => frame.msgSn)).toEqual([1, 2]);
		expect(accessory.ignoredFrames).toEqual([]);
		expect(accessory.printer.commands).toHaveLength(2);
		await transport.close();
	});

	it('leaves a gap after every acknowledgement, which the printer needs between requests', async () => {
		const { accessory, client, transport } = await connect({ accessory: { frameGapMs: 20 } }, { frameGapMs: 40 });
		for (let i = 0; i < 3; i++) await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(accessory.ignoredFrames).toEqual([]);
		await transport.close();
	});

	it('(without the gap, the printer ignores a request right after its acknowledgement)', async () => {
		const { accessory, client, transport } = await connect({ accessory: { frameGapMs: 1000 } }, { frameGapMs: 0 });
		await client.getStatus();
		await expect(client.getStatus()).rejects.toMatchObject({ code: 'timeout' });
		expect(accessory.ignoredFrames).toEqual([{ reason: 'came too soon after the previous one', bytes: 66 }]);
		await transport.close();
	});

	it('paces file frames so a printer that chokes on fast ones prints', async () => {
		const choke = { minIntervalMs: 15, afterFrames: 2 };
		const { accessory, client, transport } = await connect({ accessory: { choke } }, { fileFrameIntervalMs: 25 });
		await expect(client.print(jpeg(988 * 6))).resolves.toMatchObject({ jobState: 'finished' });
		expect(accessory.choked).toBe(false);
		await transport.close();
	});

	it('(unpaced, the printer stops acknowledging: the link fails after the resends and the print stops)', async () => {
		const choke = { minIntervalMs: 15, afterFrames: 2 };
		const { accessory, calls, client, log } = await connect({ accessory: { choke } }, { fileFrameIntervalMs: 0 });
		const closed = new Promise<Error | undefined>((resolve) => (client.onClose = resolve));
		const error = await client.print(jpeg(988 * 6)).catch((caught: unknown) => caught);
		expect(accessory.choked).toBe(true);
		expect(isPrinterError(error)).toBe(true);
		expect((await closed)?.message).toMatch(/stopped acknowledging/);
		expect(log.some((line) => /resent packet .* 3\/3/.test(line))).toBe(true);
		// Nothing was sent to "recover", and the port was let go.
		expect(accessory.printer.commands.map((command) => command.method)).not.toContain('cancel_job');
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(calls.closes).toBe(1);
	});

	it('slows down when the printer is slow to acknowledge a file frame, and speeds up again', async () => {
		// Both packets of the first file frame: an ACK of the second also covers the first.
		let slowPackets = 2;
		const ackDelayMs = (packet: { payload: Uint8Array }) =>
			slowPackets > 0 && (slowPackets < 2 || packet.payload.length > 900) ? (slowPackets--, 60) : 0;
		const { client, log, transport } = await connect(
			{ accessory: { ackDelayMs } },
			{ retransmitMs: 500, fileFrameIntervalMs: 10, slowAckMs: 40, maxFileFrameIntervalMs: 100, speedUpAfterFrames: 2 }
		);
		await client.print(jpeg(988 * 8));
		expect(log.some((line) => /file frame 1\/8 acknowledged after \d+ ms; slowing to one file frame per 40 ms/.test(line))).toBe(true);
		expect(log.some((line) => /keeps up again; one file frame per 20 ms/.test(line))).toBe(true);
		expect(transport.stats.intervalMs).toBe(10);
		await transport.close();
	});

	it('a resend slows it down too', async () => {
		let lost = false;
		const drop = (packet: { payload: Uint8Array }) => packet.payload.length > 900 && !lost && (lost = true);
		const { accessory, client, log, transport } = await connect(
			{ accessory: { drop } },
			{ fileFrameIntervalMs: 5, slowAckMs: 200, maxFileFrameIntervalMs: 50 }
		);
		await client.print(jpeg(988 * 3));
		expect(accessory.dropped).toBe(1);
		// The lost packet and the one after it (which came out of order) are both resent.
		expect(log.some((line) => /file frame 1\/3 acknowledged after \d+ ms, 2 resend\(s\); slowing/.test(line))).toBe(true);
		await transport.close();
	});

	it('reads replies that arrive a few bytes at a time', async () => {
		const { client, transport } = await connect({ accessory: { fragmentBytes: 3 } });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		await transport.close();
	});

	it('a printer not added to Mi Home refuses the plaintext probe, readably (-8201)', async () => {
		const { client, transport } = await connect({ accessory: { printer: { activated: false } } });
		const error = await client.getDeviceInfo().catch((caught: unknown) => caught);
		expect(isNotActivatedRefusal(error)).toBe(true);
		await transport.close();
	});
});

describe('the floor on the iAP2 route', () => {
	it('sends what it checked, even if the caller changes its buffer while the frame waits', async () => {
		const { accessory, transport } = await open({}, { frameGapMs: 30 });
		transport.start(
			() => {},
			() => {}
		);
		const first = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1);
		const second = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":2}', 2);
		const original = second.slice();
		const sending = Promise.all([transport.send(first), transport.send(second)]);
		// The second frame waits behind the first: overwrite the caller's buffer meanwhile.
		second.set(new TextEncoder().encode('"method":"factory_reset"'), 21);
		await sending;
		expect(accessory.frames.map(({ frame }) => frame.raw)).toEqual([first, original]);
		expect(accessory.violations).toEqual([]);
		expect(accessory.printer.commands.map((command) => command.method)).toEqual(['mixed_status', 'mixed_status']);
		await transport.close();
	});

	it('refuses legacy frames and denylisted commands before anything is wrapped', async () => {
		const { accessory, transport } = await open();
		const before = accessory.hostPackets.length;
		const legacy = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', deriveLegacyKey(TEST_BLUETOOTH_MAC), 1);
		await expect(transport.send(legacy)).rejects.toMatchObject({ code: 'forbidden' });
		const reset = buildPlainJsonFrame('{"method":"factory_reset","params":{},"id":1}', 1);
		await expect(transport.send(reset)).rejects.toMatchObject({ code: 'forbidden' });
		await expect(transport.send(Uint8Array.of(1, 2, 3))).rejects.toMatchObject({ code: 'forbidden' });
		expect(accessory.hostPackets).toHaveLength(before);
		await transport.close();
	});
});

describe('closing', () => {
	it('stops the External Accessory session, then closes the port; nothing is sent after', async () => {
		const { accessory, calls, transport } = await open();
		let closedWith: unknown = 'not closed';
		transport.start(
			() => {},
			(error) => (closedWith = error)
		);
		await transport.close();
		expect(accessory.eaStops).toBe(1);
		expect(calls.closes).toBe(1);
		expect(closedWith).toBeUndefined();
		await expect(transport.send(buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1))).rejects.toMatchObject({
			code: 'closed'
		});
		await transport.close();
		expect(calls.closes).toBe(1);
	});

	it('every close waits for the same close, port included; the port is closed once', async () => {
		const { calls, transport } = await open();
		const first = transport.close();
		const second = transport.close();
		await second;
		expect(calls.closes).toBe(1);
		await first;
		expect(calls.closes).toBe(1);
	});

	it('does not try to stop the session once the transport has ended by itself', async () => {
		const { accessory, calls, endStream, log, transport } = await open();
		const errors: (Error | undefined)[] = [];
		transport.start(
			() => {},
			(error) => errors.push(error)
		);
		// The incoming stream ends (the link is gone) while writes would still go through.
		endStream();
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(errors).toHaveLength(1);
		expect(accessory.eaStops).toBe(0);
		// Seen live when the printer switched off: a stop tried on the dead port failed the link
		// with a misleading "writing to the Bluetooth port failed".
		expect(log.filter((line) => /writing to the Bluetooth port failed|accessory link failed/.test(line))).toEqual([]);
		expect(calls.closes).toBe(1);
		await transport.close();
		expect(calls.closes).toBe(1);
	});

	it('a link that drops (printer switched off) is reported once, and the port is released', async () => {
		const { calls, drop, transport } = await open();
		const errors: (Error | undefined)[] = [];
		transport.start(
			() => {},
			(error) => errors.push(error)
		);
		drop();
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(Error);
		expect(calls.closes).toBe(1);
	});
});

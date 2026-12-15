/**
 * The iAP2 route end to end, offline: PrinterClient → legacy wire (keyed from the address the
 * printer names in its identification) → Iap2Transport → a mock Web Serial port → the fake
 * accessory → the fake printer behind it, and back. Covers the open retry, the failures that
 * send the app to the bridge (no iAP2, no usable address), a full legacy print (channel 16, one
 * 918-byte frame per packet, frame numbering, pacing), the printer's quirks (two frames in one
 * packet, a request too soon after an ACK, choking on fast file frames), the floor and closing.
 */
import { describe, expect, it } from 'vitest';
import { isNotActivatedRefusal } from './bluetooth';
import { BLUETOOTH, IAP2 } from './config';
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

const KEY = deriveLegacyKey(TEST_BLUETOOTH_MAC);
/** A legacy request as the app's wire builds it for the test printer. */
const legacyStatus = (id: number) => buildLegacyJsonFrame(`{"method":"mixed_status","params":{},"id":${id}}`, KEY, id);

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

async function open(options: FakeAccessoryPortOptions = {}, timing: Partial<Iap2Timing> = {}, rememberedAddress?: string) {
	const mock = fakeAccessoryPort(options);
	const log: string[] = [];
	const steps: string[] = [];
	const transport = await Iap2Transport.open(mock.port as unknown as SerialPortLike, {
		timing: { ...FAST_IAP2, ...timing },
		log: (text) => log.push(text),
		onStep: (step) => steps.push(step),
		rememberedAddress
	});
	return { ...mock, accessory: mock.accessories[0], transport, log, steps };
}

async function connect(options: FakeAccessoryPortOptions = {}, timing: Partial<Iap2Timing> = {}, rememberedAddress?: string) {
	const opened = await open(options, timing, rememberedAddress);
	const client = new PrinterClient(opened.transport, {
		wire: iap2WireFormat(opened.transport.address),
		timing: FAST_CLIENT,
		firstId: 1,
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
	it('opens the port, sets up iAP2 and the External Accessory session, takes the address the printer names, and sends no Hannto frame', async () => {
		const { accessory, calls, log, steps, transport } = await open();
		expect(calls.opens).toBe(1);
		expect(steps).toEqual(['linking']);
		expect(accessory.ea).toEqual({ protocolId: 5, sessionId: IAP2.eaSessionId });
		expect(transport.address).toBe(TEST_BLUETOOTH_MAC);
		expect(accessory.frames).toEqual([]);
		expect(accessory.violations).toEqual([]);
		// The address itself is never logged.
		expect(log.some((line) => /names the printer's Bluetooth address/.test(line))).toBe(true);
		expect(log.join('\n')).not.toContain(TEST_BLUETOOTH_MAC);
		await transport.close();
	});

	it.each([
		['no address', null, /no Bluetooth address in the transport component/],
		['a 5-byte address', Uint8Array.of(0xda, 0x7e, 0x3c, 0x95, 0xb1), /a Bluetooth address of 5 bytes, not 6/],
		['an address of all ones', new Uint8Array(6).fill(0xff), /all zeros or all ones/]
	])('identification with %s and nothing remembered: plaintext from the first frame (the link has no mode yet)', async (_case, bluetoothAddress, reason) => {
		const { accessory, client, log, transport } = await connect({ accessory: { bluetoothAddress } });
		expect(transport.address).toBeNull();
		expect(transport.addressSource).toBeNull();
		expect(log.some((line) => reason.test(line) && /none is remembered; plaintext, which a printer added to Mi Home takes/.test(line))).toBe(true);
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(accessory.frames.map(({ frame }) => frame.encryption)).toEqual([ENCRYPTION.none]);
		// The link is plaintext now: the floor refuses legacy frames on it.
		await expect(transport.send(legacyStatus(9))).rejects.toMatchObject({ code: 'forbidden' });
		await transport.close();
	});

	it('…the same printer not added to Mi Home refuses that plaintext (-8201), which sends the app to the bridge', async () => {
		const { client, transport } = await connect({ accessory: { bluetoothAddress: null, printer: { activated: false } } });
		const error = await client.getStatus().catch((caught: unknown) => caught);
		expect(isNotActivatedRefusal(error)).toBe(true);
		await transport.close();
	});

	it('no usable address named, but one remembered from an earlier connection: legacy with that one', async () => {
		const { accessory, client, log, transport } = await connect({ accessory: { bluetoothAddress: null, printer: { activated: false } } }, {}, TEST_BLUETOOTH_MAC.toLowerCase());
		expect(transport.address).toBe(TEST_BLUETOOTH_MAC);
		expect(transport.addressSource).toBe('remembered');
		expect(log.some((line) => /the legacy path goes with the address remembered from an earlier connection/.test(line))).toBe(true);
		expect(log.join('\n')).not.toContain(TEST_BLUETOOTH_MAC);
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(accessory.frames.map(({ frame }) => frame.encryption)).toEqual([ENCRYPTION.legacyRc4]);
		await transport.close();
	});

	it('the address the printer names wins over a remembered one', async () => {
		const { transport } = await open({}, {}, '02:11:22:33:44:55');
		expect(transport.address).toBe(TEST_BLUETOOTH_MAC);
		expect(transport.addressSource).toBe('identification');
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

describe('reading only the address (the serial route on Android)', () => {
	async function readAddress(options: FakeAccessoryPortOptions = {}) {
		const mock = fakeAccessoryPort(options);
		const log: string[] = [];
		const steps: string[] = [];
		const result = await Iap2Transport.readAddress(mock.port as unknown as SerialPortLike, {
			timing: FAST_IAP2,
			log: (text) => log.push(text),
			onStep: (step) => steps.push(step)
		}).catch((error: unknown) => ({ error }));
		return { ...mock, result, log, steps };
	}

	it('sets up iAP2 to the identification, returns the address and closes the port: no session, no Hannto frame', async () => {
		const { accessories, calls, log, port, result, steps } = await readAddress();
		expect(result).toEqual({ address: TEST_BLUETOOTH_MAC, problem: null });
		const [accessory] = accessories;
		expect(accessory.ea).toBeNull();
		expect(accessory.eaStops).toBe(0);
		expect(accessory.frames).toEqual([]);
		expect(accessory.violations).toEqual([]);
		expect(calls.opens).toBe(1);
		expect(calls.closes).toBe(1);
		expect(port.readable).toBeNull();
		expect(steps).toEqual(['linking']);
		// The address itself is never logged, and no path is announced: this link carries none.
		expect(log.join('\n')).not.toContain(TEST_BLUETOOTH_MAC);
		expect(log.some((line) => /plaintext|legacy path|External Accessory session \d+ started/.test(line))).toBe(false);
	});

	it('no usable address named: null, with the reason; still no session', async () => {
		const { accessories, calls, result } = await readAddress({ accessory: { bluetoothAddress: null } });
		expect(result).toEqual({ address: null, problem: expect.stringMatching(/no Bluetooth address in the transport component/) });
		expect(accessories[0].ea).toBeNull();
		expect(calls.closes).toBe(1);
	});

	it('tries a failed first open once more at once, as open does', async () => {
		const { calls, result, steps } = await readAddress({ failOpens: 1 });
		expect(result).toEqual({ address: TEST_BLUETOOTH_MAC, problem: null });
		expect(calls.opens).toBe(2);
		expect(steps).toEqual(['retrying', 'linking']);
	});

	it('nothing iAP2 on the port: stage "detect", and the port is closed again', async () => {
		const { calls, result } = await readAddress({ accessory: { sendsDetect: false, answersDetect: false } });
		expect(result).toEqual({ error: expect.objectContaining({ stage: 'detect', code: 'timeout' }) });
		expect(calls.closes).toBe(1);
	});

	it('a port that opens without streams: stage "open", closed again', async () => {
		const { calls, result } = await readAddress({ noStreams: true });
		expect(result).toEqual({ error: expect.objectContaining({ stage: 'open', portOpened: true }) });
		expect(calls.closes).toBe(1);
	});
});

describe('printing over iAP2', () => {
	it('prints on the legacy path: print_job channel 16, one 918-byte frame per packet, the frames numbered, the image intact', async () => {
		// A resend timeout a busy test machine cannot trip: this test counts packets.
		const { accessory, client, log, transport } = await connect({}, { fileFrameIntervalMs: 15, retransmitMs: 1000 });
		// Legacy from the first frame: status first, as the app's connect does.
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		await expect(client.getDeviceInfo()).resolves.toMatchObject({ mac: TEST_BLUETOOTH_MAC });
		const image = jpeg(892 * 5 + 100);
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

		// Every frame legacy (type 2, arc_msg_sn 0): commands numbered 1, 2, 3, …; file frames by
		// package number, split, each body RC4(job id + 892 bytes): a 918-byte frame.
		const frames = accessory.frames.map(({ frame }) => frame);
		expect(frames.every((frame) => frame.encryption === ENCRYPTION.legacyRc4 && frame.arcMsgSn === 0)).toBe(true);
		const commands = frames.filter((frame) => frame.channel === CHANNEL.json);
		expect(commands.map((frame) => frame.msgSn)).toEqual(commands.map((_, i) => i + 1));
		const files = accessory.frames.filter(({ frame }) => frame.channel === CHANNEL.file);
		expect(files.map(({ frame }) => frame.packageNumber)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(files.map(({ frame }) => frame.msgSn)).toEqual([1, 2, 3, 4, 5, 6]);
		expect(files.every(({ frame }) => frame.split && frame.packageTotal === 6)).toBe(true);
		expect(files.map(({ frame }) => frame.raw.length)).toEqual([918, 918, 918, 918, 918, 22 + 4 + 100]);
		expect(BLUETOOTH.legacyFileChunkSize).toBe(892);

		// One frame per message, and on this path every frame fits one packet.
		expect(accessory.frames.every(({ packets }) => packets === 1)).toBe(true);
		const eaPackets = accessory.hostDataPackets.filter((packet) => packet.session === 12);
		expect(eaPackets).toHaveLength(frames.length);
		expect(Math.max(...eaPackets.map((packet) => packet.raw.length))).toBe(918 + 2 + 10);
		// File frames at least the pacing interval apart.
		for (let i = 1; i < files.length; i++) expect(files[i].at - files[i - 1].at).toBeGreaterThanOrEqual(14);

		expect(accessory.ignoredFrames).toEqual([]);
		expect(accessory.violations).toEqual([]);
		expect(log.some((line) => /iap2: 6 file frames in .* \(6 packets, 0 resent/.test(line))).toBe(true);
		await transport.close();
	});

	it('works the same for a printer that was never added to Mi Home', async () => {
		const { accessory, client, transport } = await connect({ accessory: { printer: { activated: false } } });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		await expect(client.print(jpeg(892 * 2))).resolves.toMatchObject({ jobState: 'finished' });
		expect(accessory.printer.receivedImage).toHaveLength(892 * 2);
		await transport.close();
	});

	it('a wrong address in the identification: the printer refuses the first request (-8201)', async () => {
		const { client, transport } = await connect({ accessory: { bluetoothAddress: Uint8Array.of(0x02, 0x11, 0x22, 0x33, 0x44, 0x55) } });
		const error = await client.getStatus().catch((caught: unknown) => caught);
		expect(isNotActivatedRefusal(error)).toBe(true);
		await transport.close();
	});

	it('never puts two frames in one packet, even when they are written together', async () => {
		const { accessory, transport } = await open();
		const received: Uint8Array[] = [];
		transport.start(
			(chunk) => received.push(chunk),
			() => {}
		);
		await transport.send(Uint8Array.from([...legacyStatus(1), ...legacyStatus(2)]));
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
		await expect(client.print(jpeg(892 * 6))).resolves.toMatchObject({ jobState: 'finished' });
		expect(accessory.choked).toBe(false);
		await transport.close();
	});

	it('(unpaced, the printer stops acknowledging: the link fails after the resends and the print stops)', async () => {
		const choke = { minIntervalMs: 15, afterFrames: 2 };
		const { accessory, calls, client, log } = await connect({ accessory: { choke } }, { fileFrameIntervalMs: 0 });
		const closed = new Promise<Error | undefined>((resolve) => (client.onClose = resolve));
		const error = await client.print(jpeg(892 * 6)).catch((caught: unknown) => caught);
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
		// The first file frame (one packet on this path) is acknowledged slowly. Thresholds well
		// apart, so a busy test machine cannot make a prompt acknowledgement look slow.
		let slow = true;
		const ackDelayMs = (packet: { payload: Uint8Array }) => (packet.payload.length > 900 && slow ? ((slow = false), 300) : 0);
		const { client, log, transport } = await connect(
			{ accessory: { ackDelayMs } },
			{ retransmitMs: 1000, fileFrameIntervalMs: 10, slowAckMs: 150, maxFileFrameIntervalMs: 400, speedUpAfterFrames: 2 }
		);
		await client.print(jpeg(892 * 12));
		expect(log.some((line) => /file frame 1\/12 acknowledged after \d+ ms; slowing to one file frame per 150 ms/.test(line))).toBe(true);
		expect(log.some((line) => /keeps up again; one file frame per 75 ms/.test(line))).toBe(true);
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
		await client.print(jpeg(892 * 3));
		expect(accessory.dropped).toBe(1);
		expect(log.some((line) => /file frame 1\/3 acknowledged after \d+ ms, 1 resend\(s\); slowing/.test(line))).toBe(true);
		await transport.close();
	});

	it('reads replies that arrive a few bytes at a time', async () => {
		const { client, transport } = await connect({ accessory: { fragmentBytes: 3 } });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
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
		const first = legacyStatus(1);
		const second = legacyStatus(2);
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

	it('refuses plaintext frames, frames under another key and denylisted commands before anything is wrapped', async () => {
		const { accessory, transport } = await open();
		const before = accessory.hostPackets.length;
		const plain = buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1);
		await expect(transport.send(plain)).rejects.toMatchObject({ code: 'forbidden' });
		const otherKey = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', deriveLegacyKey('02:11:22:33:44:55'), 1);
		await expect(transport.send(otherKey)).rejects.toMatchObject({ code: 'forbidden' });
		const reset = buildLegacyJsonFrame('{"method":"factory_reset","params":{},"id":1}', KEY, 1);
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
		await expect(transport.send(legacyStatus(1))).rejects.toMatchObject({ code: 'closed' });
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

/**
 * The iAP2 link layer and control session (iap2-link.ts, iap2-control.ts) against the fake
 * accessory: link set-up, authentication and identification as an iPhone does them, the
 * window, acknowledgements, resends and their cap, EAK, RST, duplicates, and the floor under
 * every packet. No Web Serial here: the link writes straight into the accessory, which answers
 * asynchronously, like a port.
 */
import { describe, expect, it, vi } from 'vitest';
import { IAP2 } from './config';
import { isPrinterError } from './errors';
import { buildLegacyJsonFrame, buildPlainJsonFrame, deriveLegacyKey, parseFrames } from './hannto';
import {
	LINK_CONTROL,
	MESSAGE,
	eaChunkSize,
	encodeControlMessage,
	encodeEaPayload,
	encodeLinkPacket,
	encodeLinkParams,
	parseControlMessage,
	parseEaPayload
} from './iap2';
import { Iap2Control } from './iap2-control';
import { Iap2Error, Iap2Link, type Iap2LinkTiming } from './iap2-link';
import {
	ACCESSORY_LINK_PARAMS,
	ACCESSORY_PROTOCOL_ID,
	FakeAccessory,
	PARSE_ERROR_EVENT,
	TEST_BLUETOOTH_MAC,
	type FakeAccessoryOptions
} from './test-utils';

const FAST_LINK: Iap2LinkTiming = { detectMs: 80, synMs: 80, synAckMs: 80, retransmitMs: 30, maxRetransmissions: 3 };
const FAST_CONTROL = { controlReplyMs: 150, settleMs: 1 };
const CONTROL = 10;
const EA = 12;

function setup(options: FakeAccessoryOptions = {}, timing: Partial<Iap2LinkTiming> = {}) {
	const accessory = new FakeAccessory(options);
	const log: string[] = [];
	const link = new Iap2Link({
		write: async (bytes) => accessory.receive(bytes),
		timing: { ...FAST_LINK, ...timing },
		eaSessionId: IAP2.eaSessionId,
		initialPsn: IAP2.initialPsn,
		log: (text) => log.push(text)
	});
	accessory.connect((bytes) => link.receive(bytes));
	const control = new Iap2Control(link, CONTROL, { timing: FAST_CONTROL, log: (text) => log.push(text) });
	return { accessory, link, control, log };
}

/** Link, identification and the External Accessory session, as the transport sets them up. */
async function ready(options: FakeAccessoryOptions = {}, timing: Partial<Iap2LinkTiming> = {}) {
	const context = setup(options, timing);
	await context.link.handshake();
	const { protocolId } = await context.control.identify(IAP2.protocolName);
	await context.control.startSession(protocolId, IAP2.eaSessionId);
	return context;
}

const ea = (data: Uint8Array) => encodeEaPayload(IAP2.eaSessionId, data);
const statusFrame = (id: number) => buildPlainJsonFrame(JSON.stringify({ method: 'mixed_status', params: {}, id }), id);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

describe('setting the iAP2 link up', () => {
	it('answers the detect and accepts the printer’s link by echoing its parameters', async () => {
		const { accessory, link } = setup();
		await expect(link.handshake()).resolves.toEqual(ACCESSORY_LINK_PARAMS);
		expect(accessory.hostDetects).toBe(1);
		expect(accessory.established).toBe(true);
		const [synAck] = accessory.hostPackets;
		expect(synAck).toMatchObject({ control: LINK_CONTROL.syn | LINK_CONTROL.ack, psn: IAP2.initialPsn, pan: 0, session: 0 });
		expect(synAck.payload).toEqual(encodeLinkParams(ACCESSORY_LINK_PARAMS));
		expect(link.params).toEqual(ACCESSORY_LINK_PARAMS);
		expect(link.floor).toMatchObject({ controlSession: CONTROL, eaSession: EA, maxPacketLength: 960 });
		expect(accessory.violations).toEqual([]);
	});

	it('sends its own detect when the printer sends none, and carries on', async () => {
		const { accessory, link, log } = setup({ sendsDetect: false });
		await link.handshake();
		expect(accessory.established).toBe(true);
		expect(log.some((line) => /no iAP2 detect from the printer within 0\.1 s; sending ours anyway/.test(line))).toBe(true);
	});

	it('fails as "not the printer" when nothing iAP2 comes back', async () => {
		const { link } = setup({ sendsDetect: false, answersDetect: false });
		const error = await link.handshake().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(Iap2Error);
		expect(error).toMatchObject({ stage: 'detect', code: 'timeout' });
		expect((error as Error).message).toMatch(/may not be the printer/);
	});

	it('fails at the link stage when the printer sends its detect but never proposes the link', async () => {
		const { link } = setup({ answersDetect: false });
		await expect(link.handshake()).rejects.toMatchObject({ stage: 'link', code: 'timeout' });
	});

	it('refuses a link without an External Accessory session', async () => {
		const { link } = setup({ params: { sessions: [{ id: 10, type: 0, version: 1 }] } });
		await expect(link.handshake()).rejects.toMatchObject({ stage: 'link', message: expect.stringMatching(/External Accessory/) });
	});
});

describe('the control session', () => {
	it('authenticates and identifies the way an iPhone does, and starts the session for com.hannto.mint', async () => {
		const { accessory, link, control } = setup();
		await link.handshake();
		const accessoryInfo = await control.identify(IAP2.protocolName);
		expect(accessoryInfo).toMatchObject({ protocolId: ACCESSORY_PROTOCOL_ID, certificateBytes: 608, responseBytes: 64 });
		await control.startSession(accessoryInfo.protocolId, IAP2.eaSessionId);
		expect(accessory.controlMessages.map((message) => message.id)).toEqual([
			MESSAGE.requestAuthenticationCertificate,
			MESSAGE.requestAuthenticationChallengeResponse,
			MESSAGE.authenticationSucceeded,
			MESSAGE.startIdentification,
			MESSAGE.identificationAccepted,
			MESSAGE.startExternalAccessoryProtocolSession
		]);
		expect(accessory.controlMessages[1].params[0][1]).toHaveLength(32);
		expect(accessory.ea).toEqual({ protocolId: ACCESSORY_PROTOCOL_ID, sessionId: IAP2.eaSessionId });
		// Everything the printer sent was acknowledged; nothing broke a rule.
		expect(accessory.unacknowledged.size).toBe(0);
		expect(accessory.violations).toEqual([]);
	});

	it('takes the protocol id from the identification by name, whatever the printer numbers it', async () => {
		const protocols = [
			{ id: 3, name: 'com.example.other' },
			{ id: 9, name: IAP2.protocolName }
		];
		const { accessory, control } = await ready({ protocols });
		expect(accessory.ea).toEqual({ protocolId: 9, sessionId: IAP2.eaSessionId });
		expect(control).toBeDefined();
	});

	it('fails clearly when the printer does not offer com.hannto.mint', async () => {
		const { link, control } = setup({ protocols: [{ id: 3, name: 'com.example.other' }] });
		await link.handshake();
		await expect(control.identify(IAP2.protocolName)).rejects.toMatchObject({
			stage: 'setup',
			message: expect.stringMatching(/does not offer com\.hannto\.mint \(it offers: com\.example\.other \(3\)\)/)
		});
	});

	it('fails when the printer does not identify itself, and does not claim to carry on', async () => {
		const { link, control, log } = setup({ ignoreControl: [MESSAGE.startIdentification] });
		await link.handshake();
		await expect(control.identify(IAP2.protocolName)).rejects.toMatchObject({
			stage: 'setup',
			code: 'timeout',
			message: expect.stringMatching(/did not identify itself on its accessory link within 0\.2 s/)
		});
		expect(log.some((line) => /carrying on/.test(line))).toBe(false);
	});

	it('carries on when the printer sends no certificate (nothing is checked anyway)', async () => {
		const { accessory, log } = await ready({ ignoreControl: [MESSAGE.requestAuthenticationCertificate] });
		expect(accessory.ea).not.toBeNull();
		expect(log.some((line) => /no AuthenticationCertificate \(0xAA01\) from the printer/.test(line))).toBe(true);
	});

	it('reassembles control messages that come in many small packets', async () => {
		const { accessory } = await ready({ controlChunkBytes: 7 });
		expect(accessory.ea).not.toBeNull();
		expect(accessory.violations).toEqual([]);
	});
});

describe('sending', () => {
	it('splits nothing itself: each payload is one packet, sequence numbers counting on from the SYN+ACK', async () => {
		// A resend timeout a busy test machine cannot trip: this test counts packets.
		const { accessory, link } = await ready({}, { retransmitMs: 1000 });
		const before = accessory.hostDataPackets.length;
		const frame = new Uint8Array(1014);
		frame.set([0x7e, 0x64]);
		const chunk = eaChunkSize(960);
		const result = await link.sendMessage(EA, [ea(frame.subarray(0, chunk)), ea(frame.subarray(chunk))]);
		const sent = accessory.hostDataPackets.slice(before);
		expect(sent.map((packet) => packet.raw.length)).toEqual([960, 9 + 2 + 66 + 1]);
		expect(sent[1].psn).toBe((sent[0].psn + 1) & 0xff);
		expect(result).toMatchObject({ packets: 2, retransmissions: 0 });
		// The first data packet after the SYN+ACK (0x2b) is 0x2c.
		expect(accessory.hostDataPackets[0].psn).toBe(0x2c);
	});

	it('keeps at most the printer’s window in flight, and resolves once all are acknowledged', async () => {
		const { accessory, link } = await ready({ params: { maxOutstanding: 2 }, ackDelayMs: 15 });
		// One request frame in five pieces: the printer takes it whole once the last arrives.
		const frame = statusFrame(1);
		const payloads = Array.from({ length: 5 }, (_, i) => ea(frame.subarray(i * 14, (i + 1) * 14)));
		const result = await link.sendMessage(EA, payloads);
		expect(link.stats.peakOutstanding).toBe(2);
		expect(link.outstanding).toBe(0);
		expect(result.ms).toBeGreaterThanOrEqual(30);
		expect(accessory.frames).toHaveLength(1);
		expect(accessory.violations).toEqual([]);
	});

	it('resends a lost packet after the timeout; the printer takes it once', async () => {
		let lost = false;
		const { accessory, link } = await ready({
			drop: (packet) => packet.session === EA && !lost && (lost = true)
		});
		const result = await link.sendMessage(EA, [ea(statusFrame(1))]);
		expect(result.retransmissions).toBe(1);
		expect(accessory.dropped).toBe(1);
		expect(accessory.frames).toHaveLength(1);
		expect(link.stats.retransmissions).toBe(1);
	});

	it('resends at once what an EAK says is missing', async () => {
		let lost = false;
		const { accessory, link } = await ready(
			{ eak: true, drop: (packet) => packet.session === EA && !lost && (lost = true) },
			{ retransmitMs: 5000 }
		);
		const started = Date.now();
		await link.sendMessage(EA, [ea(Uint8Array.of(0x7e, 0x64, 1)), ea(Uint8Array.of(2))]);
		expect(Date.now() - started).toBeLessThan(1000);
		expect(link.stats.eaks).toBeGreaterThanOrEqual(1);
		expect(accessory.outOfOrder).toBe(1);
	});

	it('a loss in a full window costs one resend, however many EAKs follow (each listing more)', async () => {
		let lost = false;
		const { accessory, link } = await ready(
			{ eak: true, drop: (packet) => packet.session === EA && !lost && (lost = true) },
			{ retransmitMs: 5000 }
		);
		// One frame in four packets: all four in flight at once, the first one lost.
		const frame = statusFrame(1);
		const payloads = Array.from({ length: 4 }, (_, i) => ea(frame.subarray(i * 17, (i + 1) * 17)));
		const started = Date.now();
		const result = await link.sendMessage(EA, payloads);
		expect(Date.now() - started).toBeLessThan(1000);
		const sent = accessory.hostDataPackets.filter((packet) => packet.session === EA);
		const [first, second, third, fourth] = sent.slice(0, 4).map((packet) => packet.psn);
		expect(accessory.eaksSent).toEqual([[second], [second, third], [second, third, fourth]]);
		// Only the lost packet went again, and only once.
		expect(sent.map((packet) => packet.psn)).toEqual([first, second, third, fourth, first]);
		expect(result.retransmissions).toBe(1);
		expect(link.stats.eaks).toBe(3);
		expect(accessory.frames).toHaveLength(1);
		expect(accessory.violations).toEqual([]);
	});

	it('never lets two senders past a full window', async () => {
		const { accessory, link } = await ready({ params: { maxOutstanding: 1 }, ackDelayMs: 10 });
		const frame = statusFrame(1);
		const half = (i: number) => ea(frame.subarray(i * 33, (i + 1) * 33));
		const stop = encodeControlMessage(MESSAGE.stopExternalAccessoryProtocolSession, [[0, Uint8Array.of(0, 1)]]);
		// A frame in flight while the session is stopped, as close() can do.
		await Promise.all([link.sendMessage(EA, [half(0), half(1)]), link.sendMessage(CONTROL, [stop])]);
		expect(link.stats.peakOutstanding).toBe(1);
		expect(accessory.violations).toEqual([]);
	});

	it('starts the retransmission clock when the port has taken the packet, not before', async () => {
		const accessory = new FakeAccessory();
		const link = new Iap2Link({
			// A port that holds every write for 80 ms (back-pressure), then delivers it.
			write: async (bytes) => {
				await tick(80);
				accessory.receive(bytes);
			},
			timing: { ...FAST_LINK, retransmitMs: 30 },
			eaSessionId: IAP2.eaSessionId,
			initialPsn: IAP2.initialPsn
		});
		accessory.connect((bytes) => link.receive(bytes));
		const control = new Iap2Control(link, CONTROL, { timing: FAST_CONTROL });
		await link.handshake();
		await control.identify(IAP2.protocolName);
		expect(link.stats.retransmissions).toBe(0);
		expect(accessory.duplicates).toBe(0);
	});

	it('gives up after the cap: the link fails once, and every send after it rejects', async () => {
		const { accessory, link } = await ready({ drop: (packet) => packet.session === EA });
		const failed = vi.fn();
		link.onFailure(failed);
		const error = await link.sendMessage(EA, [ea(statusFrame(1))]).catch((caught: unknown) => caught);
		expect(error).toMatchObject({ stage: 'link', message: expect.stringMatching(/stopped acknowledging.*resent 3 times/) });
		// The first try plus three resends, then nothing more.
		const tries = accessory.hostDataPackets.filter((packet) => packet.session === EA);
		expect(tries).toHaveLength(4);
		expect(new Set(tries.map((packet) => packet.psn)).size).toBe(1);
		expect(failed).toHaveBeenCalledTimes(1);
		expect(link.failure).toBe(error);
		await expect(link.sendMessage(EA, [ea(statusFrame(2))])).rejects.toBe(error);
		await tick(100);
		expect(accessory.hostDataPackets.filter((packet) => packet.session === EA)).toHaveLength(4);
	});

	it('never resends more often than the printer allows either', async () => {
		const { accessory, link } = await ready({ params: { maxRetransmissions: 1 }, drop: (packet) => packet.session === EA });
		await expect(link.sendMessage(EA, [ea(statusFrame(1))])).rejects.toMatchObject({ stage: 'link' });
		expect(accessory.hostDataPackets.filter((packet) => packet.session === EA)).toHaveLength(2);
	});
});

describe('receiving', () => {
	it('delivers a reply once even if the printer sends it twice, and acknowledges both', async () => {
		const { accessory, link } = await ready({ repeatReplies: true });
		const received: Uint8Array[] = [];
		link.onSession(EA, (payload) => received.push(parseEaPayload(payload).data));
		await link.sendMessage(EA, [ea(statusFrame(1))]);
		await tick(20);
		const frames = parseFrames(Uint8Array.from(received.flatMap((data) => [...data])));
		expect(frames).toHaveLength(1);
		expect(link.stats.duplicates).toBeGreaterThanOrEqual(1);
		expect(accessory.unacknowledged.size).toBe(0);
	});

	it('takes a first data packet numbered like the SYN itself as the first', async () => {
		const { accessory, link, log } = setup();
		await link.handshake();
		const received: Uint8Array[] = [];
		link.onSession(CONTROL, (payload) => received.push(payload));
		const message = encodeControlMessage(MESSAGE.authenticationCertificate, [[0, Uint8Array.of(1)]]);
		link.receive(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 0, pan: IAP2.initialPsn, session: CONTROL, payload: message }));
		link.receive(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 1, pan: IAP2.initialPsn, session: CONTROL, payload: message }));
		link.receive(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 1, pan: IAP2.initialPsn, session: CONTROL, payload: message }));
		expect(received).toHaveLength(2);
		expect(link.stats.duplicates).toBe(1);
		expect(log.some((line) => /first data packet is numbered 0, like its SYN; taking it as the first/.test(line))).toBe(true);
		expect(accessory.violations).toEqual([]);
	});

	it('never skips a lost first data packet: the next one is dropped until the lost one comes again', async () => {
		const { link } = setup();
		await link.handshake();
		const received: number[] = [];
		link.onSession(CONTROL, (payload) => received.push(parseControlMessage(payload).params[0][1][0]));
		const message = (n: number) => encodeControlMessage(MESSAGE.authenticationCertificate, [[0, Uint8Array.of(n)]]);
		const packet = (psn: number) =>
			encodeLinkPacket({ control: LINK_CONTROL.ack, psn, pan: IAP2.initialPsn, session: CONTROL, payload: message(psn) });
		// The SYN was 0; packet 1 is lost and 2 arrives first.
		link.receive(packet(2));
		expect(received).toEqual([]);
		expect(link.stats.outOfOrder).toBe(1);
		link.receive(packet(1));
		link.receive(packet(2));
		expect(received).toEqual([1, 2]);
	});

	it('a RST from the printer fails the link', async () => {
		const { link } = await ready();
		const failed = vi.fn();
		link.onFailure(failed);
		link.receive(encodeLinkPacket({ control: LINK_CONTROL.rst, psn: 0, pan: 0, session: 0 }));
		expect(failed).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringMatching(/reset the link \(RST\)/) }));
		await expect(link.sendMessage(EA, [ea(statusFrame(1))])).rejects.toBeInstanceOf(Iap2Error);
	});

	it('a new SYN once the link is up fails it', async () => {
		const { link } = await ready();
		link.receive(
			encodeLinkPacket({ control: LINK_CONTROL.syn, psn: 0, pan: 0, session: CONTROL, payload: encodeLinkParams(ACCESSORY_LINK_PARAMS) })
		);
		expect(link.failure?.message).toMatch(/started the link over/);
	});

	it('a write that fails fails the link', async () => {
		const broken = new Iap2Link({
			write: async () => {
				throw new Error('port gone');
			},
			timing: FAST_LINK,
			eaSessionId: 1,
			initialPsn: IAP2.initialPsn
		});
		await expect(broken.handshake()).rejects.toMatchObject({ message: expect.stringMatching(/port gone/) });
	});
});

describe('the mode lock goes with the link, not the External Accessory session (as live)', () => {
	const json = (id: number) => `{"method":"mixed_status","params":{},"id":${id}}`;
	const legacy = (id: number) => buildLegacyJsonFrame(json(id), deriveLegacyKey(TEST_BLUETOOTH_MAC), id);
	const plain = (id: number) => buildPlainJsonFrame(json(id), id);

	for (const [first, then, name] of [
		[plain, legacy, 'plaintext first, then legacy'],
		[legacy, plain, 'legacy first, then plaintext']
	] as const) {
		it(`${name} in a restarted session: refused with -8201`, async () => {
			const { accessory, link, control } = await ready();
			const replies: Uint8Array[] = [];
			link.onSession(EA, (payload) => replies.push(parseEaPayload(payload).data));
			await link.sendMessage(EA, [ea(first(1))]);
			await control.stopSession(IAP2.eaSessionId);
			await control.startSession(ACCESSORY_PROTOCOL_ID, IAP2.eaSessionId);
			await link.sendMessage(EA, [ea(then(2))]);
			await tick(20);
			const answers = parseFrames(Uint8Array.from(replies.flatMap((data) => [...data])));
			expect(answers).toHaveLength(2);
			expect(new TextDecoder().decode(answers[1].body)).toBe(JSON.stringify(PARSE_ERROR_EVENT));
			expect(accessory.printer.commands).toHaveLength(1);
			expect(accessory.eaStops).toBe(1);
		});
	}
});

describe('the floor under every packet', () => {
	it('refuses a control message off the allowlist before writing anything', async () => {
		const { accessory, link } = await ready();
		const before = accessory.hostPackets.length;
		const error = await link
			.sendMessage(CONTROL, [encodeControlMessage(MESSAGE.authenticationFailed)])
			.catch((caught: unknown) => caught);
		expect(isPrinterError(error, 'forbidden')).toBe(true);
		expect(accessory.hostPackets).toHaveLength(before);
		// The link itself still works.
		await expect(link.sendMessage(EA, [ea(statusFrame(1))])).resolves.toMatchObject({ packets: 1 });
	});

	it('checks every packet of a message before writing any: a refused one writes nothing', async () => {
		const { accessory, link } = await ready();
		const before = accessory.hostPackets.length;
		const psnBefore = accessory.hostDataPackets.at(-1)?.psn;
		await expect(link.sendMessage(EA, [ea(statusFrame(1)), encodeEaPayload(2, Uint8Array.of(1))])).rejects.toMatchObject({
			code: 'forbidden'
		});
		await expect(link.sendMessage(EA, [ea(new Uint8Array(10)), ea(new Uint8Array(949))])).rejects.toBeInstanceOf(RangeError);
		expect(accessory.hostPackets).toHaveLength(before);
		// No sequence number was used up: the next packet follows on.
		await link.sendMessage(EA, [ea(statusFrame(1))]);
		expect(accessory.hostDataPackets.at(-1)?.psn).toBe(((psnBefore as number) + 1) & 0xff);
	});

	it('refuses data for another External Accessory session, and data on other sessions', async () => {
		const { accessory, link } = await ready();
		const before = accessory.hostPackets.length;
		await expect(link.sendMessage(EA, [encodeEaPayload(2, Uint8Array.of(1))])).rejects.toMatchObject({ code: 'forbidden' });
		await expect(link.sendMessage(11, [Uint8Array.of(1, 2)])).rejects.toMatchObject({ code: 'forbidden' });
		expect(accessory.hostPackets).toHaveLength(before);
	});

	it('sends nothing on a link that is not set up', async () => {
		const { link } = setup();
		await expect(link.sendMessage(EA, [ea(statusFrame(1))])).rejects.toMatchObject({ stage: 'link' });
	});
});

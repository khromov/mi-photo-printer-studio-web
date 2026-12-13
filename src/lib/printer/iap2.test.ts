/**
 * The iAP2 codec (iap2.ts): packets, checksums, the stream reader, link parameters, control
 * messages and External Accessory payloads, against the SYN a real 1S sent (it holds link
 * parameters only, no identifiers) and hand-built vectors.
 */
import { describe, expect, it } from 'vitest';
import {
	ControlReader,
	IAP2_DETECT,
	Iap2FormatError,
	Iap2Reader,
	LINK_CONTROL,
	MESSAGE,
	SESSION_TYPE,
	describeControl,
	eaChunkSize,
	encodeControlMessage,
	encodeEaPayload,
	encodeLinkPacket,
	encodeLinkParams,
	encodeParams,
	findExternalAccessoryProtocol,
	iap2Checksum,
	isAcknowledgedBy,
	listExternalAccessoryProtocols,
	nextPsn,
	parseControlMessage,
	parseEaPayload,
	parseLinkPacket,
	parseLinkParams,
	parseParams,
	readBluetoothAddress,
	sessionOfType,
	startSessionParams,
	stopSessionParams,
	type Iap2ReadEvent
} from './iap2';
import { ACCESSORY_LINK_PARAMS, ACCESSORY_SYN } from './test-utils';

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join(' ');
const sum = (data: Uint8Array) => data.reduce((total, byte) => total + byte, 0) & 0xff;

describe('iAP2 link packets', () => {
	it('reads the SYN a real 1S sent: its link parameters, sessions 10 and 12', () => {
		const packet = parseLinkPacket(ACCESSORY_SYN);
		expect(packet).toMatchObject({ control: LINK_CONTROL.syn, psn: 0, pan: 0, session: 10 });
		expect(parseLinkParams(packet.payload)).toEqual(ACCESSORY_LINK_PARAMS);
		expect(sessionOfType(ACCESSORY_LINK_PARAMS, SESSION_TYPE.control)).toBe(10);
		expect(sessionOfType(ACCESSORY_LINK_PARAMS, SESSION_TYPE.externalAccessory)).toBe(12);
		expect(sessionOfType(ACCESSORY_LINK_PARAMS, SESSION_TYPE.fileTransfer)).toBeNull();
		// And writes it back byte for byte.
		expect(encodeLinkPacket({ ...packet, payload: encodeLinkParams(ACCESSORY_LINK_PARAMS) })).toEqual(ACCESSORY_SYN);
	});

	it('builds the SYN+ACK that echoes those parameters, and a bare ACK', () => {
		const payload = parseLinkPacket(ACCESSORY_SYN).payload;
		const synAck = encodeLinkPacket({ control: 0xc0, psn: 0x2b, pan: 0, session: 0, payload });
		expect(hex(synAck.subarray(0, 9))).toBe('ff 5a 00 1a c0 2b 00 00 a2');
		expect(synAck.subarray(9, 25)).toEqual(payload);
		expect(sum(synAck.subarray(0, 9))).toBe(0);
		expect(sum(synAck.subarray(9))).toBe(0);
		expect(hex(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 0x2c, pan: 0x01, session: 0 }))).toBe(
			'ff 5a 00 09 40 2c 01 00 31'
		);
	});

	it('round-trips a data packet, and its length counts the header and both checksums', () => {
		const payload = Uint8Array.of(0x00, 0x01, 0x7e, 0x64);
		const packet = encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 7, pan: 3, session: 12, payload });
		expect(packet.length).toBe(9 + payload.length + 1);
		expect((packet[2] << 8) | packet[3]).toBe(packet.length);
		expect(parseLinkPacket(packet)).toMatchObject({ control: 0x40, psn: 7, pan: 3, session: 12, payload });
	});

	it('refuses broken packets', () => {
		const good = encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 1, pan: 1, session: 12, payload: Uint8Array.of(1, 2, 3) });
		const header = good.slice();
		header[8] ^= 1;
		const body = good.slice();
		body[10] ^= 1;
		const start = good.slice();
		start[1] = 0x55;
		for (const broken of [good.subarray(0, 8), good.subarray(0, good.length - 1), header, body, start]) {
			expect(() => parseLinkPacket(broken)).toThrow(Iap2FormatError);
		}
		expect(() => encodeLinkPacket({ control: 256, psn: 0, pan: 0, session: 0 })).toThrow(RangeError);
	});

	it('checksums make the bytes they cover sum to zero', () => {
		const data = Uint8Array.of(1, 2, 3, 250);
		expect((sum(data) + iap2Checksum(data)) & 0xff).toBe(0);
		expect(iap2Checksum(new Uint8Array(0))).toBe(0);
	});

	it('names control bits', () => {
		expect(describeControl(0xc0)).toBe('SYN+ACK');
		expect(describeControl(0x10)).toBe('RST');
		expect(describeControl(0)).toBe('0x00');
	});

	it('sequence numbers wrap at 256, and an ACK covers up to 127 numbers behind it', () => {
		expect(nextPsn(0xff)).toBe(0);
		expect(isAcknowledgedBy(0x2c, 0x2c)).toBe(true);
		expect(isAcknowledgedBy(0xfe, 0x01)).toBe(true);
		expect(isAcknowledgedBy(0x02, 0x01)).toBe(false);
		expect(isAcknowledgedBy(0x2c, 0x2b)).toBe(false);
	});
});

describe('the iAP2 stream reader', () => {
	const ack = encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 1, pan: 0x2c, session: 0 });
	const data = encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 2, pan: 0x2c, session: 12, payload: Uint8Array.of(0, 1, 9) });
	const kinds = (events: Iap2ReadEvent[]) => events.map((event) => event.kind);

	it('finds the detect, packets, and packets split anywhere', () => {
		const stream = Uint8Array.from([...IAP2_DETECT, ...ACCESSORY_SYN, ...ack, ...data]);
		for (const size of [1, 2, 5, 9, 26, stream.length]) {
			const reader = new Iap2Reader();
			const events: Iap2ReadEvent[] = [];
			for (let offset = 0; offset < stream.length; offset += size) events.push(...reader.push(stream.subarray(offset, offset + size)));
			expect(kinds(events)).toEqual(['detect', 'packet', 'packet', 'packet']);
			expect(reader.pending).toBe(0);
		}
	});

	it('skips junk and resyncs after a bad header', () => {
		const badHeader = ack.slice();
		badHeader[8] ^= 0xff;
		const events = new Iap2Reader().push(Uint8Array.from([0x00, 0x7e, ...badHeader, 0xff, 0x00, ...data]));
		expect(kinds(events).filter((kind) => kind === 'packet')).toHaveLength(1);
		expect(events.find((event) => event.kind === 'packet')).toMatchObject({ packet: { psn: 2, session: 12 } });
		expect(kinds(events)).toContain('skipped');
	});

	it('drops a packet whose payload is damaged, whole, and says which', () => {
		const damaged = data.slice();
		damaged[10] ^= 0x40;
		const events = new Iap2Reader().push(Uint8Array.from([...damaged, ...ack]));
		expect(events).toEqual([
			{ kind: 'corrupt', psn: 2, session: 12, bytes: data.length },
			expect.objectContaining({ kind: 'packet' })
		]);
	});

	it('does not wait on a header that claims more than the link allows', () => {
		const reader = new Iap2Reader();
		reader.maxPacketLength = 960;
		// A header with a valid checksum claiming 4000 bytes, then a real packet.
		const bogus = encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 9, pan: 9, session: 0 });
		bogus[2] = 0x0f;
		bogus[3] = 0xa0;
		bogus[8] = iap2Checksum(bogus, 0, 8);
		const events = reader.push(Uint8Array.from([...bogus, ...ack]));
		expect(events.at(-1)).toMatchObject({ kind: 'packet', packet: { psn: 1 } });
	});
});

describe('iAP2 control messages', () => {
	it('encodes StartExternalAccessoryProtocolSession exactly', () => {
		const message = encodeControlMessage(MESSAGE.startExternalAccessoryProtocolSession, startSessionParams(5, 1));
		expect(hex(message)).toBe('40 40 00 11 ea 00 00 05 00 00 05 00 06 00 01 00 01');
		expect(parseControlMessage(message)).toEqual({
			id: 0xea00,
			params: [
				[0, Uint8Array.of(5)],
				[1, Uint8Array.of(0, 1)]
			]
		});
		expect(hex(encodeControlMessage(MESSAGE.stopExternalAccessoryProtocolSession, stopSessionParams(1)))).toBe(
			'40 40 00 0c ea 01 00 06 00 00 00 01'
		);
		expect(hex(encodeControlMessage(MESSAGE.startIdentification))).toBe('40 40 00 06 1d 00');
	});

	it('refuses parameters that run past the end, and messages of the wrong length', () => {
		expect(() => parseParams(Uint8Array.of(0, 9, 0, 1, 2))).toThrow(Iap2FormatError);
		expect(() => parseParams(Uint8Array.of(0, 2, 0, 1))).toThrow(Iap2FormatError);
		const message = encodeControlMessage(MESSAGE.startIdentification);
		expect(() => parseControlMessage(Uint8Array.from([...message, 0]))).toThrow(Iap2FormatError);
		expect(() => parseControlMessage(Uint8Array.of(0x41, 0x40, 0, 6, 0x1d, 0))).toThrow(Iap2FormatError);
	});

	it('reassembles messages split across packets, and several in one', () => {
		const a = encodeControlMessage(MESSAGE.authenticationCertificate, [[0, new Uint8Array(608)]]);
		const b = encodeControlMessage(MESSAGE.identificationInformation, [[0, Uint8Array.of(65, 0)]]);
		const stream = Uint8Array.from([...a, ...b]);
		const reader = new ControlReader();
		const ids: number[] = [];
		for (let offset = 0; offset < stream.length; offset += 100) {
			const { messages, problems } = reader.push(stream.subarray(offset, offset + 100));
			expect(problems).toEqual([]);
			ids.push(...messages.map((message) => message.id));
		}
		expect(ids).toEqual([0xaa01, 0x1d01]);
		expect(reader.push(Uint8Array.from([...b, ...b])).messages).toHaveLength(2);
	});

	it('drops control data that does not start a message', () => {
		const { messages, problems } = new ControlReader().push(Uint8Array.of(1, 2, 3, 4, 5, 6, 7));
		expect(messages).toEqual([]);
		expect(problems[0]).toMatch(/do not start a message/);
	});

	it('finds the External Accessory protocol by name, wherever the printer numbers it', () => {
		const text = (value: string) => new TextEncoder().encode(`${value}\0`);
		const protocol = (id: number, name: string) =>
			[
				10,
				encodeParams([
					[0, Uint8Array.of(id)],
					[1, text(name)],
					[2, Uint8Array.of(1)]
				])
			] as const;
		const identification = [
			[0, text('Test printer')] as const,
			protocol(3, 'com.example.other'),
			protocol(9, 'com.hannto.mint'),
			[10, Uint8Array.of(0, 9, 0, 1, 2)] as const // a group that does not parse: skipped
		];
		expect(findExternalAccessoryProtocol(identification, 'com.hannto.mint')).toBe(9);
		expect(findExternalAccessoryProtocol(identification, 'com.hannto')).toBeNull();
		expect(listExternalAccessoryProtocols(identification)).toEqual([
			'com.example.other (3)',
			'com.hannto.mint (9)',
			'(unreadable)'
		]);
	});
});

describe("the printer's Bluetooth address in its identification", () => {
	const text = (value: string) => new TextEncoder().encode(`${value}\0`);
	const transport = (address?: Uint8Array) =>
		[
			17,
			encodeParams([
				[0, Uint8Array.of(0, 1)],
				[1, text('BT-Transport')],
				[2, new Uint8Array(0)],
				...(address ? [[3, address] as const] : [])
			])
		] as const;
	const bytes = Uint8Array.of(0xda, 0x7e, 0x3c, 0x95, 0xb1, 0x46); // TEST_BLUETOOTH_MAC, display order

	it('takes group 17, sub-parameter 3: six raw bytes in display order', () => {
		expect(readBluetoothAddress([[0, text('Test printer')], transport(bytes)])).toEqual({ address: bytes });
	});

	it('looks at every group: a bad one first does not hide a good one; one that carries iAP2 wins', () => {
		const other = Uint8Array.of(0x02, 0x11, 0x22, 0x33, 0x44, 0x55);
		const plainGroup = (address: Uint8Array) =>
			[
				17,
				encodeParams([
					[0, Uint8Array.of(0, 2)],
					[1, text('Other')],
					[3, address]
				])
			] as const;
		expect(readBluetoothAddress([transport(new Uint8Array(6)), transport(bytes)])).toEqual({ address: bytes });
		expect(readBluetoothAddress([transport(bytes.subarray(0, 5)), plainGroup(other)])).toEqual({ address: other });
		// A component without sub-parameter 2 first, the one that carries iAP2 second: the second.
		expect(readBluetoothAddress([plainGroup(other), transport(bytes)])).toEqual({ address: bytes });
		expect(readBluetoothAddress([transport(bytes), plainGroup(other)])).toEqual({ address: bytes });
	});

	it('says why when it is missing or malformed', () => {
		expect(readBluetoothAddress([[0, text('Test printer')]])).toEqual({ problem: 'no Bluetooth transport component in the identification' });
		expect(readBluetoothAddress([transport()])).toEqual({ problem: 'no Bluetooth address in the transport component' });
		expect(readBluetoothAddress([transport(bytes.subarray(0, 5))])).toEqual({ problem: 'a Bluetooth address of 5 bytes, not 6' });
		expect(readBluetoothAddress([transport(text('DA:7E:3C:95:B1:46'))])).toMatchObject({ problem: expect.stringMatching(/18 bytes, not 6/) });
		expect(readBluetoothAddress([transport(new Uint8Array(6))])).toEqual({ problem: 'a Bluetooth address that is all zeros or all ones' });
		expect(readBluetoothAddress([transport(new Uint8Array(6).fill(0xff))])).toEqual({ problem: 'a Bluetooth address that is all zeros or all ones' });
		expect(readBluetoothAddress([transport(new Uint8Array(0))])).toEqual({ problem: 'a Bluetooth address of 0 bytes, not 6' });
		expect(readBluetoothAddress([transport(new Uint8Array(0)), transport(new Uint8Array(6))])).toEqual({
			problem: 'a Bluetooth address of 0 bytes, not 6; a Bluetooth address that is all zeros or all ones'
		});
		expect(readBluetoothAddress([[17, Uint8Array.of(0, 9, 0, 3, 1)]])).toEqual({ problem: 'a transport component that cannot be read' });
	});
});

describe('External Accessory payloads', () => {
	it('put the session id in front, big-endian', () => {
		const payload = encodeEaPayload(0x0102, Uint8Array.of(0x7e, 0x64));
		expect(hex(payload)).toBe('01 02 7e 64');
		expect(parseEaPayload(payload)).toEqual({ sessionId: 0x0102, data: Uint8Array.of(0x7e, 0x64) });
		expect(() => parseEaPayload(Uint8Array.of(1))).toThrow(Iap2FormatError);
	});

	it('fit 948 protocol bytes in a 960-byte packet: a 1,014-byte file frame takes two', () => {
		expect(eaChunkSize(960)).toBe(948);
		expect(Math.ceil(1014 / eaChunkSize(960))).toBe(2);
	});
});

describe('wrong input', () => {
	it('refuses malformed link parameters', () => {
		expect(() => parseLinkParams(new Uint8Array(9))).toThrow(Iap2FormatError);
		expect(() => parseLinkParams(new Uint8Array(12))).toThrow(Iap2FormatError);
	});
});

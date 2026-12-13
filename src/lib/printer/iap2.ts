/**
 * Apple's iAP2 accessory protocol, the device side, as far as the 1S needs it.
 *
 * The 1S advertises an "Apple Inc." Bluetooth service on RFCOMM channel 22: an iAP2 accessory
 * link, the way an iPhone talks to it. It is also the channel Chromium's Web Serial lands on
 * on macOS (DEVELOPMENT.md, Bluetooth). Inside that link the printer offers one External
 * Accessory protocol, `com.hannto.mint`, which carries the ordinary Hannto frames of hannto.ts.
 * So a page can print through it by playing the iPhone's part: the link layer below
 * (iap2-link.ts), a short control-session exchange (iap2-control.ts), then Hannto frames in an
 * External Accessory session (iap2-transport.ts): legacy frames keyed from the Bluetooth
 * address the printer names in its identification (readBluetoothAddress below).
 *
 * Layouts follow JJTech0130's public iAP2 Wireshark dissector and link-handshake notes. The
 * parameter ids of StartExternalAccessoryProtocolSession (0 protocol, 1 session) were accepted
 * by a real 1S but are not confirmed by a public source.
 *
 * Detect: `FF 55 02 00 EE 10`. The 1S sends it as soon as the channel opens; the device echoes
 * it, and the accessory then proposes the link with a SYN.
 *
 * Link packet, big-endian (a packet without payload is the 9-byte header alone):
 *
 *   0  FF 5A start of packet        6  packet acknowledgement number (PAN)
 *   2  length u16, whole packet     7  session id (0 on packets that carry no session data)
 *   4  control: SYN 80, ACK 40,     8  header checksum
 *      EAK 20, RST 10, SLP 08       9  payload, then one payload checksum byte
 *   5  packet sequence number (PSN)
 *
 * Each checksum makes the bytes it covers (header bytes 0..8, or payload + checksum) sum to 0
 * mod 256. Sequence numbers are one byte and wrap; an ACK acknowledges every packet up to and
 * including its PAN.
 *
 * SYN payload, the link parameters: version u8, maximum outstanding packets u8, maximum packet
 * length u16, retransmission timeout u16 (ms), cumulative ACK timeout u16 (ms), maximum
 * retransmissions u8, maximum cumulative ACKs u8, then one (id, type, version) triple per
 * session: type 0 control, 1 file transfer, 2 External Accessory. The 1S proposes version 1,
 * 4 outstanding, 960-byte packets, 60000 / 1000 ms, 30 retransmissions, 3 cumulative ACKs,
 * control session 10 and External Accessory session 12; the device accepts by echoing them in
 * its SYN+ACK.
 *
 * Control-session message: `40 40`, length u16 (whole message), message id u16, then
 * parameters, each a length u16 (with its own 4-byte header), an id u16 and the data. A group
 * parameter nests further parameters in its data.
 *
 * External Accessory session data: the session id u16 the device chose when it started the
 * session, then the protocol's bytes; the accessory answers the same way.
 *
 * Pure and dependency-free, like hannto.ts.
 */

/** The iAP2 detect sequence, sent by both sides before the link is set up. */
export const IAP2_DETECT: Uint8Array<ArrayBuffer> = Uint8Array.of(0xff, 0x55, 0x02, 0x00, 0xee, 0x10);

/** Start of an iAP2 link packet. */
export const PACKET_START = [0xff, 0x5a] as const;
/** Bytes of a packet before its payload. */
export const PACKET_HEADER_LENGTH = 9;
/** Header plus the payload checksum: what a packet with a payload adds to it. */
export const PACKET_OVERHEAD = PACKET_HEADER_LENGTH + 1;

/** Bits of the control byte. */
export const LINK_CONTROL = { syn: 0x80, ack: 0x40, eak: 0x20, rst: 0x10, slp: 0x08 } as const;

/** Session types in the SYN parameters. */
export const SESSION_TYPE = { control: 0, fileTransfer: 1, externalAccessory: 2 } as const;

/** Control-session messages this app deals with, by id. */
export const MESSAGE = {
	requestAuthenticationCertificate: 0xaa00,
	authenticationCertificate: 0xaa01,
	requestAuthenticationChallengeResponse: 0xaa02,
	authenticationResponse: 0xaa03,
	authenticationFailed: 0xaa04,
	authenticationSucceeded: 0xaa05,
	startIdentification: 0x1d00,
	identificationInformation: 0x1d01,
	identificationAccepted: 0x1d02,
	identificationRejected: 0x1d03,
	startExternalAccessoryProtocolSession: 0xea00,
	stopExternalAccessoryProtocolSession: 0xea01
} as const;

/** Start of every control-session message. */
export const CONTROL_MESSAGE_START = 0x4040;
/** Marker, length and message id. */
export const CONTROL_HEADER_LENGTH = 6;
/** Length and id in front of every parameter. */
export const PARAM_HEADER_LENGTH = 4;

/** IdentificationInformation: the group describing one External Accessory protocol. */
export const IDENTIFICATION_EA_PROTOCOL = 10;
/** Inside that group: the protocol's id (u8) and its name (NUL-terminated UTF-8). */
export const EA_PROTOCOL_ID = 0;
export const EA_PROTOCOL_NAME = 1;

/**
 * IdentificationInformation: a group describing one of the accessory's Bluetooth transport
 * components. On the 1S: 0 the component id (u16), 1 its name ("BT-Transport"), 2 empty (its
 * presence says the component carries iAP2), and 3 the printer's Bluetooth address, 6 raw bytes
 * in display order (the first octet first), the same as `mac` in its device_info.
 */
export const IDENTIFICATION_BLUETOOTH_TRANSPORT = 17;
export const BLUETOOTH_TRANSPORT_SUPPORTS_IAP2 = 2;
export const BLUETOOTH_TRANSPORT_ADDRESS = 3;

/** The External Accessory session id in front of every EA payload. */
export const EA_SESSION_ID_LENGTH = 2;

export class Iap2FormatError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'Iap2FormatError';
	}
}

/* -------------------------------------------------------------- numbers */

/** The checksum byte for `bytes[start..end)`: it makes them sum to 0 mod 256. */
export function iap2Checksum(bytes: Uint8Array, start = 0, end = bytes.length): number {
	let sum = 0;
	for (let i = start; i < end; i++) sum += bytes[i];
	return (0x100 - (sum & 0xff)) & 0xff;
}

function sumsToZero(bytes: Uint8Array, start: number, end: number): boolean {
	let sum = 0;
	for (let i = start; i < end; i++) sum += bytes[i];
	return (sum & 0xff) === 0;
}

/** The sequence number after `psn` (one byte, wrapping). */
export function nextPsn(psn: number): number {
	return (psn + 1) & 0xff;
}

/**
 * True if an ACK with acknowledgement number `pan` covers the packet numbered `psn`: `psn` is
 * `pan` or up to 127 numbers before it (sequence numbers wrap at 256).
 */
export function isAcknowledgedBy(psn: number, pan: number): boolean {
	return ((pan - psn) & 0xff) < 128;
}

function u16(value: number): Uint8Array<ArrayBuffer> {
	return Uint8Array.of((value >> 8) & 0xff, value & 0xff);
}

function readU16(bytes: Uint8Array, offset: number): number {
	return (bytes[offset] << 8) | bytes[offset + 1];
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

function isByte(value: number): boolean {
	return Number.isInteger(value) && value >= 0 && value <= 0xff;
}

/* ------------------------------------------------------------ link packets */

export interface LinkPacketFields {
	control: number;
	psn: number;
	pan: number;
	session: number;
	/** Empty for a packet without payload. */
	payload?: Uint8Array;
}

export interface LinkPacket extends Required<LinkPacketFields> {
	/** The complete packet as it was on the wire. */
	raw: Uint8Array;
}

/** Assemble one link packet: header and its checksum, then the payload and its checksum, if any. */
export function encodeLinkPacket(fields: LinkPacketFields): Uint8Array<ArrayBuffer> {
	const payload = fields.payload ?? new Uint8Array(0);
	for (const [name, value] of [
		['control', fields.control],
		['psn', fields.psn],
		['pan', fields.pan],
		['session', fields.session]
	] as const) {
		if (!isByte(value)) throw new RangeError(`iAP2 packet field ${name} out of range: ${value}`);
	}
	const length = PACKET_HEADER_LENGTH + (payload.length > 0 ? payload.length + 1 : 0);
	if (length > 0xffff) throw new RangeError(`An iAP2 packet holds at most 65535 bytes, not ${length}.`);
	const packet = new Uint8Array(length);
	packet.set([PACKET_START[0], PACKET_START[1], length >> 8, length & 0xff]);
	packet[4] = fields.control;
	packet[5] = fields.psn;
	packet[6] = fields.pan;
	packet[7] = fields.session;
	packet[8] = iap2Checksum(packet, 0, 8);
	if (payload.length > 0) {
		packet.set(payload, PACKET_HEADER_LENGTH);
		packet[length - 1] = iap2Checksum(payload);
	}
	return packet;
}

/**
 * Parse exactly one complete link packet: the start bytes, a length that matches the bytes
 * given, and both checksums. Throws an Iap2FormatError otherwise.
 */
export function parseLinkPacket(bytes: Uint8Array): LinkPacket {
	if (bytes.length < PACKET_HEADER_LENGTH) throw new Iap2FormatError(`Truncated iAP2 packet: ${bytes.length} bytes.`);
	if (bytes[0] !== PACKET_START[0] || bytes[1] !== PACKET_START[1]) throw new Iap2FormatError('No iAP2 packet start.');
	const length = readU16(bytes, 2);
	if (length !== bytes.length) {
		throw new Iap2FormatError(`Length mismatch: the header says ${length} bytes, got ${bytes.length}.`);
	}
	if (length === PACKET_HEADER_LENGTH + 1) throw new Iap2FormatError('An iAP2 packet with an empty payload.');
	if (!sumsToZero(bytes, 0, PACKET_HEADER_LENGTH)) throw new Iap2FormatError('Bad iAP2 header checksum.');
	if (length > PACKET_HEADER_LENGTH && !sumsToZero(bytes, PACKET_HEADER_LENGTH, length)) {
		throw new Iap2FormatError('Bad iAP2 payload checksum.');
	}
	return {
		control: bytes[4],
		psn: bytes[5],
		pan: bytes[6],
		session: bytes[7],
		payload: length > PACKET_HEADER_LENGTH ? bytes.subarray(PACKET_HEADER_LENGTH, length - 1) : new Uint8Array(0),
		raw: bytes
	};
}

/** "SYN+ACK", "ACK", "EAK", … for logs. */
export function describeControl(control: number): string {
	const names = Object.entries(LINK_CONTROL)
		.filter(([, bit]) => (control & bit) !== 0)
		.map(([name]) => name.toUpperCase());
	return names.length > 0 ? names.join('+') : `0x${control.toString(16).padStart(2, '0')}`;
}

export type Iap2ReadEvent =
	/** The detect sequence. */
	| { kind: 'detect' }
	| { kind: 'packet'; packet: LinkPacket }
	/** A packet whose header was fine but whose payload checksum was not: dropped, unacknowledged. */
	| { kind: 'corrupt'; psn: number; session: number; bytes: number }
	/** Bytes that could not belong to a packet and were dropped. */
	| { kind: 'skipped'; bytes: number; reason: string };

/**
 * Streaming parser for what the accessory sends: detect sequences and link packets, in pieces,
 * several at once, or behind junk. A header that fails its checksum costs only its first byte
 * (the parser resyncs on the next `FF`); a packet whose header is valid but whose payload
 * checksum is not is reported as `corrupt` and dropped whole, so the sender retransmits it.
 */
export class Iap2Reader {
	#buffer = new Uint8Array(0);

	/**
	 * The longest packet to wait for. A header that claims more is junk that happened to pass
	 * its checksum, and must not hold back the packets behind it. Set from the link parameters.
	 */
	maxPacketLength = 0xffff;

	/** Bytes held back, waiting for the rest of a packet. */
	get pending(): number {
		return this.#buffer.length;
	}

	push(chunk: Uint8Array): Iap2ReadEvent[] {
		const joined = new Uint8Array(this.#buffer.length + chunk.length);
		joined.set(this.#buffer, 0);
		joined.set(chunk, this.#buffer.length);
		let bytes = joined;
		const events: Iap2ReadEvent[] = [];
		const skip = (count: number, reason: string) => {
			events.push({ kind: 'skipped', bytes: count, reason });
			bytes = bytes.subarray(count);
		};

		for (;;) {
			const start = bytes.indexOf(0xff);
			if (start < 0) {
				if (bytes.length > 0) skip(bytes.length, 'no iAP2 start');
				break;
			}
			if (start > 0) skip(start, 'no iAP2 start');
			if (bytes.length < 2) break;
			if (bytes[1] === IAP2_DETECT[1]) {
				if (bytes.length < IAP2_DETECT.length) break;
				if (IAP2_DETECT.every((byte, i) => bytes[i] === byte)) {
					events.push({ kind: 'detect' });
					bytes = bytes.subarray(IAP2_DETECT.length);
				} else {
					skip(1, 'not a detect sequence');
				}
				continue;
			}
			if (bytes[1] !== PACKET_START[1]) {
				skip(1, 'not an iAP2 start');
				continue;
			}
			if (bytes.length < PACKET_HEADER_LENGTH) break;
			const length = readU16(bytes, 2);
			const plausible =
				length >= PACKET_HEADER_LENGTH && length !== PACKET_HEADER_LENGTH + 1 && length <= this.maxPacketLength;
			if (!plausible || !sumsToZero(bytes, 0, PACKET_HEADER_LENGTH)) {
				skip(1, 'bad iAP2 header');
				continue;
			}
			if (bytes.length < length) break;
			const raw = bytes.slice(0, length);
			bytes = bytes.subarray(length);
			if (length > PACKET_HEADER_LENGTH && !sumsToZero(raw, PACKET_HEADER_LENGTH, length)) {
				events.push({ kind: 'corrupt', psn: raw[5], session: raw[7], bytes: length });
				continue;
			}
			events.push({ kind: 'packet', packet: parseLinkPacket(raw) });
		}
		this.#buffer = bytes.slice();
		return events;
	}
}

/* --------------------------------------------------------- link parameters */

export interface SessionParams {
	id: number;
	/** SESSION_TYPE */
	type: number;
	version: number;
}

export interface LinkParams {
	version: number;
	maxOutstanding: number;
	maxPacketLength: number;
	retransmitTimeoutMs: number;
	cumulativeAckTimeoutMs: number;
	maxRetransmissions: number;
	maxCumulativeAcks: number;
	sessions: SessionParams[];
}

/** Fixed fields before the session triples. */
const LINK_PARAMS_FIXED = 10;

/** The SYN payload, read. Throws an Iap2FormatError for a malformed one. */
export function parseLinkParams(payload: Uint8Array): LinkParams {
	if (payload.length < LINK_PARAMS_FIXED || (payload.length - LINK_PARAMS_FIXED) % 3 !== 0) {
		throw new Iap2FormatError(`Malformed iAP2 link parameters (${payload.length} bytes).`);
	}
	const sessions: SessionParams[] = [];
	for (let i = LINK_PARAMS_FIXED; i < payload.length; i += 3) {
		sessions.push({ id: payload[i], type: payload[i + 1], version: payload[i + 2] });
	}
	return {
		version: payload[0],
		maxOutstanding: payload[1],
		maxPacketLength: readU16(payload, 2),
		retransmitTimeoutMs: readU16(payload, 4),
		cumulativeAckTimeoutMs: readU16(payload, 6),
		maxRetransmissions: payload[8],
		maxCumulativeAcks: payload[9],
		sessions
	};
}

export function encodeLinkParams(params: LinkParams): Uint8Array<ArrayBuffer> {
	return concat([
		Uint8Array.of(params.version, params.maxOutstanding),
		u16(params.maxPacketLength),
		u16(params.retransmitTimeoutMs),
		u16(params.cumulativeAckTimeoutMs),
		Uint8Array.of(params.maxRetransmissions, params.maxCumulativeAcks),
		...params.sessions.map((session) => Uint8Array.of(session.id, session.type, session.version))
	]);
}

/** The id of the first session of `type`, or null. */
export function sessionOfType(params: LinkParams, type: number): number | null {
	return params.sessions.find((session) => session.type === type)?.id ?? null;
}

/* ------------------------------------------------------- control messages */

export type Iap2Param = readonly [id: number, data: Uint8Array];

export interface ControlMessage {
	id: number;
	params: Iap2Param[];
}

/** Parameters back to back, each length u16 (with its header), id u16, data. */
export function encodeParams(params: readonly Iap2Param[]): Uint8Array<ArrayBuffer> {
	return concat(
		params.flatMap(([id, data]) => {
			const length = PARAM_HEADER_LENGTH + data.length;
			if (length > 0xffff) throw new RangeError(`An iAP2 parameter holds at most 65531 bytes, not ${data.length}.`);
			return [u16(length), u16(id), data];
		})
	);
}

/**
 * Parameters back to back. Throws an Iap2FormatError if one runs past the end or claims less
 * than its own header; up to 3 trailing bytes (too short for another header) are ignored.
 */
export function parseParams(data: Uint8Array): Iap2Param[] {
	const params: Iap2Param[] = [];
	let offset = 0;
	while (offset + PARAM_HEADER_LENGTH <= data.length) {
		const length = readU16(data, offset);
		if (length < PARAM_HEADER_LENGTH || offset + length > data.length) {
			throw new Iap2FormatError(`Malformed iAP2 parameter at byte ${offset} (length ${length}).`);
		}
		params.push([readU16(data, offset + 2), data.subarray(offset + PARAM_HEADER_LENGTH, offset + length)]);
		offset += length;
	}
	return params;
}

/** One control-session message: `40 40`, length, id, parameters. */
export function encodeControlMessage(id: number, params: readonly Iap2Param[] = []): Uint8Array<ArrayBuffer> {
	const body = encodeParams(params);
	const length = CONTROL_HEADER_LENGTH + body.length;
	if (length > 0xffff) throw new RangeError(`An iAP2 control message holds at most 65535 bytes, not ${length}.`);
	return concat([u16(CONTROL_MESSAGE_START), u16(length), u16(id), body]);
}

/** Exactly one whole control message. Throws an Iap2FormatError otherwise. */
export function parseControlMessage(bytes: Uint8Array): ControlMessage {
	if (bytes.length < CONTROL_HEADER_LENGTH || readU16(bytes, 0) !== CONTROL_MESSAGE_START) {
		throw new Iap2FormatError('Not an iAP2 control message.');
	}
	const length = readU16(bytes, 2);
	if (length !== bytes.length) {
		throw new Iap2FormatError(`Control message length mismatch: it says ${length} bytes, got ${bytes.length}.`);
	}
	return { id: readU16(bytes, 4), params: parseParams(bytes.subarray(CONTROL_HEADER_LENGTH)) };
}

/**
 * Reassembles control messages from the control session's payloads (a long one, such as the
 * printer's identification, may span several packets). Data that does not start a message is
 * reported and dropped.
 */
export class ControlReader {
	#buffer = new Uint8Array(0);

	push(payload: Uint8Array): { messages: ControlMessage[]; problems: string[] } {
		const joined = new Uint8Array(this.#buffer.length + payload.length);
		joined.set(this.#buffer, 0);
		joined.set(payload, this.#buffer.length);
		let bytes: Uint8Array = joined;
		const messages: ControlMessage[] = [];
		const problems: string[] = [];
		while (bytes.length >= CONTROL_HEADER_LENGTH) {
			const length = readU16(bytes, 2);
			if (readU16(bytes, 0) !== CONTROL_MESSAGE_START || length < CONTROL_HEADER_LENGTH) {
				problems.push(`dropped ${bytes.length} byte(s) of control-session data that do not start a message`);
				bytes = new Uint8Array(0);
				break;
			}
			if (bytes.length < length) break;
			try {
				messages.push(parseControlMessage(bytes.slice(0, length)));
			} catch (error) {
				problems.push(error instanceof Error ? error.message : String(error));
			}
			bytes = bytes.subarray(length);
		}
		this.#buffer = bytes.slice();
		return { messages, problems };
	}
}

function text(bytes: Uint8Array): string {
	let end = bytes.length;
	while (end > 0 && bytes[end - 1] === 0) end--;
	return new TextDecoder().decode(bytes.subarray(0, end));
}

/**
 * From IdentificationInformation's parameters: the id of the External Accessory protocol named
 * `name` (e.g. `com.hannto.mint`), or null if the accessory does not offer it. Groups that do
 * not parse are skipped.
 */
export function findExternalAccessoryProtocol(params: readonly Iap2Param[], name: string): number | null {
	for (const [id, data] of params) {
		if (id !== IDENTIFICATION_EA_PROTOCOL) continue;
		let group: Iap2Param[];
		try {
			group = parseParams(data);
		} catch {
			continue;
		}
		const named = group.find(([sub]) => sub === EA_PROTOCOL_NAME);
		const protocol = group.find(([sub]) => sub === EA_PROTOCOL_ID);
		if (named && text(named[1]) === name && protocol && protocol[1].length === 1) return protocol[1][0];
	}
	return null;
}

/** The External Accessory protocols offered in IdentificationInformation, as `name (id)`. */
export function listExternalAccessoryProtocols(params: readonly Iap2Param[]): string[] {
	const names: string[] = [];
	for (const [id, data] of params) {
		if (id !== IDENTIFICATION_EA_PROTOCOL) continue;
		try {
			const group = parseParams(data);
			const named = group.find(([sub]) => sub === EA_PROTOCOL_NAME);
			const protocol = group.find(([sub]) => sub === EA_PROTOCOL_ID);
			names.push(`${named ? text(named[1]) : '?'} (${protocol?.[1][0] ?? '?'})`);
		} catch {
			names.push('(unreadable)');
		}
	}
	return names;
}

/** Why `address` (a transport component's sub-parameter 3) is not a usable address, or null. */
function addressProblem(address: Uint8Array | undefined): string | null {
	if (!address) return 'no Bluetooth address in the transport component';
	if (address.length !== 6) return `a Bluetooth address of ${address.length} bytes, not 6`;
	if (address.every((byte) => byte === 0) || address.every((byte) => byte === 0xff)) {
		return 'a Bluetooth address that is all zeros or all ones';
	}
	return null;
}

/**
 * From IdentificationInformation's parameters: the accessory's Bluetooth address (a group 17,
 * sub-parameter 3), as the 6 bytes in display order, or why none could be read. Every group is
 * looked at: one that says it carries iAP2 (sub-parameter 2) is preferred, any other usable one
 * is taken next, and a problem is only reported when no group has a usable address (6 bytes,
 * not all zeros or all ones). The legacy path's key is made from it (hannto.ts,
 * deriveLegacyKey).
 */
export function readBluetoothAddress(
	params: readonly Iap2Param[]
): { address: Uint8Array<ArrayBuffer> } | { problem: string } {
	const groups = params.filter(([id]) => id === IDENTIFICATION_BLUETOOTH_TRANSPORT);
	if (groups.length === 0) return { problem: 'no Bluetooth transport component in the identification' };
	let fallback: Uint8Array | null = null;
	const problems: string[] = [];
	for (const [, data] of groups) {
		let group: Iap2Param[];
		try {
			group = parseParams(data);
		} catch {
			problems.push('a transport component that cannot be read');
			continue;
		}
		const address = group.find(([sub]) => sub === BLUETOOTH_TRANSPORT_ADDRESS)?.[1];
		const problem = addressProblem(address);
		if (problem) {
			problems.push(problem);
			continue;
		}
		if (group.some(([sub]) => sub === BLUETOOTH_TRANSPORT_SUPPORTS_IAP2)) return { address: (address as Uint8Array).slice() };
		fallback ??= address as Uint8Array;
	}
	if (fallback) return { address: fallback.slice() };
	return { problem: [...new Set(problems)].join('; ') };
}

/** StartExternalAccessoryProtocolSession's parameters: protocol id u8 (0), session id u16 (1). */
export function startSessionParams(protocolId: number, sessionId: number): Iap2Param[] {
	return [
		[0, Uint8Array.of(protocolId)],
		[1, u16(sessionId)]
	];
}

/** StopExternalAccessoryProtocolSession's parameter: session id u16 (0). */
export function stopSessionParams(sessionId: number): Iap2Param[] {
	return [[0, u16(sessionId)]];
}

/* ------------------------------------------------- External Accessory data */

/** The External Accessory session id u16, then `data`. */
export function encodeEaPayload(sessionId: number, data: Uint8Array): Uint8Array<ArrayBuffer> {
	return concat([u16(sessionId), data]);
}

export function parseEaPayload(payload: Uint8Array): { sessionId: number; data: Uint8Array } {
	if (payload.length < EA_SESSION_ID_LENGTH) throw new Iap2FormatError('An External Accessory payload without a session id.');
	return { sessionId: readU16(payload, 0), data: payload.subarray(EA_SESSION_ID_LENGTH) };
}

/** Protocol bytes per packet on an External Accessory session with this maximum packet length. */
export function eaChunkSize(maxPacketLength: number): number {
	return maxPacketLength - PACKET_OVERHEAD - EA_SESSION_ID_LENGTH;
}

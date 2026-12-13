/**
 * Hannto's Bluetooth frame format and the two ways this app fills it, both on RFCOMM channel 1
 * of the 1S (firmware 2.1.2_0015), with no DH handshake, no BLE and no account:
 *
 *   plaintext  encryption type 0: the JSON as is. Only a printer that has been added to the
 *              Xiaomi Mi Home app ("activated") takes it; one that has not answers every such
 *              command with `event.rpt_err` -8201. The official plugin starts every connection
 *              this way. Verified live: status, device info, and printing a photo.
 *   legacy     encryption type 2: standard RC4 keyed with eight bytes taken from the printer's
 *              public Bluetooth MAC address. Works whether or not the printer was added to
 *              Mi Home. Verified live: status, device info, and printing a photo.
 *
 * The legacy key is public (anyone nearby can read the MAC) and plaintext has none, so neither
 * is security: never treat either as authentication or confidentiality.
 *
 * Frame, little-endian throughout (N = body length, at most 1023):
 *
 *   0     0x7e start marker            10  msg_sn u32
 *   1     version 0x64                 14  package total u16
 *   2     reserved 0                   16  package number u16
 *   3     channel (1 JSON, 2 file)     18  attribute u16: bits 0-9 N, 10-12 encryption, 13 split
 *   4     interactive (6 request)      20  body (N bytes, encrypted for type 2)
 *   5     encoding (3 JSON, 2 file)    20+N  checksum = sum(bytes 1 .. 19+N) & 0xff
 *   6     arc_msg_sn u32               21+N  0x7e end marker
 *
 * There is no byte stuffing: 0x7e may appear anywhere inside a frame, so frames are found by
 * length, never by scanning for the end marker.
 *
 * Pure and dependency-free on purpose: scripts/bluetooth-smoke.ts loads this exact file into
 * Node to check it against a real printer.
 */

export const FRAME_MARKER = 0x7e;
export const FRAME_VERSION = 0x64;
/** Bytes before the body. */
export const HEADER_LENGTH = 20;
/** Header, checksum and end marker. */
export const FRAME_OVERHEAD = 22;
/** The attribute's 10-bit length field. */
export const MAX_BODY_LENGTH = 0x3ff;

export const CHANNEL = { json: 1, file: 2 } as const;
export const INTERACTIVE = { request: 6, response: 7 } as const;
/** The SDK labels file data "hex" even though the body is raw bytes. */
export const ENCODING = { file: 2, json: 3 } as const;
export const ENCRYPTION = { none: 0, legacyRc4: 2 } as const;
/** Attribute bit marking one package of a multi-package (split) message. */
export const SPLIT_FLAG = 0x2000;

/**
 * Image bytes per legacy file frame. With the 4-byte job id in front that is an 896-byte body
 * and a 918-byte frame, exactly what Hannto's SDK sends on that path.
 */
export const LEGACY_FILE_CHUNK = 892;

/**
 * Image bytes per plaintext file frame: the official plugin's 988. With the job id that is a
 * 992-byte body and a 1014-byte frame.
 */
export const PLAIN_FILE_CHUNK = 988;

/** The largest sequence number; the next one after it is 1 again. */
const MAX_SEQUENCE = 0xffffffff;

/* -------------------------------------------------------------------- MAC */

/**
 * The six octets of a MAC written in normal display order ("DA:7E:3C:95:B1:46", colons or
 * hyphens, any case). Not the byte-reversed form in MiBeacon advertisements. Throws a
 * RangeError for anything else.
 */
export function parseMac(text: string): Uint8Array<ArrayBuffer> {
	const parts = text.trim().split(/[:-]/);
	if (parts.length !== 6 || !parts.every((part) => /^[0-9a-f]{2}$/i.test(part))) {
		throw new RangeError(
			`Not a Bluetooth address: ${JSON.stringify(text)}. Expected six pairs of hex digits, like 12:34:56:78:9A:BC.`
		);
	}
	return Uint8Array.from(parts, (part) => parseInt(part, 16));
}

/** "DA:7E:3C:95:B1:46", or null if `text` is not a MAC. */
export function normalizeMac(text: string): string | null {
	try {
		return [...parseMac(text)].map((byte) => byte.toString(16).padStart(2, '0')).join(':').toUpperCase();
	} catch {
		return null;
	}
}

/**
 * The eight-byte legacy key, `m2 m5 m3 (m0 & 0x0f) (m3 & 0xf0) m0 m1 m4`: the permutation in
 * the firmware at 0x10908c and in the SDK's SecryptRC4Util. Recompute it whenever needed;
 * there is nothing to store.
 */
export function deriveLegacyKey(mac: string | Uint8Array): Uint8Array<ArrayBuffer> {
	const m = typeof mac === 'string' ? parseMac(mac) : mac;
	if (m.length !== 6) throw new RangeError('A Bluetooth address has six bytes.');
	return Uint8Array.of(m[2], m[5], m[3], m[0] & 0x0f, m[3] & 0xf0, m[0], m[1], m[4]);
}

/* -------------------------------------------------------------------- RC4 */

/**
 * Standard RC4: key schedule, then the keystream XORed over `input`. No nonce, no dropped
 * bytes. Encryption and decryption are the same call, and every call starts from a fresh
 * state: one call per frame body, never a stream carried between packets or directions.
 */
export function legacyRc4(key: Uint8Array, input: Uint8Array): Uint8Array<ArrayBuffer> {
	if (key.length === 0 || key.length > 256) throw new RangeError('RC4 keys are 1 to 256 bytes.');
	const s = new Uint8Array(256);
	for (let i = 0; i < 256; i++) s[i] = i;
	for (let i = 0, j = 0; i < 256; i++) {
		j = (j + s[i] + key[i % key.length]) & 0xff;
		const t = s[i];
		s[i] = s[j];
		s[j] = t;
	}
	const output = new Uint8Array(input.length);
	for (let n = 0, i = 0, j = 0; n < input.length; n++) {
		i = (i + 1) & 0xff;
		j = (j + s[i]) & 0xff;
		const t = s[i];
		s[i] = s[j];
		s[j] = t;
		output[n] = input[n] ^ s[(s[i] + s[j]) & 0xff];
	}
	return output;
}

/* ---------------------------------------------------------------- framing */

export interface FrameFields {
	channel: number;
	interactive: number;
	encoding: number;
	arcMsgSn: number;
	msgSn: number;
	packageTotal: number;
	packageNumber: number;
	/** 0..7, bits 10-12 of the attribute. */
	encryption: number;
	split: boolean;
	/** Already encrypted. */
	body: Uint8Array;
}

export interface Frame extends FrameFields {
	attribute: number;
	/** The complete frame as it was on the wire. */
	raw: Uint8Array;
}

/** Sum of bytes 1 .. length-3 of a complete frame, mod 256. */
export function frameChecksum(frame: Uint8Array): number {
	let sum = 0;
	for (let i = 1; i < frame.length - 2; i++) sum += frame[i];
	return sum & 0xff;
}

function isUint(value: number, max: number): boolean {
	return Number.isInteger(value) && value >= 0 && value <= max;
}

/** Assemble one frame around an already encrypted body. */
export function encodeFrame(fields: FrameFields): Uint8Array<ArrayBuffer> {
	const { body } = fields;
	if (body.length > MAX_BODY_LENGTH) {
		throw new RangeError(`A frame body holds at most ${MAX_BODY_LENGTH} bytes, not ${body.length}.`);
	}
	for (const [name, value, max] of [
		['channel', fields.channel, 0xff],
		['interactive', fields.interactive, 0xff],
		['encoding', fields.encoding, 0xff],
		['arcMsgSn', fields.arcMsgSn, 0xffffffff],
		['msgSn', fields.msgSn, 0xffffffff],
		['packageTotal', fields.packageTotal, 0xffff],
		['packageNumber', fields.packageNumber, 0xffff],
		['encryption', fields.encryption, 7]
	] as const) {
		if (!isUint(value, max)) throw new RangeError(`Frame field ${name} out of range: ${value}`);
	}
	const frame = new Uint8Array(body.length + FRAME_OVERHEAD);
	const view = new DataView(frame.buffer);
	frame[0] = FRAME_MARKER;
	frame[1] = FRAME_VERSION;
	frame[2] = 0;
	frame[3] = fields.channel;
	frame[4] = fields.interactive;
	frame[5] = fields.encoding;
	view.setUint32(6, fields.arcMsgSn, true);
	view.setUint32(10, fields.msgSn, true);
	view.setUint16(14, fields.packageTotal, true);
	view.setUint16(16, fields.packageNumber, true);
	view.setUint16(18, body.length | (fields.encryption << 10) | (fields.split ? SPLIT_FLAG : 0), true);
	frame.set(body, HEADER_LENGTH);
	frame[frame.length - 2] = frameChecksum(frame);
	frame[frame.length - 1] = FRAME_MARKER;
	return frame;
}

/** The sequence number after `sequence`: 1 up to 0xffffffff, then 1 again. */
export function nextSequence(sequence: number): number {
	return Number.isInteger(sequence) && sequence >= 0 && sequence < MAX_SEQUENCE ? sequence + 1 : 1;
}

/**
 * One JSON command for the legacy path: channel 1, request, JSON encoding, a single package
 * (no split flag), `arc_msg_sn` 0, encryption type 2. The whole compact UTF-8 JSON is
 * encrypted: no "cmd json" prefix, no trailing newline or NUL.
 */
export function buildLegacyJsonFrame(
	json: string | Uint8Array,
	key: Uint8Array,
	sequence = 1
): Uint8Array<ArrayBuffer> {
	const plain = typeof json === 'string' ? new TextEncoder().encode(json) : json;
	return encodeFrame({
		channel: CHANNEL.json,
		interactive: INTERACTIVE.request,
		encoding: ENCODING.json,
		arcMsgSn: 0,
		msgSn: sequence,
		packageTotal: 1,
		packageNumber: 1,
		encryption: ENCRYPTION.legacyRc4,
		split: false,
		body: legacyRc4(key, plain)
	});
}

/**
 * One JSON command for the plaintext path: channel 1, request, JSON encoding, a single package
 * (no split flag), encryption type 0, and `arc_msg_sn` = `msg_sn` = `sequence`, numbered the
 * way the official plugin numbers them (it sends the same number as the JSON `id`). The body is
 * the compact UTF-8 JSON as is: no "cmd json" prefix, no trailing newline or NUL.
 */
export function buildPlainJsonFrame(json: string | Uint8Array, sequence: number): Uint8Array<ArrayBuffer> {
	return encodeFrame({
		channel: CHANNEL.json,
		interactive: INTERACTIVE.request,
		encoding: ENCODING.json,
		arcMsgSn: sequence,
		msgSn: sequence,
		packageTotal: 1,
		packageNumber: 1,
		encryption: ENCRYPTION.none,
		split: false,
		body: typeof json === 'string' ? new TextEncoder().encode(json) : json
	});
}

/** Job id as uint32 LE + each `chunkSize` slice of `data`: the plain bodies of the file frames. */
function fileBodies(jobId: number, data: Uint8Array, chunkSize: number): Uint8Array<ArrayBuffer>[] {
	if (!isUint(jobId, 0xffffffff)) throw new RangeError(`Not a job id: ${jobId}`);
	if (!Number.isInteger(chunkSize) || chunkSize <= 0 || chunkSize + 4 > MAX_BODY_LENGTH) {
		throw new RangeError(`File chunk size must be 1..${MAX_BODY_LENGTH - 4}, not ${chunkSize}.`);
	}
	const total = Math.ceil(data.length / chunkSize);
	if (total === 0) throw new RangeError('There is no image data to send.');
	if (total > 0xffff) throw new RangeError(`The image needs ${total} frames; the limit is 65535.`);

	const bodies: Uint8Array<ArrayBuffer>[] = [];
	for (let n = 1; n <= total; n++) {
		const slice = data.subarray((n - 1) * chunkSize, n * chunkSize);
		const body = new Uint8Array(4 + slice.length);
		new DataView(body.buffer).setUint32(0, jobId, true);
		body.set(slice, 4);
		bodies.push(body);
	}
	return bodies;
}

/**
 * The image for job `jobId` as legacy file frames, the way Hannto's SDK sends it on this
 * path: channel 2, file encoding, split flag set, `arc_msg_sn` 0, `msg_sn` and package number
 * both counting 1..N over the whole file. Each body is RC4(job id as uint32 LE + slice), each
 * with fresh RC4 state. The printer acknowledges none of them.
 */
export function buildLegacyFileFrames(
	jobId: number,
	data: Uint8Array,
	key: Uint8Array,
	chunkSize: number = LEGACY_FILE_CHUNK
): Uint8Array<ArrayBuffer>[] {
	const bodies = fileBodies(jobId, data, chunkSize);
	return bodies.map((body, i) =>
		encodeFrame({
			channel: CHANNEL.file,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.file,
			arcMsgSn: 0,
			msgSn: i + 1,
			packageTotal: bodies.length,
			packageNumber: i + 1,
			encryption: ENCRYPTION.legacyRc4,
			split: true,
			body: legacyRc4(key, body)
		})
	);
}

/**
 * The image for job `jobId` as plaintext file frames, the way the official plugin sends them:
 * channel 2, file encoding, packages 1..N, the split flag only when N > 1, and `arc_msg_sn` =
 * `msg_sn` = the connection's running sequence, one step per frame starting at
 * `firstSequence` (the JSON commands share that counter). Each body is the job id as uint32 LE
 * + the slice, unencrypted. The printer acknowledges none of them.
 */
export function buildPlainFileFrames(
	jobId: number,
	data: Uint8Array,
	firstSequence: number,
	chunkSize: number = PLAIN_FILE_CHUNK
): Uint8Array<ArrayBuffer>[] {
	const bodies = fileBodies(jobId, data, chunkSize);
	let sequence = firstSequence;
	return bodies.map((body, i) => {
		const frame = encodeFrame({
			channel: CHANNEL.file,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.file,
			arcMsgSn: sequence,
			msgSn: sequence,
			packageTotal: bodies.length,
			packageNumber: i + 1,
			encryption: ENCRYPTION.none,
			split: bodies.length > 1,
			body
		});
		sequence = nextSequence(sequence);
		return frame;
	});
}

/* ---------------------------------------------------------------- parsing */

export class FrameError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'FrameError';
	}
}

/** Full length of the frame whose header starts at `offset`, from its attribute. */
function frameLengthAt(bytes: Uint8Array, offset: number): number {
	const attribute = bytes[offset + 18] | (bytes[offset + 19] << 8);
	return (attribute & MAX_BODY_LENGTH) + FRAME_OVERHEAD;
}

/**
 * Parse exactly one complete frame. Checks the markers, the version, that the length field
 * matches the bytes given, and the checksum; throws a FrameError otherwise.
 */
export function parseFrame(bytes: Uint8Array): Frame {
	if (bytes.length < FRAME_OVERHEAD) throw new FrameError(`Truncated frame: ${bytes.length} bytes.`);
	if (bytes[0] !== FRAME_MARKER) throw new FrameError('No start marker.');
	if (bytes[1] !== FRAME_VERSION) {
		throw new FrameError(`Unknown frame version 0x${bytes[1].toString(16).padStart(2, '0')}.`);
	}
	const expected = frameLengthAt(bytes, 0);
	if (bytes.length !== expected) {
		throw new FrameError(`Length mismatch: the header says ${expected} bytes, got ${bytes.length}.`);
	}
	if (bytes[bytes.length - 1] !== FRAME_MARKER) throw new FrameError('No end marker.');
	const sum = frameChecksum(bytes);
	if (bytes[bytes.length - 2] !== sum) {
		throw new FrameError(
			`Bad checksum: 0x${bytes[bytes.length - 2].toString(16).padStart(2, '0')}, expected 0x${sum.toString(16).padStart(2, '0')}.`
		);
	}
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const attribute = view.getUint16(18, true);
	return {
		channel: bytes[3],
		interactive: bytes[4],
		encoding: bytes[5],
		arcMsgSn: view.getUint32(6, true),
		msgSn: view.getUint32(10, true),
		packageTotal: view.getUint16(14, true),
		packageNumber: view.getUint16(16, true),
		attribute,
		encryption: (attribute >> 10) & 7,
		split: (attribute & SPLIT_FLAG) !== 0,
		body: bytes.subarray(HEADER_LENGTH, bytes.length - 2),
		raw: bytes
	};
}

/** Split bytes that must be nothing but whole frames, back to back. Throws on anything else. */
export function parseFrames(bytes: Uint8Array): Frame[] {
	const frames: Frame[] = [];
	let offset = 0;
	while (offset < bytes.length) {
		if (bytes.length - offset < FRAME_OVERHEAD) {
			throw new FrameError(`Truncated frame: ${bytes.length - offset} bytes left over.`);
		}
		const end = offset + frameLengthAt(bytes, offset);
		if (end > bytes.length) throw new FrameError('Truncated frame: the header promises more bytes.');
		frames.push(parseFrame(bytes.subarray(offset, end)));
		offset = end;
	}
	return frames;
}

/** Offset of the first complete, valid frame at or after `from`, or -1. */
function nextCompleteFrame(bytes: Uint8Array, from: number): number {
	for (let at = bytes.indexOf(FRAME_MARKER, from); at >= 0; at = bytes.indexOf(FRAME_MARKER, at + 1)) {
		if (bytes.length - at < FRAME_OVERHEAD || bytes[at + 1] !== FRAME_VERSION) continue;
		const end = at + frameLengthAt(bytes, at);
		if (end > bytes.length) continue;
		try {
			parseFrame(bytes.subarray(at, end));
			return at;
		} catch {
			// not a frame; keep looking
		}
	}
	return -1;
}

export type ReadEvent =
	| { kind: 'frame'; frame: Frame }
	/** Bytes that could not belong to a valid frame and were dropped. */
	| { kind: 'skipped'; bytes: number; reason: string };

/**
 * Streaming frame parser: feed it whatever each read returns. Frames may arrive in pieces,
 * several at once, or behind junk. A candidate that fails validation (wrong version, bad end
 * marker, bad checksum, a length that runs into the next frame) costs only its start marker:
 * the parser resyncs on the next 0x7e, so a damaged frame never swallows a good one. At most
 * one maximum-size frame is ever buffered.
 */
export class FrameReader {
	#buffer = new Uint8Array(0);

	/** Bytes held back, waiting for the rest of a frame. */
	get pending(): number {
		return this.#buffer.length;
	}

	push(chunk: Uint8Array): ReadEvent[] {
		const joined = new Uint8Array(this.#buffer.length + chunk.length);
		joined.set(this.#buffer, 0);
		joined.set(chunk, this.#buffer.length);
		let bytes = joined;
		const events: ReadEvent[] = [];
		const skip = (count: number, reason: string) => {
			events.push({ kind: 'skipped', bytes: count, reason });
			bytes = bytes.subarray(count);
		};

		for (;;) {
			const start = bytes.indexOf(FRAME_MARKER);
			if (start < 0) {
				if (bytes.length > 0) skip(bytes.length, 'no start marker');
				break;
			}
			if (start > 0) skip(start, 'no start marker');
			if (bytes.length < 2) break;
			if (bytes[1] !== FRAME_VERSION) {
				skip(1, 'not a frame start');
				continue;
			}
			if (bytes.length < HEADER_LENGTH) break;
			const length = frameLengthAt(bytes, 0);
			if (bytes.length < length) {
				// Frames never overlap: if a complete, valid frame already starts further on, this
				// candidate was cut short (or was never a frame) and must not hold that one back.
				const next = nextCompleteFrame(bytes, 1);
				if (next < 0) break;
				skip(next, 'truncated frame');
				continue;
			}
			try {
				const frame = parseFrame(bytes.slice(0, length));
				events.push({ kind: 'frame', frame });
				bytes = bytes.subarray(length);
			} catch (error) {
				skip(1, error instanceof Error ? error.message : String(error));
			}
		}
		this.#buffer = bytes.slice();
		return events;
	}

	/** Forget a partial frame, e.g. when the connection ends. */
	reset(): void {
		this.#buffer = new Uint8Array(0);
	}
}

/**
 * The plaintext body of a received frame: RC4 with fresh state for type 2, as is for type 0.
 * Any other encryption type belongs to the registration-gated DH/AES path and is refused.
 */
export function decodeLegacyResponse(frame: Frame, key: Uint8Array): Uint8Array<ArrayBuffer> {
	if (frame.encryption === ENCRYPTION.legacyRc4) return legacyRc4(key, frame.body);
	if (frame.encryption === ENCRYPTION.none) return frame.body.slice();
	throw new FrameError(`Encryption type ${frame.encryption} is not the legacy path.`);
}

/**
 * The body of a received plaintext (type-0) frame, without trailing NUL bytes: a C sender may
 * leave its string terminator in, and JSON never ends in one. Any other encryption type is
 * refused: it is not this path.
 */
export function decodePlainResponse(frame: Frame): Uint8Array<ArrayBuffer> {
	if (frame.encryption !== ENCRYPTION.none) {
		throw new FrameError(`Encryption type ${frame.encryption} is not the plaintext path.`);
	}
	let end = frame.body.length;
	while (end > 0 && frame.body[end - 1] === 0) end--;
	return frame.body.slice(0, end);
}

/** "7e 64 00 01 …", clipped, for diagnostics. */
export function hexPreview(bytes: Uint8Array, max = 24): string {
	const shown = [...bytes.subarray(0, max)].map((byte) => byte.toString(16).padStart(2, '0'));
	return shown.join(' ') + (bytes.length > max ? ` … (${bytes.length} bytes)` : '');
}

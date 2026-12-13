/**
 * The Bluetooth codecs (legacy type 2 and plaintext type 0) against fixed vectors.
 *
 * The MAC here is made up (a locally administered address, so it belongs to no real device)
 * and chosen so every byte and nibble of the key permutation is distinct. The expected bytes
 * were produced by the Python reference (`legacy_rc4_probe.py`: pycryptodome's ARC4, its
 * `mac_key` and `legacy_frame`) and, for file frames, by an independent Python port of
 * Hannto's SDK `RequestController`, not by this code. The plaintext vectors were produced by
 * the frame function of the Python script that printed over plaintext on a real 1S.
 */
import { describe, expect, it } from 'vitest';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	FRAME_OVERHEAD,
	FrameError,
	FrameReader,
	INTERACTIVE,
	LEGACY_FILE_CHUNK,
	MAX_BODY_LENGTH,
	PLAIN_FILE_CHUNK,
	SPLIT_FLAG,
	buildLegacyFileFrames,
	buildLegacyJsonFrame,
	buildPlainFileFrames,
	buildPlainJsonFrame,
	decodeLegacyResponse,
	decodePlainResponse,
	deriveLegacyKey,
	encodeFrame,
	frameChecksum,
	legacyRc4,
	nextSequence,
	normalizeMac,
	parseFrame,
	parseFrames,
	parseMac,
	type Frame
} from './hannto';
import { TEST_BLUETOOTH_MAC } from './test-utils';

const hex = (bytes: Uint8Array) => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
const unhex = (text: string) =>
	Uint8Array.from(text.replace(/\s+/g, '').match(/../g) ?? [], (pair) => parseInt(pair, 16));
const utf8 = (text: string) => new TextEncoder().encode(text);

async function sha256(parts: Uint8Array[]): Promise<string> {
	const joined = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		joined.set(part, offset);
		offset += part.length;
	}
	return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', joined)));
}

const KEY = deriveLegacyKey(TEST_BLUETOOTH_MAC);

const SMOKE_BODY = '{"method":"mixed_status","params":{},"id":1}';
/** buildLegacyJsonFrame(SMOKE_BODY, key(TEST_BLUETOOTH_MAC), 1), from the Python reference. */
const SMOKE_FRAME = unhex(`
	7e 64 00 01 06 03 00 00 00 00 01 00 00 00 01 00
	01 00 2c 08 78 40 9a 09 e6 34 db 09 62 16 54 87
	77 3b 18 ee bb b9 52 2d 35 b3 49 01 45 e2 a0 06
	b1 98 25 d2 ec 34 f6 63 94 b1 39 c6 ce 7a 5f 5d
	fc 7e`);

/** buildPlainJsonFrame(SMOKE_BODY, 1): arc_msg_sn = msg_sn = 1, attribute 44 (type 0, no split). */
const PLAIN_SMOKE_FRAME = unhex(`
	7e 64 00 01 06 03 01 00 00 00 01 00 00 00 01 00
	01 00 2c 00 7b 22 6d 65 74 68 6f 64 22 3a 22 6d
	69 78 65 64 5f 73 74 61 74 75 73 22 2c 22 70 61
	72 61 6d 73 22 3a 7b 7d 2c 22 69 64 22 3a 31 7d
	c1 7e`);

/** The reply the real printer gave to SMOKE_BODY (119 bytes), and its RC4 under TEST_BLUETOOTH_MAC. */
const STATUS_REPLY =
	'{"result":{"category":"idle","sub_category":"init","error":0,"battery":4,"battery-level":100,"clean_remain":15},"id":1}';
const STATUS_REPLY_RC4 = unhex(
	'78408509e129d81962160dc87d2209ef83a5543563fc184a0dacb545efdb3bd4ac51ee7fccf637cd9e394c1a' +
		'9bb946e8fa7d59ee3a106629984372776212f406f118886cde45e86f0380e56eb1917840aa27827300af79' +
		'442462dac99d079b410f21a22e92d5e98db57b0dcd8750cb1232efc3b6517e9f'
);

/** A type-2 response frame like the one the printer sent: channel 1, msg_sn 0. */
function responseFrame(json: string, options: { msgSn?: number; encryption?: number } = {}) {
	const encryption = options.encryption ?? ENCRYPTION.legacyRc4;
	return encodeFrame({
		channel: CHANNEL.json,
		interactive: INTERACTIVE.response,
		encoding: ENCODING.json,
		arcMsgSn: 0,
		msgSn: options.msgSn ?? 0,
		packageTotal: 1,
		packageNumber: 1,
		encryption,
		split: false,
		body: encryption === ENCRYPTION.legacyRc4 ? legacyRc4(KEY, utf8(json)) : utf8(json)
	});
}

function framesOf(reader: FrameReader, chunks: Uint8Array[]): Frame[] {
	return chunks.flatMap((chunk) =>
		reader.push(chunk).flatMap((event) => (event.kind === 'frame' ? [event.frame] : []))
	);
}

describe('MAC parsing and key derivation', () => {
	it('derives the eight-byte key m2 m5 m3 (m0&0f) (m3&f0) m0 m1 m4', () => {
		expect(hex(KEY)).toBe('3c46950a90da7eb1');
	});

	it('accepts colons or hyphens in any case, and surrounding whitespace', () => {
		for (const text of ['DA:7E:3C:95:B1:46', 'da-7e-3c-95-b1-46', ' Da:7e-3C:95:b1:46 ']) {
			expect(hex(parseMac(text))).toBe('da7e3c95b146');
			expect(normalizeMac(text)).toBe(TEST_BLUETOOTH_MAC);
			expect(hex(deriveLegacyKey(text))).toBe('3c46950a90da7eb1');
		}
		expect(normalizeMac('da-7e-3c-95-b1-46')).toBe('DA:7E:3C:95:B1:46');
	});

	it('requires exactly six two-digit octets', () => {
		for (const text of [
			'',
			'DA:7E:3C:95:B1',
			'DA:7E:3C:95:B1:46:00',
			'DA7E3C95B146',
			'DA:7E:3C:95:B1:4',
			'DA:7E:3C:95:B1:4G',
			'DA:7E:3C:95:B1:046',
			'DA::3C:95:B1:46'
		]) {
			expect(() => parseMac(text), text).toThrow(RangeError);
			expect(normalizeMac(text), text).toBeNull();
		}
		expect(() => deriveLegacyKey(new Uint8Array(5))).toThrow(RangeError);
	});
});

describe('RC4', () => {
	it('matches the public "Key" / "Plaintext" vector in both directions', () => {
		const key = utf8('Key');
		const cipher = legacyRc4(key, utf8('Plaintext'));
		expect(hex(cipher)).toBe('bbf316e8d940af0ad3');
		expect(new TextDecoder().decode(legacyRc4(key, cipher))).toBe('Plaintext');
	});

	it('starts from fresh state on every call', () => {
		const once = legacyRc4(KEY, utf8(SMOKE_BODY));
		expect(hex(legacyRc4(KEY, utf8(SMOKE_BODY)))).toBe(hex(once));
		// Not a continuation of a stream: encrypting the halves separately differs.
		const half = SMOKE_BODY.length / 2;
		const split = [...legacyRc4(KEY, utf8(SMOKE_BODY.slice(0, half))), ...legacyRc4(KEY, utf8(SMOKE_BODY.slice(half)))];
		expect(hex(Uint8Array.from(split))).not.toBe(hex(once));
	});

	it('refuses an empty key', () => {
		expect(() => legacyRc4(new Uint8Array(0), utf8('x'))).toThrow(RangeError);
	});
});

describe('JSON request frame', () => {
	it('builds the 66-byte mixed_status frame byte for byte', () => {
		expect(utf8(SMOKE_BODY).length).toBe(44);
		const frame = buildLegacyJsonFrame(SMOKE_BODY, KEY);
		expect(frame.length).toBe(66);
		expect(hex(frame)).toBe(hex(SMOKE_FRAME));
	});

	it('puts N | 2 << 10 in the attribute, no split flag, and the checksum over the encrypted body', () => {
		const frame = buildLegacyJsonFrame(SMOKE_BODY, KEY);
		expect(hex(frame.subarray(18, 20))).toBe('2c08'); // 0x082c = 44 | 0x800
		expect(frame[frame.length - 2]).toBe(frameChecksum(frame));
		const sum = frame.subarray(1, frame.length - 2).reduce((a, b) => a + b, 0) & 0xff;
		expect(frame[frame.length - 2]).toBe(sum);
		expect(new TextDecoder().decode(legacyRc4(KEY, frame.subarray(20, -2)))).toBe(SMOKE_BODY);
	});

	it('writes the sequence into msg_sn and nothing else', () => {
		const a = buildLegacyJsonFrame(SMOKE_BODY, KEY, 1);
		const b = buildLegacyJsonFrame(SMOKE_BODY, KEY, 0x01020304);
		expect(hex(b.subarray(10, 14))).toBe('04030201');
		expect(hex(b.subarray(20, -2))).toBe(hex(a.subarray(20, -2)));
	});

	it('refuses bodies the 10-bit length field cannot describe', () => {
		expect(() => buildLegacyJsonFrame(new Uint8Array(MAX_BODY_LENGTH + 1), KEY)).toThrow(RangeError);
		expect(buildLegacyJsonFrame(new Uint8Array(MAX_BODY_LENGTH), KEY).length).toBe(
			MAX_BODY_LENGTH + FRAME_OVERHEAD
		);
	});
});

describe('plaintext JSON request frame', () => {
	it('builds the 66-byte mixed_status frame byte for byte', () => {
		const frame = buildPlainJsonFrame(SMOKE_BODY, 1);
		expect(frame.length).toBe(66);
		expect(hex(frame)).toBe(hex(PLAIN_SMOKE_FRAME));
	});

	it('puts the JSON in as is, with type 0 and no split flag in the attribute', () => {
		const frame = parseFrame(buildPlainJsonFrame(SMOKE_BODY, 1));
		expect(frame).toMatchObject({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.request,
			encoding: ENCODING.json,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.none,
			split: false,
			attribute: 44
		});
		expect(new TextDecoder().decode(frame.body)).toBe(SMOKE_BODY);
	});

	it('writes the sequence into both arc_msg_sn and msg_sn', () => {
		const frame = buildPlainJsonFrame(SMOKE_BODY, 0x01020304);
		expect(hex(frame.subarray(6, 14))).toBe('0403020104030201');
		expect(() => buildPlainJsonFrame(SMOKE_BODY, 0x100000000)).toThrow(RangeError);
	});
});

describe('plaintext file frames', () => {
	/** 2500 bytes, job 14, the sequence starting at 5: the vectors from the Python frame function. */
	const data = Uint8Array.from({ length: 2500 }, (_, i) => (i * 31 + 7) & 0xff);

	it('match the Python reference byte for byte', async () => {
		const frames = buildPlainFileFrames(14, data, 5);
		expect(frames.map((frame) => frame.length)).toEqual([1014, 1014, 550]);
		expect(await sha256(frames)).toBe('074f71eaab016ac1b422f0d8f3ecccfc3b8eaf98805a6e7f2204b0e23ee72f1d');
		expect(hex(frames[2].subarray(0, 20))).toBe('7e64000206020700000007000000030003001022');
	});

	it('carry the sequence on per frame, number packages 1..N, split, and prefix the job id', () => {
		const frames = buildPlainFileFrames(77, data, 41).map((frame) => parseFrame(frame));
		const rebuilt: number[] = [];
		frames.forEach((frame, i) => {
			expect(frame).toMatchObject({
				channel: CHANNEL.file,
				interactive: INTERACTIVE.request,
				encoding: ENCODING.file,
				arcMsgSn: 41 + i,
				msgSn: 41 + i,
				packageTotal: 3,
				packageNumber: i + 1,
				encryption: ENCRYPTION.none,
				split: true
			});
			expect(new DataView(frame.body.buffer, frame.body.byteOffset).getUint32(0, true)).toBe(77);
			rebuilt.push(...frame.body.subarray(4));
		});
		expect(Uint8Array.from(rebuilt)).toEqual(data);
		expect(frames[0].body.length).toBe(PLAIN_FILE_CHUNK + 4);
	});

	it('leave the split flag clear when the whole image fits in one frame', () => {
		const [frame] = buildPlainFileFrames(14, data.subarray(0, 100), 9);
		expect(hex(frame.subarray(0, 20))).toBe('7e64000206020900000009000000010001006800');
		expect(parseFrame(frame).split).toBe(false);
	});

	it('wrap the sequence from 0xffffffff to 1', () => {
		const frames = buildPlainFileFrames(1, data, 0xffffffff).map((frame) => parseFrame(frame));
		expect(frames.map((frame) => frame.msgSn)).toEqual([0xffffffff, 1, 2]);
		expect(nextSequence(0)).toBe(1);
		expect(nextSequence(7)).toBe(8);
		expect(nextSequence(0xffffffff)).toBe(1);
	});

	it('refuse nonsense', () => {
		expect(() => buildPlainFileFrames(1, new Uint8Array(0), 1)).toThrow(RangeError);
		expect(() => buildPlainFileFrames(-1, data, 1)).toThrow(RangeError);
		expect(() => buildPlainFileFrames(1, data, 1, MAX_BODY_LENGTH)).toThrow(RangeError);
	});
});

describe('file frames', () => {
	const data = Uint8Array.from({ length: 2000 }, (_, i) => (i * 7) & 0xff);

	it('match the SDK RequestController port byte for byte', async () => {
		const frames = buildLegacyFileFrames(0x01020304, data, KEY);
		expect(frames.map((frame) => frame.length)).toEqual([918, 918, 242]);
		expect(await sha256(frames)).toBe('50be18bcf490e14f82ca54f12020fc48d83e4c7ab8b953cb35bcd65d7b5e4aab');
		expect(hex(frames[0].subarray(0, 20))).toBe('7e6400020602000000000100000003000100802b');
	});

	it('number packages 1..N, set the split flag, and prefix every body with the job id', () => {
		const frames = buildLegacyFileFrames(77, data, KEY).map((frame) => parseFrame(frame));
		const rebuilt: number[] = [];
		frames.forEach((frame, i) => {
			expect(frame).toMatchObject({
				channel: CHANNEL.file,
				interactive: INTERACTIVE.request,
				encoding: ENCODING.file,
				arcMsgSn: 0,
				msgSn: i + 1,
				packageTotal: 3,
				packageNumber: i + 1,
				encryption: ENCRYPTION.legacyRc4,
				split: true
			});
			expect(frame.attribute & SPLIT_FLAG).toBe(SPLIT_FLAG);
			// Each body decrypts on its own: fresh RC4 per frame.
			const plain = decodeLegacyResponse(frame, KEY);
			expect(new DataView(plain.buffer).getUint32(0, true)).toBe(77);
			rebuilt.push(...plain.subarray(4));
		});
		expect(Uint8Array.from(rebuilt)).toEqual(data);
		expect(frames[0].body.length).toBe(LEGACY_FILE_CHUNK + 4);
	});

	it('refuses nonsense', () => {
		expect(() => buildLegacyFileFrames(1, new Uint8Array(0), KEY)).toThrow(RangeError);
		expect(() => buildLegacyFileFrames(-1, data, KEY)).toThrow(RangeError);
		expect(() => buildLegacyFileFrames(1, data, KEY, MAX_BODY_LENGTH)).toThrow(RangeError);
		expect(() => buildLegacyFileFrames(1, new Uint8Array(0x10000 + 1), KEY, 1)).toThrow(/65535/);
	});
});

describe('parsing', () => {
	it('decrypts a type-2 response with fresh state and reads the JSON', () => {
		const frame = parseFrame(responseFrame(STATUS_REPLY));
		expect(frame).toMatchObject({ channel: 1, encryption: 2, msgSn: 0, split: false });
		expect(frame.body.length).toBe(119);
		expect(hex(frame.body)).toBe(hex(STATUS_REPLY_RC4));
		const json = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decodeLegacyResponse(frame, KEY)));
		expect(json).toEqual({
			result: { category: 'idle', sub_category: 'init', error: 0, battery: 4, 'battery-level': 100, clean_remain: 15 },
			id: 1
		});
	});

	it('passes type-0 bodies through and refuses the DH/AES types', () => {
		expect(new TextDecoder().decode(decodeLegacyResponse(parseFrame(responseFrame('{"a":1}', { encryption: 0 })), KEY))).toBe('{"a":1}');
		const aes = parseFrame(responseFrame('{"a":1}', { encryption: 5 }));
		expect(() => decodeLegacyResponse(aes, KEY)).toThrow(FrameError);
	});

	it('reads a plaintext response as is, without trailing NULs, and refuses other types', () => {
		const withNul = encodeFrame({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.response,
			encoding: ENCODING.json,
			arcMsgSn: 3,
			msgSn: 3,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.none,
			split: false,
			body: utf8('{"result":{},"id":3}\0\0')
		});
		expect(new TextDecoder().decode(decodePlainResponse(parseFrame(withNul)))).toBe('{"result":{},"id":3}');
		expect(new TextDecoder().decode(decodePlainResponse(parseFrame(responseFrame('{"a":1}', { encryption: 0 }))))).toBe('{"a":1}');
		expect(() => decodePlainResponse(parseFrame(responseFrame('{"a":1}')))).toThrow(/not the plaintext path/);
		expect(() => decodePlainResponse(parseFrame(responseFrame('{"a":1}', { encryption: 5 })))).toThrow(FrameError);
	});

	it('rejects bad checksums, markers, versions and lengths', () => {
		const good = responseFrame(STATUS_REPLY);
		const broken = (at: number, value: number) => {
			const copy = good.slice();
			copy[at] = value;
			return copy;
		};
		expect(() => parseFrame(broken(good.length - 2, good[good.length - 2] ^ 1))).toThrow(/checksum/);
		expect(() => parseFrame(broken(good.length - 1, 0))).toThrow(/end marker/);
		expect(() => parseFrame(broken(0, 0))).toThrow(/start marker/);
		expect(() => parseFrame(broken(1, 0x65))).toThrow(/version/);
		expect(() => parseFrame(good.subarray(0, good.length - 1))).toThrow(/Length mismatch/);
		expect(() => parseFrame(good.subarray(0, 10))).toThrow(/Truncated/);
	});

	it('splits back-to-back frames and refuses leftovers', () => {
		const a = buildLegacyJsonFrame(SMOKE_BODY, KEY, 1);
		const b = buildLegacyJsonFrame(SMOKE_BODY, KEY, 2);
		expect(parseFrames(new Uint8Array([...a, ...b])).map((frame) => frame.msgSn)).toEqual([1, 2]);
		expect(() => parseFrames(new Uint8Array([...a, ...b.subarray(0, 30)]))).toThrow(FrameError);
		expect(() => parseFrames(new Uint8Array([...a, 0x00]))).toThrow(FrameError);
	});
});

describe('FrameReader', () => {
	const reply = responseFrame(STATUS_REPLY);

	it('reassembles a frame delivered one byte at a time', () => {
		const reader = new FrameReader();
		const frames = framesOf(reader, [...reply].map((byte) => Uint8Array.of(byte)));
		expect(frames).toHaveLength(1);
		expect(hex(frames[0].raw)).toBe(hex(reply));
		expect(reader.pending).toBe(0);
	});

	it('finds several frames in one read, and frames split across reads', () => {
		const second = responseFrame('{"result":[],"id":2}', { msgSn: 7 });
		const stream = new Uint8Array([...reply, ...second, ...reply]);
		const reader = new FrameReader();
		const frames = framesOf(reader, [stream.subarray(0, 100), stream.subarray(100, 200), stream.subarray(200)]);
		expect(frames.map((frame) => frame.msgSn)).toEqual([0, 7, 0]);
	});

	it('copes with 0x7e inside the header and body (there is no byte stuffing)', () => {
		const frame = encodeFrame({
			channel: 1,
			interactive: 7,
			encoding: 3,
			arcMsgSn: 0x7e7e7e7e,
			msgSn: 0x7e,
			packageTotal: 1,
			packageNumber: 1,
			encryption: 0,
			split: false,
			body: Uint8Array.of(0x7e, 0x7e, 0x64, 0x7e)
		});
		expect(framesOf(new FrameReader(), [frame])).toHaveLength(1);
	});

	it('skips junk before a frame and reports it', () => {
		const reader = new FrameReader();
		const events = reader.push(new Uint8Array([0x00, 0x41, 0x7e, 0x00, 0x7e, ...reply]));
		expect(events.filter((event) => event.kind === 'frame')).toHaveLength(1);
		expect(events.filter((event) => event.kind === 'skipped').length).toBeGreaterThan(0);
	});

	it('drops a frame with a bad checksum but keeps the good frame after it', () => {
		const bad = reply.slice();
		bad[bad.length - 2] ^= 0xff;
		const reader = new FrameReader();
		const events = reader.push(new Uint8Array([...bad, ...reply]));
		const frames = events.flatMap((event) => (event.kind === 'frame' ? [event.frame] : []));
		expect(frames).toHaveLength(1);
		expect(hex(frames[0].raw)).toBe(hex(reply));
		expect(events.some((event) => event.kind === 'skipped' && /checksum/.test(event.reason))).toBe(true);
	});

	it('drops a truncated frame and still finds the complete one behind it', () => {
		const reader = new FrameReader();
		// The cut frame promises 141 bytes; only 30 come before the next real frame.
		const frames = framesOf(reader, [reply.subarray(0, 30), reply]);
		expect(frames).toHaveLength(1);
		expect(hex(frames[0].raw)).toBe(hex(reply));
	});

	it('does not let a bogus length hold back a frame that already arrived', () => {
		// "7e 64" + a header claiming a 1023-byte body, then a short complete frame.
		const bogus = new Uint8Array(20);
		bogus.set([0x7e, 0x64]);
		bogus[18] = 0xff;
		bogus[19] = 0x03;
		const reader = new FrameReader();
		const frames = framesOf(reader, [bogus, reply]);
		expect(frames).toHaveLength(1);
		expect(reader.pending).toBe(0);
	});

	it('waits for the rest of a frame without emitting anything', () => {
		const reader = new FrameReader();
		expect(reader.push(reply.subarray(0, reply.length - 1))).toEqual([]);
		expect(reader.pending).toBe(reply.length - 1);
		expect(framesOf(reader, [reply.subarray(reply.length - 1)])).toHaveLength(1);
		reader.push(reply.subarray(0, 10));
		reader.reset();
		expect(reader.pending).toBe(0);
	});

	it('never buffers junk that has no start marker', () => {
		const reader = new FrameReader();
		reader.push(new Uint8Array(5000).fill(0x41));
		expect(reader.pending).toBe(0);
	});
});

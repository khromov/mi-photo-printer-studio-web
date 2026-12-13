/**
 * Test-only: a fake printer transport for the unit tests. App code must not import this file.
 *
 * It speaks the verified protocol and never touches USB: it replays the replies captured from a
 * real 1S, stays silent for methods it does not know (exactly like the firmware), and records
 * everything written to it.
 *
 * With `bluetoothMac` it speaks Bluetooth frames instead (hannto.ts), as one RFCOMM connection
 * to a 1S with that address (a new instance is a new connection). As seen live:
 *
 *   - the first frame fixes the connection's mode: plaintext (type 0) or legacy (type 2); every
 *     frame of the other kind is refused, and a new connection starts over
 *   - legacy frames are decrypted with the address's key and answered in type-2 frames
 *   - plaintext frames are answered in plaintext if the printer was added to the Mi Home app
 *     (`activated`); otherwise (the default) every one is refused
 *   - every refusal (wrong mode, wrong key, not activated, unparseable) is the same plaintext
 *     (type-0) `event.rpt_err` -8201
 *
 * It also collects file frames.
 *
 * `FakeAccessory` puts an iAP2 accessory in front of it, as the 1S's Apple accessory channel
 * does (the macOS route, iap2*.ts), and `fakeAccessoryPort` a mock Web Serial port in front of
 * that.
 *
 * Deliberately not guarded by guard.ts: tests use it to prove that the protocol layer alone
 * never writes a forbidden frame.
 */
import { BLUETOOTH, IAP2 } from './config';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	FRAME_MARKER,
	FRAME_OVERHEAD,
	FRAME_VERSION,
	HEADER_LENGTH,
	INTERACTIVE,
	MAX_BODY_LENGTH,
	decodeLegacyResponse,
	deriveLegacyKey,
	encodeFrame,
	hexPreview,
	legacyRc4,
	parseFrame,
	parseFrames,
	parseMac,
	type Frame
} from './hannto';
import {
	BLUETOOTH_TRANSPORT_ADDRESS,
	ControlReader,
	EA_PROTOCOL_ID,
	EA_PROTOCOL_NAME,
	IAP2_DETECT,
	IDENTIFICATION_BLUETOOTH_TRANSPORT,
	IDENTIFICATION_EA_PROTOCOL,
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
	isAcknowledgedBy,
	nextPsn,
	parseEaPayload,
	sessionOfType,
	type ControlMessage,
	type Iap2Param,
	type LinkPacket,
	type LinkParams
} from './iap2';
import type { Transport } from './transport';
import type { DeviceInfo, MixedStatus } from './types';

/**
 * Replies captured from the real printer. The two per-device identifiers (`mac`, `did`) are
 * replaced with placeholders so no real serial ends up in the source.
 */
export const SAMPLE_DEVICE_INFO: DeviceInfo = {
	fw_ver: '2.1.2_0015',
	hw_ver: 'REVB',
	sku: 'BHR9974GL',
	mac: '00:00:5E:00:53:1A',
	did: '000000000'
};

/**
 * A made-up Bluetooth address for the Bluetooth tests: locally administered (bit 1 of the first
 * octet), so no real device has it, and with every byte and nibble distinct so the legacy key
 * permutation is fully exercised. Never put a real printer's address in the tests.
 */
export const TEST_BLUETOOTH_MAC = 'DA:7E:3C:95:B1:46';

export const SAMPLE_STATUS: MixedStatus = {
	category: 'idle',
	sub_category: 'idle',
	error: 0,
	battery: 18,
	'battery-level': 67,
	clean_remain: 19
};

/** Counter names as returned by `get_prop ["big_data"]` on the 1S; the values are made up. */
export const SAMPLE_BIG_DATA: Record<string, number> = {
	no_smartsheet: 0,
	cleaned: 2,
	printed: 41,
	finished: 38,
	cancelled: 1,
	paper_empty: 3,
	paper_load: 0,
	paper_jam: 0,
	paper_mismatch: 0,
	hw_error: 0,
	cover_open: 1,
	decode_error: 0
};

/** `device_status {}` adds this to the mixed_status fields. The value is made up. */
export const SAMPLE_TIME_LEFT = 540000;

export interface FakePrinterOptions {
	deviceInfo?: DeviceInfo;
	status?: MixedStatus;
	jobId?: number;
	/** Delay before each reply, in ms. */
	replyDelayMs?: number;
	/** Deliver replies in pieces of this many bytes, like short `transferIn` reads. */
	fragmentBytes?: number;
	/** End JSON replies and ACKs with "\n". The protocol must work either way. */
	trailingNewline?: boolean;
	/**
	 * `job_state` values for successive `job_info` polls once all data has arrived; the last
	 * one repeats. Default: "finished" straight away.
	 */
	jobStates?: string[];
	/** Methods the fake firmware does not know: no reply at all. */
	silentMethods?: string[];
	/** Extra methods the fake firmware answers, mapped to the `result` they return. */
	methods?: Record<string, (params: unknown) => unknown>;
	/** Replace the whole `print_job` reply (minus `id`), e.g. to omit the job_id. */
	printJobReply?: Record<string, unknown>;
	/** 0-based chunk index that gets this text instead of the OK line. */
	badAck?: { chunk: number; text: string };
	/** 0-based chunk index that gets no answer at all. */
	silentChunk?: number;
	/**
	 * Speak the Bluetooth frames of the printer with this address instead of USB text. Its
	 * device_info then names this address, as a real one names its own.
	 */
	bluetoothMac?: string;
	/**
	 * Bluetooth: the printer was added to the Mi Home app, so it also takes plaintext (type 0)
	 * frames and answers them in plaintext. Default false: -8201 to every plaintext frame.
	 */
	activated?: boolean;
	/**
	 * Bluetooth, not activated: no answer at all to plaintext frames, instead of the -8201 seen
	 * live. (They still fix the connection's mode.)
	 */
	silentToPlaintext?: boolean;
	/** Bluetooth: end every plaintext reply body with a NUL, as a C sender might. */
	nulTerminatedReplies?: boolean;
	/** Bluetooth: methods answered with `event.rpt_err` (no id) instead of a reply. */
	errorEventMethods?: string[];
	/** Bluetooth: send `event.rpt_err` once this many file frames have arrived. */
	errorEventAfterFileFrames?: number;
}

/** What the firmware sends when it cannot take a Bluetooth command. */
export const PARSE_ERROR_EVENT = {
	method: 'event.rpt_err',
	params: { code: -8201, message: 'json parse error' }
};

export interface FakeFileFrame {
	frame: Frame;
	jobId: number;
	payload: Uint8Array;
}

export interface FakeCommand {
	method: string;
	params: unknown;
	id: number;
}

interface FakeJob {
	id: number;
	fileSize: number;
	received: number;
	polls: number;
}

export interface FakeDataPacket {
	header: string;
	extLen: number;
	jobId: number;
	payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class FakePrinter implements Transport {
	/** Every frame written, byte for byte. */
	readonly frames: Uint8Array[] = [];
	/** Parsed "cmd json" frames. */
	readonly commands: FakeCommand[] = [];
	/** Parsed "cmd data" frames. */
	readonly dataPackets: FakeDataPacket[] = [];
	/** Bluetooth file frames (channel 2), decrypted. */
	readonly fileFrames: FakeFileFrame[] = [];
	/** Bluetooth: every frame received, parsed, in order (JSON and file frames alike). */
	readonly bluetoothFrames: Frame[] = [];
	/** Frames that are neither: raw text that the real printer's debug shell would read. */
	readonly rawFrames: string[] = [];
	closed = false;
	/** Methods that currently get no reply. Mutable, so a test can drop a single poll. */
	readonly silentMethods: Set<string>;

	status: MixedStatus;
	readonly deviceInfo: DeviceInfo;

	readonly #options: FakePrinterOptions;
	/** Bluetooth only: the legacy key. */
	readonly #key: Uint8Array | null;
	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	#job: FakeJob | null = null;
	/** Bluetooth: how the frame being answered came in; replies and events go back the same way. */
	#replyPath: { encryption: number; msgSn: number } = { encryption: ENCRYPTION.legacyRc4, msgSn: 0 };
	/** Bluetooth: this connection's mode, fixed by its first frame. */
	#mode: 'plain' | 'legacy' | null = null;

	constructor(options: FakePrinterOptions = {}) {
		this.#options = options;
		this.#key = options.bluetoothMac ? deriveLegacyKey(options.bluetoothMac) : null;
		this.silentMethods = new Set(options.silentMethods);
		this.deviceInfo =
			options.deviceInfo ??
			(options.bluetoothMac ? { ...SAMPLE_DEVICE_INFO, mac: options.bluetoothMac } : { ...SAMPLE_DEVICE_INFO });
		this.status = options.status ?? { ...SAMPLE_STATUS };
	}

	/** The JPEG as the printer received it, reassembled from the data packets. */
	get receivedImage(): Uint8Array {
		const packets = this.#key ? this.fileFrames : this.dataPackets;
		const total = packets.reduce((sum, packet) => sum + packet.payload.length, 0);
		const image = new Uint8Array(total);
		let offset = 0;
		for (const packet of packets) {
			image.set(packet.payload, offset);
			offset += packet.payload.length;
		}
		return image;
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void {
		this.#onData = onData;
		this.#onClose = onClose;
	}

	async send(data: Uint8Array<ArrayBuffer>): Promise<void> {
		if (this.closed) throw new Error('fake printer is disconnected');
		const frame = data.slice();
		this.frames.push(frame);
		if (this.#key) {
			this.#handleBluetooth(frame, this.#key);
			// Bytes take time on a real link: let replies and events arrive between writes.
			await new Promise((resolve) => setTimeout(resolve, 0));
			return;
		}

		const newline = frame.indexOf(0x0a);
		const header = decoder.decode(newline < 0 ? frame : frame.subarray(0, newline));
		const body = newline < 0 ? new Uint8Array(0) : frame.subarray(newline + 1);

		if (header === 'cmd json') {
			this.#handleJson(decoder.decode(body));
		} else if (/^cmd data EXTLEN=\d+$/.test(header)) {
			this.#handleData(header, body);
		} else {
			this.rawFrames.push(decoder.decode(frame));
		}
	}

	async close(): Promise<void> {
		this.#end();
	}

	/** Simulate the cable being pulled or the printer switching off. */
	unplug(): void {
		this.#end(new Error('The device was disconnected.'));
	}

	/** Push arbitrary bytes to the host, e.g. a late reply. */
	inject(text: string | Uint8Array): void {
		this.#onData?.(typeof text === 'string' ? encoder.encode(text) : text);
	}

	/** Bluetooth: a type-2 frame carrying `json`, exactly as the printer sends one. */
	bluetoothFrame(json: string): Uint8Array<ArrayBuffer> {
		if (!this.#key) throw new Error('not a Bluetooth fake');
		return encodeFrame({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.response,
			encoding: ENCODING.json,
			arcMsgSn: 0,
			msgSn: 0,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.legacyRc4,
			split: false,
			body: legacyRc4(this.#key, encoder.encode(json))
		});
	}

	/**
	 * Bluetooth: a plaintext (type-0) frame carrying `json`. What sequence number a real 1S puts
	 * on its replies is not pinned down; this one echoes the request's.
	 */
	plainFrame(json: string, msgSn = 0): Uint8Array<ArrayBuffer> {
		const body = encoder.encode(json);
		return encodeFrame({
			channel: CHANNEL.json,
			interactive: INTERACTIVE.response,
			encoding: ENCODING.json,
			arcMsgSn: msgSn,
			msgSn,
			packageTotal: 1,
			packageNumber: 1,
			encryption: ENCRYPTION.none,
			split: false,
			body: this.#options.nulTerminatedReplies ? Uint8Array.from([...body, 0]) : body
		});
	}

	#end(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.#onClose?.(error);
	}

	#handleBluetooth(bytes: Uint8Array, key: Uint8Array): void {
		let frames: Frame[];
		try {
			frames = parseFrames(bytes);
		} catch {
			this.rawFrames.push(hexPreview(bytes));
			return;
		}
		for (const frame of frames) {
			this.bluetoothFrames.push(frame);
			this.#replyPath = { encryption: frame.encryption, msgSn: frame.msgSn };
			const plaintext = frame.encryption === ENCRYPTION.none;
			if (!plaintext && frame.encryption !== ENCRYPTION.legacyRc4) {
				this.#refuse(); // the DH/AES types
				continue;
			}
			this.#mode ??= plaintext ? 'plain' : 'legacy';
			if (plaintext !== (this.#mode === 'plain')) {
				this.#refuse(); // not this connection's mode
				continue;
			}
			if (plaintext && !this.#options.activated) {
				if (!this.#options.silentToPlaintext) this.#refuse();
				continue;
			}
			// Taken as is: image bytes may well end in zeros, and a JSON command must not.
			const plain = plaintext ? frame.body.slice() : decodeLegacyResponse(frame, key);
			if (frame.channel === CHANNEL.json) {
				// A wrong key gives bytes that are not JSON.
				if (!this.#handleJson(new TextDecoder().decode(plain))) this.#refuse();
			} else if (frame.channel === CHANNEL.file && plain.length >= 4) {
				const jobId = new DataView(plain.buffer, plain.byteOffset, 4).getUint32(0, true);
				const payload = plain.subarray(4);
				this.fileFrames.push({ frame, jobId, payload });
				if (this.#job && jobId === this.#job.id) this.#job.received += payload.length;
				if (this.fileFrames.length === this.#options.errorEventAfterFileFrames) {
					this.#reply({ method: 'event.rpt_err', params: { code: -8005, message: 'transfer error' } });
				}
			} else {
				this.rawFrames.push(hexPreview(frame.raw));
			}
		}
	}

	/** Handle one JSON command. False if it is not JSON at all. */
	#handleJson(text: string): boolean {
		let command: FakeCommand;
		try {
			command = JSON.parse(text) as FakeCommand;
		} catch {
			return false;
		}
		this.commands.push(command);
		const { method, params, id } = command;
		if (this.silentMethods.has(method)) return true;
		if (this.#options.errorEventMethods?.includes(method)) {
			this.#refuse();
			return true;
		}

		const custom = this.#options.methods?.[method];
		if (custom) {
			this.#reply({ result: custom(params), id });
			return true;
		}

		switch (method) {
			case 'get_prop': {
				const name = Array.isArray(params) ? params[0] : undefined;
				if (name === 'device_info') this.#reply({ result: [this.deviceInfo], id });
				else if (name === 'big_data') this.#reply({ result: [SAMPLE_BIG_DATA], id });
				// Properties the 1S does not have (off_interval, for one) come back empty.
				else this.#reply({ result: {}, id });
				return true;
			}
			case 'mixed_status':
				this.#reply({ result: this.status, id });
				return true;
			case 'device_status':
				this.#reply({ result: { ...this.status, time_left: SAMPLE_TIME_LEFT }, id });
				return true;
			case 'print_job': {
				if (this.#options.printJobReply) {
					this.#reply({ ...this.#options.printJobReply, id });
					return true;
				}
				const fileSize = Number((params as { file_size?: unknown })?.file_size);
				this.#job = {
					id: this.#options.jobId ?? 1,
					fileSize,
					received: 0,
					polls: 0
				};
				// What the real printer reports while busy is not captured; "printing" is a stand-in.
				this.status = { ...this.status, category: 'printing', sub_category: 'printing' };
				this.#reply({ result: { job_id: this.#job.id }, id });
				return true;
			}
			case 'job_info': {
				const job = this.#job;
				const wanted = Array.isArray(params) ? params[0] : undefined;
				if (!job || wanted !== job.id) {
					this.#reply({ result: [], id });
					return true;
				}
				const job_state = this.#jobState(job);
				if (job_state === 'finished') {
					this.status = { ...this.status, category: 'idle', sub_category: 'idle' };
				}
				this.#reply({ result: [{ job_id: job.id, job_state }], id });
				return true;
			}
			default:
				// Unknown method: the real firmware sends nothing back.
				return true;
		}
	}

	#jobState(job: FakeJob): string {
		if (job.received < job.fileSize) return 'downloading';
		const scripted = this.#options.jobStates;
		if (!scripted || scripted.length === 0) return 'finished';
		const state = scripted[Math.min(job.polls, scripted.length - 1)];
		job.polls++;
		return state;
	}

	#handleData(header: string, body: Uint8Array): void {
		const extLen = Number(header.slice('cmd data EXTLEN='.length));
		const jobId = body.length >= 4 ? new DataView(body.buffer, body.byteOffset, 4).getUint32(0, true) : -1;
		const payload = body.subarray(Math.min(4, body.length));
		const index = this.dataPackets.length;
		this.dataPackets.push({ header, extLen, jobId, payload });

		if (this.#options.silentChunk === index) return;
		if (this.#options.badAck?.chunk === index) {
			this.#send(this.#options.badAck.text);
			return;
		}
		const job = this.#job;
		if (!job || jobId !== job.id || body.length !== extLen) {
			this.#send(`cmd data EXTLEN=${extLen} ERROR`);
			return;
		}
		job.received += payload.length;
		this.#send(`cmd data EXTLEN=${extLen} OK`);
	}

	/** -8201, always in a plaintext frame over Bluetooth (as seen live, whatever the mode). */
	#refuse(): void {
		this.#replyPath = { encryption: ENCRYPTION.none, msgSn: 0 };
		this.#reply(PARSE_ERROR_EVENT);
	}

	#reply(reply: unknown): void {
		this.#send(JSON.stringify(reply));
	}

	#send(text: string): void {
		const bytes = !this.#key
			? encoder.encode(this.#options.trailingNewline ? `${text}\n` : text)
			: this.#replyPath.encryption === ENCRYPTION.legacyRc4
				? this.bluetoothFrame(text)
				: this.plainFrame(text, this.#replyPath.msgSn);
		const size = this.#options.fragmentBytes ?? bytes.length;
		setTimeout(() => {
			for (let offset = 0; offset < bytes.length && !this.closed; offset += size) {
				this.#onData?.(bytes.subarray(offset, offset + size));
			}
		}, this.#options.replyDelayMs ?? 0);
	}
}

/* ------------------------------------------------------------------ iAP2 */

/**
 * The link parameters a real 1S proposes in its SYN: version 1, 4 packets outstanding,
 * 960-byte packets, 60000 ms retransmission and 1000 ms cumulative ACK timeouts, 30
 * retransmissions, 3 cumulative ACKs, control session 10, External Accessory session 12.
 */
export const ACCESSORY_LINK_PARAMS: LinkParams = {
	version: 1,
	maxOutstanding: 4,
	maxPacketLength: 960,
	retransmitTimeoutMs: 60000,
	cumulativeAckTimeoutMs: 1000,
	maxRetransmissions: 30,
	maxCumulativeAcks: 3,
	sessions: [
		{ id: 10, type: SESSION_TYPE.control, version: 1 },
		{ id: 12, type: SESSION_TYPE.externalAccessory, version: 1 }
	]
};

/** That SYN, byte for byte as a real 1S sent it (link parameters only, no identifiers). */
export const ACCESSORY_SYN = Uint8Array.from([
	0xff, 0x5a, 0x00, 0x1a, 0x80, 0x00, 0x00, 0x0a, 0x03, 0x01, 0x04, 0x03, 0xc0, 0xea, 0x60, 0x03, 0xe8, 0x1e,
	0x03, 0x0a, 0x00, 0x01, 0x0c, 0x02, 0x01, 0xc8
]);

/** The External Accessory protocol id a real 1S gives `com.hannto.mint`. */
export const ACCESSORY_PROTOCOL_ID = 5;

export interface FakeAccessoryOptions {
	/** The printer behind the accessory. Default: TEST_BLUETOOTH_MAC, added to Mi Home. */
	printer?: FakePrinterOptions;
	/** Send the iAP2 detect as soon as the channel opens, as the 1S does. Default true. */
	sendsDetect?: boolean;
	/** Answer the host's detect with a SYN. Default true. */
	answersDetect?: boolean;
	/** Link parameters to propose instead of the 1S's. */
	params?: Partial<LinkParams>;
	/** External Accessory protocols offered in the identification. Default: the 1S's one. */
	protocols?: { id: number; name: string }[];
	/**
	 * The address in the identification's Bluetooth transport component (17, sub-parameter 3),
	 * as the 1S sends it: 6 raw bytes in display order. Default: the printer's own
	 * (TEST_BLUETOOTH_MAC, or `printer.bluetoothMac`); other bytes to send a wrong or malformed
	 * one; null to leave the address out.
	 */
	bluetoothAddress?: Uint8Array | null;
	/** Control messages (by id) the accessory never answers. */
	ignoreControl?: number[];
	/** Send control messages in packets of at most this many bytes, to test reassembly. */
	controlChunkBytes?: number;
	/** Delay before acknowledging a host data packet (`index`: its number, counting from 0). */
	ackDelayMs?: number | ((packet: LinkPacket, index: number) => number);
	/** Lose this host data packet: no ACK, not processed. Called for resends too. */
	drop?: (packet: LinkPacket, index: number) => boolean;
	/**
	 * The 1S ignores a Hannto frame that starts within this many ms of its acknowledgement of
	 * the previous one (seen live at ~30 ms). Default 0: never.
	 */
	frameGapMs?: number;
	/**
	 * The 1S's External Accessory path cannot keep up with file frames that start less than
	 * `minIntervalMs` apart; after `afterFrames` of them it stops acknowledging altogether.
	 */
	choke?: { minIntervalMs: number; afterFrames: number };
	/**
	 * After a lost packet, keep the ones that come after it and answer each with an EAK listing
	 * all of those kept so far (a growing list); once the lost one arrives, take them in order.
	 * Default: drop them and wait for the resends.
	 */
	eak?: boolean;
	/** Send every packet carrying a printer reply twice, as a lost ACK would make it. */
	repeatReplies?: boolean;
	/** Deliver to the host in pieces of this many bytes. */
	fragmentBytes?: number;
}

export interface FakeAccessoryFrame {
	/** When the frame's first packet arrived. */
	at: number;
	frame: Frame;
	/** iAP2 packets it came in. */
	packets: number;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function joinBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
	const out = new Uint8Array(a.length + b.length);
	out.set(a, 0);
	out.set(b, a.length);
	return out;
}

/** A recognisable filler for the certificate and the challenge response: not real ones. */
function filler(length: number): Uint8Array<ArrayBuffer> {
	return Uint8Array.from({ length }, (_, i) => (i * 7 + 3) & 0xff);
}

/**
 * An iAP2 accessory in front of a FakePrinter: the 1S's Apple accessory channel (RFCOMM 22) as
 * seen live, one instance per opened channel. It sends the detect, proposes the 1S's link, takes
 * the device side's authentication and identification (offering `com.hannto.mint` as protocol
 * 5 and naming the printer's Bluetooth address, as the 1S does), and once the External
 * Accessory session is started passes the Hannto frames inside it to the printer, wrapping the
 * printer's replies the same way. One printer per channel, so the mode lock goes with the link,
 * as live: the first frame fixes plaintext or legacy for the channel, and stopping and starting
 * the session again does not undo it.
 *
 * It holds the host to what the 1S needs and records every slip in `violations`: valid
 * checksums, packets within 960 bytes, in-order sequence numbers, a SYN+ACK that echoes the
 * parameters, only the messages and sessions the app may use. As live: a packet that holds the
 * end of one Hannto frame and the start of the next gets neither answered (`ignoredFrames`),
 * and optionally a frame too soon after the last ACK is ignored (`frameGapMs`) and file frames
 * too fast stop the acknowledgements for good (`choke`). Data packets are acknowledged one by
 * one; a resend of an acknowledged packet is acknowledged again and not passed on.
 */
export class FakeAccessory {
	readonly printer: FakePrinter;
	readonly params: LinkParams;
	readonly protocols: readonly { id: number; name: string }[];
	/** Every packet the host wrote, in order, resends included. */
	readonly hostPackets: LinkPacket[] = [];
	hostDetects = 0;
	/** Control messages from the host, in order. */
	readonly controlMessages: ControlMessage[] = [];
	/** Hannto frames passed on to the printer. */
	readonly frames: FakeAccessoryFrame[] = [];
	/** Hannto frames the 1S would not have answered, and why. */
	readonly ignoredFrames: { reason: string; bytes: number }[] = [];
	/** Anything the host did that the 1S would not take or the app should never do. */
	readonly violations: string[] = [];
	/** Host data packets lost on purpose (`drop`). */
	dropped = 0;
	/** Host data packets that came again after they had been taken (resends). */
	duplicates = 0;
	/** Host data packets that came after a lost one (dropped, or kept with `eak`). */
	outOfOrder = 0;
	/** The lists of sequence numbers in the EAKs sent, in order (`eak`). */
	readonly eaksSent: number[][] = [];
	/** The accessory stopped acknowledging (`choke`). */
	choked = false;
	established = false;
	identified = false;
	/** The External Accessory session the host started, if any. */
	ea: { protocolId: number; sessionId: number } | null = null;
	eaStops = 0;
	closed = false;
	/** Packets this side sent that the host has not acknowledged yet. */
	readonly unacknowledged = new Set<number>();

	readonly #options: FakeAccessoryOptions;
	readonly #reader = new Iap2Reader();
	readonly #controlReader = new ControlReader();
	readonly #controlSession: number;
	readonly #eaSession: number;
	#toHost: ((bytes: Uint8Array) => void) | null = null;
	#psn = 0;
	#hostPsn = 0;
	#dataIndex = 0;
	/** With `eak`: host data packets received after a gap, by sequence number, with their index. */
	readonly #ahead = new Map<number, { packet: LinkPacket; index: number }>();
	#hannto: Uint8Array = new Uint8Array(0);
	#frameStartAt = 0;
	#framePackets = 0;
	#lastFrameAckAt: number | null = null;
	#lastFileStartAt: number | null = null;
	#fastFileFrames = 0;

	constructor(options: FakeAccessoryOptions = {}) {
		this.#options = options;
		this.params = { ...ACCESSORY_LINK_PARAMS, ...options.params };
		this.protocols = options.protocols ?? [{ id: ACCESSORY_PROTOCOL_ID, name: IAP2.protocolName }];
		this.#controlSession = sessionOfType(this.params, SESSION_TYPE.control) ?? -1;
		this.#eaSession = sessionOfType(this.params, SESSION_TYPE.externalAccessory) ?? -1;
		this.printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, activated: true, ...options.printer });
		this.printer.start(
			(chunk) => this.#fromPrinter(chunk),
			() => {}
		);
	}

	/** Host data packets (not the SYN+ACK), in order, resends included. */
	get hostDataPackets(): LinkPacket[] {
		return this.hostPackets.filter((packet) => packet.payload.length > 0 && !(packet.control & LINK_CONTROL.syn));
	}

	/** The channel opened: bytes for the host go to `toHost`. Sends the detect, as the 1S does. */
	connect(toHost: (bytes: Uint8Array) => void): void {
		this.#toHost = toHost;
		if (this.#options.sendsDetect !== false) this.#send(IAP2_DETECT);
	}

	/** Bytes from the host, in any pieces. */
	receive(bytes: Uint8Array): void {
		if (this.closed) return;
		for (const event of this.#reader.push(bytes)) {
			if (event.kind === 'detect') this.#onDetect();
			else if (event.kind === 'packet') this.#onPacket(event.packet);
			else this.violations.push(`the host sent bytes that are not iAP2 (${event.kind})`);
		}
	}

	close(): void {
		this.closed = true;
		void this.printer.close();
	}

	#onDetect(): void {
		this.hostDetects++;
		if (this.#options.answersDetect === false || this.established) return;
		// The 1S puts its control session's id in the SYN's session byte.
		this.#send(
			encodeLinkPacket({
				control: LINK_CONTROL.syn,
				psn: this.#psn,
				pan: 0,
				session: this.#controlSession,
				payload: encodeLinkParams(this.params)
			})
		);
	}

	#onPacket(packet: LinkPacket): void {
		this.hostPackets.push(packet);
		const { control, psn, pan, payload } = packet;
		if (packet.raw.length > this.params.maxPacketLength) {
			this.violations.push(`a ${packet.raw.length}-byte packet (at most ${this.params.maxPacketLength})`);
		}
		if (control === (LINK_CONTROL.syn | LINK_CONTROL.ack)) {
			if (!sameBytes(payload, encodeLinkParams(this.params))) this.violations.push('a SYN+ACK with other link parameters');
			if (packet.session !== 0) this.violations.push('a SYN+ACK with a session id');
			this.#hostPsn = psn;
			this.established = true;
			this.#ack(psn, 0, false);
			return;
		}
		if (control !== LINK_CONTROL.ack) {
			this.violations.push(`the host sent ${describeControl(control)}`);
			return;
		}
		if (!this.established) {
			this.violations.push('a packet before the link was set up');
			return;
		}
		for (const ours of [...this.unacknowledged]) if (isAcknowledgedBy(ours, pan)) this.unacknowledged.delete(ours);
		if (payload.length === 0) return;

		const index = this.#dataIndex++;
		if (this.choked) return;
		if (this.#options.drop?.(packet, index)) {
			this.dropped++;
			return;
		}
		if (psn !== nextPsn(this.#hostPsn)) {
			if (isAcknowledgedBy(psn, this.#hostPsn) || this.#ahead.has(psn)) {
				this.duplicates++;
				this.#ack(this.#hostPsn, 0, false);
			} else {
				// A packet before this one was lost.
				this.outOfOrder++;
				if (this.#options.eak) {
					this.#ahead.set(psn, { packet, index });
					const listed = [...this.#ahead.keys()];
					this.eaksSent.push(listed);
					this.#send(
						encodeLinkPacket({
							control: LINK_CONTROL.eak | LINK_CONTROL.ack,
							psn: this.#psn,
							pan: this.#hostPsn,
							session: 0,
							payload: Uint8Array.from(listed)
						})
					);
				}
			}
			return;
		}
		let completedFrame = this.#take(packet);
		let last = { packet, index };
		// Packets kept after a gap follow, in order, once the gap is filled.
		for (let next = this.#ahead.get(nextPsn(this.#hostPsn)); next && !this.choked; next = this.#ahead.get(nextPsn(this.#hostPsn))) {
			this.#ahead.delete(next.packet.psn);
			completedFrame = this.#take(next.packet) || completedFrame;
			last = next;
		}
		if (this.choked) return;
		const delay = this.#options.ackDelayMs;
		this.#ack(this.#hostPsn, typeof delay === 'function' ? delay(last.packet, last.index) : (delay ?? 0), completedFrame);
	}

	/** An in-order host data packet. True if it completed a Hannto frame. */
	#take(packet: LinkPacket): boolean {
		this.#hostPsn = packet.psn;
		if (packet.session === this.#controlSession) this.#onControl(packet.payload);
		else if (packet.session === this.#eaSession) return this.#onEa(packet.payload);
		else this.violations.push(`data on session ${packet.session}`);
		return false;
	}

	#ack(pan: number, delayMs: number, completedFrame: boolean): void {
		const send = () => {
			if (this.closed || this.choked) return;
			if (completedFrame) this.#lastFrameAckAt = Date.now();
			this.#send(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: this.#psn, pan, session: 0 }));
		};
		if (delayMs > 0) setTimeout(send, delayMs);
		else send();
	}

	#onControl(payload: Uint8Array): void {
		const { messages, problems } = this.#controlReader.push(payload);
		this.violations.push(...problems);
		for (const message of messages) {
			this.controlMessages.push(message);
			if (this.#options.ignoreControl?.includes(message.id)) continue;
			switch (message.id) {
				case MESSAGE.requestAuthenticationCertificate:
					this.#reply(MESSAGE.authenticationCertificate, [[0, filler(608)]]);
					break;
				case MESSAGE.requestAuthenticationChallengeResponse:
					if (message.params.length !== 1 || message.params[0][1].length !== 32) {
						this.violations.push('a challenge that is not 32 bytes');
					}
					this.#reply(MESSAGE.authenticationResponse, [[0, filler(64)]]);
					break;
				case MESSAGE.authenticationSucceeded:
					break;
				case MESSAGE.startIdentification:
					this.#reply(MESSAGE.identificationInformation, this.#identification());
					break;
				case MESSAGE.identificationAccepted:
					this.identified = true;
					break;
				case MESSAGE.startExternalAccessoryProtocolSession: {
					const protocol = message.params.find(([id]) => id === 0)?.[1];
					const session = message.params.find(([id]) => id === 1)?.[1];
					const offered = this.protocols.find(({ name }) => name === IAP2.protocolName)?.id;
					if (!this.identified) this.violations.push('an External Accessory session before identification was accepted');
					if (protocol?.length !== 1 || protocol[0] !== offered) {
						this.violations.push(`an External Accessory session for protocol ${protocol?.[0]}`);
					}
					this.ea = { protocolId: protocol?.[0] ?? -1, sessionId: session?.length === 2 ? (session[0] << 8) | session[1] : -1 };
					break;
				}
				case MESSAGE.stopExternalAccessoryProtocolSession:
					this.eaStops++;
					this.ea = null;
					break;
				default:
					this.violations.push(`control message 0x${message.id.toString(16)}`);
			}
		}
	}

	#identification(): Iap2Param[] {
		const text = (value: string) => encoder.encode(`${value}\0`);
		const address =
			this.#options.bluetoothAddress === undefined
				? parseMac(this.#options.printer?.bluetoothMac ?? TEST_BLUETOOTH_MAC)
				: this.#options.bluetoothAddress;
		const transport: Iap2Param[] = [
			[0, Uint8Array.of(0x00, 0x01)],
			[1, text('BT-Transport')],
			[2, new Uint8Array(0)],
			...(address ? [[BLUETOOTH_TRANSPORT_ADDRESS, address] as const] : [])
		];
		return [
			[0, text('Test printer')],
			[1, text('TEST-1S')],
			[2, text('Test')],
			[3, text('0000000000')],
			[IDENTIFICATION_BLUETOOTH_TRANSPORT, encodeParams(transport)],
			...this.protocols.map(
				({ id, name }) =>
					[
						IDENTIFICATION_EA_PROTOCOL,
						encodeParams([
							[EA_PROTOCOL_ID, Uint8Array.of(id)],
							[EA_PROTOCOL_NAME, text(name)],
							[2, Uint8Array.of(1)]
						])
					] as const
			)
		];
	}

	/** Host EA data. True if it completed a Hannto frame. */
	#onEa(payload: Uint8Array): boolean {
		if (!this.ea) {
			this.violations.push('External Accessory data before the session was started');
			return false;
		}
		const { sessionId, data } = parseEaPayload(payload);
		if (sessionId !== this.ea.sessionId) this.violations.push(`External Accessory data for session ${sessionId}`);
		if (this.#hannto.length === 0) {
			if (data[0] !== FRAME_MARKER || data[1] !== FRAME_VERSION) {
				this.violations.push('a packet that does not start a Hannto frame');
				return false;
			}
			this.#frameStartAt = Date.now();
			this.#framePackets = 0;
		}
		this.#framePackets++;
		this.#hannto = joinBytes(this.#hannto, data);
		const complete: Uint8Array[] = [];
		while (this.#hannto.length >= HEADER_LENGTH) {
			const length = ((this.#hannto[18] | (this.#hannto[19] << 8)) & MAX_BODY_LENGTH) + FRAME_OVERHEAD;
			if (this.#hannto.length < length) break;
			complete.push(this.#hannto.slice(0, length));
			this.#hannto = this.#hannto.slice(length);
		}
		if (complete.length > 1 || (complete.length === 1 && this.#hannto.length > 0)) {
			// Seen live: two frames in one packet, and the 1S answers neither.
			for (const bytes of [...complete, this.#hannto]) {
				if (bytes.length > 0) this.ignoredFrames.push({ reason: 'shared a packet with another frame', bytes: bytes.length });
			}
			this.#hannto = new Uint8Array(0);
			return false;
		}
		if (complete.length === 0) return false;
		this.#onFrame(complete[0], this.#frameStartAt, this.#framePackets);
		return true;
	}

	#onFrame(bytes: Uint8Array, at: number, packets: number): void {
		const gap = this.#options.frameGapMs ?? 0;
		if (gap > 0 && this.#lastFrameAckAt !== null && at - this.#lastFrameAckAt < gap) {
			this.ignoredFrames.push({ reason: 'came too soon after the previous one', bytes: bytes.length });
			return;
		}
		let frame: Frame;
		try {
			frame = parseFrame(bytes);
		} catch (error) {
			this.violations.push(`a bad Hannto frame: ${error instanceof Error ? error.message : String(error)}`);
			return;
		}
		this.frames.push({ at, frame, packets });
		const choke = this.#options.choke;
		if (choke && frame.channel === CHANNEL.file) {
			if (this.#lastFileStartAt !== null && at - this.#lastFileStartAt < choke.minIntervalMs) this.#fastFileFrames++;
			this.#lastFileStartAt = at;
			if (this.#fastFileFrames >= choke.afterFrames) {
				this.choked = true;
				return;
			}
		}
		void this.printer.send(bytes.slice());
	}

	/** Printer replies: External Accessory data packets, split to fit. */
	#fromPrinter(chunk: Uint8Array): void {
		if (this.closed) return;
		if (!this.ea) {
			this.violations.push('a printer reply with no External Accessory session');
			return;
		}
		const size = eaChunkSize(this.params.maxPacketLength);
		for (let offset = 0; offset < chunk.length; offset += size) {
			const packet = this.#dataPacket(this.#eaSession, encodeEaPayload(this.ea.sessionId, chunk.subarray(offset, offset + size)));
			this.#send(packet);
			if (this.#options.repeatReplies) this.#send(packet);
		}
	}

	#reply(id: number, params: Iap2Param[]): void {
		const message = encodeControlMessage(id, params);
		const size = Math.min(this.#options.controlChunkBytes ?? Infinity, this.params.maxPacketLength - 10);
		setTimeout(() => {
			for (let offset = 0; offset < message.length; offset += size) {
				this.#send(this.#dataPacket(this.#controlSession, message.subarray(offset, offset + size)));
			}
		}, 0);
	}

	#dataPacket(session: number, payload: Uint8Array): Uint8Array {
		this.#psn = nextPsn(this.#psn);
		this.unacknowledged.add(this.#psn);
		return encodeLinkPacket({ control: LINK_CONTROL.ack, psn: this.#psn, pan: this.#hostPsn, session, payload });
	}

	/** To the host, asynchronously and in order, like bytes from a port. */
	#send(bytes: Uint8Array): void {
		const copy = bytes.slice();
		const size = this.#options.fragmentBytes ?? copy.length;
		setTimeout(() => {
			if (this.closed) return;
			for (let offset = 0; offset < copy.length; offset += size) this.#toHost?.(copy.subarray(offset, offset + size));
		}, 0);
	}
}

/** The slice of a Web Serial port the app uses, mocked: see `fakeAccessoryPort`. */
export interface FakeSerialPort extends EventTarget {
	readable: ReadableStream<Uint8Array> | null;
	writable: WritableStream<Uint8Array> | null;
	open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
	close(): Promise<void>;
	getInfo(): { bluetoothServiceClassId: string };
	forget(): Promise<void>;
}

export interface FakeAccessoryPortOptions {
	/** For every accessory (one per successful open). */
	accessory?: FakeAccessoryOptions;
	/** This many opens fail first ("Failed to open serial port", as macOS's first open does). */
	failOpens?: number;
	/** Every open takes this long (the failing ones too). */
	openDelayMs?: number;
	/** Opens succeed but leave the port without streams. */
	noStreams?: boolean;
}

/**
 * A mock Web Serial port on the 1S's Apple accessory channel: every successful `open()` is a
 * fresh channel with a new FakeAccessory (and printer) behind it, wired through real
 * ReadableStream / WritableStream objects. `failOpens` makes the first opens fail as macOS's
 * does; `drop()` loses the link, as a printer switching off does.
 */
export function fakeAccessoryPort(options: FakeAccessoryPortOptions = {}) {
	const accessories: FakeAccessory[] = [];
	const calls = { opens: 0, closes: 0, forgets: 0 };
	let failOpens = options.failOpens ?? 0;
	let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
	let current: FakeAccessory | null = null;

	const port: FakeSerialPort = Object.assign(new EventTarget(), {
		readable: null as ReadableStream<Uint8Array> | null,
		writable: null as WritableStream<Uint8Array> | null,
		async open(openOptions: { baudRate: number; bufferSize?: number }): Promise<void> {
			calls.opens++;
			if (openOptions.baudRate !== BLUETOOTH.baudRate) throw new TypeError('unexpected baud rate');
			if (options.openDelayMs) await new Promise((resolve) => setTimeout(resolve, options.openDelayMs));
			if (failOpens > 0) {
				failOpens--;
				throw new DOMException('Failed to open serial port.', 'NetworkError');
			}
			if (port.readable) throw new DOMException('The port is already open.', 'InvalidStateError');
			if (options.noStreams) return;
			const accessory = new FakeAccessory(options.accessory);
			accessories.push(accessory);
			current = accessory;
			port.readable = new ReadableStream<Uint8Array>({
				start(c) {
					controller = c;
				}
			});
			port.writable = new WritableStream<Uint8Array>({
				write(chunk) {
					accessory.receive(chunk.slice());
				}
			});
			const own = controller;
			accessory.connect((bytes) => {
				try {
					own?.enqueue(bytes.slice());
				} catch {
					// the stream was cancelled: the port is closing
				}
			});
		},
		async close(): Promise<void> {
			calls.closes++;
			port.readable = null;
			port.writable = null;
			current?.close();
			current = null;
		},
		getInfo: () => ({ bluetoothServiceClassId: BLUETOOTH.sppServiceClassId }),
		async forget(): Promise<void> {
			calls.forgets++;
		}
	});

	/** The link drops: the stream errors and the port has no readable any more. */
	const drop = () => {
		port.readable = null;
		controller?.error(new DOMException('The device has been lost.', 'NetworkError'));
		current?.close();
	};

	/** Only the incoming stream ends; writes would still reach the accessory. */
	const endStream = () => {
		port.readable = null;
		controller?.close();
	};

	return { port, accessories, calls, drop, endStream };
}

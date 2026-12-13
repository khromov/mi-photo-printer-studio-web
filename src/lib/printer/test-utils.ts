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
 * Deliberately not guarded by guard.ts: tests use it to prove that the protocol layer alone
 * never writes a forbidden frame.
 */
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	INTERACTIVE,
	decodeLegacyResponse,
	deriveLegacyKey,
	encodeFrame,
	hexPreview,
	legacyRc4,
	parseFrames,
	type Frame
} from './hannto';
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

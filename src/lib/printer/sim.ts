/**
 * A simulated printer that speaks the verified protocol and never touches USB.
 *
 * It replays the replies captured from a real 1S, stays silent for methods it does not know
 * (exactly like the firmware), and records everything written to it. Used by the unit tests
 * and by the app's `?demo` mode.
 *
 * Deliberately not guarded by guard.ts: tests use it to prove that the protocol layer alone
 * never writes a forbidden frame.
 */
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

export interface SimulatedPrinterOptions {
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
	 * one repeats. Default: time-based, "printing" for `printMs`, then "finished".
	 */
	jobStates?: string[];
	printMs?: number;
	/** Methods the simulated firmware does not know: no reply at all. */
	silentMethods?: string[];
	/** Extra methods this simulated firmware answers, mapped to the `result` they return. */
	methods?: Record<string, (params: unknown) => unknown>;
	/** Replace the whole `print_job` reply (minus `id`), e.g. to omit the job_id. */
	printJobReply?: Record<string, unknown>;
	/** 0-based chunk index that gets this text instead of the OK line. */
	badAck?: { chunk: number; text: string };
	/** 0-based chunk index that gets no answer at all. */
	silentChunk?: number;
}

export interface SimCommand {
	method: string;
	params: unknown;
	id: number;
}

interface SimJob {
	id: number;
	fileSize: number;
	received: number;
	doneAt: number | null;
	polls: number;
}

export interface SimDataPacket {
	header: string;
	extLen: number;
	jobId: number;
	payload: Uint8Array;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class SimulatedPrinter implements Transport {
	/** Every frame written, byte for byte. */
	readonly frames: Uint8Array[] = [];
	/** Parsed "cmd json" frames. */
	readonly commands: SimCommand[] = [];
	/** Parsed "cmd data" frames. */
	readonly dataPackets: SimDataPacket[] = [];
	/** Frames that are neither: raw text that the real printer's debug shell would read. */
	readonly rawFrames: string[] = [];
	closed = false;
	/** Methods that currently get no reply. Mutable, so a test can drop a single poll. */
	readonly silentMethods: Set<string>;

	status: MixedStatus;
	readonly deviceInfo: DeviceInfo;

	readonly #options: SimulatedPrinterOptions;
	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	#job: SimJob | null = null;

	constructor(options: SimulatedPrinterOptions = {}) {
		this.#options = options;
		this.silentMethods = new Set(options.silentMethods);
		this.deviceInfo = options.deviceInfo ?? { ...SAMPLE_DEVICE_INFO };
		this.status = options.status ?? { ...SAMPLE_STATUS };
	}

	/** The JPEG as the printer received it, reassembled from the data packets. */
	get receivedImage(): Uint8Array {
		const total = this.dataPackets.reduce((sum, packet) => sum + packet.payload.length, 0);
		const image = new Uint8Array(total);
		let offset = 0;
		for (const packet of this.dataPackets) {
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
		if (this.closed) throw new Error('simulated printer is disconnected');
		const frame = data.slice();
		this.frames.push(frame);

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
	inject(text: string): void {
		this.#onData?.(encoder.encode(text));
	}

	#end(error?: Error): void {
		if (this.closed) return;
		this.closed = true;
		this.#onClose?.(error);
	}

	#handleJson(text: string): void {
		let command: SimCommand;
		try {
			command = JSON.parse(text) as SimCommand;
		} catch {
			return;
		}
		this.commands.push(command);
		const { method, params, id } = command;
		if (this.silentMethods.has(method)) return;

		const custom = this.#options.methods?.[method];
		if (custom) {
			this.#reply({ result: custom(params), id });
			return;
		}

		switch (method) {
			case 'get_prop': {
				const name = Array.isArray(params) ? params[0] : undefined;
				if (name === 'device_info') this.#reply({ result: [this.deviceInfo], id });
				else if (name === 'big_data') this.#reply({ result: [SAMPLE_BIG_DATA], id });
				// Properties the 1S does not have (off_interval, for one) come back empty.
				else this.#reply({ result: {}, id });
				return;
			}
			case 'mixed_status':
				this.#reply({ result: this.status, id });
				return;
			case 'device_status':
				this.#reply({ result: { ...this.status, time_left: SAMPLE_TIME_LEFT }, id });
				return;
			case 'print_job': {
				if (this.#options.printJobReply) {
					this.#reply({ ...this.#options.printJobReply, id });
					return;
				}
				const fileSize = Number((params as { file_size?: unknown })?.file_size);
				this.#job = {
					id: this.#options.jobId ?? 1,
					fileSize,
					received: 0,
					doneAt: null,
					polls: 0
				};
				// What the real printer reports while busy is not captured; "printing" is a stand-in.
				this.status = { ...this.status, category: 'printing', sub_category: 'printing' };
				this.#reply({ result: { job_id: this.#job.id }, id });
				return;
			}
			case 'job_info': {
				const job = this.#job;
				const wanted = Array.isArray(params) ? params[0] : undefined;
				if (!job || wanted !== job.id) {
					this.#reply({ result: [], id });
					return;
				}
				const job_state = this.#jobState(job);
				if (job_state === 'finished') {
					this.status = { ...this.status, category: 'idle', sub_category: 'idle' };
				}
				this.#reply({ result: [{ job_id: job.id, job_state }], id });
				return;
			}
			default:
				// Unknown method: the real firmware sends nothing back.
				return;
		}
	}

	#jobState(job: SimJob): string {
		if (job.received < job.fileSize || job.doneAt === null) return 'downloading';
		const scripted = this.#options.jobStates;
		if (scripted && scripted.length > 0) {
			const state = scripted[Math.min(job.polls, scripted.length - 1)];
			job.polls++;
			return state;
		}
		return Date.now() - job.doneAt < (this.#options.printMs ?? 0) ? 'printing' : 'finished';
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
		if (job.received >= job.fileSize) job.doneAt = Date.now();
		this.#send(`cmd data EXTLEN=${extLen} OK`);
	}

	#reply(reply: unknown): void {
		this.#send(JSON.stringify(reply));
	}

	#send(text: string): void {
		const bytes = encoder.encode(this.#options.trailingNewline ? `${text}\n` : text);
		const size = this.#options.fragmentBytes ?? bytes.length;
		setTimeout(() => {
			for (let offset = 0; offset < bytes.length && !this.closed; offset += size) {
				this.#onData?.(bytes.subarray(offset, offset + size));
			}
		}, this.#options.replyDelayMs ?? 0);
	}
}

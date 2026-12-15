/**
 * The printer's USB protocol, as verified on real hardware with `usb_print.py`.
 *
 *   command   "cmd json\n" + {"method":…,"params":…,"id":n}      (plain ASCII, no handshake)
 *   reply     a bare JSON line, {"result":…,"id":n}. Unknown methods get no reply at all.
 *   data      "cmd data EXTLEN=<len+4>\n" + job_id as uint32 LE + up to 10208 JPEG bytes
 *   data ack  "cmd data EXTLEN=<len+4> OK", awaited after every packet
 *
 * Framework-free. Everything that reaches the transport goes through `PrinterClient`, which
 * can only produce: the four core commands, the commands of settings-registry entries marked
 * 'verified', and data packets for the job it just created. guard.ts is the floor under that.
 *
 * The same client drives Bluetooth: a `WireFormat` decides how commands, replies and image data
 * look on the wire (USB text above, or Hannto frames, plaintext or legacy, see bluetooth.ts),
 * and everything else (queue, allowlist, timeouts, idle check, job polling) stays exactly as it is.
 */
import { NOT_ACTIVATED_CODE } from './bluetooth';
import { JOB, TIMING, TRANSFER } from './config';
import { describeErrorCode, errorCodeOf } from './error-codes';
import { PrinterError, isPrinterError } from './errors';
import { assertNotDenylisted } from './guard';
import {
	SETTINGS,
	assertWritable,
	commandKey,
	isJobId,
	parseSettingValues,
	type SettingEntry,
	type SettingValue,
	type SettingValues
} from './settings';
import type { Transport } from './transport';
import type {
	DeviceInfo,
	JobInfo,
	MixedStatus,
	PrintProgress,
	PrintResult,
	WireLogEntry
} from './types';

const encoder = new TextEncoder();

/* --------------------------------------------------------------- wire format */

export function encodeJsonCommand(
	method: string,
	params: unknown,
	id: number
): Uint8Array<ArrayBuffer> {
	return encoder.encode(`cmd json\n${JSON.stringify({ method, params, id })}`);
}

/** One image packet: ASCII header, job id as uint32 little-endian, then the JPEG slice. */
export function encodeDataPacket(jobId: number, chunk: Uint8Array): Uint8Array<ArrayBuffer> {
	const extLen = chunk.length + 4;
	const header = encoder.encode(`cmd data EXTLEN=${extLen}\n`);
	const packet = new Uint8Array(header.length + extLen);
	packet.set(header, 0);
	new DataView(packet.buffer).setUint32(header.length, jobId, true);
	packet.set(chunk, header.length + 4);
	return packet;
}

/** The exact acknowledgement the printer sends for a data packet with this EXTLEN. */
export function dataAckLine(extLen: number): string {
	return `cmd data EXTLEN=${extLen} OK`;
}

export function splitChunks(data: Uint8Array, size: number = TRANSFER.chunkSize): Uint8Array[] {
	if (!Number.isInteger(size) || size <= 0) throw new RangeError('chunk size must be positive');
	const chunks: Uint8Array[] = [];
	for (let offset = 0; offset < data.length; offset += size) {
		chunks.push(data.subarray(offset, offset + size));
	}
	return chunks;
}

/** `print_job` parameters without `file_size`. `job_type` is always 0: a photo. */
export interface JobParams {
	readonly job_type: 0;
	readonly media_size: number;
	readonly media_type: number;
	readonly copies: number;
	readonly channel: number;
}

/** One write that carries part of the image. */
export interface ImageWrite {
	bytes: Uint8Array<ArrayBuffer>;
	/** JPEG bytes inside, for progress. */
	imageBytes: number;
	/** The exact text the printer answers this write with (USB). Absent: no answer comes. */
	ack?: string;
	/** Wire-log line for this write; absent keeps a long transfer from flooding the log. */
	log?: string;
}

/**
 * How commands, replies and image data look on one kind of link. `PrinterClient` does the
 * rest, identically for every link.
 */
export interface WireFormat {
	readonly link: 'usb' | 'bluetooth';
	/** `print_job` parameters on this link. */
	readonly job: JobParams;
	/**
	 * Bluetooth answers a command it cannot take with an `event.rpt_err` that carries no id.
	 * When set, such an event fails the request (or the transfer) that is waiting.
	 */
	readonly errorEvents: boolean;
	/** Wire-log prefix for a command: what carries the JSON. */
	readonly commandLabel: string;
	/**
	 * How long one write may take before the connection is given up, if not TIMING.writeMs.
	 * Bluetooth flow control legitimately holds writes while the printer is busy.
	 */
	readonly writeTimeoutMs?: number;
	/**
	 * The id for the next request, if this wire numbers requests itself (Bluetooth plaintext:
	 * the id is the frame's sequence number, as the official plugin sends it). Absent: the
	 * client's own counter.
	 */
	readonly nextId?: () => number;
	/** One JSON command, ready for `Transport.send`. */
	command(method: string, params: unknown, id: number): Uint8Array<ArrayBuffer>;
	/**
	 * Bytes from the transport → reply text for the receive buffer, plus anything to log.
	 * `unreadable` describes something that arrived for us but could not be read (Bluetooth:
	 * a reply encrypted under another key, i.e. a wrong address); it fails the waiting request.
	 */
	receive(chunk: Uint8Array): { text: string; notes: string[]; unreadable?: string };
	/** The JPEG for job `jobId`, as the writes that carry it, in order. */
	imageWrites(jobId: number, jpeg: Uint8Array): ImageWrite[];
}

/** The verified USB wire: "cmd json" lines, bare JSON replies, acknowledged "cmd data" packets. */
export function usbWireFormat(): WireFormat {
	const decoder = new TextDecoder();
	return {
		link: 'usb',
		job: JOB,
		errorEvents: false,
		commandLabel: 'cmd json',
		command: encodeJsonCommand,
		receive: (chunk) => ({ text: decoder.decode(chunk, { stream: true }), notes: [] }),
		imageWrites: (jobId, jpeg) => {
			const chunks = splitChunks(jpeg, TRANSFER.chunkSize);
			return chunks.map((chunk, i) => {
				const extLen = chunk.length + 4;
				return {
					bytes: encodeDataPacket(jobId, chunk),
					imageBytes: chunk.length,
					ack: dataAckLine(extLen),
					log: `cmd data EXTLEN=${extLen} [job ${jobId}, chunk ${i + 1}/${chunks.length}, ${chunk.length} bytes]`
				};
			});
		}
	};
}

/* ---------------------------------------------------------------- allowlist */

const PRINT_JOB_KEYS = ['channel', 'copies', 'file_size', 'job_type', 'media_size', 'media_type'];

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPositiveInteger(value: unknown): boolean {
	return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isAllowedPrintJob(params: unknown): boolean {
	if (!isPlainObject(params)) return false;
	const keys = Object.keys(params).sort();
	if (keys.length !== PRINT_JOB_KEYS.length || keys.some((key, i) => key !== PRINT_JOB_KEYS[i])) {
		return false;
	}
	return (
		params.job_type === 0 &&
		isPositiveInteger(params.media_size) &&
		isPositiveInteger(params.media_type) &&
		isPositiveInteger(params.copies) &&
		isPositiveInteger(params.channel) &&
		isPositiveInteger(params.file_size)
	);
}

/** The four commands the print flow itself needs, with exactly the verified parameters. */
function isCoreCommand(method: string, params: unknown): boolean {
	switch (method) {
		case 'get_prop':
			return Array.isArray(params) && params.length === 1 && params[0] === 'device_info';
		case 'mixed_status':
			return isPlainObject(params) && Object.keys(params).length === 0;
		case 'print_job':
			return isAllowedPrintJob(params);
		case 'job_info':
			return Array.isArray(params) && params.length === 1 && isJobId(params[0]);
		default:
			return false;
	}
}

/** A read or write that belongs to a settings-registry entry marked 'verified'. */
function isVerifiedSettingCommand(
	method: string,
	params: unknown,
	registry: readonly SettingEntry[]
): boolean {
	// Jobs are only ever created by print(), after the idle check.
	if (method === 'print_job') return false;
	const key = commandKey({ method, params });
	return registry.some(
		(entry) =>
			entry.status === 'verified' &&
			((entry.read !== undefined && commandKey(entry.read) === key) ||
				(entry.write !== undefined && entry.write.method === method && isWriteOf(entry, params)))
	);
}

/**
 * Parameters a verified entry's `write` can produce: exactly its own for an action (a job id
 * for one with `needsJob`), one of its values for a toggle or select. A number's range is
 * checked by `assertWritable`.
 */
function isWriteOf(entry: SettingEntry, params: unknown): boolean {
	const write = entry.write;
	if (!write) return false;
	const key = commandKey({ method: write.method, params });
	const produces = (value: SettingValue) => commandKey({ method: write.method, params: write.params(value) }) === key;
	switch (entry.kind) {
		case 'action':
			return entry.needsJob
				? Array.isArray(params) && params.length === 1 && isJobId(params[0])
				: produces(null);
		case 'toggle':
			return produces(true) || produces(false);
		case 'select':
			return entry.options?.some((option) => produces(option.value)) ?? false;
		case 'number':
			return true;
		case 'info':
			return false;
	}
}

/**
 * The only JSON commands this app may send:
 *
 *   core      get_prop ["device_info"] · mixed_status {} · print_job {job_type: 0, …} · job_info [id]
 *   settings  the read/write command of a registry entry whose status is 'verified'
 *
 * Today the verified settings are the reads get_prop ["big_data"] and device_status {}, and
 * four actions, each with exactly its own parameters: clean ["mint"] (a print-head cleaning
 * pass), clean_data {"delay_times":20} (the cleaning reminder), and the job controls
 * cancel_job [id] and resume_printer {}, sent only when the person presses them.
 *
 * Everything else throws before a single byte is written: the unverified confirm_job, other
 * parameters for a verified method, any set_* or other get_prop that no verified entry
 * declares, and everything
 * on the hard denylist (firmware, OTA, reset, reboot, service modes, …), which stays
 * refused even if a registry entry asks for it. The
 * debug shell is unreachable anyway: only "cmd json" and "cmd data" frames are ever built.
 */
export function assertAllowedCommand(
	method: string,
	params: unknown,
	registry: readonly SettingEntry[] = SETTINGS
): void {
	assertNotDenylisted(method, params);
	if (isCoreCommand(method, params) || isVerifiedSettingCommand(method, params, registry)) return;
	throw new PrinterError(
		'forbidden',
		`Refusing to send ${JSON.stringify(method)} with these parameters: not on the allowlist.`,
		{ method, params }
	);
}

/* ------------------------------------------------------------- status check */

/** Printing is only allowed while `mixed_status` says `category: "idle"` and `error: 0`. */
export function isReadyToPrint(status: MixedStatus | null | undefined): boolean {
	return isPlainObject(status) && status.category === 'idle' && status.error === 0;
}

export function assertReadyToPrint(status: MixedStatus | null | undefined): void {
	if (isReadyToPrint(status)) return;
	let seen = 'no usable status';
	if (isPlainObject(status)) {
		const { category, error } = status;
		seen =
			typeof error === 'number' && error !== 0
				? describeErrorCode(error)
				: `category ${JSON.stringify(category)}, error ${JSON.stringify(error)}`;
	}
	throw new PrinterError(
		'not-ready',
		`Printer is not ready: ${seen}. It must be idle with error 0. Nothing was sent.`,
		status
	);
}

function isFailedJobState(state: string): boolean {
	const s = state.toLowerCase();
	return s === 'canceled' || s === 'cancelled' || s === 'aborted' || s.includes('error');
}

/**
 * A job the printer is done with: finished, cancelled or aborted. Nothing is left to cancel or
 * resume. (A state with "error" in it stops the app's wait too, but the printer may still hold
 * the job, waiting for Resume or Cancel.)
 */
export function isEndedJobState(state: string | null | undefined): boolean {
	const s = state?.toLowerCase();
	return s === 'finished' || s === 'canceled' || s === 'cancelled' || s === 'aborted';
}

function assertJpeg(data: Uint8Array): void {
	if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) {
		throw new PrinterError('bad-image', 'The image to print is not a JPEG. Nothing was sent.');
	}
}

/* ------------------------------------------------------------ reply parsing */

/** Index just past the `}` that closes the `{` at `start`, or -1 if it has not arrived yet. */
function endOfObject(text: string, start: number): number {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inString = false;
		} else if (ch === '"') {
			inString = true;
		} else if (ch === '{') {
			depth++;
		} else if (ch === '}') {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return -1;
}

/**
 * Find the complete JSON reply carrying `id` in the receive buffer. Replies are not assumed to
 * end with a newline or to arrive in one read. Complete objects with another id (late answers
 * to requests that already timed out) are skipped.
 */
export function findJsonReply(
	buffer: string,
	id: number
): { reply: Record<string, unknown>; end: number } | null {
	let from = 0;
	for (;;) {
		const start = buffer.indexOf('{', from);
		if (start < 0) return null;
		const end = endOfObject(buffer, start);
		if (end < 0) return null; // incomplete: wait for more bytes
		try {
			const parsed: unknown = JSON.parse(buffer.slice(start, end));
			if (isPlainObject(parsed) && parsed.id === id) return { reply: parsed, end };
		} catch {
			// not JSON after all; keep scanning
		}
		from = end;
	}
}

export interface PrinterErrorEvent {
	/** The printer's error code, if it gave a numeric one. */
	code: number | null;
	message: string;
	event: Record<string, unknown>;
}

/**
 * The first complete `event.rpt_err` in the receive buffer, e.g.
 * `{"method":"event.rpt_err","params":{"code":-8201,"message":"json parse error"}}`.
 */
export function findErrorEvent(buffer: string): PrinterErrorEvent | null {
	return findErrorEventAt(buffer)?.event ?? null;
}

/** `findErrorEvent`, plus where that event ends in the buffer. */
function findErrorEventAt(buffer: string): { event: PrinterErrorEvent; end: number } | null {
	let from = 0;
	for (;;) {
		const start = buffer.indexOf('{', from);
		if (start < 0) return null;
		const end = endOfObject(buffer, start);
		if (end < 0) return null;
		try {
			const parsed: unknown = JSON.parse(buffer.slice(start, end));
			if (isPlainObject(parsed) && parsed.method === 'event.rpt_err') {
				const params = isPlainObject(parsed.params) ? parsed.params : {};
				const code = typeof params.code === 'number' ? params.code : null;
				const message = typeof params.message === 'string' ? params.message : '';
				return { event: { code, message, event: parsed }, end };
			}
		} catch {
			// not JSON; keep scanning
		}
		from = end;
	}
}

function describeErrorEvent({ code, message }: PrinterErrorEvent): string {
	const known = code === null ? 'an error' : describeErrorCode(code);
	return message ? `${known} ("${clip(message, 80)}")` : known;
}

/* ------------------------------------------------------------------- client */

export type Timing = { [K in keyof typeof TIMING]: number };

export interface PrinterClientOptions {
	/** Override timeouts (tests). */
	timing?: Partial<Timing>;
	/** First request id. Defaults to a per-session random base so stale replies never match. */
	firstId?: number;
	/** Receives every command, reply and note. Image bytes are never logged. */
	log?: (entry: WireLogEntry) => void;
	/** Settings registry to enforce. Defaults to the real one; tests pass their own. */
	settings?: readonly SettingEntry[];
	/** How things look on the wire. Defaults to USB. */
	wire?: WireFormat;
}

type Scan<T> =
	| { done: true; value: T; end: number }
	/**
	 * `error`: give up now; `end`, if set, is where the text that caused it ends, and it is
	 * consumed (it was this request's answer). `unexpected`: something else arrived (see
	 * `settleMs`).
	 */
	| { done: false; unexpected?: string; error?: Error; end?: number };

interface Waiter {
	check(): void;
	fail(error: Error): void;
}

const MAX_RX_CHARS = 65536;

/**
 * An answer to a request arrived but could not be read: on the Bluetooth legacy path it did not
 * decrypt under the key in use, which almost always means a wrong address. (A reply that was
 * read but has an unknown shape is a plain `unexpected-reply` PrinterError.)
 */
export class UnreadableReplyError extends PrinterError {
	constructor(message: string, detail: string) {
		super('unexpected-reply', message, detail);
		this.name = 'UnreadableReplyError';
	}
}

export class PrinterClient {
	/** Called once when the connection ends (with an error if the device went away). */
	onClose: ((error?: Error) => void) | null = null;

	readonly #transport: Transport;
	readonly #timing: Timing;
	readonly #log: ((entry: WireLogEntry) => void) | undefined;
	readonly #registry: readonly SettingEntry[];
	readonly #wire: WireFormat;
	/** Read commands declared by the registry, and the last full reply to each of them. */
	readonly #readKeys: ReadonlySet<string>;
	readonly #replies = new Map<string, unknown>();
	readonly #repliedAt = new Map<string, number>();

	#rx = '';
	/** Set when the wire format could not read something that arrived; cleared per request. */
	#unreadable: string | null = null;
	#waiter: Waiter | null = null;
	#queue: Promise<unknown> = Promise.resolve();
	#nextId: number;
	#closed = false;
	#printing = false;
	/** The last job this client printed or followed has ended (finished, cancelled, aborted). */
	#jobEnded = false;
	#activeJobId: number | null = null;
	/** An id-less error event that arrived between requests while a job was running. */
	#jobError: PrinterErrorEvent | null = null;

	constructor(transport: Transport, options: PrinterClientOptions = {}) {
		this.#transport = transport;
		this.#timing = { ...TIMING, ...options.timing };
		this.#log = options.log;
		this.#registry = options.settings ?? SETTINGS;
		this.#wire = options.wire ?? usbWireFormat();
		this.#readKeys = new Set(
			this.#registry.flatMap((entry) => (entry.read ? [commandKey(entry.read)] : []))
		);
		this.#nextId = options.firstId ?? 1000 + Math.floor(Math.random() * 900000);
		transport.start(
			(chunk) => this.#onData(chunk),
			(error) => this.#onClosed(error)
		);
	}

	get closed(): boolean {
		return this.#closed;
	}

	get printing(): boolean {
		return this.#printing;
	}

	get link(): WireFormat['link'] {
		return this.#wire.link;
	}

	/** `get_prop ["device_info"]`: firmware, hardware revision, SKU, MAC… */
	async getDeviceInfo(): Promise<DeviceInfo> {
		const { result } = await this.#exclusive(() =>
			this.#rpc('get_prop', ['device_info'], this.#timing.rpcMs)
		);
		const info = Array.isArray(result) ? result[0] : undefined;
		if (!isPlainObject(info)) {
			throw new PrinterError('unexpected-reply', 'device_info came back in an unknown shape.', result);
		}
		return info;
	}

	/** `mixed_status {}`: printer state, error code, battery. */
	async getStatus(): Promise<MixedStatus> {
		return this.#exclusive(() => this.#status());
	}

	/** `job_info [job_id]`. Null if the printer does not list the job. */
	async getJobInfo(jobId: number): Promise<JobInfo | null> {
		const { result } = await this.#exclusive(() =>
			this.#rpc('job_info', [jobId], this.#timing.jobInfoMs)
		);
		const first = Array.isArray(result) ? result[0] : undefined;
		return isPlainObject(first) ? first : null;
	}

	/* ---------------------------------------------------------------- settings */

	/** Values of all verified, readable registry rows, parsed from the replies seen so far. */
	settingValues(): SettingValues {
		return parseSettingValues(this.#replies, this.#registry);
	}

	/**
	 * Ask the printer for every verified, readable registry row, one request per distinct read
	 * command. Commands answered less than `maxAgeMs` ago are not repeated (`Infinity`: only
	 * ask what was never answered). A row the printer does not answer is left empty; it does
	 * not fail the rest.
	 */
	async refreshSettings(options: { maxAgeMs?: number } = {}): Promise<SettingValues> {
		const maxAgeMs = options.maxAgeMs ?? 0;
		const commands = new Map<string, { method: string; params: unknown }>();
		for (const entry of this.#registry) {
			if (entry.status !== 'verified' || !entry.read) continue;
			const key = commandKey(entry.read);
			const answeredAt = this.#repliedAt.get(key);
			if (answeredAt !== undefined && Date.now() - answeredAt < maxAgeMs) continue;
			commands.set(key, { method: entry.read.method, params: entry.read.params });
		}
		for (const [key, { method, params }] of commands) {
			try {
				await this.#exclusive(() => this.#rpc(method, params, this.#timing.rpcMs));
			} catch (error) {
				if (this.#closed) throw error;
				this.#replies.delete(key);
				this.#repliedAt.delete(key);
				this.#note('note', `no value for ${key}: ${messageOf(error)}`);
			}
		}
		return this.settingValues();
	}

	/**
	 * Change a setting or run an action from the registry. Only entries marked 'verified' are
	 * ever sent; for anything else this throws before the transport is touched. An entry with
	 * `needsIdle` is sent only if `mixed_status`, asked in the same turn, says idle with error 0.
	 */
	async writeSetting(id: string, value: SettingValue = null): Promise<unknown> {
		const entry = this.#registry.find((candidate) => candidate.id === id);
		const write = assertWritable(entry, id, value);
		const params = write.params(value);
		assertAllowedCommand(write.method, params, this.#registry);
		const { result } = await this.#exclusive(async () => {
			if (entry?.needsIdle) assertReadyToPrint(await this.#status());
			// Pressed while a job_info had the wire, which then said the job had ended.
			if (entry?.jobControl && this.#jobEnded) {
				throw new PrinterError('forbidden', 'That print has already ended. Nothing was sent.');
			}
			return this.#rpc(write.method, params, this.#timing.rpcMs);
		});
		const read = entry?.read;
		if (read) {
			// Read the value back so the panel shows what the printer actually stored.
			await this.#exclusive(() => this.#rpc(read.method, read.params, this.#timing.rpcMs)).catch(
				() => {}
			);
		}
		if (entry?.followUp) {
			// The official app's next step (a cleaning resets the reminder). The action itself
			// went through, so a failure here is only noted.
			await this.writeSetting(entry.followUp).catch((error: unknown) =>
				this.#note('note', `${entry.followUp} after ${id} failed: ${messageOf(error)}`)
			);
		}
		return result;
	}

	/**
	 * Print one JPEG: check the printer is idle, create the job, send the data chunk by chunk
	 * (waiting for each OK), then poll until the job is finished.
	 *
	 * Stops at the first unexpected answer and never sends cancel, resume or anything else on
	 * its own to "recover": the printer is left as it is and the error says where things
	 * stopped. Cancel and resume are the person's (`writeSetting`, from the print panel).
	 */
	async print(
		jpeg: Uint8Array,
		onProgress: (progress: PrintProgress) => void = () => {}
	): Promise<PrintResult> {
		assertJpeg(jpeg);
		if (this.#printing) throw new PrinterError('busy', 'A print is already in progress.');
		this.#printing = true;
		this.#jobError = null;
		this.#jobEnded = false;
		try {
			// One uninterrupted turn on the wire for check + create + data, so nothing else
			// (a status refresh, say) can slip in between the idle check and the last chunk.
			const { jobId, chunks } = await this.#exclusive(() => this.#sendJob(jpeg, onProgress));
			await this.#waitForJob(jobId, onProgress);
			const status = await this.getStatus().catch(() => null);
			return { jobId, jobState: 'finished', bytes: jpeg.length, chunks, status };
		} finally {
			this.#printing = false;
			this.#activeJobId = null;
			this.#jobError = null;
		}
	}

	/**
	 * Follow a job already on the printer until it finishes, as `print` does after the
	 * transfer: after the person pressed Resume or Cancel on a print the app had stopped
	 * following (a timeout, say). Sends nothing but `job_info` and, at the end, `mixed_status`.
	 */
	async followJob(
		jobId: number,
		onProgress: (progress: PrintProgress) => void = () => {}
	): Promise<{ jobId: number; jobState: 'finished'; status: MixedStatus | null }> {
		if (!isJobId(jobId)) throw new PrinterError('forbidden', `${JSON.stringify(jobId)} is not a job id.`);
		if (this.#printing) throw new PrinterError('busy', 'A print is already in progress.');
		this.#printing = true;
		this.#jobError = null;
		this.#jobEnded = false;
		this.#activeJobId = jobId;
		try {
			await this.#waitForJob(jobId, onProgress);
			const status = await this.getStatus().catch(() => null);
			return { jobId, jobState: 'finished', status };
		} finally {
			this.#printing = false;
			this.#activeJobId = null;
			this.#jobError = null;
		}
	}

	/** Release the USB interface and close the device. */
	async close(): Promise<void> {
		try {
			await this.#transport.close();
		} finally {
			this.#onClosed();
		}
	}

	/* -------------------------------------------------------------- print job */

	async #sendJob(
		jpeg: Uint8Array,
		onProgress: (progress: PrintProgress) => void
	): Promise<{ jobId: number; chunks: number }> {
		onProgress({ phase: 'checking' });
		assertReadyToPrint(await this.#status());

		const totalBytes = jpeg.length;
		onProgress({ phase: 'creating', totalBytes });
		const { result: created } = await this.#rpc(
			'print_job',
			{ ...this.#wire.job, file_size: totalBytes },
			this.#timing.rpcMs
		);
		const jobId = isPlainObject(created) ? created.job_id : undefined;
		if (!isJobId(jobId)) {
			throw new PrinterError(
				'unexpected-reply',
				'print_job did not return a job_id. No image data was sent.',
				created
			);
		}
		this.#activeJobId = jobId;

		const writes = this.#wire.imageWrites(jobId, jpeg);
		const totalChunks = writes.length;
		let bytesSent = 0;
		onProgress({ phase: 'sending', jobId, chunk: 0, totalChunks, bytesSent, totalBytes });
		this.#discardStale();
		for (let i = 0; i < totalChunks; i++) {
			await this.#sendImageWrite(jobId, writes[i], i + 1, totalChunks);
			bytesSent += writes[i].imageBytes;
			onProgress({ phase: 'sending', jobId, chunk: i + 1, totalChunks, bytesSent, totalBytes });
		}
		if (this.#wire.errorEvents && writes.at(-1)?.ack === undefined) {
			// Nothing acknowledged the data: give a transfer error a moment to arrive before
			// job_info polling starts (each poll discards what came before it).
			await sleep(this.#timing.ackSettleMs);
			this.#throwOnErrorEvent('the end of the transfer');
		}
		return { jobId, chunks: totalChunks };
	}

	async #sendImageWrite(jobId: number, write: ImageWrite, n: number, total: number): Promise<void> {
		if (jobId !== this.#activeJobId) {
			throw new PrinterError(
				'forbidden',
				'Refusing to send image data for a job this session did not just create.'
			);
		}
		const where = `chunk ${n}/${total}`;
		const stopped = 'The transfer was stopped; nothing was cancelled on the printer.';

		this.#assertOpen();
		const { ack } = write;
		if (ack === undefined) {
			// Nothing acknowledges these writes (Bluetooth): stop at the first error report.
			if (write.log) this.#note('tx', write.log);
			const started = Date.now();
			await this.#write(write.bytes);
			const waited = Date.now() - started;
			if (waited >= this.#timing.slowWriteNoteMs) {
				this.#note('note', `${where} waited ${seconds(waited)} for the printer to take more data`);
			}
			this.#throwOnErrorEvent(where);
			return;
		}

		this.#discardStale();
		if (write.log) this.#note('tx', write.log);
		await this.#write(write.bytes);
		await this.#awaitRx<void>(
			(buffer) => {
				const at = buffer.indexOf(ack);
				if (at >= 0) return { done: true, value: undefined, end: at + ack.length };
				return { done: false, unexpected: buffer.trim() === '' ? undefined : buffer };
			},
			{
				timeoutMs: this.#timing.ackMs,
				settleMs: this.#timing.ackSettleMs,
				onTimeout: () =>
					new PrinterError(
						'timeout',
						`No OK from the printer for ${where} within ${seconds(this.#timing.ackMs)}. ${stopped}`
					),
				onUnexpected: (text) =>
					new PrinterError(
						'unexpected-reply',
						`The printer answered ${where} with ${JSON.stringify(clip(text))} instead of "${ack}". ${stopped}`,
						text
					)
			}
		);
	}

	/** For writes nothing acknowledges: stop if the printer has reported an error meanwhile. */
	#throwOnErrorEvent(where: string): void {
		const event = this.#wire.errorEvents ? findErrorEvent(this.#rx) : null;
		if (!event) return;
		throw new PrinterError(
			'rpc',
			`The printer reported ${describeErrorEvent(event)} during ${where}. ` +
				'The transfer was stopped; nothing was cancelled on the printer.',
			event.event
		);
	}

	async #waitForJob(jobId: number, onProgress: (progress: PrintProgress) => void): Promise<void> {
		const { jobTimeoutMs, maxPendingMs } = this.#timing;
		// Two budgets: time the job spends `pending` waits for the person (paper, then Resume),
		// so it has its own, longer one; everything else counts against the job timeout. Either
		// running out ends the wait (the job stays on the printer).
		let activeMs = 0;
		let pendingMs = 0;
		let polledAt = Date.now();
		let previous: string | null = null;
		let lastState: string | null = null;
		for (;;) {
			let jobState: string | null = null;
			try {
				const info = await this.getJobInfo(jobId);
				jobState = typeof info?.job_state === 'string' ? info.job_state : null;
			} catch (error) {
				// A poll the busy printer did not answer is not fatal; anything else is.
				if (!isPrinterError(error, 'timeout') || this.#closed) throw error;
			}
			if (jobState !== null) lastState = jobState;
			// The time since the last poll was spent waiting if the job was pending at either end:
			// a frozen tab can stretch one interval, and the person may have pressed Resume in it.
			const polled = Date.now();
			if (jobState === 'pending' || previous === 'pending') pendingMs += polled - polledAt;
			else activeMs += polled - polledAt;
			polledAt = polled;
			if (jobState !== null) previous = jobState;
			onProgress({ phase: 'printing', jobId, jobState });

			if (isEndedJobState(jobState)) this.#jobEnded = true;
			if (jobState === 'finished') return;
			if (this.#jobError) {
				throw new PrinterError(
					'job-failed',
					`The printer reported ${describeErrorEvent(this.#jobError)} while printing. ` +
						'Nothing was cancelled on the printer.',
					this.#jobError.event
				);
			}
			if (jobState !== null && isFailedJobState(jobState)) {
				const s = jobState.toLowerCase();
				const message =
					s === 'canceled' || s === 'cancelled'
						? 'The print was cancelled.'
						: `The printer reports the job as "${jobState}".`;
				throw new PrinterError('job-failed', message, jobState);
			}
			// The waiting budget applies only while the job still waits: once it prints again
			// (Resume just before the limit), only the job timeout does.
			const waitingNow = jobState === 'pending' || (jobState === null && previous === 'pending');
			if (activeMs >= jobTimeoutMs || (waitingNow && pendingMs >= maxPendingMs)) {
				const waiting =
					lastState === 'pending'
						? ' It is most likely out of paper: load paper, then press Resume, or Cancel.'
						: '';
				throw new PrinterError(
					'job-failed',
					`The job did not finish in time (last state: ${lastState ? `"${lastState}"` : 'none reported'}). ` +
						`Nothing was cancelled on the printer.${waiting}`,
					lastState
				);
			}
			await sleep(this.#timing.pollIntervalMs);
		}
	}

	/* -------------------------------------------------------------- requests */

	async #status(): Promise<MixedStatus> {
		const { result } = await this.#rpc('mixed_status', {}, this.#timing.rpcMs);
		if (!isPlainObject(result)) {
			throw new PrinterError('unexpected-reply', 'mixed_status came back in an unknown shape.', result);
		}
		return result;
	}

	/**
	 * The single place a JSON command is written. Callers must hold the queue. Resolves with
	 * the full reply object; rejects on timeout, on a JSON `error`, or if there is no `result`.
	 */
	async #rpc(
		method: string,
		params: unknown,
		timeoutMs: number
	): Promise<Record<string, unknown> & { result: unknown }> {
		assertAllowedCommand(method, params, this.#registry);
		this.#assertOpen();
		const id = this.#wire.nextId?.() ?? this.#nextId++;
		this.#discardStale();
		const frame = this.#wire.command(method, params, id);
		this.#note('tx', `${this.#wire.commandLabel} ${JSON.stringify({ method, params, id })}`);
		await this.#write(frame);

		const reply = await this.#awaitRx<Record<string, unknown>>(
			(buffer) => {
				const found = findJsonReply(buffer, id);
				if (found) return { done: true, value: found.reply, end: found.end };
				const rejection = this.#wire.errorEvents ? findErrorEventAt(buffer) : null;
				if (rejection) {
					const { event, end } = rejection;
					// -8201 is the printer refusing the command it just got (it could not read it):
					// this request's answer alone. Any other report (a jam, no paper) is also a
					// running job's, which must not lose it to whatever request was waiting.
					if (event.code !== NOT_ACTIVATED_CODE) this.#keepJobError(buffer.slice(0, end));
					const error = new PrinterError(
						'rpc',
						`The printer rejected ${method}: ${describeErrorEvent(event)}`,
						event.event
					);
					return { done: false, error, end };
				}
				if (this.#unreadable !== null) {
					const error = new UnreadableReplyError(
						`The printer answered ${method}, but the answer could not be decrypted. ` +
							'Check the Bluetooth address: the encryption key is made from it.',
						this.#unreadable
					);
					return { done: false, error };
				}
				return { done: false };
			},
			{
				timeoutMs,
				onTimeout: () =>
					new PrinterError('timeout', `No reply to ${method} within ${seconds(timeoutMs)}.`)
			}
		);
		if (reply.error !== undefined && reply.error !== null) {
			const code = errorCodeOf(reply.error);
			const reason = code === null ? clip(JSON.stringify(reply.error)) : describeErrorCode(code);
			throw new PrinterError('rpc', `The printer rejected ${method}: ${reason}`, reply);
		}
		if (!('result' in reply)) {
			throw new PrinterError('unexpected-reply', `The reply to ${method} has no result.`, reply);
		}
		const key = commandKey({ method, params });
		if (this.#readKeys.has(key)) {
			this.#replies.set(key, reply);
			this.#repliedAt.set(key, Date.now());
		}
		return reply as Record<string, unknown> & { result: unknown };
	}

	/** One request (or one whole job transfer) on the wire at a time. */
	#exclusive<T>(task: () => Promise<T>): Promise<T> {
		const run = this.#queue.then(task);
		this.#queue = run.catch(() => {});
		return run;
	}

	async #write(frame: Uint8Array<ArrayBuffer>): Promise<void> {
		const writeMs = this.#wire.writeTimeoutMs ?? this.#timing.writeMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const sent = this.#transport.send(frame);
		sent.catch(() => {}); // handled through the race below
		try {
			await Promise.race([
				sent,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() =>
							reject(
								new PrinterError(
									'timeout',
									`The printer did not accept data within ${seconds(writeMs)}. The connection was closed.`
								)
							),
						writeMs
					);
				})
			]);
		} catch (error) {
			if (isPrinterError(error, 'timeout')) {
				// transferOut cannot be cancelled; closing the device is the only way to abort it.
				void this.close().catch(() => {});
				throw error;
			}
			if (this.#closed) throw this.#closedError();
			const link = this.#wire.link === 'usb' ? 'USB' : 'Bluetooth';
			throw new PrinterError('transport', `${link} write failed: ${messageOf(error)}`, error);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * Wait until `scan` finds what it is looking for in the receive buffer, with a timeout.
	 * The reader loop keeps running regardless; this only watches the buffer.
	 */
	#awaitRx<T>(
		scan: (buffer: string) => Scan<T>,
		options: {
			timeoutMs: number;
			onTimeout: () => Error;
			/** If set, text that is not the expected reply fails the wait once it has settled. */
			settleMs?: number;
			onUnexpected?: (text: string) => Error;
		}
	): Promise<T> {
		return new Promise<T>((resolve, reject) => {
			let settleTimer: ReturnType<typeof setTimeout> | undefined;
			const settle = (action: () => void) => {
				clearTimeout(timer);
				clearTimeout(settleTimer);
				this.#waiter = null;
				action();
			};
			const timer = setTimeout(() => settle(() => reject(options.onTimeout())), options.timeoutMs);

			const check = () => {
				const result = scan(this.#rx);
				if (result.done) {
					// An error report that came in just ahead of the reply, in the same read.
					this.#keepJobError(this.#rx.slice(0, result.end));
					this.#rx = this.#rx.slice(result.end);
					settle(() => resolve(result.value));
					return;
				}
				const { error } = result;
				if (error) {
					// Reported to this request, so not to anyone else (a running job) later.
					if (result.end !== undefined) this.#rx = this.#rx.slice(result.end);
					settle(() => reject(error));
					return;
				}
				const { unexpected } = result;
				if (unexpected !== undefined && options.settleMs !== undefined && options.onUnexpected) {
					const { onUnexpected } = options;
					clearTimeout(settleTimer);
					settleTimer = setTimeout(
						() => settle(() => reject(onUnexpected(this.#rx))),
						options.settleMs
					);
				}
			};

			this.#waiter = { check, fail: (error) => settle(() => reject(error)) };
			if (this.#closed) this.#waiter.fail(this.#closedError());
			else check();
		});
	}

	/* ------------------------------------------------------------- plumbing */

	#onData(chunk: Uint8Array): void {
		const { text, notes, unreadable } = this.#wire.receive(chunk);
		for (const note of notes) this.#note('note', note);
		if (unreadable !== undefined) {
			this.#unreadable = unreadable;
			this.#waiter?.check();
		}
		if (!text) return;
		this.#note('rx', text.trim());
		this.#rx += text;
		if (this.#rx.length > MAX_RX_CHARS) this.#rx = this.#rx.slice(-MAX_RX_CHARS);
		this.#waiter?.check();
	}

	#onClosed(error?: Error): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#note('note', error ? `connection lost: ${error.message}` : 'connection closed');
		this.#waiter?.fail(this.#closedError());
		this.onClose?.(error);
	}

	#closedError(): PrinterError {
		return new PrinterError('closed', 'The printer is no longer connected.');
	}

	#assertOpen(): void {
		if (this.#closed) throw this.#closedError();
	}

	/** Drop anything left over from an earlier request before sending the next one. */
	#discardStale(): void {
		const stale = this.#rx.trim();
		if (stale) {
			this.#keepJobError(stale);
			this.#note('note', `ignored late data: ${clip(stale)}`);
		}
		this.#rx = '';
		this.#unreadable = null;
	}

	/** Mid-job, an error report outside a request's own reply is the job's: keep the first. */
	#keepJobError(text: string): void {
		if (this.#wire.errorEvents && this.#activeJobId !== null) this.#jobError ??= findErrorEvent(text);
	}

	#note(dir: WireLogEntry['dir'], text: string): void {
		this.#log?.({ at: Date.now(), dir, text });
	}
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function seconds(ms: number): string {
	return `${Math.round(ms / 100) / 10} s`;
}

function clip(text: string, max = 160): string {
	const flat = text.trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

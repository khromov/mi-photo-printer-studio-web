/**
 * The direct Bluetooth route on macOS: a `Transport` over Web Serial that reaches the 1S
 * through its Apple accessory channel, plays the iPhone's side of iAP2 there (iap2-link.ts,
 * iap2-control.ts) and carries ordinary Hannto frames in an External Accessory session
 * (`com.hannto.mint`). Legacy frames, from the first one: the printer names its own Bluetooth
 * address in its identification, which keys the legacy path, so every 1S works this way, added
 * to Mi Home or not, and nothing needs typing. Should the identification name no usable
 * address, an address an earlier connection to the printer proved (the app's remembered one)
 * keys it instead, and without that the link goes plaintext from its first frame, which a
 * printer added to Mi Home takes (the link has no mode until then). The wire on top is
 * `legacyWireFormat` or `plainWireFormat` to match (iap2WireFormat below).
 *
 * Why legacy only: the printer fixes the mode of the RFCOMM link with its first Hannto frame,
 * whatever the External Accessory session (seen live: plaintext first, then the session stopped
 * and started again, even under a new id, and legacy is refused with -8201; and the other way
 * round). Trying the other path needs a new link, which on a Mac means restarting Chrome (below).
 * So no plaintext probe: legacy works on every 1S.
 *
 * Why a Mac needs this: Chromium opens Bluetooth serial ports by service type, and macOS
 * resolves the Serial Port Profile to the printer's Apple record, RFCOMM channel 22, never to
 * its print channel (DEVELOPMENT.md, Bluetooth). Channel 22 speaks iAP2, so the app speaks it.
 *
 * What macOS adds, seen live on macOS 27 with Chrome:
 *
 *   - The first `open()` can fail after ~10 s ("Failed to open serial port": an IOBluetooth
 *     SDP callback never fires), but that attempt brings the Bluetooth link up, and an
 *     immediate second `open()` succeeds in ~0.1 s. So `open` tries once more at once.
 *   - Chrome can open the port only once per run: after the page closes it, every later open
 *     fails until Chrome is quit and started again. So the app keeps the port open for the
 *     whole page session (printer.svelte.ts) and falls back to the bridge afterwards.
 *
 * Pacing, which the printer needs (config.ts, IAP2):
 *
 *   - every Hannto frame starts a packet of its own and never shares one (two frames in one
 *     packet: neither is answered); a 918-byte legacy file frame fits one 960-byte packet
 *   - the next frame goes only once the previous one is acknowledged, plus `frameGapMs`
 *   - file frames start at least `fileFrameIntervalMs` apart: the printer's External Accessory
 *     path is slower than its link, which acknowledges frames it then cannot keep up with. A
 *     file frame acknowledged slowly, or resent, doubles that interval for a while.
 *   - requests one at a time, which PrinterClient does anyway
 *
 * The floor: every frame passes `assertSafeBluetoothFrames` before it is wrapped, limited to the
 * link's path. On the legacy path that means type-2 frames only, and the JSON commands must
 * decrypt under the key of the address in use; file frames are opaque image data there, checked
 * for their shape (channel, encoding, split flag, size, arc_msg_sn) but not their key. On the
 * plaintext path, type-0 frames only. Every packet then passes `assertSafeIap2Packet` in the
 * link.
 *
 * Verified on a real 1S (firmware 2.1.2_0015, macOS 27, Chrome 159): the open retry, status
 * and device info, and a 1040 × 1560 photo printed at 300 ms and at 200 ms per file frame in
 * plaintext (209 frames, no resends), before the route went legacy-first; legacy status and
 * device info as the first frames inside the session, with the address from the identification.
 */
import { legacyWireFormat, plainWireFormat } from './bluetooth';
import { BLUETOOTH, IAP2 } from './config';
import { PrinterError } from './errors';
import { assertSafeBluetoothFrames } from './guard';
import { CHANNEL, deriveLegacyKey, normalizeMac, parseFrames, type Frame } from './hannto';
import { eaChunkSize, encodeEaPayload, parseEaPayload } from './iap2';
import { Iap2Control, type Iap2Accessory } from './iap2-control';
import { Iap2Error, Iap2Link, type MessageResult } from './iap2-link';
import type { WireFormat } from './protocol';
import type { Transport } from './transport';
import type { SerialPortLike } from './webserial';

export type Iap2Timing = { -readonly [K in keyof typeof IAP2.timing]: number };

export type Iap2Step =
	/** The first open failed; trying once more. */
	| 'retrying'
	/** The port is open; setting up iAP2. */
	| 'linking';

export interface Iap2TransportOptions {
	/** Override timing and pacing (tests). */
	timing?: Partial<Iap2Timing>;
	/** Notes for the wire log. */
	log?: (text: string) => void;
	/** Progress through `open`, for the UI. */
	onStep?: (step: Iap2Step) => void;
	/**
	 * The address a connection to this printer proved before (the app remembers it after one),
	 * for the legacy path should the printer's identification name no usable address.
	 */
	rememberedAddress?: string | null;
}

/** Where the address keying the legacy path came from; null on the plaintext path. */
export type Iap2AddressSource = 'identification' | 'remembered' | null;

/**
 * The wire for a link `Iap2Transport.open` set up: legacy for the printer with Bluetooth
 * `address` (Iap2Transport.address), or plaintext when that is null. Either way as the iAP2
 * route needs it: one file frame per write (each is paced on its own) and `print_job` channel
 * 16, what the official plugin sends on iOS, i.e. over this route.
 */
export function iap2WireFormat(address: string | null): WireFormat {
	const options = { framesPerWrite: 1, printJobChannel: IAP2.printJobChannel };
	return address === null
		? plainWireFormat({ ...options, commandLabel: 'iap2 plain' })
		: legacyWireFormat(address, { ...options, commandLabel: 'iap2 legacy' });
}

function describeError(error: unknown): string {
	if (error instanceof Error) return error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message;
	return String(error);
}

function seconds(ms: number): string {
	return `${Math.round(ms / 100) / 10} s`;
}

function sleep(ms: number): Promise<void> {
	return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

/**
 * Open the port, and if that fails, once more at once (macOS: the failed attempt brought the
 * Bluetooth link up). Throws an Iap2Error ('open') if both fail.
 */
async function openPort(port: SerialPortLike, log: (text: string) => void, onStep?: (step: Iap2Step) => void): Promise<void> {
	const options = { baudRate: BLUETOOTH.baudRate, bufferSize: BLUETOOTH.readBufferSize };
	let started = Date.now();
	try {
		await port.open(options);
		log(`opened the printer's Bluetooth port in ${seconds(Date.now() - started)}`);
		return;
	} catch (error) {
		log(`opening the Bluetooth port failed after ${seconds(Date.now() - started)} (${describeError(error)}); trying again at once`);
	}
	onStep?.('retrying');
	started = Date.now();
	try {
		await port.open(options);
		log(`opened the printer's Bluetooth port on the second try, in ${seconds(Date.now() - started)}`);
	} catch (error) {
		throw new Iap2Error(
			'open',
			'transport',
			`The browser could not open the printer's Bluetooth port (${describeError(error)}). Nothing was sent.`,
			error
		);
	}
}

interface ImageTransfer {
	total: number;
	started: number;
	/** How long each file frame took to be acknowledged, in order. */
	ackMs: number[];
	retransmissions: number;
	packets: number;
}

function average(values: readonly number[]): number {
	return values.length === 0 ? 0 : Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);
}

export class Iap2Transport implements Transport {
	readonly port: SerialPortLike;
	/**
	 * The address keying the legacy path ("AA:BB:CC:DD:EE:FF"), or null on the plaintext path;
	 * where it came from in `addressSource`. Decided once the printer has identified itself.
	 */
	address: string | null = null;
	addressSource: Iap2AddressSource = null;
	/** Its legacy key: the floor reads every command with it. */
	#key: Uint8Array | null = null;
	/** The path is decided (identification done): frames may be sent. */
	#decided = false;
	readonly #rememberedAddress: string | null;

	readonly #timing: Iap2Timing;
	readonly #log: (text: string) => void;
	readonly #link: Iap2Link;
	#control: Iap2Control | null = null;
	#eaSession: number | null = null;
	#eaOpen = false;
	#writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
	#reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	#readLoop: Promise<void> | null = null;
	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	/** External Accessory data that came before `start`. */
	#early: Uint8Array[] = [];
	#closing = false;
	/** The one close (session stop, then release) every caller of `close` waits for. */
	#closed: Promise<void> | null = null;
	/** The one release of the port, whoever starts it. */
	#released: Promise<void> | null = null;
	#ended = false;
	#endError: Error | undefined;
	/** Frames go one after another, whoever calls `send`. */
	#queue: Promise<void> = Promise.resolve();
	/** No frame before this time: the gap after the last acknowledgement. */
	#readyAt = 0;
	/** File frame pacing: the current interval and when the last file frame started. */
	#interval: number;
	#lastFileStart: number | null = null;
	#promptFrames = 0;
	#image: ImageTransfer | null = null;
	readonly #onDisconnect = () => this.#end(new Error('The Bluetooth serial port went away.'));

	private constructor(port: SerialPortLike, timing: Iap2Timing, log: (text: string) => void, rememberedAddress: string | null) {
		this.port = port;
		this.#rememberedAddress = rememberedAddress;
		this.#timing = timing;
		this.#log = log;
		this.#interval = timing.fileFrameIntervalMs;
		this.#link = new Iap2Link({
			write: (bytes) => this.#write(bytes),
			timing,
			eaSessionId: IAP2.eaSessionId,
			initialPsn: IAP2.initialPsn,
			log
		});
		this.#link.onFailure((error) => this.#end(error));
		port.addEventListener('disconnect', this.#onDisconnect);
		this.#readLoop = this.#read();
	}

	/**
	 * Open the port the user picked (once more at once if the first open fails), set up iAP2 on
	 * it, decide the link's path (legacy with the address the printer names, else with
	 * `rememberedAddress`, else plaintext: `address`, `addressSource`) and start the External
	 * Accessory session for the print protocol. Sends no Hannto frame. Throws an Iap2Error whose
	 * `stage` says how far it got; the port is closed again then.
	 */
	static async open(port: SerialPortLike, options: Iap2TransportOptions = {}): Promise<Iap2Transport> {
		const timing: Iap2Timing = { ...IAP2.timing, ...options.timing };
		const log = options.log ?? (() => {});
		await openPort(port, log, options.onStep);
		if (!port.readable || !port.writable) {
			await port.close().catch(() => {});
			// It did open (and is closed again): on a Mac that spends it like any other open.
			throw new Iap2Error('open', 'transport', 'The Bluetooth serial port opened without streams. Nothing was sent.', undefined, true);
		}
		options.onStep?.('linking');
		const transport = new Iap2Transport(port, timing, log, normalizeMac(options.rememberedAddress ?? ''));
		try {
			await transport.#setUp();
		} catch (error) {
			transport.#ended = true;
			await transport.#shutdown();
			if (error instanceof Iap2Error) throw error;
			throw new Iap2Error('setup', 'transport', `Setting up the accessory link failed: ${describeError(error)}`, error);
		}
		return transport;
	}

	/**
	 * Only the printer's Bluetooth address: open the port (once more at once if the first open
	 * fails), set up iAP2 up to the printer's identification, and close the port again. No
	 * External Accessory session and no Hannto frame. For the serial route, which needs the
	 * address of a printer not added to Mi Home and reaches this channel only for it (Chrome on
	 * Android allows the port along with the serial one). `address` is null when the
	 * identification names no usable one (`problem` says why). Throws an Iap2Error, as `open`.
	 */
	static async readAddress(
		port: SerialPortLike,
		options: Omit<Iap2TransportOptions, 'rememberedAddress'> = {}
	): Promise<{ address: string | null; problem: string | null }> {
		const timing: Iap2Timing = { ...IAP2.timing, ...options.timing };
		const log = options.log ?? (() => {});
		await openPort(port, log, options.onStep);
		if (!port.readable || !port.writable) {
			await port.close().catch(() => {});
			throw new Iap2Error('open', 'transport', 'The Bluetooth serial port opened without streams. Nothing was sent.', undefined, true);
		}
		options.onStep?.('linking');
		const transport = new Iap2Transport(port, timing, log, null);
		try {
			const accessory = await transport.#identify();
			return { address: accessory.address, problem: accessory.addressProblem };
		} catch (error) {
			if (error instanceof Iap2Error) throw error;
			throw new Iap2Error('setup', 'transport', `Setting up the accessory link failed: ${describeError(error)}`, error);
		} finally {
			transport.#ended = true;
			await transport.#shutdown();
		}
	}

	/** Link statistics and the current file-frame interval, for tests and the log. */
	get stats() {
		return { ...this.#link.stats, intervalMs: this.#interval };
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void {
		if (this.#onData) throw new Error('transport already started');
		this.#onData = onData;
		this.#onClose = onClose;
		for (const data of this.#early.splice(0)) onData(data);
		if (this.#ended) onClose(this.#endError);
	}

	/**
	 * Write whole Hannto frames, each as a message of its own on the External Accessory session,
	 * paced as above. Resolves once the last one is acknowledged.
	 */
	async send(data: Uint8Array<ArrayBuffer>): Promise<void> {
		// A copy, so what was checked is what goes out even if the caller reuses its buffer while
		// the frames wait their turn. Then the Bluetooth floor, before anything is wrapped: legacy
		// frames under the key of the address the printer named, nothing else.
		const bytes = data.slice();
		if (!this.#decided) throw new PrinterError('closed', 'The printer is not connected.');
		assertSafeBluetoothFrames(bytes, this.#key, this.address === null ? 'plaintext' : 'legacy');
		this.#assertOpen();
		const frames = parseFrames(bytes);
		const run = this.#queue.then(async () => {
			for (const frame of frames) await this.#sendFrame(frame);
		});
		this.#queue = run.catch(() => {});
		return run;
	}

	/**
	 * Stop the External Accessory session (if the transport has not ended and the link still
	 * works, waiting at most `closeMs`) and close the port. Every call waits for the same close,
	 * port included. On a Mac, Chrome cannot open the port again until it is restarted.
	 */
	close(): Promise<void> {
		this.#closed ??= this.#close();
		return this.#closed;
	}

	async #close(): Promise<void> {
		const stopSession = this.#eaOpen && this.#control !== null && !this.#ended && !this.#link.failure;
		this.#closing = true;
		this.#eaOpen = false;
		try {
			if (stopSession) {
				await Promise.race([(this.#control as Iap2Control).stopSession(IAP2.eaSessionId).catch(() => {}), sleep(this.#timing.closeMs)]);
			}
		} finally {
			await this.#shutdown();
			this.#end();
		}
	}

	/* ------------------------------------------------------------- set-up */

	/** Link sync, then the printer's authentication and identification: what it is, and its address. */
	async #identify(): Promise<Iap2Accessory> {
		const params = await this.#link.handshake();
		const { floor } = this.#link;
		this.#log(
			`iap2: link up, ${params.maxOutstanding} packets in flight, ${params.maxPacketLength}-byte packets, ` +
				`control session ${floor.controlSession}, External Accessory session ${floor.eaSession}`
		);
		const control = new Iap2Control(this.#link, floor.controlSession as number, { timing: this.#timing, log: (text) => this.#log(`iap2: ${text}`) });
		this.#control = control;
		return control.identify(IAP2.protocolName);
	}

	async #setUp(): Promise<void> {
		const accessory = await this.#identify();
		const control = this.#control as Iap2Control;
		const { floor } = this.#link;
		// The path for this link, decided before its first Hannto frame fixes the printer's mode.
		if (accessory.address) {
			this.address = accessory.address;
			this.addressSource = 'identification';
		} else if (this.#rememberedAddress) {
			this.address = this.#rememberedAddress;
			this.addressSource = 'remembered';
			this.#log(
				`iap2: the printer named no usable Bluetooth address (${accessory.addressProblem}); ` +
					'the legacy path goes with the address remembered from an earlier connection'
			);
		} else {
			this.#log(
				`iap2: the printer named no usable Bluetooth address (${accessory.addressProblem}) and none is remembered; ` +
					'plaintext, which a printer added to Mi Home takes'
			);
		}
		this.#key = this.address === null ? null : deriveLegacyKey(this.address);
		this.#decided = true;
		this.#eaSession = floor.eaSession;
		this.#link.onSession(floor.eaSession as number, (payload) => this.#onEa(payload));
		await control.startSession(accessory.protocolId, IAP2.eaSessionId);
		this.#eaOpen = true;
		this.#readyAt = Date.now() + this.#timing.frameGapMs;
		this.#log(`iap2: External Accessory session ${IAP2.eaSessionId} started for ${IAP2.protocolName} (protocol ${accessory.protocolId})`);
	}

	/* ------------------------------------------------------------ sending */

	async #sendFrame(frame: Frame): Promise<void> {
		const file = frame.channel === CHANNEL.file;
		if (file && frame.packageNumber === 1) this.#startImage(frame.packageTotal);
		const paced = file && this.#lastFileStart !== null ? this.#lastFileStart + this.#interval : 0;
		await sleep(Math.max(this.#readyAt, paced) - Date.now());
		this.#assertOpen();

		const started = Date.now();
		if (file) this.#lastFileStart = started;
		const params = this.#link.params;
		if (!params || this.#eaSession === null) throw new PrinterError('closed', 'The printer is no longer connected.');
		const chunk = eaChunkSize(params.maxPacketLength);
		const payloads: Uint8Array[] = [];
		for (let offset = 0; offset < frame.raw.length; offset += chunk) {
			payloads.push(encodeEaPayload(IAP2.eaSessionId, frame.raw.subarray(offset, offset + chunk)));
		}
		const result = await this.#link.sendMessage(this.#eaSession, payloads);
		this.#readyAt = Date.now() + this.#timing.frameGapMs;
		if (file) this.#paceAfter(frame, result);
	}

	#startImage(total: number): void {
		this.#interval = this.#timing.fileFrameIntervalMs;
		this.#lastFileStart = null;
		this.#promptFrames = 0;
		this.#image = { total, started: Date.now(), ackMs: [], retransmissions: 0, packets: 0 };
	}

	/**
	 * Back off when the printer is slow to acknowledge a file frame (or one had to be resent):
	 * double the interval, up to the maximum. After enough prompt frames, halve it again.
	 */
	#paceAfter(frame: Frame, result: MessageResult): void {
		const { slowAckMs, maxFileFrameIntervalMs, speedUpAfterFrames, fileFrameIntervalMs } = this.#timing;
		const image = this.#image;
		if (image) {
			image.packets += result.packets;
			image.ackMs.push(result.ms);
			image.retransmissions += result.retransmissions;
		}
		const where = `file frame ${frame.packageNumber}/${frame.packageTotal}`;
		if (result.ms > slowAckMs || result.retransmissions > 0) {
			this.#promptFrames = 0;
			const next = Math.min(maxFileFrameIntervalMs, Math.max(this.#interval * 2, slowAckMs));
			if (next > this.#interval) {
				this.#interval = next;
				const resent = result.retransmissions > 0 ? `, ${result.retransmissions} resend(s)` : '';
				this.#log(`iap2: ${where} acknowledged after ${result.ms} ms${resent}; slowing to one file frame per ${next} ms`);
			}
		} else if (this.#interval > fileFrameIntervalMs && ++this.#promptFrames >= speedUpAfterFrames) {
			this.#promptFrames = 0;
			this.#interval = Math.max(fileFrameIntervalMs, Math.round(this.#interval / 2));
			this.#log(`iap2: ${where}: the printer keeps up again; one file frame per ${this.#interval} ms`);
		}
		if (image && frame.packageNumber === frame.packageTotal) {
			// The first and last quarter show whether the printer fell behind as the transfer went on.
			const { ackMs } = image;
			const quarter = Math.max(1, Math.floor(ackMs.length / 4));
			this.#log(
				`iap2: ${ackMs.length} file frames in ${seconds(Date.now() - image.started)} (${image.packets} packets, ` +
					`${image.retransmissions} resent; acknowledged in ${average(ackMs)} ms on average, ` +
					`${average(ackMs.slice(0, quarter))} ms in the first quarter, ${average(ackMs.slice(-quarter))} ms in the last, ` +
					`${Math.max(...ackMs)} ms at most; one frame per ${this.#interval} ms at the end)`
			);
			this.#image = null;
		}
	}

	async #write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
		if (this.#ended || !this.port.writable) throw new PrinterError('closed', 'The printer is no longer connected.');
		this.#writer ??= this.port.writable.getWriter();
		await this.#writer.write(bytes);
	}

	#assertOpen(): void {
		if (this.#closing || this.#ended) {
			throw this.#link.failure && !this.#closing
				? new PrinterError('closed', `The printer is no longer connected. ${this.#link.failure.message}`)
				: new PrinterError('closed', 'The printer is no longer connected.');
		}
	}

	/* ---------------------------------------------------------- receiving */

	#onEa(payload: Uint8Array): void {
		let sessionId: number;
		let data: Uint8Array;
		try {
			({ sessionId, data } = parseEaPayload(payload));
		} catch (error) {
			this.#log(`iap2: ${describeError(error)}`);
			return;
		}
		if (sessionId !== IAP2.eaSessionId) {
			this.#log(`iap2: ignored ${data.length} byte(s) for External Accessory session ${sessionId}`);
			return;
		}
		if (data.length === 0) return;
		if (this.#onData) this.#onData(data);
		else this.#early.push(data.slice());
	}

	async #read(): Promise<void> {
		// After a recoverable error the port hands out a new `readable`; after a fatal one it is null.
		while (!this.#closing && this.port.readable) {
			const reader = this.port.readable.getReader();
			this.#reader = reader;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						if (!this.#closing) this.#end(new Error('The Bluetooth connection was lost.'));
						return;
					}
					if (value && value.length > 0) this.#link.receive(value);
				}
			} catch (error) {
				if (this.#closing) return;
				if (!this.port.readable) {
					this.#end(new Error(describeError(error)));
					return;
				}
			} finally {
				reader.releaseLock();
				this.#reader = null;
			}
		}
		if (!this.#closing) this.#end(new Error('The Bluetooth connection was lost.'));
	}

	/* ------------------------------------------------------------ closing */

	/** Stop the link, release the streams and close the port; once, whoever asks. */
	#shutdown(): Promise<void> {
		this.#released ??= this.#release();
		return this.#released;
	}

	async #release(): Promise<void> {
		this.#closing = true;
		this.#link.close();
		this.port.removeEventListener('disconnect', this.#onDisconnect);
		await this.#reader?.cancel().catch(() => {});
		await this.#readLoop?.catch(() => {});
		const writer = this.#writer;
		this.#writer = null;
		if (writer) {
			await writer.abort().catch(() => {});
			writer.releaseLock();
		}
		await this.port.close().catch(() => {});
	}

	#end(error?: Error): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#endError = this.#closing ? undefined : error;
		this.#onClose?.(this.#endError);
		// The link failed or went away by itself: still release the port.
		if (error && !this.#closing) void this.close();
	}
}

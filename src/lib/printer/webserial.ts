/**
 * Web Serial transport for the printer's Classic Bluetooth Serial Port Profile (RFCOMM).
 *
 * Web Bluetooth cannot carry this protocol: it only speaks BLE, and the printer's BLE
 * channels need Xiaomi authentication. Web Serial is the browser's one route to an RFCOMM
 * port. It is a plain byte pipe; the frames come from bluetooth.ts, and every write is checked
 * by `assertSafeBluetoothFrames` first, whatever produced it.
 *
 * Chromium opens these ports by service type only. On macOS that lookup lands on the 1S's Apple
 * accessory channel (22), never its print channel (1), so this transport is not used there:
 * channel 22 speaks iAP2, and in Chrome and Edge the app speaks it (iap2-transport.ts, on the
 * port picked with `requestBluetoothPort` here). Firefox opens the /dev/cu port macOS makes for
 * the printer instead, which passes no bytes at all, so a Mac in Firefox uses the bridge. Other
 * systems may resolve to channel 2, which also speaks the print protocol. A failure is reported
 * as such, and nothing has been sent.
 */
import { BLUETOOTH } from './config';
import { PrinterError } from './errors';
import { assertSafeBluetoothFrames } from './guard';
import { deriveLegacyKey } from './hannto';
import type { Transport } from './transport';

/* The slice of the Web Serial API used here (Chromium, Firefox; no @types package needed). */

export interface SerialPortInfoLike {
	usbVendorId?: number;
	usbProductId?: number;
	bluetoothServiceClassId?: number | string;
}

export interface SerialPortLike extends EventTarget {
	readonly readable: ReadableStream<Uint8Array> | null;
	readonly writable: WritableStream<Uint8Array> | null;
	open(options: { baudRate: number; bufferSize?: number }): Promise<void>;
	close(): Promise<void>;
	getInfo(): SerialPortInfoLike;
	/** Revoke this site's permission for the port (Chrome 103+), so the chooser shows again. */
	forget?(): Promise<void>;
}

interface SerialLike extends EventTarget {
	getPorts(): Promise<SerialPortLike[]>;
	requestPort(options?: {
		filters?: Array<{ bluetoothServiceClassId?: string }>;
		allowedBluetoothServiceClassIds?: string[];
	}): Promise<SerialPortLike>;
}

function serial(): SerialLike | undefined {
	if (typeof navigator === 'undefined') return undefined;
	return (navigator as Navigator & { serial?: SerialLike }).serial;
}

/** Web Serial exists (desktop Chromium, Firefox 151+) and the page is a secure context. */
export function isWebSerialSupported(): boolean {
	return serial() !== undefined;
}

/**
 * Show the browser's port chooser, limited to Bluetooth Serial Port Profile ports. The user
 * picks the printer; nothing here scans for or iterates over devices. Must be called from a
 * click handler.
 *
 * Bluetooth filters are a Chromium feature. A browser without them (possibly Firefox) may
 * reject the filter with a TypeError: the chooser is then shown unfiltered, listing the
 * system's serial ports, so the attempt can still go on (or fall back to the bridge) instead
 * of stopping at an error.
 */
export async function requestBluetoothPort(): Promise<SerialPortLike> {
	const api = serial();
	if (!api) throw new PrinterError('transport', 'This browser has no Web Serial.');
	try {
		return await api.requestPort({
			filters: [{ bluetoothServiceClassId: BLUETOOTH.sppServiceClassId }],
			allowedBluetoothServiceClassIds: [BLUETOOTH.sppServiceClassId]
		});
	} catch (error) {
		if (!(error instanceof TypeError)) throw error;
		return api.requestPort();
	}
}

/** Is this the Serial Port Profile (16-bit 0x1101 or the full UUID)? */
function isSppPort(port: SerialPortLike): boolean {
	const id = port.getInfo().bluetoothServiceClassId;
	return id === 0x1101 || (typeof id === 'string' && id.toLowerCase() === BLUETOOTH.sppServiceClassId);
}

/** Is this the printer's Apple accessory (iAP2) record? */
function isAccessoryPort(port: SerialPortLike): boolean {
	const id = port.getInfo().bluetoothServiceClassId;
	return typeof id === 'string' && id.toLowerCase() === BLUETOOTH.accessoryServiceClassId;
}

/**
 * The Bluetooth serial port this site was already allowed to use, if there is exactly one: a
 * repeat connection then needs no chooser. Null otherwise (call requestBluetoothPort).
 */
export async function grantedBluetoothPort(): Promise<SerialPortLike | null> {
	const api = serial();
	if (!api) return null;
	const ports = (await api.getPorts()).filter(isSppPort);
	return ports.length === 1 ? ports[0] : null;
}

/**
 * The printer's Apple accessory port (iAP2, channel 22) this site may already use, if there is
 * exactly one; null otherwise. Chrome on Android grants every port of the device picked in the
 * chooser, so after the user picks the printer's serial port this one is allowed too, and
 * nothing is shown. The browser cannot say which device a port belongs to: whatever is read
 * there is only used if the printer then accepts it.
 */
export async function grantedAccessoryPort(): Promise<SerialPortLike | null> {
	const api = serial();
	if (!api) return null;
	const ports = (await api.getPorts()).filter(isAccessoryPort);
	return ports.length === 1 ? ports[0] : null;
}

function describeDomError(error: unknown): string {
	if (error instanceof Error) return error.name && error.name !== 'Error' ? `${error.name}: ${error.message}` : error.message;
	return String(error);
}

export class WebSerialTransport implements Transport {
	readonly port: SerialPortLike;

	/** The legacy key, to check legacy frames with; null if the address is not known. */
	readonly #key: Uint8Array | null;
	#writer: WritableStreamDefaultWriter<Uint8Array> | null = null;
	#reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
	#readLoop: Promise<void> | null = null;
	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	#closing = false;
	#ended = false;
	readonly #onDisconnect = () => this.#end(new Error('The Bluetooth serial port went away.'));

	private constructor(port: SerialPortLike, key: Uint8Array | null) {
		this.port = port;
		this.#key = key;
	}

	/**
	 * Open the port the user picked, for the printer with Bluetooth address `mac`, used only to
	 * check outgoing legacy frames. Without one (null) only plaintext frames can be sent; a
	 * malformed one throws a RangeError before the port is touched. Nothing is written here. If
	 * the browser cannot open the port, the error says so and that nothing was sent.
	 */
	static async open(port: SerialPortLike, mac: string | null): Promise<WebSerialTransport> {
		const key = mac === null ? null : deriveLegacyKey(mac);
		try {
			await port.open({ baudRate: BLUETOOTH.baudRate, bufferSize: BLUETOOTH.readBufferSize });
		} catch (error) {
			throw new PrinterError(
				'transport',
				`The browser could not open the printer's Bluetooth serial port (${describeDomError(error)}). Nothing was sent.`,
				error
			);
		}
		if (!port.readable || !port.writable) {
			await port.close().catch(() => {});
			throw new PrinterError('transport', 'The Bluetooth serial port opened without streams. Nothing was sent.');
		}
		return new WebSerialTransport(port, key);
	}

	/**
	 * Open `port` again right after a transport on it was closed: a fresh RFCOMM link to the
	 * same printer, without the chooser (the printer fixes each link's mode with its first
	 * frame, so a link that carried plaintext cannot go on in legacy). The system may need a
	 * moment to let go of the old link, so an open that fails is retried for a while: 6 s by
	 * default. Seen live on Android 13 (Chrome 158), right after the printer's accessory channel
	 * closed: one attempt failed at once, the next took 2.8 s to open, 3.5 s in all; another
	 * time the first attempt opened in 0.2 s.
	 */
	static async reopen(
		port: SerialPortLike,
		mac: string | null,
		options: { timeoutMs?: number; retryMs?: number } = {}
	): Promise<WebSerialTransport> {
		const deadline = Date.now() + (options.timeoutMs ?? 6000);
		for (;;) {
			try {
				return await WebSerialTransport.open(port, mac);
			} catch (error) {
				if (!(error instanceof PrinterError && error.code === 'transport') || Date.now() >= deadline) throw error;
				await new Promise((resolve) => setTimeout(resolve, options.retryMs ?? 300));
			}
		}
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void {
		if (this.#onData) throw new Error('transport already started');
		this.#onData = onData;
		this.#onClose = onClose;
		this.port.addEventListener('disconnect', this.#onDisconnect);
		this.#readLoop = this.#read();
	}

	async send(data: Uint8Array<ArrayBuffer>): Promise<void> {
		// The Bluetooth floor: only well-formed plaintext or legacy frames, and the commands
		// inside pass the same allowlist-independent checks as over USB.
		assertSafeBluetoothFrames(data, this.#key);
		if (this.#closing || this.#ended || !this.port.writable) {
			throw new PrinterError('closed', 'The printer is no longer connected.');
		}
		this.#writer ??= this.port.writable.getWriter();
		await this.#writer.write(data);
	}

	/** Stop reading, release the streams and close the port (which drops the RFCOMM link). */
	async close(): Promise<void> {
		if (this.#closing) return;
		this.#closing = true;
		this.port.removeEventListener('disconnect', this.#onDisconnect);
		try {
			await this.#reader?.cancel().catch(() => {});
			await this.#readLoop?.catch(() => {});
			const writer = this.#writer;
			this.#writer = null;
			if (writer) {
				// abort() also fails a write that is stuck on a dead link.
				await writer.abort().catch(() => {});
				writer.releaseLock();
			}
			await this.port.close().catch(() => {});
		} finally {
			this.#end();
		}
	}

	async #read(): Promise<void> {
		// After a recoverable error (framing, parity, buffer overrun) the port hands out a new
		// `readable`; after a fatal one (the link dropped) it is null.
		while (!this.#closing && this.port.readable) {
			const reader = this.port.readable.getReader();
			this.#reader = reader;
			try {
				for (;;) {
					const { value, done } = await reader.read();
					if (done) {
						// Only close() should end the stream; anything else is a lost link.
						if (!this.#closing) this.#end(new Error('The Bluetooth connection was lost.'));
						return;
					}
					if (value && value.length > 0) this.#onData?.(value);
				}
			} catch (error) {
				if (this.#closing) return;
				if (!this.port.readable) {
					this.#end(new Error(describeDomError(error)));
					return;
				}
			} finally {
				reader.releaseLock();
				this.#reader = null;
			}
		}
		if (!this.#closing) this.#end(new Error('The Bluetooth connection was lost.'));
	}

	#end(error?: Error): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#onClose?.(error);
		// The link went away by itself: still release the port, or the browser keeps it "open"
		// and the next connect fails.
		if (error && !this.#closing) void this.close();
	}
}

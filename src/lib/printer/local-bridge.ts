/**
 * The app's side of the Pocket Print bridge (bridge/, `npx pocket-print-bridge`): a small
 * program on the user's computer that opens the printer's Bluetooth print channel, which the
 * browser cannot reach itself (see bridge-protocol.ts). One WebSocket per session:
 *
 *   BridgeSession.connect()  → hello      is the bridge running?
 *   session.list()           → printers   paired photo printers, with their addresses
 *   session.open(address)    → opened     a Transport: Hannto frames out, printer bytes in
 *
 * The address comes from the pairing, so the user never types it. Every frame is checked by
 * `assertSafeBluetoothFrames` here, and again by the bridge. Bridges before 0.2.0 refuse
 * plaintext frames (`session.plaintext` says whether this one takes them).
 */
import {
	BRIDGE,
	bridgeTakesPlaintext,
	parseBridgeEvent,
	type BridgeEvent,
	type BridgeRequest,
	type PairedPrinter
} from './bridge-protocol';
import { PrinterError } from './errors';
import { assertSafeBluetoothFrames } from './guard';
import { deriveLegacyKey } from './hannto';
import type { Transport } from './transport';

export const BRIDGE_URL = `ws://${BRIDGE.host}:${BRIDGE.defaultPort}${BRIDGE.path}`;

export interface BridgeSessionOptions {
	url?: string;
	/** Tests pass Node's WebSocket with an Origin header. */
	createSocket?: (url: string) => WebSocket;
	helloTimeoutMs?: number;
	listTimeoutMs?: number;
	/** Waking a sleeping printer's Bluetooth link can take ~20 s before the OS gives up. */
	openTimeoutMs?: number;
}

/**
 * Pause sending while this much is queued in the socket, so progress (and stalls) track what
 * actually reaches the Bluetooth side rather than the browser's buffers.
 */
const HIGH_WATER_BYTES = 64 * 1024;

export const BRIDGE_NOT_RUNNING =
	'The Pocket Print bridge is not running on this computer, or the browser blocked the connection to it.';

type Waiter = { types: BridgeEvent['type'][]; resolve: (event: BridgeEvent) => void };

export class BridgeSession {
	readonly #ws: WebSocket;
	readonly #options: BridgeSessionOptions;
	readonly #events: BridgeEvent[] = [];
	#waiters: Waiter[] = [];
	#transport: BridgeTransport | null = null;
	#early: Uint8Array[] = [];
	#closed = false;
	#version = '';

	private constructor(ws: WebSocket, options: BridgeSessionOptions) {
		this.#ws = ws;
		this.#options = options;
		ws.binaryType = 'arraybuffer';
		ws.onmessage = (message: MessageEvent) => {
			if (typeof message.data === 'string') {
				const event = parseBridgeEvent(message.data);
				if (event) this.#event(event);
			} else {
				const bytes = new Uint8Array(message.data as ArrayBuffer);
				if (this.#transport) this.#transport.receive(bytes);
				else this.#early.push(bytes);
			}
		};
		ws.onclose = (event: CloseEvent) => {
			this.#closed = true;
			const reason = event.reason || (event.code === 1006 ? 'the bridge went away' : `code ${event.code}`);
			this.#event({ type: 'closed', reason });
		};
	}

	/** Reach the bridge; fails with a clear message if it is not running. */
	static connect(options: BridgeSessionOptions = {}): Promise<BridgeSession> {
		const url = options.url ?? BRIDGE_URL;
		let ws: WebSocket;
		try {
			ws = options.createSocket ? options.createSocket(url) : new WebSocket(url);
		} catch (error) {
			return Promise.reject(new PrinterError('transport', BRIDGE_NOT_RUNNING, error));
		}
		const session = new BridgeSession(ws, options);
		return session
			// Generous: a bridge that is not running fails at once, but the browser may first ask
			// the user whether this site may reach the computer's local network.
			.#wait(['hello', 'closed', 'error'], options.helloTimeoutMs ?? 30000, BRIDGE_NOT_RUNNING)
			.then((event) => {
				if (event.type !== 'hello') throw new PrinterError('transport', BRIDGE_NOT_RUNNING, event);
				session.#version = event.version;
				return session;
			})
			.catch((error: unknown) => {
				session.close();
				throw error;
			});
	}

	get version(): string {
		return this.#version;
	}

	/**
	 * This bridge passes plaintext (type 0) frames. An older one ends the session on the first
	 * such frame, so the app must not send one: it uses the legacy path there.
	 */
	get plaintext(): boolean {
		return bridgeTakesPlaintext(this.#version);
	}

	/** Photo printers paired with this computer. */
	async list(): Promise<PairedPrinter[]> {
		this.#send({ type: 'list' });
		const event = await this.#wait(['printers', 'error', 'closed'], this.#options.listTimeoutMs ?? 25000, 'The bridge did not list the paired printers in time.');
		if (event.type !== 'printers') throw this.#failure(event);
		return event.printers;
	}

	/** Open the Bluetooth link to `address`; resolves with the transport once it is up. */
	async open(address: string, channel: number = BRIDGE.defaultChannel): Promise<BridgeTransport> {
		const key = deriveLegacyKey(address);
		this.#send({ type: 'open', address, channel });
		const event = await this.#wait(
			['opened', 'error', 'closed'],
			this.#options.openTimeoutMs ?? 45000,
			'Opening the Bluetooth connection took too long. Is the printer switched on? Its light blinks blue while it waits for a connection.'
		);
		if (event.type !== 'opened') throw this.#failure(event);
		const transport = new BridgeTransport(this.#ws, key, () => this.close());
		this.#transport = transport;
		for (const bytes of this.#early.splice(0)) transport.receive(bytes);
		return transport;
	}

	close(): void {
		if (this.#ws.readyState === WebSocket.CONNECTING || this.#ws.readyState === WebSocket.OPEN) {
			this.#ws.close(1000);
		}
	}

	#send(request: BridgeRequest): void {
		if (this.#closed || this.#ws.readyState !== WebSocket.OPEN) {
			throw new PrinterError('closed', 'The connection to the Pocket Print bridge is closed.');
		}
		this.#ws.send(JSON.stringify(request));
	}

	#failure(event: BridgeEvent): PrinterError {
		const text =
			event.type === 'error'
				? event.message
				: event.type === 'closed'
					? `The Pocket Print bridge closed the connection (${event.reason}).`
					: `Unexpected answer from the bridge: ${event.type}`;
		return new PrinterError('transport', text, event);
	}

	#event(event: BridgeEvent): void {
		if (this.#transport && (event.type === 'closed' || event.type === 'error')) {
			this.#transport.end(this.#failure(event));
		}
		const waiter = this.#waiters.find((w) => w.types.includes(event.type));
		if (waiter) {
			this.#waiters = this.#waiters.filter((w) => w !== waiter);
			waiter.resolve(event);
		} else if (!this.#transport) {
			this.#events.push(event);
		}
	}

	#wait(types: BridgeEvent['type'][], timeoutMs: number, timeoutText: string): Promise<BridgeEvent> {
		const queued = this.#events.findIndex((event) => types.includes(event.type));
		if (queued >= 0) return Promise.resolve(this.#events.splice(queued, 1)[0]);
		return new Promise((resolve, reject) => {
			const waiter: Waiter = {
				types,
				resolve: (event) => {
					clearTimeout(timer);
					resolve(event);
				}
			};
			const timer = setTimeout(() => {
				this.#waiters = this.#waiters.filter((w) => w !== waiter);
				reject(new PrinterError('timeout', timeoutText));
			}, timeoutMs);
			this.#waiters.push(waiter);
		});
	}
}

/** The printer link through the bridge: a guarded byte pipe for PrinterClient. */
export class BridgeTransport implements Transport {
	readonly #ws: WebSocket;
	readonly #key: Uint8Array;
	readonly #closeSession: () => void;
	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	#pending: Uint8Array[] = [];
	#closing = false;
	#ended = false;
	#endError: Error | undefined;

	constructor(ws: WebSocket, key: Uint8Array, closeSession: () => void) {
		this.#ws = ws;
		this.#key = key;
		this.#closeSession = closeSession;
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void {
		if (this.#onData) throw new Error('transport already started');
		this.#onData = onData;
		this.#onClose = onClose;
		for (const bytes of this.#pending.splice(0)) onData(bytes);
		if (this.#ended) onClose(this.#endError);
	}

	async send(data: Uint8Array<ArrayBuffer>): Promise<void> {
		assertSafeBluetoothFrames(data, this.#key);
		if (this.#closing || this.#ended || this.#ws.readyState !== WebSocket.OPEN) {
			throw new PrinterError('closed', 'The printer is no longer connected.');
		}
		this.#ws.send(data);
		while (this.#ws.bufferedAmount > HIGH_WATER_BYTES && this.#ws.readyState === WebSocket.OPEN) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	async close(): Promise<void> {
		if (this.#closing) return;
		this.#closing = true;
		this.#closeSession();
		this.end();
	}

	/** Called by the session. */
	receive(bytes: Uint8Array): void {
		if (this.#onData) this.#onData(bytes);
		else this.#pending.push(bytes);
	}

	/** Called by the session when the link or the bridge connection ends. */
	end(error?: Error): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#endError = this.#closing ? undefined : error;
		this.#onClose?.(this.#endError);
	}
}

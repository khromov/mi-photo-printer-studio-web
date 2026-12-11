/**
 * Just enough of RFC 6455 for the bridge's server side, so the npx package has no
 * dependencies: the opening handshake, masked client frames (text, binary, continuation,
 * close, ping, pong), unmasked server frames, a size cap, and the close handshake. No
 * extensions, no subprotocols.
 */
import { createHash } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const OP = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

/** Fragments per message: empty continuation frames count against no byte limit. */
const MAX_FRAGMENTS = 1024;

export const CLOSE = {
	normal: 1000,
	goingAway: 1001,
	protocolError: 1002,
	invalidData: 1007,
	policy: 1008,
	tooBig: 1009
} as const;

export function acceptKey(key: string): string {
	return createHash('sha1').update(key + GUID).digest('base64');
}

/** The Sec-WebSocket-Key of a valid upgrade request, or why it is not one. */
export function upgradeKey(request: IncomingMessage): string | { status: number; reason: string } {
	const upgrade = String(request.headers.upgrade ?? '').toLowerCase();
	const connection = String(request.headers.connection ?? '').toLowerCase();
	const key = request.headers['sec-websocket-key'];
	if (request.method !== 'GET' || upgrade !== 'websocket' || !connection.split(/\s*,\s*/).includes('upgrade')) {
		return { status: 400, reason: 'Not a WebSocket upgrade' };
	}
	if (request.headers['sec-websocket-version'] !== '13') {
		return { status: 426, reason: 'WebSocket version 13 only' };
	}
	if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)) {
		return { status: 400, reason: 'Bad Sec-WebSocket-Key' };
	}
	return key;
}

/** Answer an HTTP request on a socket that wanted an upgrade, then drop it. */
export function rejectUpgrade(socket: Duplex, status: number, reason: string): void {
	const body = `${reason}\n`;
	socket.end(
		`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Type: text/plain\r\n` +
			`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`
	);
	// A client that never closes its side would keep the socket (half) open for good.
	setTimeout(() => socket.destroy(), 2000).unref();
}

export interface PeerHandlers {
	text(message: string): void;
	binary(message: Uint8Array): void;
	/** Once, when the connection is gone (1006 if it just dropped). */
	close(code: number, reason: string): void;
}

/** One accepted WebSocket connection. */
export class WebSocketPeer {
	readonly #socket: Duplex;
	readonly #maxMessageBytes: number;
	#handlers: PeerHandlers | null = null;
	#buffer: Buffer = Buffer.alloc(0);
	#fragments: Buffer[] = [];
	#fragmentOpcode = 0;
	#fragmentBytes = 0;
	#closeSent = false;
	#closed = false;

	/** Completes the handshake for `key` and starts reading. `head` is what came after the request. */
	constructor(socket: Duplex, key: string, head: Buffer, options: { maxMessageBytes: number }) {
		this.#socket = socket;
		this.#maxMessageBytes = options.maxMessageBytes;
		socket.write(
			'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				`Sec-WebSocket-Accept: ${acceptKey(key)}\r\n\r\n`
		);
		socket.on('data', (chunk: Buffer) => this.#receive(chunk));
		socket.on('close', () => this.#finish(1006, ''));
		// Server sockets allow half-open: a client that went away with only a FIN would
		// otherwise keep its session (and the printer) forever.
		socket.on('end', () => socket.destroy());
		socket.on('error', () => this.#finish(1006, ''));
		if (head.length > 0) queueMicrotask(() => this.#receive(head));
	}

	/** Set the handlers; nothing is delivered before this. */
	start(handlers: PeerHandlers): void {
		this.#handlers = handlers;
		if (this.#buffer.length > 0) this.#receive(Buffer.alloc(0));
	}

	get closed(): boolean {
		return this.#closed || this.#closeSent;
	}

	sendText(text: string): void {
		this.#send(OP.text, Buffer.from(text, 'utf8'));
	}

	sendBinary(data: Uint8Array): void {
		this.#send(OP.binary, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
	}

	/** Start the close handshake; the socket ends when the peer answers (or after 2 s). */
	close(code: number = CLOSE.normal, reason = ''): void {
		if (this.#closeSent || this.#closed) return;
		const text = Buffer.from(reason.slice(0, 120), 'utf8');
		const payload = Buffer.alloc(2 + text.length);
		payload.writeUInt16BE(code, 0);
		text.copy(payload, 2);
		this.#send(OP.close, payload);
		this.#closeSent = true;
		setTimeout(() => this.#socket.destroy(), 2000).unref();
	}

	/** Flow control: stop / restart reading from the client. */
	pause(): void {
		this.#socket.pause();
	}

	resume(): void {
		this.#socket.resume();
	}

	#send(opcode: number, payload: Buffer): void {
		if (this.#closeSent || this.#closed) return;
		const length = payload.length;
		const header =
			length < 126 ? Buffer.alloc(2) : length < 0x10000 ? Buffer.alloc(4) : Buffer.alloc(10);
		header[0] = 0x80 | opcode;
		if (length < 126) {
			header[1] = length;
		} else if (length < 0x10000) {
			header[1] = 126;
			header.writeUInt16BE(length, 2);
		} else {
			header[1] = 127;
			header.writeBigUInt64BE(BigInt(length), 2);
		}
		this.#socket.write(Buffer.concat([header, payload]));
	}

	#fail(code: number, reason: string): void {
		this.close(code, reason);
		this.#buffer = Buffer.alloc(0);
	}

	#receive(chunk: Buffer): void {
		if (this.#closed) return;
		this.#buffer = this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
		if (!this.#handlers) return;

		while (this.#buffer.length >= 2 && !this.#closed) {
			const b0 = this.#buffer[0];
			const b1 = this.#buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			if ((b0 & 0x70) !== 0) return this.#fail(CLOSE.protocolError, 'Reserved bits set');
			if ((b1 & 0x80) === 0) return this.#fail(CLOSE.protocolError, 'Client frames must be masked');

			let length = b1 & 0x7f;
			let offset = 2;
			if (length === 126) {
				if (this.#buffer.length < 4) return;
				length = this.#buffer.readUInt16BE(2);
				offset = 4;
			} else if (length === 127) {
				if (this.#buffer.length < 10) return;
				const big = this.#buffer.readBigUInt64BE(2);
				if (big > BigInt(this.#maxMessageBytes)) return this.#fail(CLOSE.tooBig, 'Message too big');
				length = Number(big);
				offset = 10;
			}
			const control = opcode >= 0x8;
			if (control && (!fin || length > 125)) return this.#fail(CLOSE.protocolError, 'Bad control frame');
			if (!control && length > this.#maxMessageBytes) return this.#fail(CLOSE.tooBig, 'Message too big');
			if (this.#buffer.length < offset + 4 + length) return;

			const mask = this.#buffer.subarray(offset, offset + 4);
			const payload = Buffer.from(this.#buffer.subarray(offset + 4, offset + 4 + length));
			for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
			this.#buffer = this.#buffer.subarray(offset + 4 + length);
			this.#frame(fin, opcode, payload);
		}
	}

	#frame(fin: boolean, opcode: number, payload: Buffer): void {
		switch (opcode) {
			case OP.ping:
				this.#send(OP.pong, payload);
				return;
			case OP.pong:
				return;
			case OP.close: {
				const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
				const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
				if (!this.#closeSent) this.close(code === 1005 ? CLOSE.normal : code);
				this.#socket.end();
				this.#finish(code, reason);
				return;
			}
			case OP.text:
			case OP.binary:
				if (this.#fragments.length > 0) return this.#fail(CLOSE.protocolError, 'Expected a continuation');
				if (!fin) {
					this.#fragmentOpcode = opcode;
					this.#fragments = [payload];
					this.#fragmentBytes = payload.length;
					return;
				}
				return this.#deliver(opcode, payload);
			case OP.continuation: {
				if (this.#fragments.length === 0) return this.#fail(CLOSE.protocolError, 'Unexpected continuation');
				this.#fragmentBytes += payload.length;
				if (this.#fragmentBytes > this.#maxMessageBytes || this.#fragments.length >= MAX_FRAGMENTS) {
					return this.#fail(CLOSE.tooBig, 'Message too big');
				}
				this.#fragments.push(payload);
				if (!fin) return;
				const message = Buffer.concat(this.#fragments);
				this.#fragments = [];
				return this.#deliver(this.#fragmentOpcode, message);
			}
			default:
				return this.#fail(CLOSE.protocolError, 'Unknown opcode');
		}
	}

	#deliver(opcode: number, payload: Buffer): void {
		if (this.#closeSent) return;
		if (opcode === OP.binary) {
			this.#handlers?.binary(new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength));
			return;
		}
		let text: string;
		try {
			text = new TextDecoder('utf-8', { fatal: true }).decode(payload);
		} catch {
			return this.#fail(CLOSE.invalidData, 'Text is not UTF-8');
		}
		this.#handlers?.text(text);
	}

	#finish(code: number, reason: string): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#handlers?.close(code, reason);
	}
}

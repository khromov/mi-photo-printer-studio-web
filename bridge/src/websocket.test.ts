/** The minimal WebSocket server against Node's built-in (standards-compliant) client. */
import { createServer, type Server } from 'node:http';
import { connect, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { CLOSE, WebSocketPeer, acceptKey, rejectUpgrade, upgradeKey } from './websocket';

let server: Server | null = null;
const sockets = new Set<Socket>();

afterEach(async () => {
	// Upgraded sockets are not HTTP connections any more: destroy them by hand.
	for (const socket of sockets) socket.destroy();
	sockets.clear();
	await new Promise((resolve) => server?.close(resolve) ?? resolve(null));
	server = null;
});

/** An echo server: text comes back upper-cased, binary comes back reversed. */
async function echoServer(maxMessageBytes = 100_000): Promise<number> {
	server = createServer();
	server.on('connection', (socket) => {
		sockets.add(socket);
		socket.on('close', () => sockets.delete(socket));
	});
	server.on('upgrade', (request, socket, head) => {
		const key = upgradeKey(request);
		if (typeof key !== 'string') return rejectUpgrade(socket, key.status, key.reason);
		const peer = new WebSocketPeer(socket, key, head, { maxMessageBytes });
		peer.start({
			text: (text) => (text === 'bye' ? peer.close(4000, 'asked') : peer.sendText(text.toUpperCase())),
			binary: (data) => peer.sendBinary(Uint8Array.from(data).reverse()),
			close: () => {}
		});
	});
	await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
	const address = server.address();
	return typeof address === 'object' && address ? address.port : 0;
}

function client(port: number) {
	const ws = new WebSocket(`ws://127.0.0.1:${port}/`);
	ws.binaryType = 'arraybuffer';
	const messages: Array<string | Uint8Array> = [];
	let notify = () => {};
	ws.onmessage = (event) => {
		messages.push(typeof event.data === 'string' ? event.data : new Uint8Array(event.data as ArrayBuffer));
		notify();
	};
	const opened = new Promise((resolve) => (ws.onopen = resolve));
	const closed = new Promise<{ code: number; reason: string }>(
		(resolve) => (ws.onclose = (event) => resolve({ code: event.code, reason: event.reason }))
	);
	const received = (count: number) =>
		new Promise<Array<string | Uint8Array>>((resolve) => {
			const check = () => (messages.length >= count ? resolve(messages) : (notify = check));
			check();
		});
	return { ws, opened, closed, received };
}

describe('WebSocket server', () => {
	it('computes the RFC 6455 accept key', () => {
		expect(acceptKey('dGhlIHNhbXBsZSBub25jZQ==')).toBe('s3pPLMBiTxaQ9kYGzzhZRbK+xOo=');
	});

	it('exchanges text and binary messages of every length encoding', async () => {
		const port = await echoServer();
		const { ws, opened, received } = client(port);
		await opened;
		ws.send('hello');
		const small = Uint8Array.from([1, 2, 3]);
		const medium = Uint8Array.from({ length: 300 }, (_, i) => i & 0xff);
		const large = Uint8Array.from({ length: 70_000 }, (_, i) => (i * 7) & 0xff);
		ws.send(small);
		ws.send(medium);
		ws.send(large);
		const messages = await received(4);
		expect(messages[0]).toBe('HELLO');
		expect(messages[1]).toEqual(Uint8Array.from(small).reverse());
		expect(messages[2]).toEqual(Uint8Array.from(medium).reverse());
		expect(messages[3]).toEqual(Uint8Array.from(large).reverse());
	});

	it('completes the close handshake from either side', async () => {
		const port = await echoServer();
		const a = client(port);
		await a.opened;
		a.ws.send('bye');
		expect(await a.closed).toMatchObject({ code: 4000, reason: 'asked' });

		const b = client(port);
		await b.opened;
		b.ws.close(1000, 'done');
		expect((await b.closed).code).toBe(1000);
	});

	it('closes with 1009 when a message is over the limit', async () => {
		const port = await echoServer(1000);
		const { ws, opened, closed } = client(port);
		await opened;
		ws.send(new Uint8Array(1001));
		expect((await closed).code).toBe(CLOSE.tooBig);
	});

	it('closes with 1009 after too many fragments, even empty ones', async () => {
		const port = await echoServer();
		const socket = connect(port, '127.0.0.1');
		sockets.add(socket);
		let reply = Buffer.alloc(0);
		socket.on('data', (chunk) => (reply = Buffer.concat([reply, chunk])));
		socket.write(
			'GET / HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
				'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
		);
		// A text frame that is not final, then empty continuations: 6 bytes each, masked.
		const empty = (opcode: number) => Buffer.from([opcode, 0x80, 1, 2, 3, 4]);
		socket.write(Buffer.concat([empty(0x1), ...Array.from({ length: 1100 }, () => empty(0x0))]));
		const closeFrame = await new Promise<Buffer>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error('no close frame')), 2000);
			const check = () => {
				const at = reply.indexOf('\r\n\r\n');
				const frames = at >= 0 ? reply.subarray(at + 4) : Buffer.alloc(0);
				if (frames.length >= 4 && (frames[0] & 0x0f) === 0x8) {
					clearTimeout(timer);
					resolve(frames);
				} else socket.once('data', check);
			};
			check();
		});
		expect(closeFrame.readUInt16BE(2)).toBe(CLOSE.tooBig);
	});

	it('refuses requests that are not WebSocket upgrades', () => {
		const request = (headers: Record<string, string>, method = 'GET') =>
			upgradeKey({ method, headers } as never);
		const good = {
			upgrade: 'websocket',
			connection: 'keep-alive, Upgrade',
			'sec-websocket-version': '13',
			'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ=='
		};
		expect(request(good)).toBe('dGhlIHNhbXBsZSBub25jZQ==');
		expect(request(good, 'POST')).toMatchObject({ status: 400 });
		expect(request({ ...good, upgrade: 'h2c' })).toMatchObject({ status: 400 });
		expect(request({ ...good, 'sec-websocket-version': '8' })).toMatchObject({ status: 426 });
		expect(request({ ...good, 'sec-websocket-key': 'short' })).toMatchObject({ status: 400 });
	});
});

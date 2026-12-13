/**
 * The bridge server end to end over real sockets on 127.0.0.1, with the fake platform in
 * place of Bluetooth. Uses Node's built-in WebSocket client as the browser.
 */
import { request } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BRIDGE } from '../../src/lib/printer/bridge-protocol';
import {
	CHANNEL,
	ENCRYPTION,
	buildLegacyJsonFrame,
	buildPlainFileFrames,
	buildPlainJsonFrame,
	decodeLegacyResponse,
	decodePlainResponse,
	deriveLegacyKey,
	encodeFrame,
	parseFrames
} from '../../src/lib/printer/hannto';
import { encodeJsonCommand } from '../../src/lib/printer/protocol';
import { SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from '../../src/lib/printer/test-utils';
import { fakePlatform, type FakePlatform } from './fake-platform';
import { createBridge, originAllowed, type Bridge } from './server';
import { openClient } from './test-client';

const KEY = deriveLegacyKey(TEST_BLUETOOTH_MAC);
const STATUS_FRAME = buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":7}', KEY, 1);

let bridge: Bridge | null = null;

afterEach(async () => {
	await bridge?.close();
	bridge = null;
});

async function start(platform: FakePlatform = fakePlatform()) {
	bridge = createBridge({ platform, version: '0.0.0-test', port: 0 });
	const port = await bridge.listen();
	return { port, platform };
}

function rawUpgrade(port: number, headers: Record<string, string>): Promise<number> {
	return new Promise((resolve, reject) => {
		const req = request({
			host: '127.0.0.1',
			port,
			path: BRIDGE.path,
			headers: {
				Connection: 'Upgrade',
				Upgrade: 'websocket',
				'Sec-WebSocket-Version': '13',
				'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
				...headers
			}
		});
		req.on('response', (response) => {
			response.resume();
			resolve(response.statusCode ?? 0);
		});
		req.on('upgrade', (_response, socket) => {
			socket.destroy();
			resolve(101);
		});
		req.on('error', reject);
		req.end();
	});
}

/** Send raw request bytes; resolves with the status line's code (0 if none came back). */
function rawRequest(port: number, text: string, reset = false): Promise<number> {
	return new Promise((resolve) => {
		const socket = connect(port, '127.0.0.1', () => {
			socket.write(text);
			if (reset) {
				socket.resetAndDestroy();
				resolve(0);
			}
		});
		let reply = '';
		socket.on('data', (chunk) => (reply += chunk.toString('latin1')));
		socket.on('error', () => resolve(0));
		socket.on('close', () => resolve(Number(/^HTTP\/1\.1 (\d+)/.exec(reply)?.[1] ?? 0)));
	});
}

const upgradeHeaders = (port: number, origin: string) =>
	`Host: 127.0.0.1:${port}\r\nOrigin: ${origin}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
	'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n';

describe('who may connect', () => {
	it('allows the published app and http pages on loopback, nothing else', () => {
		expect(originAllowed('https://khromov.github.io')).toBe(true);
		expect(originAllowed('http://localhost:5173')).toBe(true);
		expect(originAllowed('http://127.0.0.1:4173')).toBe(true);
		expect(originAllowed('http://[::1]:5173')).toBe(true);
		for (const origin of [
			undefined,
			'',
			'null',
			'https://evil.example',
			'http://khromov.github.io',
			'https://khromov.github.io.evil.example',
			'https://localhost:5173',
			'http://localhost.evil.example'
		]) {
			expect(originAllowed(origin), String(origin)).toBe(false);
		}
		expect(originAllowed('https://example.org', ['https://example.org'])).toBe(true);
	});

	it('refuses foreign origins, missing origins and foreign hosts at the handshake', async () => {
		const { port } = await start();
		expect(await rawUpgrade(port, { Origin: 'http://localhost:5173', Host: `127.0.0.1:${port}` })).toBe(101);
		expect(await rawUpgrade(port, { Origin: 'https://evil.example', Host: `127.0.0.1:${port}` })).toBe(403);
		expect(await rawUpgrade(port, { Host: `127.0.0.1:${port}` })).toBe(403);
		// DNS rebinding: an allowed-looking origin, but the request came in under another name.
		expect(await rawUpgrade(port, { Origin: 'http://localhost:5173', Host: `evil.example:${port}` })).toBe(403);
	});

	it('stays up for request targets URL parsing throws on, and for clients that reset while refused', async () => {
		const { port } = await start();
		// Any web page can make the browser send these.
		for (const target of ['//', '//bad:99999', '///', '//[']) {
			expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\n${upgradeHeaders(port, 'https://evil.example')}`)).toBe(404);
		}
		for (let i = 0; i < 5; i++) {
			await rawRequest(port, `GET ${BRIDGE.path} HTTP/1.1\r\n${upgradeHeaders(port, 'https://evil.example')}`, true);
		}
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(await rawUpgrade(port, { Origin: 'http://localhost:5173', Host: `127.0.0.1:${port}` })).toBe(101);
	});
});

describe('a session', () => {
	it('says hello and lists only paired photo printers, with normalised addresses', async () => {
		const { port } = await start();
		const client = openClient(port);
		expect(await client.next('hello')).toMatchObject({ bridge: 'pocket-print-bridge', platform: 'fake' });
		client.request({ type: 'list' });
		expect((await client.next('printers')).printers).toEqual([
			{ name: 'Xiaomi...Photo Printer 1S-B146', address: TEST_BLUETOOTH_MAC }
		]);
		client.ws.close();
	});

	it('opens only a paired photo printer, then relays frames both ways', async () => {
		const { port, platform } = await start();
		const client = openClient(port);
		client.request({ type: 'open', address: '02:00:00:00:00:01', channel: 1 });
		expect((await client.next('error')).message).toMatch(/not a photo printer paired/);
		expect(platform.opens).toEqual([]);

		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC.toLowerCase(), channel: 1 });
		expect(await client.next('opened')).toEqual({ type: 'opened', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect(platform.opens).toEqual([{ address: TEST_BLUETOOTH_MAC, channel: 1 }]);

		client.ws.send(STATUS_FRAME);
		const [reply] = await client.binary(1);
		const [frame] = parseFrames(reply);
		expect(frame.channel).toBe(CHANNEL.json);
		const json = JSON.parse(new TextDecoder().decode(decodeLegacyResponse(frame, KEY)));
		expect(json).toEqual({ result: SAMPLE_STATUS, id: 7 });
		client.ws.close();
	});

	it('relays plaintext frames too, for a printer added to Mi Home', async () => {
		const { port, platform } = await start(fakePlatform({ activated: true }));
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');

		client.ws.send(buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1));
		const [reply] = await client.binary(1);
		const [frame] = parseFrames(reply);
		expect(frame.encryption).toBe(ENCRYPTION.none);
		expect(JSON.parse(new TextDecoder().decode(decodePlainResponse(frame)))).toEqual({ result: SAMPLE_STATUS, id: 1 });
		// Image frames as the app batches them, three to a message.
		const frames = buildPlainFileFrames(1, new Uint8Array(3000), 2);
		client.ws.send(new Uint8Array(frames.flatMap((bytes) => [...bytes])));
		await vi.waitFor(() => expect(platform.printer?.fileFrames).toHaveLength(frames.length));
		client.ws.close();
	});

	it('refuses plaintext frames that fail the floor, and ends the session', async () => {
		const { port, platform } = await start(fakePlatform({ activated: true }));
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');
		client.ws.send(buildPlainJsonFrame('{"method":"factory_reset","params":{},"id":1}', 1));
		expect((await client.next('error')).message).toMatch(/Refused by the bridge.*denylist/);
		expect(await client.closed).toBe(1008);
		expect(platform.printer?.frames).toEqual([]);
	});

	it('refuses the DH handshake channel and the AES types', async () => {
		for (const fields of [{ channel: 255 }, { encryption: 5 }]) {
			const { port, platform } = await start(fakePlatform({ activated: true }));
			const client = openClient(port);
			client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
			await client.next('opened');
			client.ws.send(encodeFrame({ ...parseFrames(buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1))[0], ...fields }));
			expect((await client.next('error')).message).toMatch(/Refused by the bridge/);
			expect(platform.printer?.frames).toEqual([]);
			await bridge?.close();
			bridge = null;
		}
	});

	it('refuses frames that fail the floor, and ends the session', async () => {
		const { port, platform } = await start();
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');

		client.ws.send(buildLegacyJsonFrame('{"method":"factory_reset","params":{},"id":1}', KEY));
		expect((await client.next('error')).message).toMatch(/Refused by the bridge.*denylist/);
		expect(await client.closed).toBe(1008);
		expect(platform.printer?.frames).toEqual([]);
	});

	it('ends a session that sends JSON that is not a request object, and stays up', async () => {
		const { port } = await start();
		for (const text of ['null', '[]', '7']) {
			const client = openClient(port);
			await client.next('hello');
			client.ws.send(text);
			expect((await client.next('error')).message).toMatch(/Not a request/);
			expect(await client.closed).toBe(1007);
		}
		const client = openClient(port);
		expect(await client.next('hello')).toMatchObject({ bridge: 'pocket-print-bridge' });
		client.ws.close();
	});

	it('runs one paired-device listing at a time, however many requests arrive', async () => {
		const platform = fakePlatform();
		let listings = 0;
		const list = platform.listPaired;
		platform.listPaired = async () => {
			listings++;
			await new Promise((resolve) => setTimeout(resolve, 30));
			return list();
		};
		const { port } = await start(platform);
		const client = openClient(port);
		await client.next('hello');
		for (let i = 0; i < 5; i++) client.request({ type: 'list' });
		for (let i = 0; i < 5; i++) expect((await client.next('printers')).printers).toHaveLength(1);
		expect(listings).toBe(1);
		client.ws.close();
	});

	it('does not open a printer for a page that left while the paired list was read', async () => {
		const platform = fakePlatform();
		const list = platform.listPaired;
		// The listing finishes only once the page is gone, however slow the machine.
		let listed!: () => void;
		const gate = new Promise<void>((resolve) => (listed = resolve));
		let listing = false;
		platform.listPaired = async () => {
			listing = true;
			await gate;
			return list();
		};
		const { port } = await start(platform);
		const client = openClient(port);
		await client.next('hello');
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await vi.waitFor(() => expect(listing).toBe(true));
		client.ws.close();
		await client.closed; // the bridge answered the close: it knows the page left
		listed();
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(platform.opens).toEqual([]);
	});

	it('closes a link that opened after its page left, and only then frees the printer', async () => {
		const platform = fakePlatform();
		const open = platform.open;
		let opening = false;
		// The first open finishes only when the test says so, however slow the machine.
		let opened!: () => void;
		const gate = new Promise<void>((resolve) => (opened = resolve));
		platform.open = async (...args) => {
			opening = true;
			await gate;
			return open(...args);
		};
		const { port } = await start(platform);
		const first = openClient(port);
		first.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await vi.waitFor(() => expect(opening).toBe(true));
		first.ws.close();
		await first.closed;

		// The first open is still in flight: the printer is not free yet.
		const second = openClient(port);
		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect((await second.next('error')).message).toMatch(/already in use/);
		opened();
		// Free only once the late link has been closed and its helper has let go.
		await vi.waitFor(() => expect(platform.events).toEqual(['open', 'close', 'closed']));

		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect(await second.next('opened')).toMatchObject({ address: TEST_BLUETOOTH_MAC });
		second.ws.close();
	});

	it('frees the printer when a page goes away with only a TCP FIN, no close frame', async () => {
		const { port, platform } = await start();
		const socket = connect(port, '127.0.0.1');
		let text = '';
		socket.on('data', (chunk) => (text += chunk.toString('latin1')));
		socket.write(`GET ${BRIDGE.path} HTTP/1.1\r\n${upgradeHeaders(port, 'http://localhost:5173')}`);
		const payload = Buffer.from(JSON.stringify({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 }));
		const mask = Buffer.from([9, 8, 7, 6]);
		const masked = Buffer.from(payload.map((byte, i) => byte ^ mask[i & 3]));
		socket.write(Buffer.concat([Buffer.from([0x81, 0x80 | payload.length]), mask, masked]));
		await vi.waitFor(() => expect(text).toContain('"type":"opened"'), { timeout: 5000 });
		socket.end();

		// The bridge frees the printer once the link's helper has let go. (Retrying opens on a
		// timer instead could send a second open into one session, which ends it.)
		await vi.waitFor(() => expect(platform.events).toContain('closed'), { timeout: 5000 });
		const next = openClient(port);
		next.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect(await next.next('opened', 5000)).toMatchObject({ address: TEST_BLUETOOTH_MAC });
		next.ws.close();
		socket.destroy();
	});

	it('refuses USB text and anything sent before a printer is open', async () => {
		const { port } = await start();
		const early = openClient(port);
		await early.next('hello');
		early.ws.send(STATUS_FRAME);
		expect((await early.next('error')).message).toMatch(/No printer is open/);
		expect(await early.closed).toBe(1008);

		const usb = openClient(port);
		usb.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await usb.next('opened');
		usb.ws.send(encodeJsonCommand('mixed_status', {}, 1));
		expect((await usb.next('error')).message).toMatch(/Refused by the bridge/);
	});

	it('keeps the printer until the old link has let go, answering busy meanwhile', async () => {
		const platform = fakePlatform();
		platform.closeDelayMs = 200;
		const { port } = await start(platform);
		const first = openClient(port);
		first.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await first.next('opened');
		first.ws.close();
		await first.closed;

		const second = openClient(port);
		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect(await second.next('error')).toMatchObject({ code: 'busy', message: expect.stringMatching(/already in use/) });
		await vi.waitFor(() => expect(platform.events).toContain('closed'), { timeout: 2000 });
		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await second.next('opened');
		expect(platform.events).toEqual(['open', 'close', 'closed', 'open']);
		second.ws.close();
	});

	it('lets one page hold the printer at a time', async () => {
		const { port } = await start();
		const first = openClient(port);
		first.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await first.next('opened');

		const second = openClient(port);
		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect((await second.next('error')).message).toMatch(/already in use/);

		first.ws.close();
		await first.closed;
		await new Promise((resolve) => setTimeout(resolve, 20));
		second.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await second.next('opened');
		second.ws.close();
	});

	it('reports why opening failed, and keeps the session usable', async () => {
		const platform = fakePlatform();
		platform.failNextOpen = 'The printer did not respond over Bluetooth (0xe00002d6).';
		const { port } = await start(platform);
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		expect((await client.next('error')).message).toMatch(/did not respond/);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');
		client.ws.close();
	});

	it('waits for one drain at a time when the helper falls behind', async () => {
		const { port, platform } = await start();
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');
		platform.backpressure = true;
		for (let i = 0; i < 15; i++) client.ws.send(STATUS_FRAME);
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(platform.drainListeners).toBe(1);
		platform.backpressure = false;
		platform.drain();
		await client.binary(15);
		client.ws.close();
	});

	it('tells the page when the Bluetooth link drops', async () => {
		const { port, platform } = await start();
		const client = openClient(port);
		client.request({ type: 'open', address: TEST_BLUETOOTH_MAC, channel: 1 });
		await client.next('opened');
		platform.printer?.unplug();
		expect((await client.next('closed')).reason).toMatch(/closed the Bluetooth connection/);
		expect(await client.closed).toBe(1000);
	});
});

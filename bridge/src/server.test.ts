/**
 * The bridge server end to end over real sockets on 127.0.0.1, with the fake platform in
 * place of Bluetooth. Uses Node's built-in WebSocket client as the browser.
 */
import { request } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { BRIDGE } from '../../src/lib/printer/bridge-protocol';
import {
	CHANNEL,
	buildLegacyJsonFrame,
	decodeLegacyResponse,
	deriveLegacyKey,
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

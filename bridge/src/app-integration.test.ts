/**
 * The app's bridge client (src/lib/printer/local-bridge.ts) against the real bridge server:
 * the whole Bluetooth-through-the-bridge stack over real sockets on 127.0.0.1:
 * PrinterClient → Bluetooth wire format → BridgeSession/BridgeTransport → WebSocket →
 * bridge server (origin check, floor) → fake platform → fake printer speaking type-2 frames.
 * Node's WebSocket stands in for the browser's (with the Origin a dev page would send).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { bluetoothWireFormat } from '../../src/lib/printer/bluetooth';
import { BLUETOOTH } from '../../src/lib/printer/config';
import { isPrinterError } from '../../src/lib/printer/errors';
import { BRIDGE_NOT_RUNNING, BridgeSession, type BridgeSessionOptions } from '../../src/lib/printer/local-bridge';
import { PrinterClient } from '../../src/lib/printer/protocol';
import { SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from '../../src/lib/printer/test-utils';
import { fakePlatform, type FakePlatform } from './fake-platform';
import { createBridge, type Bridge } from './server';

let bridge: Bridge | null = null;

afterEach(async () => {
	await bridge?.close();
	bridge = null;
});

const asDevPage = (url: string) =>
	new (WebSocket as unknown as new (url: string, init: unknown) => WebSocket)(url, {
		headers: { Origin: 'http://localhost:5173' }
	});

async function start(platform: FakePlatform = fakePlatform()): Promise<BridgeSessionOptions & { platform: FakePlatform }> {
	bridge = createBridge({ platform, version: '0.0.0-test', port: 0 });
	const port = await bridge.listen();
	return { url: `ws://127.0.0.1:${port}/v1`, createSocket: asDevPage, platform };
}

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 13) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

describe('Bluetooth through the local bridge', () => {
	it('finds the paired printer without being told its address, and reads its status', async () => {
		const options = await start();
		const session = await BridgeSession.connect(options);
		expect(session.version).toBe('0.0.0-test');
		const printers = await session.list();
		expect(printers).toEqual([{ name: 'Xiaomi...Photo Printer 1S-B146', address: TEST_BLUETOOTH_MAC }]);

		const transport = await session.open(printers[0].address);
		const client = new PrinterClient(transport, {
			wire: bluetoothWireFormat(printers[0].address),
			timing: { rpcMs: 1000 }
		});
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		await client.close();
	});

	it('prints: idle check, print_job on the Bluetooth channel, file frames, job_info', async () => {
		const options = await start(fakePlatform({ jobId: 9 }));
		const session = await BridgeSession.connect(options);
		const transport = await session.open(TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, {
			wire: bluetoothWireFormat(TEST_BLUETOOTH_MAC),
			timing: { rpcMs: 1000, pollIntervalMs: 5, ackSettleMs: 20 }
		});
		const image = jpeg(4000);
		const result = await client.print(image);
		expect(result).toMatchObject({ jobId: 9, jobState: 'finished', bytes: 4000 });
		const printer = options.platform.printer!;
		expect(printer.receivedImage).toEqual(image);
		expect(printer.commands.find((c) => c.method === 'print_job')?.params).toMatchObject({
			job_type: 0,
			channel: BLUETOOTH.printJobChannel,
			file_size: 4000
		});
		await client.close();
	});

	it('says so when the bridge is not running', async () => {
		const options = await start();
		await bridge!.close();
		bridge = null;
		const error = await BridgeSession.connect({ ...options, helloTimeoutMs: 1000 }).catch((e: unknown) => e);
		expect(isPrinterError(error, 'transport') || isPrinterError(error, 'timeout')).toBe(true);
		expect((error as Error).message).toBe(BRIDGE_NOT_RUNNING);
	});

	it("passes on the bridge's reason when the printer cannot be reached", async () => {
		const platform = fakePlatform();
		platform.failNextOpen = 'The printer did not respond over Bluetooth (0xe00002d6). Is it switched on and awake?';
		const session = await BridgeSession.connect(await start(platform));
		await expect(session.open(TEST_BLUETOOTH_MAC)).rejects.toThrow(/did not respond over Bluetooth/);
		session.close();
	});

	it('ends the connection with an error when the Bluetooth link drops', async () => {
		const options = await start();
		const session = await BridgeSession.connect(options);
		const transport = await session.open(TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, { wire: bluetoothWireFormat(TEST_BLUETOOTH_MAC) });
		const lost = new Promise<Error | undefined>((resolve) => (client.onClose = resolve));
		await client.getStatus();
		options.platform.printer!.unplug();
		const error = await lost;
		expect(error?.message).toMatch(/closed the Bluetooth connection/);
		expect(client.closed).toBe(true);
	});

	it('refuses a forbidden frame in the app before it reaches the bridge', async () => {
		const options = await start();
		const session = await BridgeSession.connect(options);
		const transport = await session.open(TEST_BLUETOOTH_MAC);
		transport.start(() => {}, () => {});
		const usbText = new TextEncoder().encode('cmd json\n{"method":"mixed_status","params":{},"id":1}');
		await expect(transport.send(usbText)).rejects.toMatchObject({ code: 'forbidden' });
		expect(options.platform.printer!.frames).toEqual([]);
		await transport.close();
	});
});

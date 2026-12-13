/**
 * The app's bridge client (src/lib/printer/local-bridge.ts) against the real bridge server:
 * the whole Bluetooth-through-the-bridge stack over real sockets on 127.0.0.1:
 * PrinterClient → Bluetooth wire format → BridgeSession/BridgeTransport → WebSocket →
 * bridge server (origin check, floor) → fake platform → fake printer speaking Hannto frames
 * (legacy type 2, or plaintext for one added to Mi Home).
 * Node's WebSocket stands in for the browser's (with the Origin a dev page would send).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { isNotActivatedRefusal, legacyWireFormat, plainWireFormat } from '../../src/lib/printer/bluetooth';
import { BLUETOOTH } from '../../src/lib/printer/config';
import { isPrinterError } from '../../src/lib/printer/errors';
import { BRIDGE_NOT_RUNNING, BridgeSession, type BridgeSessionOptions } from '../../src/lib/printer/local-bridge';
import { PrinterClient } from '../../src/lib/printer/protocol';
import { ENCRYPTION } from '../../src/lib/printer/hannto';
import { SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from '../../src/lib/printer/test-utils';
import { fakePlatform, type FakePlatform } from './fake-platform';
import { createBridge, type Bridge } from './server';
import { VERSION } from './version';

let bridge: Bridge | null = null;

afterEach(async () => {
	await bridge?.close();
	bridge = null;
});

const asDevPage = (url: string) =>
	new (WebSocket as unknown as new (url: string, init: unknown) => WebSocket)(url, {
		headers: { Origin: 'http://localhost:5173' }
	});

async function start(
	platform: FakePlatform = fakePlatform(),
	version = '0.0.0-test'
): Promise<BridgeSessionOptions & { platform: FakePlatform }> {
	bridge = createBridge({ platform, version, port: 0 });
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
			wire: legacyWireFormat(printers[0].address),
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
			wire: legacyWireFormat(TEST_BLUETOOTH_MAC),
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

	it('this bridge takes plaintext; the app reads that from its hello', async () => {
		const current = await BridgeSession.connect(await start(fakePlatform(), VERSION));
		expect(current.plaintext).toBe(true);
		current.close();
		await bridge?.close();
		const old = await BridgeSession.connect(await start(fakePlatform(), '0.1.2'));
		expect(old.plaintext).toBe(false);
		old.close();
	});

	it('reaches a printer added to Mi Home in plaintext and prints, without the bridge refusing anything', async () => {
		const options = await start(fakePlatform({ activated: true, jobId: 4 }), VERSION);
		const session = await BridgeSession.connect(options);
		const transport = await session.open(TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, {
			wire: plainWireFormat(),
			timing: { rpcMs: 1000, pollIntervalMs: 5, ackSettleMs: 20 }
		});
		await expect(client.getDeviceInfo()).resolves.toMatchObject({ mac: TEST_BLUETOOTH_MAC });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		const image = jpeg(5000);
		await expect(client.print(image)).resolves.toMatchObject({ jobId: 4, jobState: 'finished' });
		const printer = options.platform.printer!;
		expect(options.platform.printers).toHaveLength(1);
		expect(printer.receivedImage).toEqual(image);
		expect(printer.fileFrames[0].payload.length).toBe(BLUETOOTH.plainFileChunkSize);
		expect(printer.bluetoothFrames.every((frame) => frame.encryption === ENCRYPTION.none)).toBe(true);
		expect(client.closed).toBe(false);
		await client.close();
	});

	it('reconnects for legacy through a new session, waiting while the bridge still closes the old link', async () => {
		const platform = fakePlatform();
		// The old link's helper takes a while to let go: the bridge answers "busy" until then.
		platform.closeDelayMs = 300;
		const options = await start(platform, VERSION);
		const session = await BridgeSession.connect({ ...options, busyRetryMs: 20 });
		const probe = new PrinterClient(await session.open(TEST_BLUETOOTH_MAC), {
			wire: plainWireFormat(),
			timing: { rpcMs: 1000 }
		});
		expect(isNotActivatedRefusal(await probe.getDeviceInfo().catch((e: unknown) => e))).toBe(true);
		await probe.close();

		const { session: next, transport } = await session.reopen(TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, { wire: legacyWireFormat(TEST_BLUETOOTH_MAC), timing: { rpcMs: 1000 } });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(next).not.toBe(session);
		// A fresh link, opened only once the old one was gone; one mode each.
		expect(platform.events).toEqual(['open', 'close', 'closed', 'open']);
		expect(platform.printers.map((printer) => printer.bluetoothFrames.map((frame) => frame.encryption))).toEqual([
			[0],
			[2]
		]);
		await client.close();
	});

	it('gives up reconnecting when the printer stays busy (another page holds it)', async () => {
		const options = await start(fakePlatform(), VERSION);
		const other = await BridgeSession.connect(options);
		await other.open(TEST_BLUETOOTH_MAC);
		const session = await BridgeSession.connect({ ...options, busyTimeoutMs: 200, busyRetryMs: 20 });
		const error = await session.reopen(TEST_BLUETOOTH_MAC).catch((e: unknown) => e);
		expect((error as Error).message).toMatch(/already in use/);
		other.close();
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
		platform.failNextOpen = 'The printer did not respond over Bluetooth (0xe00002d6). Is it switched on?';
		const session = await BridgeSession.connect(await start(platform));
		await expect(session.open(TEST_BLUETOOTH_MAC)).rejects.toThrow(/did not respond over Bluetooth/);
		session.close();
	});

	it('ends the connection with an error when the Bluetooth link drops', async () => {
		const options = await start();
		const session = await BridgeSession.connect(options);
		const transport = await session.open(TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, { wire: legacyWireFormat(TEST_BLUETOOTH_MAC) });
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

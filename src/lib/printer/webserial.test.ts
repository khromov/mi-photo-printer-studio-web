/**
 * WebSerialTransport against a mock SerialPort built from real ReadableStream/WritableStream
 * objects (nothing here can reach a real port). The streams are wired to the fake printer in
 * Bluetooth mode, so the last tests run the whole stack: client → wire format → guard → port
 * writer / port reader → frame parser → client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isNotActivatedRefusal, legacyWireFormat, plainWireFormat } from './bluetooth';
import { BLUETOOTH } from './config';
import { isPrinterError } from './errors';
import { deriveLegacyKey, buildLegacyJsonFrame, buildPlainJsonFrame } from './hannto';
import { PrinterClient, encodeJsonCommand } from './protocol';
import { FakePrinter, SAMPLE_DEVICE_INFO, SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from './test-utils';
import {
	WebSerialTransport,
	grantedAccessoryPort,
	grantedBluetoothPort,
	isWebSerialSupported,
	requestBluetoothPort,
	type SerialPortLike
} from './webserial';

/**
 * A mock Bluetooth serial port. Every `open()` is a new RFCOMM connection: fresh streams wired
 * to a new fake printer from `connect` (the first may be given as `printer`). `failOpens`
 * makes that many opens fail first, as while the system still lets go of an old link.
 */
function mockPort(
	options: { openError?: Error; printer?: FakePrinter; connect?: () => FakePrinter; failOpens?: number } = {}
) {
	const connect = options.connect ?? (() => new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC }));
	const printers: FakePrinter[] = [];
	const written: Uint8Array[] = [];
	let failOpens = options.failOpens ?? 0;
	let controller!: ReadableStreamDefaultController<Uint8Array>;

	const target = new EventTarget();
	const port = Object.assign(target, {
		readable: null as ReadableStream<Uint8Array> | null,
		writable: null as WritableStream<Uint8Array> | null,
		open: vi.fn(async (_options: { baudRate: number; bufferSize?: number }) => {
			if (options.openError) throw options.openError;
			if (failOpens > 0) {
				failOpens--;
				throw new DOMException('Failed to open serial port.', 'NetworkError');
			}
			const printer = printers.length === 0 && options.printer ? options.printer : connect();
			printers.push(printer);
			let ctl!: ReadableStreamDefaultController<Uint8Array>;
			port.readable = new ReadableStream<Uint8Array>({
				start(c) {
					ctl = c;
				}
			});
			controller = ctl;
			port.writable = new WritableStream<Uint8Array>({
				async write(chunk) {
					written.push(chunk.slice());
					await printer.send(chunk.slice() as Uint8Array<ArrayBuffer>);
				}
			});
			printer.start(
				(chunk) => ctl.enqueue(chunk.slice()),
				() => {}
			);
		}),
		close: vi.fn(async () => {
			port.readable = null;
			port.writable = null;
		}),
		getInfo: () => ({ bluetoothServiceClassId: BLUETOOTH.sppServiceClassId })
	});

	/** The link drops: the stream errors and the port has no readable any more. */
	const drop = () => {
		port.readable = null;
		controller.error(new DOMException('The device has been lost.', 'NetworkError'));
	};

	return { port, serialPort: port as unknown as SerialPortLike, printers, written, drop };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

afterEach(() => {
	vi.unstubAllGlobals();
});

describe('Web Serial detection and the port chooser', () => {
	it('detects navigator.serial', () => {
		vi.stubGlobal('navigator', {});
		expect(isWebSerialSupported()).toBe(false);
		vi.stubGlobal('navigator', { serial: new EventTarget() });
		expect(isWebSerialSupported()).toBe(true);
	});

	it('asks the user for a Serial Port Profile port, and nothing else', async () => {
		const requestPort = vi.fn(async () => ({}));
		vi.stubGlobal('navigator', { serial: { requestPort } });
		await requestBluetoothPort();
		expect(requestPort).toHaveBeenCalledExactlyOnceWith({
			filters: [{ bluetoothServiceClassId: '00001101-0000-1000-8000-00805f9b34fb' }],
			allowedBluetoothServiceClassIds: ['00001101-0000-1000-8000-00805f9b34fb']
		});
	});

	it('shows the chooser unfiltered when the browser rejects Bluetooth filters', async () => {
		const port = {};
		const requestPort = vi
			.fn()
			.mockRejectedValueOnce(new TypeError("Failed to execute 'requestPort': filter is empty."))
			.mockResolvedValueOnce(port);
		vi.stubGlobal('navigator', { serial: { requestPort } });
		await expect(requestBluetoothPort()).resolves.toBe(port);
		expect(requestPort).toHaveBeenCalledTimes(2);
		expect(requestPort).toHaveBeenLastCalledWith();
	});

	it('does not reopen the chooser after the user closed it', async () => {
		const requestPort = vi.fn(async () => {
			throw new DOMException('No port selected by the user.', 'NotFoundError');
		});
		vi.stubGlobal('navigator', { serial: { requestPort } });
		await expect(requestBluetoothPort()).rejects.toMatchObject({ name: 'NotFoundError' });
		expect(requestPort).toHaveBeenCalledTimes(1);
	});

	it('rejects cleanly without Web Serial', async () => {
		vi.stubGlobal('navigator', {});
		await expect(requestBluetoothPort()).rejects.toMatchObject({ code: 'transport' });
	});
});

describe('ports the site may already use', () => {
	const portWith = (bluetoothServiceClassId: string) => ({ getInfo: () => ({ bluetoothServiceClassId }) });
	// What Chrome 158 on Android listed after the user picked the printer's serial port once:
	// every port of the printer, its Apple accessory record and the WeChat one included.
	const accessory = portWith('00000000-deca-fade-deca-deafdecacaff');
	const spp = portWith('00001101-0000-1000-8000-00805f9b34fb');
	const printerPorts = [accessory, portWith('e5b152ed-6b46-09e9-4678-665e9a972cbc'), spp];

	it("finds the printer's serial port and its accessory port among them", async () => {
		vi.stubGlobal('navigator', { serial: { getPorts: async () => printerPorts } });
		await expect(grantedBluetoothPort()).resolves.toBe(spp);
		await expect(grantedAccessoryPort()).resolves.toBe(accessory);
	});

	it('takes an accessory port only when there is exactly one, and its id in any case', async () => {
		const upper = portWith('00000000-DECA-FADE-DECA-DEAFDECACAFF');
		vi.stubGlobal('navigator', { serial: { getPorts: async () => [upper, spp] } });
		await expect(grantedAccessoryPort()).resolves.toBe(upper);
		vi.stubGlobal('navigator', { serial: { getPorts: async () => [accessory, upper] } });
		await expect(grantedAccessoryPort()).resolves.toBeNull();
		vi.stubGlobal('navigator', { serial: { getPorts: async () => [spp] } });
		await expect(grantedAccessoryPort()).resolves.toBeNull();
		vi.stubGlobal('navigator', {});
		await expect(grantedAccessoryPort()).resolves.toBeNull();
	});
});

describe('WebSerialTransport', () => {
	it('opens the port with the configured baud rate and buffer, and writes nothing', async () => {
		const { port, serialPort, written } = mockPort();
		await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		expect(port.open).toHaveBeenCalledExactlyOnceWith({
			baudRate: BLUETOOTH.baudRate,
			bufferSize: BLUETOOTH.readBufferSize
		});
		expect(written).toEqual([]);
	});

	it('reports an open failure as such, and says nothing was sent', async () => {
		const { serialPort, written } = mockPort({
			openError: new DOMException('Failed to open serial port.', 'NetworkError')
		});
		const error = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC).catch((e: unknown) => e);
		expect(isPrinterError(error, 'transport')).toBe(true);
		expect((error as Error).message).toMatch(/NetworkError: Failed to open serial port.*Nothing was sent/);
		expect(written).toEqual([]);
	});

	it('refuses a malformed address before opening anything', async () => {
		const { port, serialPort } = mockPort();
		await expect(WebSerialTransport.open(serialPort, 'not a mac')).rejects.toThrow(RangeError);
		expect(port.open).not.toHaveBeenCalled();
	});

	it('runs every write through the Bluetooth floor before touching the port', async () => {
		const { serialPort, written } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		transport.start(() => {}, () => {});
		const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
		await expect(transport.send(encodeJsonCommand('mixed_status', {}, 1))).rejects.toMatchObject({
			code: 'forbidden'
		});
		await expect(
			transport.send(buildLegacyJsonFrame('{"method":"factory_reset","params":{},"id":1}', key))
		).rejects.toMatchObject({ code: 'forbidden' });
		expect(written).toEqual([]);

		await transport.send(buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', key));
		expect(written).toHaveLength(1);
	});

	it('opens without an address: plaintext frames pass the floor, legacy ones cannot be checked and do not', async () => {
		const { port, serialPort, written } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, null);
		expect(port.open).toHaveBeenCalledTimes(1);
		transport.start(() => {}, () => {});
		const key = deriveLegacyKey(TEST_BLUETOOTH_MAC);
		await expect(
			transport.send(buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', key))
		).rejects.toMatchObject({ code: 'forbidden' });
		await expect(
			transport.send(buildPlainJsonFrame('{"method":"factory_reset","params":{},"id":1}', 1))
		).rejects.toMatchObject({ code: 'forbidden' });
		expect(written).toEqual([]);
		await transport.send(buildPlainJsonFrame('{"method":"mixed_status","params":{},"id":1}', 1));
		expect(written).toHaveLength(1);
		await transport.close();
	});

	it('closes cleanly: stops reading, releases the streams, closes the port, reports no error', async () => {
		const { port, serialPort } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		await transport.close();
		expect(port.close).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalledExactlyOnceWith(undefined);
		await expect(
			transport.send(buildLegacyJsonFrame('{"method":"mixed_status","params":{},"id":1}', deriveLegacyKey(TEST_BLUETOOTH_MAC)))
		).rejects.toMatchObject({ code: 'closed' });
		await transport.close(); // twice is fine
		expect(port.close).toHaveBeenCalledTimes(1);
	});

	it('reports a dropped link with an error and releases the port', async () => {
		const { port, serialPort, drop } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		drop();
		await tick();
		await tick();
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onClose.mock.calls[0][0]).toBeInstanceOf(Error);
		expect(port.close).toHaveBeenCalled();
	});

	it("ends on the port's disconnect event", async () => {
		const { port, serialPort } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		port.dispatchEvent(new Event('disconnect'));
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(onClose.mock.calls[0][0]).toBeInstanceOf(Error);
	});
});

describe('the whole Bluetooth stack over Web Serial', () => {
	it('reads mixed_status through the port', async () => {
		const { serialPort, written } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, {
			wire: legacyWireFormat(TEST_BLUETOOTH_MAC),
			timing: { rpcMs: 500 },
			firstId: 1
		});
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(written).toHaveLength(1);
		expect(written[0]).toHaveLength(66);
		await client.close();
	});

	it('reaches a printer added to Mi Home in plaintext, with no address at all', async () => {
		const { serialPort, written } = mockPort({
			connect: () => new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, activated: true })
		});
		const transport = await WebSerialTransport.open(serialPort, null);
		const client = new PrinterClient(transport, { wire: plainWireFormat(), timing: { rpcMs: 500 } });
		await expect(client.getDeviceInfo()).resolves.toEqual({ ...SAMPLE_DEVICE_INFO, mac: TEST_BLUETOOTH_MAC });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(written.map((bytes) => bytes.length)).toEqual([75, 66]);
		await client.close();
	});

	it('after a plaintext refusal, reopens the same port: a fresh link, legacy from its first frame', async () => {
		const { serialPort, port, printers } = mockPort();
		const probe = new PrinterClient(await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC), {
			wire: plainWireFormat(),
			timing: { rpcMs: 500 }
		});
		expect(isNotActivatedRefusal(await probe.getDeviceInfo().catch((e: unknown) => e))).toBe(true);
		await probe.close();
		expect(port.close).toHaveBeenCalledTimes(1);

		const transport = await WebSerialTransport.reopen(serialPort, TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, { wire: legacyWireFormat(TEST_BLUETOOTH_MAC), timing: { rpcMs: 500 } });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(port.open).toHaveBeenCalledTimes(2);
		expect(printers.map((printer) => printer.bluetoothFrames.map((frame) => frame.encryption))).toEqual([[0], [2]]);
		await client.close();
	});

	it('reopening retries an open that fails while the old link is let go, then gives up', async () => {
		const { serialPort, port } = mockPort({ failOpens: 2 });
		const transport = await WebSerialTransport.reopen(serialPort, TEST_BLUETOOTH_MAC, { retryMs: 5 });
		expect(port.open).toHaveBeenCalledTimes(3);
		await transport.close();

		const stuck = mockPort({ failOpens: 1000 });
		const error = await WebSerialTransport.reopen(stuck.serialPort, TEST_BLUETOOTH_MAC, { timeoutMs: 50, retryMs: 5 }).catch(
			(e: unknown) => e
		);
		expect(isPrinterError(error, 'transport')).toBe(true);
		expect(stuck.port.open.mock.calls.length).toBeGreaterThan(1);
	});

	it('by default keeps trying for 6 s: seen live, the port took 3.5 s to open again after the accessory channel', async () => {
		vi.useFakeTimers();
		try {
			// 12 failures 300 ms apart: the 13th open, 3.6 s in, works.
			const slow = mockPort({ failOpens: 12 });
			const pending = WebSerialTransport.reopen(slow.serialPort, TEST_BLUETOOTH_MAC);
			await vi.advanceTimersByTimeAsync(4000);
			const transport = await pending;
			expect(slow.port.open).toHaveBeenCalledTimes(13);
			await transport.close();

			const stuck = mockPort({ failOpens: 1000 });
			const failed = WebSerialTransport.reopen(stuck.serialPort, TEST_BLUETOOTH_MAC).catch((e: unknown) => e);
			await vi.advanceTimersByTimeAsync(6500);
			expect(isPrinterError(await failed, 'transport')).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it('loses the connection cleanly when the link drops mid-request', async () => {
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, silentMethods: ['mixed_status'] });
		const { serialPort, drop } = mockPort({ printer });
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const client = new PrinterClient(transport, {
			wire: legacyWireFormat(TEST_BLUETOOTH_MAC),
			timing: { rpcMs: 2000 }
		});
		const onClose = vi.fn();
		client.onClose = onClose;
		const pending = client.getStatus();
		await tick();
		drop();
		await expect(pending).rejects.toMatchObject({ code: 'closed' });
		expect(onClose).toHaveBeenCalledTimes(1);
		expect(client.closed).toBe(true);
	});
});

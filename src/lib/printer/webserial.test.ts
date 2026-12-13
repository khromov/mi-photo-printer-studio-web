/**
 * WebSerialTransport against a mock SerialPort built from real ReadableStream/WritableStream
 * objects (nothing here can reach a real port). The streams are wired to the fake printer in
 * Bluetooth mode, so the last tests run the whole stack: client → wire format → guard → port
 * writer / port reader → frame parser → client.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { autoBluetoothWire, legacyWireFormat } from './bluetooth';
import { BLUETOOTH } from './config';
import { isPrinterError } from './errors';
import { deriveLegacyKey, buildLegacyJsonFrame, buildPlainJsonFrame } from './hannto';
import { PrinterClient, encodeJsonCommand } from './protocol';
import { FakePrinter, SAMPLE_DEVICE_INFO, SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from './test-utils';
import {
	WebSerialTransport,
	isWebSerialSupported,
	requestBluetoothPort,
	type SerialPortLike
} from './webserial';

function mockPort(options: { openError?: Error; printer?: FakePrinter } = {}) {
	const printer = options.printer ?? new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC });
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const written: Uint8Array[] = [];
	const readable = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		}
	});
	const writable = new WritableStream<Uint8Array>({
		async write(chunk) {
			written.push(chunk.slice());
			await printer.send(chunk.slice() as Uint8Array<ArrayBuffer>);
		}
	});
	printer.start(
		(chunk) => controller.enqueue(chunk.slice()),
		() => {}
	);

	const target = new EventTarget();
	const port = Object.assign(target, {
		readable: null as ReadableStream<Uint8Array> | null,
		writable: null as WritableStream<Uint8Array> | null,
		open: vi.fn(async (_options: { baudRate: number; bufferSize?: number }) => {
			if (options.openError) throw options.openError;
			port.readable = readable;
			port.writable = writable;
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

	return { port, serialPort: port as unknown as SerialPortLike, printer, written, drop };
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
		const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, activated: true });
		const { serialPort, written } = mockPort({ printer });
		const transport = await WebSerialTransport.open(serialPort, null);
		const wire = autoBluetoothWire();
		const client = new PrinterClient(transport, { wire, timing: { rpcMs: 500 } });
		await expect(client.getDeviceInfo()).resolves.toEqual({ ...SAMPLE_DEVICE_INFO, mac: TEST_BLUETOOTH_MAC });
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(wire.path).toBe('plain');
		expect(written.map((bytes) => bytes.length)).toEqual([75, 66]);
		await client.close();
	});

	it('switches a printer not added to Mi Home to legacy on the same open port', async () => {
		const { serialPort, port } = mockPort();
		const transport = await WebSerialTransport.open(serialPort, TEST_BLUETOOTH_MAC);
		const wire = autoBluetoothWire();
		const client = new PrinterClient(transport, { wire, timing: { rpcMs: 500 } });
		await expect(client.getDeviceInfo()).rejects.toMatchObject({ code: 'rpc', message: /-8201/ });
		wire.useLegacy(TEST_BLUETOOTH_MAC);
		await expect(client.getStatus()).resolves.toEqual(SAMPLE_STATUS);
		expect(port.open).toHaveBeenCalledTimes(1);
		await client.close();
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

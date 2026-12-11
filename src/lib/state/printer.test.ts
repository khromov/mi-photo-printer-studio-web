/**
 * How "Connect over Bluetooth" picks a route: the printer's serial port first where that can
 * work, the local bridge when it does not, and bridge instructions only when the bridge was
 * needed and is not running. Web Serial and the bridge are mocked; behind whichever route
 * "works" sits the fake printer speaking type-2 frames.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterError } from '../printer/errors';
import { FakePrinter, SAMPLE_STATUS, TEST_BLUETOOTH_MAC } from '../printer/test-utils';

const serial = vi.hoisted(() => ({
	granted: null as unknown,
	request: vi.fn(),
	open: vi.fn()
}));
const bridge = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock('../printer/webserial', () => ({
	isWebSerialSupported: () => true,
	grantedBluetoothPort: async () => serial.granted,
	requestBluetoothPort: serial.request,
	WebSerialTransport: { open: serial.open }
}));

vi.mock('../printer/local-bridge', () => ({
	BridgeSession: { connect: bridge.connect }
}));

const { Printer } = await import('./printer.svelte');

const PAIRED = { name: 'Xiaomi...Photo Printer 1S-B146', address: TEST_BLUETOOTH_MAC };

/** A bridge session whose printer is the fake one. */
function runningBridge(printers = [PAIRED]) {
	const session = {
		list: vi.fn(async () => printers),
		open: vi.fn(async () => new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC })),
		close: vi.fn()
	};
	bridge.connect.mockResolvedValue(session);
	return session;
}

function bridgeNotRunning() {
	bridge.connect.mockRejectedValue(new PrinterError('transport', 'not running'));
}

function printerOn(options: { mac?: boolean; address?: string } = {}) {
	const printer = new Printer();
	printer.bluetoothSupported = true;
	printer.bridgeSupported = true;
	printer.isMac = options.mac ?? false;
	printer.bluetoothMac = options.address ?? TEST_BLUETOOTH_MAC;
	return printer;
}

let current: InstanceType<typeof Printer> | null = null;

beforeEach(() => {
	serial.granted = null;
	serial.request.mockReset().mockResolvedValue({ getInfo: () => ({}) });
	serial.open.mockReset();
	bridge.connect.mockReset();
});

afterEach(async () => {
	await current?.disconnect();
	current = null;
});

describe('Connect over Bluetooth', () => {
	it('uses the serial port directly when it works, and never asks the bridge', async () => {
		current = printerOn();
		serial.open.mockResolvedValue(new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC }));
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.link).toBe('bluetooth');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(serial.open).toHaveBeenCalledWith(expect.anything(), TEST_BLUETOOTH_MAC);
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bridgeHelp).toBe(false);
	});

	it('reuses a port the browser already allowed, without the chooser', async () => {
		current = printerOn();
		serial.granted = { getInfo: () => ({}) };
		serial.open.mockResolvedValue(new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC }));
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
	});

	it('falls back to the bridge when the port will not open, and remembers the paired address', async () => {
		current = printerOn({ address: '02:11:22:33:44:55' }); // a wrong, typed address
		serial.open.mockRejectedValue(
			new PrinterError('transport', "The browser could not open the printer's Bluetooth serial port. Nothing was sent.")
		);
		const session = runningBridge();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(session.open).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bridgeHelp).toBe(false);
		expect(current.log.some((entry) => /did not work.*Trying the bridge/.test(entry.text))).toBe(true);
	});

	it('falls back to the bridge when the port opens but the printer never answers on it', async () => {
		current = printerOn();
		// Wrong channel behind the port: nothing comes back.
		serial.open.mockResolvedValue(
			new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, silentMethods: ['mixed_status'] })
		);
		runningBridge();
		await current.connectBluetooth();
		expect(bridge.connect).toHaveBeenCalled();
		expect(current.connection).toBe('connected');
	}, 15000);

	it('explains the bridge only when the direct route failed and the bridge is not running', async () => {
		current = printerOn();
		serial.open.mockRejectedValue(new PrinterError('transport', 'Could not open the port. Nothing was sent.'));
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toMatch(/^Could not connect directly\. Could not open the port/);
	});

	it('on a phone (no bridge possible) shows why the direct route failed, never bridge help', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serial.open.mockRejectedValue(new PrinterError('transport', 'Could not open the port. Nothing was sent.'));
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bridgeHelp).toBe(false);
		expect(current.message).toMatch(/Could not open the port.*picked the printer in the list/);
		const note = current.log.find((entry) => /did not work/.test(entry.text));
		expect(note?.text).not.toMatch(/bridge/);
	});

	it('forgets a port that did not work, so a wrong pick does not stick', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		const wrongDevice = { getInfo: () => ({}), forget: vi.fn(async () => {}) };
		serial.granted = wrongDevice;
		serial.open.mockRejectedValue(new PrinterError('transport', 'Could not open the port. Nothing was sent.'));
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(wrongDevice.forget).toHaveBeenCalledTimes(1);
	});

	it('on macOS goes straight to the bridge: no chooser, no address needed', async () => {
		current = printerOn({ mac: true, address: '' });
		runningBridge();
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(serial.open).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('on macOS with no bridge running, shows the instructions and no error', async () => {
		current = printerOn({ mac: true });
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toBeNull();
	});

	it('with no address, goes to the bridge, which knows the address from the pairing', async () => {
		current = printerOn({ address: '' });
		runningBridge();
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('with no address and no bridge running, asks for the address and explains the bridge', async () => {
		current = printerOn({ address: '' });
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toMatch(/Bluetooth address to connect directly/);
	});

	it('on a phone (no bridge possible), asks for the address before trying the serial port', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		await current.connectBluetooth();
		expect(current.message).toMatch(/Bluetooth address first/);
		expect(serial.request).not.toHaveBeenCalled();
		expect(bridge.connect).not.toHaveBeenCalled();
	});

	it('when the user closes the port chooser, tries the bridge (the printer may not be listed)', async () => {
		current = printerOn();
		serial.request.mockRejectedValue(new DOMException('No port selected by the user.', 'NotFoundError'));
		runningBridge();
		await current.connectBluetooth();
		expect(serial.open).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
	});

	it('when the user closes the port chooser and no bridge runs, explains the bridge without an error', async () => {
		current = printerOn();
		serial.request.mockRejectedValue(new DOMException('No port selected by the user.', 'NotFoundError'));
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toBeNull();
	});

	it('on a phone, does nothing more when the user closes the port chooser', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serial.request.mockRejectedValue(new DOMException('No port selected by the user.', 'NotFoundError'));
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toBeNull();
		expect(bridge.connect).not.toHaveBeenCalled();
	});

	it('lets the user pick when several printers are paired', async () => {
		current = printerOn({ mac: true });
		const second = { name: 'Xiaomi...Photo Printer 1S-0002', address: '02:00:00:00:00:02' };
		const session = runningBridge([second, PAIRED]);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.bluetoothChoices).toEqual([second, PAIRED]);
		await current.chooseBluetoothPrinter(PAIRED);
		expect(session.open).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothChoices).toBeNull();
		expect(current.connection).toBe('connected');
	});
});

/**
 * How "Connect over Bluetooth" picks a route and a path: the printer's serial port first where
 * that can work (no address needed), the local bridge when it does not, and bridge
 * instructions only when the bridge was needed and is not running; then plaintext for a
 * printer added to Mi Home, legacy for one that was not (with the address, or a request for
 * it). Web Serial and the bridge are mocked; behind whichever route "works" sits the fake
 * printer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrinterError } from '../printer/errors';
import { ENCRYPTION } from '../printer/hannto';
import { FakePrinter, SAMPLE_STATUS, TEST_BLUETOOTH_MAC, type FakePrinterOptions } from '../printer/test-utils';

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

const { ADDRESS_NEEDED, Printer } = await import('./printer.svelte');

const PAIRED = { name: 'Xiaomi...Photo Printer 1S-B146', address: TEST_BLUETOOTH_MAC };
/** Another made-up, locally administered address: a wrong one for the test printer. */
const OTHER_MAC = '02:11:22:33:44:55';

/** The test printer: not added to Mi Home unless `activated`. */
function fakePrinter(options: FakePrinterOptions = {}) {
	return new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, ...options });
}

/**
 * A bridge session whose printer is the fake one. `plaintext`: the bridge is 0.2.0 or later.
 * `opened` collects the printers it opened.
 */
function runningBridge(
	printers = [PAIRED],
	options: { plaintext?: boolean; version?: string; printer?: FakePrinterOptions } = {}
) {
	const opened: FakePrinter[] = [];
	const session = {
		version: options.version ?? '0.2.0',
		plaintext: options.plaintext ?? true,
		opened,
		list: vi.fn(async () => printers),
		open: vi.fn(async () => {
			const printer = fakePrinter(options.printer);
			opened.push(printer);
			return printer;
		}),
		close: vi.fn()
	};
	bridge.connect.mockResolvedValue(session);
	return session;
}

function bridgeNotRunning() {
	bridge.connect.mockRejectedValue(new PrinterError('transport', 'not running'));
}

/** A port the chooser returns; `forget` is a spy. */
function serialPort() {
	return { getInfo: () => ({}), forget: vi.fn(async () => {}) };
}

/** Short request timeouts, so the silent printers below fail fast. */
const FAST = { rpcMs: 300 };

/** Where the app remembers the address (printer.svelte.ts). */
const MAC_STORAGE_KEY = 'pocket-print.bluetooth-address';

/** An in-memory localStorage holding `initial`; returns its contents. */
function rememberedStorage(initial: Record<string, string> = {}) {
	const items = new Map(Object.entries(initial));
	vi.stubGlobal('localStorage', {
		getItem: (key: string) => items.get(key) ?? null,
		setItem: (key: string, value: string) => void items.set(key, String(value)),
		removeItem: (key: string) => void items.delete(key)
	});
	return items;
}

function printerOn(options: { mac?: boolean; address?: string } = {}) {
	const printer = new Printer({ timing: FAST });
	printer.bluetoothSupported = true;
	printer.bridgeSupported = true;
	printer.isMac = options.mac ?? false;
	printer.bluetoothMac = options.address ?? TEST_BLUETOOTH_MAC;
	return printer;
}

const encryptions = (printer: FakePrinter) => printer.bluetoothFrames.map((frame) => frame.encryption);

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
	vi.unstubAllGlobals();
});

describe('Connect over Bluetooth', () => {
	it('uses the serial port directly when it works, and never asks the bridge', async () => {
		current = printerOn();
		serial.open.mockResolvedValue(fakePrinter());
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.link).toBe('bluetooth');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(serial.open).toHaveBeenCalledWith(expect.anything(), TEST_BLUETOOTH_MAC);
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bridgeHelp).toBe(false);
	});

	it('reuses a port the browser already allowed, without the chooser', async () => {
		current = printerOn();
		serial.granted = { getInfo: () => ({}) };
		serial.open.mockResolvedValue(fakePrinter());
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
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		// Wrong device behind the port: nothing comes back, not even to the plaintext probe.
		serial.open.mockResolvedValue(fakePrinter({ activated: true, silentMethods: ['get_prop', 'mixed_status'] }));
		runningBridge();
		await current.connectBluetooth();
		expect(bridge.connect).toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(port.forget).toHaveBeenCalledTimes(1);
	});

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

	it('with no address, still tries the serial port: a printer added to Mi Home connects in plaintext', async () => {
		current = printerOn({ address: '' });
		const printer = fakePrinter({ activated: true });
		serial.open.mockResolvedValue(printer);
		await current.connectBluetooth();
		expect(serial.open).toHaveBeenCalledWith(expect.anything(), null);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('plain');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(encryptions(printer).every((type) => type === ENCRYPTION.none)).toBe(true);
		expect(bridge.connect).not.toHaveBeenCalled();
		// The printer named its own address: a later legacy connection has it.
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.addressNeeded).toBe(false);
	});

	it('not added to Mi Home and no address known: stops, asks for it, and keeps the port for the next press', async () => {
		current = printerOn({ address: '' });
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const first = fakePrinter();
		serial.open.mockResolvedValue(first);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(current.message).toMatch(/Mi Home/);
		expect(current.bridgeHelp).toBe(false);
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(port.forget).not.toHaveBeenCalled();
		expect(first.closed).toBe(true);
		// One plaintext probe, nothing else.
		expect(encryptions(first)).toEqual([ENCRYPTION.none]);

		// The user types the address and presses connect again: the browser already allowed the port.
		current.bluetoothMac = TEST_BLUETOOTH_MAC.toLowerCase();
		serial.granted = port;
		const second = fakePrinter();
		serial.open.mockResolvedValue(second);
		await current.connectBluetooth();
		expect(serial.request).toHaveBeenCalledTimes(1);
		expect(serial.open).toHaveBeenLastCalledWith(port, TEST_BLUETOOTH_MAC);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toBeNull();
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('on a phone (no bridge possible), the same: the chooser once, then the address', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		serial.open.mockResolvedValue(fakePrinter());
		await current.connectBluetooth();
		expect(serial.request).toHaveBeenCalledTimes(1);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(current.addressNeeded).toBe(true);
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

describe('the Bluetooth path', () => {
	it('uses plaintext on a printer added to Mi Home even with an address remembered, and keeps that address', async () => {
		// A remembered address was proven by a connection; device_info's is only very likely right.
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: OTHER_MAC });
		current = printerOn({ address: OTHER_MAC });
		const printer = fakePrinter({ activated: true });
		serial.open.mockResolvedValue(printer);
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('plain');
		expect(encryptions(printer).every((type) => type === ENCRYPTION.none)).toBe(true);
		expect(current.info?.mac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(OTHER_MAC);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(OTHER_MAC);
	});

	it("with nothing remembered, takes the address the printer reports in plaintext, for a later legacy connection", async () => {
		const stored = rememberedStorage();
		current = printerOn({ address: '' });
		serial.open.mockResolvedValue(fakePrinter({ activated: true }));
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('plain');
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('a working legacy connection replaces the remembered address', async () => {
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: OTHER_MAC });
		current = printerOn({ address: TEST_BLUETOOTH_MAC }); // typed after the app asked for it
		serial.open.mockResolvedValue(fakePrinter());
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('legacy');
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
	});

	it('switches the same link to legacy when the printer is not added to Mi Home and the address is known', async () => {
		current = printerOn();
		const printer = fakePrinter();
		serial.open.mockResolvedValue(printer);
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(serial.open).toHaveBeenCalledTimes(1);
		const [probe, ...rest] = encryptions(printer);
		expect(probe).toBe(ENCRYPTION.none);
		expect(rest.length).toBeGreaterThan(0);
		expect(rest.every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.log.some((entry) => /refused plaintext \(-8201\).*Mi Home.*legacy/.test(entry.text))).toBe(true);
	});

	it('with a wrong address for a printer not added to Mi Home: keeps the port, shows the field, tries the bridge', async () => {
		current = printerOn({ address: OTHER_MAC });
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		serial.open.mockResolvedValue(fakePrinter());
		const session = runningBridge();
		await current.connectBluetooth();
		// It was the printer: its port stays allowed.
		expect(port.forget).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('legacy');
		expect(session.open).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('with a wrong address on a phone: says to check it and shows the field', async () => {
		current = printerOn({ address: OTHER_MAC });
		current.bridgeSupported = false;
		serial.open.mockResolvedValue(fakePrinter());
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toMatch(/Check the Bluetooth address/);
		expect(current.message).not.toMatch(/picked the printer in the list/);
	});

	it('an activated printer that answers the probe and then goes quiet: keeps the port, no address asked', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		serial.open.mockResolvedValue(fakePrinter({ activated: true, silentMethods: ['mixed_status'] }));
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toMatch(/did not answer over Bluetooth/);
		expect(current.message).not.toMatch(/picked the printer in the list/);
		expect(port.forget).not.toHaveBeenCalled();
	});

	it('through a 0.2.0 bridge: plaintext for a printer added to Mi Home', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('plain');
		expect(encryptions(session.opened[0]).every((type) => type === ENCRYPTION.none)).toBe(true);
	});

	it('through a 0.2.0 bridge: legacy with the paired address for a printer not added to Mi Home', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(encryptions(session.opened[0])[0]).toBe(ENCRYPTION.none);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('through an older bridge (0.1.x, whose floor refuses plaintext): legacy only, not one plaintext frame', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge([PAIRED], { plaintext: false, version: '0.1.2', printer: { activated: true } });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		const types = encryptions(session.opened[0]);
		expect(types.length).toBeGreaterThan(0);
		expect(types.every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.log.some((entry) => /bridge 0\.1\.2.*only the legacy path/.test(entry.text))).toBe(true);
	});
});

describe('a printer not added to Mi Home that answers plaintext some other way', () => {
	// Only the readable -8201 has been seen live. These cover the other ways such a printer
	// might answer the probe, now that one can no longer be tried.
	for (const refusal of ['rc4', 'silent'] as const) {
		const answer = refusal === 'rc4' ? 'an encrypted -8201' : 'silence';

		it(`direct route, address known: ${answer} still leads to legacy on the same link`, async () => {
			current = printerOn();
			const printer = fakePrinter({ plaintextRefusal: refusal });
			serial.open.mockResolvedValue(printer);
			await current.connectBluetooth();
			expect(current.connection).toBe('connected');
			expect(current.bluetoothRoute).toBe('direct');
			expect(current.bluetoothPath).toBe('legacy');
			expect(serial.open).toHaveBeenCalledTimes(1);
			const [probe, ...rest] = encryptions(printer);
			expect(probe).toBe(ENCRYPTION.none);
			expect(rest.length).toBeGreaterThan(0);
			expect(rest.every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
			const note = refusal === 'rc4' ? /refused plaintext \(-8201\)/ : /plaintext probe did not work.*No reply/;
			expect(current.log.some((entry) => note.test(entry.text) && /legacy path/.test(entry.text))).toBe(true);
		});

		it(`bridge route (the address comes from the pairing): ${answer} still leads to legacy`, async () => {
			current = printerOn({ mac: true, address: '' });
			const session = runningBridge([PAIRED], { printer: { plaintextRefusal: refusal } });
			await current.connectBluetooth();
			expect(current.connection).toBe('connected');
			expect(current.bluetoothPath).toBe('legacy');
			expect(session.open).toHaveBeenCalledTimes(1);
			expect(encryptions(session.opened[0]).slice(1).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		});

		it(`direct route, no address: ${answer} is a port that did not work, as before`, async () => {
			current = printerOn({ address: '' });
			current.bridgeSupported = false;
			const port = serialPort();
			serial.request.mockResolvedValue(port);
			serial.open.mockResolvedValue(fakePrinter({ plaintextRefusal: refusal }));
			await current.connectBluetooth();
			expect(current.connection).toBe('disconnected');
			expect(current.addressNeeded).toBe(false);
			expect(current.message).toMatch(/did not answer over Bluetooth.*picked the printer in the list/);
			expect(port.forget).toHaveBeenCalledTimes(1);
		});

		it(`direct route, no address, bridge running: ${answer} falls back to the bridge, as before`, async () => {
			current = printerOn({ address: '' });
			serial.open.mockResolvedValue(fakePrinter({ plaintextRefusal: refusal }));
			const session = runningBridge([PAIRED], { printer: { plaintextRefusal: refusal } });
			await current.connectBluetooth();
			expect(current.connection).toBe('connected');
			expect(current.bluetoothRoute).toBe('bridge');
			expect(current.bluetoothPath).toBe('legacy');
			expect(session.open).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		});
	}

	it('a link that closes during the probe fails the connection, even with the address known', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		const printer = fakePrinter({ plaintextRefusal: 'silent' });
		const send = printer.send.bind(printer);
		printer.send = async (data) => {
			await send(data);
			printer.unplug();
		};
		serial.open.mockResolvedValue(printer);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(encryptions(printer)).toEqual([ENCRYPTION.none]);
		expect(current.log.some((entry) => /legacy path/.test(entry.text))).toBe(false);
	});
});

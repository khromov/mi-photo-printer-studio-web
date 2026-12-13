/**
 * How "Connect over Bluetooth" picks a route and a path: the printer's serial port first where
 * that can work (no address needed), the local bridge when it does not, and bridge
 * instructions only when the bridge was needed and is not running; then plaintext for a
 * printer added to Mi Home, legacy for one that was not (on a fresh link, with the address, or
 * a request for it). Web Serial and the bridge are mocked; behind whichever route "works" sits
 * the fake printer, one instance per link, locking each link to the mode of its first frame.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PairedPrinter } from '../printer/bridge-protocol';
import { PrinterError } from '../printer/errors';
import { ENCRYPTION, buildPlainJsonFrame } from '../printer/hannto';
import { FakePrinter, SAMPLE_STATUS, TEST_BLUETOOTH_MAC, type FakePrinterOptions } from '../printer/test-utils';

const serial = vi.hoisted(() => ({
	granted: null as unknown,
	request: vi.fn(),
	open: vi.fn(),
	reopen: vi.fn()
}));
const bridge = vi.hoisted(() => ({ connect: vi.fn() }));

vi.mock('../printer/webserial', () => ({
	isWebSerialSupported: () => true,
	grantedBluetoothPort: async () => serial.granted,
	requestBluetoothPort: serial.request,
	WebSerialTransport: { open: serial.open, reopen: serial.reopen }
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

/** Every open of the serial port is a new link to the test printer; returns them, in order. */
function serialLinks(options: FakePrinterOptions = {}) {
	const links: FakePrinter[] = [];
	serial.open.mockImplementation(async () => {
		const printer = fakePrinter(options);
		links.push(printer);
		return printer;
	});
	return links;
}

interface MockSession {
	version: string;
	plaintext: boolean;
	/** Every link opened, through this session or a later one from `reopen`. */
	opened: FakePrinter[];
	list: Mock<() => Promise<PairedPrinter[]>>;
	open: Mock<(address: string) => Promise<FakePrinter>>;
	reopen: Mock<(address: string) => Promise<{ session: MockSession; transport: FakePrinter }>>;
	close: Mock<() => void>;
}

/**
 * A bridge session whose printer is the fake one, a new instance per link. `plaintext`: the
 * bridge is 0.2.0 or later. `reopen` closes the session and opens through a new one.
 */
function runningBridge(
	printers = [PAIRED],
	options: { plaintext?: boolean; version?: string; printer?: FakePrinterOptions } = {}
): MockSession {
	const opened: FakePrinter[] = [];
	const session = (): MockSession => {
		const self: MockSession = {
			version: options.version ?? '0.2.0',
			plaintext: options.plaintext ?? true,
			opened,
			list: vi.fn(async () => printers),
			open: vi.fn(async () => {
				const printer = fakePrinter(options.printer);
				opened.push(printer);
				return printer;
			}),
			reopen: vi.fn(async (address: string) => {
				self.close();
				const next = session();
				return { session: next, transport: await next.open(address) };
			}),
			close: vi.fn()
		};
		return self;
	};
	const first = session();
	bridge.connect.mockResolvedValue(first);
	return first;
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
	serial.reopen.mockReset().mockImplementation((port: unknown, mac: unknown) => serial.open(port, mac));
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
		serialLinks();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.link).toBe('bluetooth');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(serial.open).toHaveBeenCalledWith(expect.anything(), TEST_BLUETOOTH_MAC);
		expect(serial.reopen).toHaveBeenCalledWith(expect.anything(), TEST_BLUETOOTH_MAC);
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bridgeHelp).toBe(false);
	});

	it('reuses a port the browser already allowed, without the chooser', async () => {
		current = printerOn();
		serial.granted = { getInfo: () => ({}) };
		serialLinks();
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
		serialLinks({ activated: true, silentMethods: ['get_prop', 'mixed_status'] });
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
		const links = serialLinks({ activated: true });
		await current.connectBluetooth();
		const [printer] = links;
		expect(links).toHaveLength(1);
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
		const links = serialLinks();
		await current.connectBluetooth();
		const [first] = links;
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(current.message).toMatch(/Mi Home/);
		expect(current.bridgeHelp).toBe(false);
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(port.forget).not.toHaveBeenCalled();
		expect(first.closed).toBe(true);
		// One link, one plaintext probe, nothing else.
		expect(links).toHaveLength(1);
		expect(encryptions(first)).toEqual([ENCRYPTION.none]);

		// The user types the address and presses connect again: the browser already allowed the port.
		current.bluetoothMac = TEST_BLUETOOTH_MAC.toLowerCase();
		serial.granted = port;
		await current.connectBluetooth();
		expect(serial.request).toHaveBeenCalledTimes(1);
		expect(serial.reopen).toHaveBeenCalledWith(port, TEST_BLUETOOTH_MAC);
		// The probe on a link of its own, then legacy on a fresh one.
		expect(links.slice(1).map(encryptions)).toEqual([[ENCRYPTION.none], expect.arrayContaining([ENCRYPTION.legacyRc4])]);
		expect(encryptions(links[2]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toBeNull();
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('on a phone (no bridge possible), the same: the chooser once, then the address', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		serialLinks();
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
		// A remembered address was proven by a connection: device_info's never replaces it.
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: OTHER_MAC });
		current = printerOn({ address: OTHER_MAC });
		const links = serialLinks({ activated: true });
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('plain');
		expect(links).toHaveLength(1);
		expect(encryptions(links[0]).every((type) => type === ENCRYPTION.none)).toBe(true);
		expect(current.info?.mac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(OTHER_MAC);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(OTHER_MAC);
	});

	it("with nothing remembered, takes the address the printer reports in plaintext, for a later legacy connection", async () => {
		const stored = rememberedStorage();
		current = printerOn({ address: '' });
		serialLinks({ activated: true });
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('plain');
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('a working legacy connection replaces the remembered address', async () => {
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: OTHER_MAC });
		current = printerOn({ address: TEST_BLUETOOTH_MAC }); // typed after the app asked for it
		serialLinks();
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('legacy');
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
	});

	it('not added to Mi Home, address known: closes the probe link and reconnects for legacy', async () => {
		current = printerOn();
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = serialLinks();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		// Two links to the same port, no chooser in between; the first was closed before.
		expect(serial.request).toHaveBeenCalledTimes(1);
		expect(serial.reopen).toHaveBeenCalledWith(port, TEST_BLUETOOTH_MAC);
		expect(links).toHaveLength(2);
		expect(links[0].closed).toBe(true);
		expect(encryptions(links[0])).toEqual([ENCRYPTION.none]);
		expect(encryptions(links[1]).length).toBeGreaterThan(0);
		expect(encryptions(links[1]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(port.forget).not.toHaveBeenCalled();
		expect(current.log.some((entry) => /refused plaintext \(-8201\).*Mi Home.*reconnecting for the legacy path/.test(entry.text))).toBe(true);
	});

	it('the fresh link is what makes it work: legacy on a link that carried plaintext is refused', async () => {
		/** A link the plaintext probe already used, as the old same-link switch had it. */
		const usedLink = async () => {
			const link = fakePrinter();
			await link.send(buildPlainJsonFrame('{"method":"get_prop","params":["device_info"],"id":1}', 1));
			return link;
		};
		// Direct route.
		current = printerOn();
		current.bridgeSupported = false;
		serialLinks();
		serial.reopen.mockImplementation(usedLink);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/rejected mixed_status.*-8201/);

		// Bridge route.
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge();
		session.reopen.mockImplementation(async () => ({ session, transport: await usedLink() }));
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/rejected mixed_status.*-8201/);
	});

	it('with a wrong address for a printer not added to Mi Home: keeps the port, shows the field, tries the bridge', async () => {
		current = printerOn({ address: OTHER_MAC });
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		serialLinks();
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
		serialLinks();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		// The printer refuses a wrong key with -8201, whose advice says to check the address.
		expect(current.message).toMatch(/-8201.*check the address/);
		expect(current.message).not.toMatch(/picked the printer in the list/);
	});

	it('an activated printer that answers the probe and then goes quiet: keeps the port, no address asked', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		serialLinks({ activated: true, silentMethods: ['mixed_status'] });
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
		expect(session.opened).toHaveLength(1);
		expect(session.reopen).not.toHaveBeenCalled();
		expect(encryptions(session.opened[0]).every((type) => type === ENCRYPTION.none)).toBe(true);
	});

	it('through a 0.2.0 bridge: legacy with the paired address for a printer not added to Mi Home', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		// The probe's link, then a fresh one through a new session.
		expect(session.reopen).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		expect(session.opened.map(encryptions)[0]).toEqual([ENCRYPTION.none]);
		expect(encryptions(session.opened[1]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.log.some((entry) => /bridge 0\.2\.0 \(legacy path, on a fresh link\)/.test(entry.text))).toBe(true);
	});

	it('through an older bridge (0.1.x, whose floor refuses plaintext): legacy only, not one plaintext frame', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge([PAIRED], { plaintext: false, version: '0.1.2', printer: { activated: true } });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(session.opened).toHaveLength(1);
		const types = encryptions(session.opened[0]);
		expect(types.length).toBeGreaterThan(0);
		expect(types.every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.log.some((entry) => /bridge 0\.1\.2.*only the legacy path/.test(entry.text))).toBe(true);
	});
});

describe('a probe that gets no answer', () => {
	// Only the -8201 has been seen live; a printer not added to Mi Home that stayed silent would
	// lock the link all the same, so with the address the app reconnects for legacy here too.
	it('direct route, address known: reconnects for legacy', async () => {
		current = printerOn();
		const links = serialLinks({ silentToPlaintext: true });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(links.map(encryptions)[0]).toEqual([ENCRYPTION.none]);
		expect(encryptions(links[1]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(current.log.some((entry) => /plaintext probe did not work.*No reply.*reconnecting/.test(entry.text))).toBe(true);
	});

	it('bridge route (the address comes from the pairing): reconnects for legacy', async () => {
		current = printerOn({ mac: true, address: '' });
		const session = runningBridge([PAIRED], { printer: { silentToPlaintext: true } });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(session.opened).toHaveLength(2);
		expect(encryptions(session.opened[1]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
	});

	it('direct route, no address: a port that did not work, as before', async () => {
		current = printerOn({ address: '' });
		current.bridgeSupported = false;
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = serialLinks({ silentToPlaintext: true });
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toMatch(/did not answer over Bluetooth.*picked the printer in the list/);
		expect(port.forget).toHaveBeenCalledTimes(1);
		expect(links).toHaveLength(1);
	});

	it('direct route, no address, bridge running: falls back to the bridge, as before', async () => {
		current = printerOn({ address: '' });
		serialLinks({ silentToPlaintext: true });
		const session = runningBridge([PAIRED], { printer: { silentToPlaintext: true } });
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('legacy');
		expect(session.open).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
	});

	it('a link that closes during the probe fails the connection, even with the address known', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		const printer = fakePrinter({ silentToPlaintext: true });
		const send = printer.send.bind(printer);
		printer.send = async (data) => {
			await send(data);
			printer.unplug();
		};
		serial.open.mockResolvedValue(printer);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(encryptions(printer)).toEqual([ENCRYPTION.none]);
		expect(serial.reopen).not.toHaveBeenCalled();
	});
});

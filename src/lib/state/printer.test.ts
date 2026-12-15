/**
 * How "Connect over Bluetooth" picks a route and a path: the printer's serial port first where
 * that can work (no address needed), on a Mac in Chromium its Apple accessory channel through
 * iAP2, the local bridge when neither does, and bridge instructions only when the bridge was
 * needed and is not running; then plaintext for a printer added to Mi Home, legacy for one that
 * was not (on a fresh link, with the address, or a request for it). Web Serial, the iAP2
 * transport and the bridge are mocked; behind whichever route "works" sits the fake printer,
 * one instance per link, locking each link to the mode of its first frame. One test runs the
 * real iAP2 transport over a mock port and the fake accessory.
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { PairedPrinter } from '../printer/bridge-protocol';
import { PrinterError } from '../printer/errors';
import { ENCRYPTION, buildPlainJsonFrame } from '../printer/hannto';
import { Iap2Error } from '../printer/iap2-link';
import type { Iap2Timing } from '../printer/iap2-transport';
import {
	FakePrinter,
	SAMPLE_STATUS,
	TEST_BLUETOOTH_MAC,
	fakeAccessoryPort,
	type FakePrinterOptions
} from '../printer/test-utils';

const serial = vi.hoisted(() => ({
	granted: null as unknown,
	/** The printer's Apple accessory port the site may already use (Chrome on Android), or null. */
	accessory: null as unknown,
	/** Runs while the app asks for the granted port (to let something happen meanwhile). */
	onGranted: null as (() => void) | null,
	request: vi.fn(),
	open: vi.fn(),
	reopen: vi.fn()
}));
const bridge = vi.hoisted(() => ({ connect: vi.fn() }));
const iap2 = vi.hoisted(() => ({ open: vi.fn(), readAddress: vi.fn() }));

vi.mock('../printer/webserial', () => ({
	isWebSerialSupported: () => true,
	grantedBluetoothPort: async () => {
		serial.onGranted?.();
		return serial.granted;
	},
	grantedAccessoryPort: async () => serial.accessory,
	requestBluetoothPort: serial.request,
	WebSerialTransport: { open: serial.open, reopen: serial.reopen }
}));

vi.mock('../printer/local-bridge', () => ({
	BridgeSession: { connect: bridge.connect }
}));

vi.mock('../printer/iap2-transport', async (importOriginal) => ({
	...(await importOriginal<typeof import('../printer/iap2-transport')>()),
	Iap2Transport: { open: iap2.open, readAddress: iap2.readAddress }
}));

const { ADDRESS_NEEDED, INVALID_ADDRESS, Printer, addressFromInput } = await import('./printer.svelte');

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
	serial.accessory = null;
	serial.onGranted = null;
	serial.request.mockReset().mockResolvedValue({ getInfo: () => ({}) });
	serial.open.mockReset();
	serial.reopen.mockReset().mockImplementation((port: unknown, mac: unknown) => serial.open(port, mac));
	bridge.connect.mockReset();
	iap2.open.mockReset();
	iap2.readAddress.mockReset();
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

	it('on macOS outside Chromium (Firefox, Safari) goes straight to the bridge: no chooser, no address needed', async () => {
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

/* --------------------------------------------------------- the Mac, iAP2 */

const FAST_IAP2: Partial<Iap2Timing> = {
	detectMs: 80,
	synMs: 80,
	synAckMs: 80,
	controlReplyMs: 150,
	settleMs: 1,
	retransmitMs: 30,
	maxRetransmissions: 3,
	frameGapMs: 1,
	fileFrameIntervalMs: 2,
	closeMs: 100
};

function jpeg(size: number): Uint8Array {
	const data = Uint8Array.from({ length: size }, (_, i) => (i * 31 + 7) & 0xff);
	data.set([0xff, 0xd8, 0xff, 0xe0]);
	return data;
}

/** A Mac in Chrome: the direct route is iAP2 on the printer's accessory channel. */
function macChrome(browserName = 'Chrome') {
	const printer = new Printer({ timing: FAST, iap2Timing: FAST_IAP2 });
	printer.bluetoothSupported = true;
	printer.bridgeSupported = true;
	printer.isMac = true;
	printer.isChromium = true;
	printer.browserName = browserName;
	printer.bluetoothMac = '';
	return printer;
}

/** What Iap2Transport.open gives: a link to the test printer, with the address it named. */
function accessoryLink(options: FakePrinterOptions = {}, address = TEST_BLUETOOTH_MAC) {
	return Object.assign(fakePrinter({ activated: true, ...options }), { address, addressSource: 'identification' as const });
}

/**
 * Every iAP2 open is a link to the test printer (added to Mi Home unless told otherwise), which
 * names `address` in its identification (its own, unless told otherwise).
 */
function accessoryLinks(options: FakePrinterOptions = {}, address = TEST_BLUETOOTH_MAC) {
	const links: FakePrinter[] = [];
	iap2.open.mockImplementation(async () => {
		const printer = accessoryLink(options, address);
		links.push(printer);
		return printer;
	});
	return links;
}

const logged = (printer: InstanceType<typeof Printer>, pattern: RegExp) => printer.log.some((entry) => pattern.test(entry.text));

describe('on a Mac in Chrome or Edge: the accessory channel (iAP2) first', () => {
	it('connects directly on the legacy path, with the address the printer named, without the bridge; prints with channel 16', async () => {
		const stored = rememberedStorage();
		current = macChrome();
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = accessoryLinks();
		await current.connectBluetooth();
		expect(iap2.open).toHaveBeenCalledExactlyOnceWith(port, expect.objectContaining({ timing: FAST_IAP2 }));
		expect(serial.open).not.toHaveBeenCalled();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(current.info?.mac).toBe(TEST_BLUETOOTH_MAC);
		expect(current.connectStep).toBeNull();
		expect(current.notice).toBeNull();
		// Legacy from the very first frame, which is mixed_status: no plaintext probe.
		expect(encryptions(links[0]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(links[0].commands[0].method).toBe('mixed_status');
		expect(logged(current, /connected over Bluetooth directly \(Web Serial, iAP2 .*legacy path/)).toBe(true);
		// The address worked: remembered, as on the other routes.
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);

		await current.print(async () => jpeg(3000));
		expect(current.job.phase).toBe('finished');
		expect(links[0].commands.find((command) => command.method === 'print_job')?.params).toMatchObject({ channel: 16 });
		// The port stays open after a print.
		expect(links[0].closed).toBe(false);
	});

	it('reuses the port the site was already allowed, without the chooser', async () => {
		current = macChrome();
		serial.granted = serialPort();
		accessoryLinks();
		await current.connectBluetooth();
		expect(serial.request).not.toHaveBeenCalled();
		expect(iap2.open).toHaveBeenCalledWith(serial.granted, expect.anything());
		expect(current.connection).toBe('connected');
	});

	it('says what it is doing while the (slow) direct attempt runs', async () => {
		current = macChrome();
		const seen: (string | null)[] = [];
		iap2.open.mockImplementation(async (_port: unknown, options: { onStep: (step: string) => void }) => {
			seen.push(current?.connectStep ?? null);
			options.onStep('retrying');
			seen.push(current?.connectStep ?? null);
			options.onStep('linking');
			seen.push(current?.connectStep ?? null);
			return accessoryLink();
		});
		await current.connectBluetooth();
		expect(seen).toEqual([
			'Opening the Bluetooth connection. On a Mac this can take about 15 seconds.',
			'Still opening the Bluetooth connection…',
			'Setting up the connection…'
		]);
		expect(current.connection).toBe('connected');
		expect(current.connectStep).toBeNull();
	});

	it('nothing iAP2 on the port: the bridge, the port forgotten, the reason in the log', async () => {
		current = macChrome();
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		iap2.open.mockRejectedValue(new Iap2Error('detect', 'timeout', 'Nothing came back on the Bluetooth port (no iAP2 detect or SYN).'));
		runningBridge();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(port.forget).toHaveBeenCalledTimes(1);
		expect(logged(current, /direct Bluetooth \(iAP2\) did not work: .*picked the printer in the list.* Trying the bridge\./)).toBe(true);
	});

	it('a printer never added to Mi Home connects directly all the same, nothing typed', async () => {
		current = macChrome();
		const links = accessoryLinks({ activated: false });
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.addressNeeded).toBe(false);
		expect(encryptions(links[0]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
	});

	it('a refusal on the direct route (here a wrong address, so a wrong key): the bridge, saying why', async () => {
		current = macChrome();
		const links = accessoryLinks({}, OTHER_MAC);
		runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(links[0].closed).toBe(true);
		// One request, refused; plaintext is never tried on that link.
		expect(encryptions(links[0])).toEqual([ENCRYPTION.legacyRc4]);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(logged(current, /direct Bluetooth \(iAP2\) did not work: The printer refused the direct connection's first command \(-8201\)\..*Trying the bridge/)).toBe(true);
	});

	it('…and with no bridge running, a refused address is not remembered: the proven one stays', async () => {
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: TEST_BLUETOOTH_MAC });
		current = macChrome();
		accessoryLinks({}, OTHER_MAC);
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(true);
		// The user typed no address on this route: the advice is the bridge, not "check the address".
		expect(current.message).toMatch(
			/^Could not connect directly\. The printer refused the direct connection's first command \(-8201\)\. The Pocket Print bridge connects to every 1S instead\./
		);
		expect(current.message).not.toMatch(/check the address/);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).not.toBe(OTHER_MAC);
	});

	it('a direct connection that works replaces a stale remembered address', async () => {
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: OTHER_MAC });
		current = macChrome();
		accessoryLinks();
		await current.connectBluetooth();
		expect(current.bluetoothRoute).toBe('direct');
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	/** The real iAP2 transport over a mock port whose printer names no usable address. */
	async function noAddressNamed(printer: FakePrinterOptions = {}) {
		const actual = await vi.importActual<typeof import('../printer/iap2-transport')>('../printer/iap2-transport');
		iap2.open.mockImplementation(actual.Iap2Transport.open);
		const mock = fakeAccessoryPort({ accessory: { bluetoothAddress: null, printer } });
		serial.granted = mock.port;
		return mock;
	}

	it('no address named, a proven one remembered: legacy with that one, still directly', async () => {
		const stored = rememberedStorage({ [MAC_STORAGE_KEY]: TEST_BLUETOOTH_MAC });
		const mock = await noAddressNamed({ activated: false });
		current = macChrome();
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(mock.accessories[0].frames.every(({ frame }) => frame.encryption === ENCRYPTION.legacyRc4)).toBe(true);
		expect(logged(current, /legacy path, with the address remembered from an earlier connection/)).toBe(true);
		// The app's own notes never name the address (the printer's device_info reply does).
		expect(current.log.some((entry) => entry.dir === 'note' && entry.text.includes(TEST_BLUETOOTH_MAC))).toBe(false);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
	});

	it('no address named or remembered: plaintext, directly, for a printer added to Mi Home', async () => {
		const stored = rememberedStorage();
		const mock = await noAddressNamed();
		current = macChrome();
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('plain');
		expect(mock.accessories[0].frames.every(({ frame }) => frame.encryption === ENCRYPTION.none)).toBe(true);
		expect(logged(current, /plaintext, with no address named or remembered/)).toBe(true);
		// The printer's own device_info fills the gap, for a later connection.
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
	});

	it('no address named or remembered, a printer not added to Mi Home: plaintext refused, then the bridge', async () => {
		rememberedStorage();
		const mock = await noAddressNamed({ activated: false });
		runningBridge();
		current = macChrome();
		await current.connectBluetooth();
		expect(mock.accessories[0].frames.map(({ frame }) => frame.encryption)).toEqual([ENCRYPTION.none]);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('legacy');
		expect(logged(current, /direct Bluetooth \(iAP2\) did not work: .*-8201.*Trying the bridge/)).toBe(true);
	});

	it('a printer that does not answer: the bridge', async () => {
		current = macChrome();
		const links = accessoryLinks({ silentMethods: ['mixed_status'] });
		runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(links[0].closed).toBe(true);
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('plain');
		expect(logged(current, /direct Bluetooth \(iAP2\) did not work: The printer did not answer/)).toBe(true);
	});

	it('a later page of the same browser run, where the port no longer opens: the bridge, with the restart hint', async () => {
		current = macChrome();
		const port = serialPort();
		serial.granted = port;
		iap2.open.mockRejectedValue(
			new Iap2Error('open', 'transport', "The browser could not open the printer's Bluetooth port (NetworkError: Failed to open serial port.). Nothing was sent.")
		);
		runningBridge();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(port.forget).not.toHaveBeenCalled();
		expect(current.notice).toBe(
			"Connected through the Pocket Print bridge: Chrome could not open the printer's Bluetooth connection. Quitting Chrome (⌘Q) and reopening it lets it connect directly again."
		);
	});

	it('the same with no bridge running: says why, with the hint, and explains the bridge', async () => {
		current = macChrome('Edge');
		iap2.open.mockRejectedValue(
			new Iap2Error('open', 'transport', "The browser could not open the printer's Bluetooth port (NetworkError: Failed to open serial port.). Nothing was sent.")
		);
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toMatch(
			/^Could not connect directly\. The browser could not open .* Nothing was sent\. If Edge connected to the printer directly before, quitting Edge \(⌘Q\) and reopening it lets it connect directly again\.$/
		);
		expect(current.connectStep).toBeNull();
	});

	const REFUSED = 'The printer refused the Bluetooth channel (0xe00002bc). Switch it off and on, then try again.';
	const openFailed = () =>
		new Iap2Error('open', 'transport', "The browser could not open the printer's Bluetooth port (NetworkError: Failed to open serial port.). Nothing was sent.");

	it('right after the failed direct open, refused bridge opens are tried again, each through a new session (seen live)', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const session = runningBridge([PAIRED], { printer: { activated: true } });
		session.open.mockRejectedValueOnce(new PrinterError('transport', REFUSED));
		const reopen = session.reopen.getMockImplementation()!;
		session.reopen.mockRejectedValueOnce(new PrinterError('transport', REFUSED)).mockImplementation(reopen);
		await current.connectBluetooth();
		expect(session.reopen).toHaveBeenCalledTimes(2);
		expect(session.reopen).toHaveBeenCalledWith(TEST_BLUETOOTH_MAC);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('plain');
		expect(current.notice).toMatch(/^Connected through the Pocket Print bridge: Chrome could not open/);
		expect(logged(current, /the bridge could not open the printer right after the direct attempt \(The printer refused .*\); trying again \(1\/3\)/)).toBe(true);
		expect(logged(current, /trying again \(2\/3\)/)).toBe(true);
	});

	it('if the bridge fails as well, the message still says how to get the direct route back', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const session = runningBridge();
		session.open.mockRejectedValueOnce(new PrinterError('transport', REFUSED));
		session.reopen.mockRejectedValue(new PrinterError('transport', REFUSED));
		await current.connectBluetooth();
		expect(session.reopen).toHaveBeenCalledTimes(3);
		expect(current.connection).toBe('disconnected');
		expect(current.bridgeHelp).toBe(false);
		expect(current.message).toBe(
			`${REFUSED} If Chrome connected to the printer directly before, quitting Chrome (⌘Q) and reopening it lets it connect directly again.`
		);
	});

	it.each([
		['the printer is off', 'The printer did not respond over Bluetooth (timeout). Is it switched on (its light blinks blue while it waits for a connection), in range, and not connected to a phone?'],
		['the printer is busy', 'The printer is already in use by another page or tab.'],
		['another refusal', 'The printer refused the Bluetooth channel (0xe00002cd). Switch it off and on, then try again.'],
		['an unknown address', 'That Bluetooth address is not known to this computer.']
	])('after the failed direct open, a bridge error other than that refusal (%s) is not retried', async (_case, text) => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const session = runningBridge();
		session.open.mockRejectedValueOnce(new PrinterError('transport', text));
		await current.connectBluetooth();
		expect(session.reopen).not.toHaveBeenCalled();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toBe(
			`${text} If Chrome connected to the printer directly before, quitting Chrome (⌘Q) and reopening it lets it connect directly again.`
		);
	});

	it('nor is a bridge timeout', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const session = runningBridge();
		session.open.mockRejectedValueOnce(new PrinterError('timeout', 'Opening the Bluetooth connection took too long.'));
		await current.connectBluetooth();
		expect(session.reopen).not.toHaveBeenCalled();
		expect(current.connection).toBe('disconnected');
	});

	it('with several paired printers, the retry, the hint and the notice hold after the pick', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const second = { name: 'Xiaomi...Photo Printer 1S-0002', address: '02:00:00:00:00:02' };
		const session = runningBridge([second, PAIRED], { printer: { activated: true } });
		session.open.mockRejectedValueOnce(new PrinterError('transport', REFUSED));
		await current.connectBluetooth();
		expect(current.bluetoothChoices).toEqual([second, PAIRED]);
		await current.chooseBluetoothPrinter(PAIRED);
		expect(session.reopen).toHaveBeenCalledTimes(1);
		expect(current.connection).toBe('connected');
		expect(current.notice).toMatch(/^Connected through the Pocket Print bridge: Chrome could not open/);
	});

	it('… and if the bridge fails after the pick, the message keeps the hint', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(openFailed());
		const second = { name: 'Xiaomi...Photo Printer 1S-0002', address: '02:00:00:00:00:02' };
		const session = runningBridge([second, PAIRED]);
		session.open.mockRejectedValueOnce(new PrinterError('transport', REFUSED));
		session.reopen.mockRejectedValue(new PrinterError('transport', REFUSED));
		await current.connectBluetooth();
		await current.chooseBluetoothPrinter(PAIRED);
		expect(session.reopen).toHaveBeenCalledTimes(3);
		expect(current.message).toMatch(/quitting Chrome \(⌘Q\) and reopening it lets it connect directly again\.$/);
	});

	it('a refused bridge open is not retried when the direct route never touched the port', async () => {
		current = macChrome();
		serial.request.mockRejectedValue(new DOMException('No port selected by the user.', 'NotFoundError'));
		const session = runningBridge();
		session.open.mockRejectedValueOnce(new PrinterError('transport', REFUSED));
		await current.connectBluetooth();
		expect(session.reopen).not.toHaveBeenCalled();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toBe(REFUSED);
	});

	it('after Disconnect: says a direct reconnect needs a browser restart; the next connect goes to the bridge without touching the port', async () => {
		current = macChrome();
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = accessoryLinks();
		await current.connectBluetooth();
		await current.disconnect();
		expect(links[0].closed).toBe(true);
		expect(current.connection).toBe('disconnected');
		expect(current.notice).toBe(
			'Disconnected. On a Mac, Chrome can open the printer\'s Bluetooth connection only once per run, so Connect over Bluetooth now uses the Pocket Print bridge. Quitting Chrome (⌘Q) and reopening it lets it connect directly again.'
		);

		serial.granted = port;
		runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(iap2.open).toHaveBeenCalledTimes(1);
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.notice).toBe('Connected through the Pocket Print bridge. Quitting Chrome (⌘Q) and reopening it lets it connect directly again.');
		expect(logged(current, /direct Bluetooth \(iAP2\) skipped: this page already opened the printer's port/)).toBe(true);
	});

	it('… and without the bridge, the next connect explains both', async () => {
		current = macChrome();
		serial.granted = serialPort();
		accessoryLinks();
		await current.connectBluetooth();
		await current.disconnect();
		bridgeNotRunning();
		await current.connectBluetooth();
		expect(iap2.open).toHaveBeenCalledTimes(1);
		expect(current.bridgeHelp).toBe(true);
		expect(current.message).toBe(
			"Could not connect directly. On a Mac, Chrome can open the printer's Bluetooth connection only once per run. Quitting Chrome (⌘Q) and reopening it lets it connect directly again."
		);
	});

	it('a lost link says the same', async () => {
		current = macChrome();
		const links = accessoryLinks();
		await current.connectBluetooth();
		links[0].unplug();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/^The Bluetooth connection to the printer was lost\. On a Mac, Chrome can open .* only once per run/);
	});

	it('a port that opened without streams is spent too', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(
			new Iap2Error('open', 'transport', 'The Bluetooth serial port opened without streams. Nothing was sent.', undefined, true)
		);
		runningBridge();
		await current.connectBluetooth();
		await current.disconnect();
		runningBridge();
		await current.connectBluetooth();
		expect(iap2.open).toHaveBeenCalledTimes(1);
		expect(logged(current, /direct Bluetooth \(iAP2\) skipped/)).toBe(true);
	});

	it('leaves a USB connection made meanwhile alone (while asking for the port, or after the chooser failed)', async () => {
		current = macChrome();
		serial.granted = serialPort();
		accessoryLinks();
		await current.connectBluetooth();
		await current.disconnect(); // the port is spent now: the next connect would go to the bridge
		runningBridge();
		const usb = () => {
			current!.connection = 'connected';
			current!.link = 'usb';
		};
		serial.onGranted = usb;
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.link).toBe('usb');

		current = macChrome();
		serial.request.mockImplementation(async () => {
			usb();
			throw new DOMException('The browser blocked it.', 'SecurityError');
		});
		await current.connectBluetooth();
		expect(bridge.connect).not.toHaveBeenCalled();
		expect(current.link).toBe('usb');
	});

	it('knows the route while the link is being attached, and forgets it if that fails', async () => {
		current = macChrome();
		const seen: unknown[] = [];
		const links = accessoryLinks();
		iap2.open.mockImplementation(async () => {
			const printer = accessoryLink();
			const send = printer.send.bind(printer);
			printer.send = async (data) => {
				seen.push(current?.bluetoothRoute);
				return send(data);
			};
			links.push(printer);
			return printer;
		});
		await current.connectBluetooth();
		expect(seen[0]).toBe('direct');
		await current.disconnect();

		// A connection that fails: nothing of the direct route is left once the bridge has connected.
		current = macChrome();
		accessoryLinks({ silentMethods: ['mixed_status'] });
		runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(current.bluetoothRoute).toBe('bridge');
		await current.disconnect();
		expect(current.notice).toBeNull();
		expect(current.message).toBeNull();
	});

	it('a notice goes with the connection it describes', async () => {
		current = macChrome();
		serial.granted = serialPort();
		accessoryLinks();
		await current.connectBluetooth();
		await current.disconnect();
		runningBridge([PAIRED], { printer: { activated: true } });
		await current.connectBluetooth();
		expect(current.notice).toMatch(/^Connected through the Pocket Print bridge/);
		await current.disconnect();
		expect(current.notice).toBeNull();
	});

	it('a port that failed to set up is spent too: the next connect does not open it again', async () => {
		current = macChrome();
		serial.granted = serialPort();
		iap2.open.mockRejectedValue(new Iap2Error('setup', 'timeout', 'The printer did not identify itself on its accessory link.'));
		runningBridge();
		await current.connectBluetooth();
		await current.disconnect();
		runningBridge();
		await current.connectBluetooth();
		expect(iap2.open).toHaveBeenCalledTimes(1);
		expect(current.bluetoothRoute).toBe('bridge');
	});

	it('closing the port chooser: the bridge, as elsewhere', async () => {
		current = macChrome();
		serial.request.mockRejectedValue(new DOMException('No port selected by the user.', 'NotFoundError'));
		runningBridge();
		await current.connectBluetooth();
		expect(iap2.open).not.toHaveBeenCalled();
		expect(current.connection).toBe('connected');
		expect(current.notice).toBeNull();
	});

	it('end to end with the real iAP2 transport: a first open that fails, status, a print, Disconnect', async () => {
		const actual = await vi.importActual<typeof import('../printer/iap2-transport')>('../printer/iap2-transport');
		iap2.open.mockImplementation(actual.Iap2Transport.open);
		const mock = fakeAccessoryPort({ failOpens: 1 });
		serial.granted = mock.port;
		const stored = rememberedStorage();
		current = macChrome();
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.status).toEqual(SAMPLE_STATUS);
		expect(mock.calls.opens).toBe(2);
		expect(logged(current, /trying again at once/)).toBe(true);
		// The address the printer named worked: remembered.
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);

		const image = jpeg(892 * 3 + 10);
		await current.print(async () => image);
		expect(current.job.phase).toBe('finished');
		const [accessory] = mock.accessories;
		expect(accessory.printer.receivedImage).toEqual(image);
		expect(accessory.violations).toEqual([]);
		expect(accessory.ignoredFrames).toEqual([]);
		// Legacy on the wire, print_job on channel 16, 918-byte file frames one per packet.
		expect(accessory.frames.every(({ frame }) => frame.encryption === ENCRYPTION.legacyRc4)).toBe(true);
		expect(accessory.printer.commands.find((command) => command.method === 'print_job')?.params).toMatchObject({ channel: 16 });
		const files = accessory.frames.filter(({ frame }) => frame.channel === 2);
		expect(files.map(({ frame }) => frame.raw.length)).toEqual([918, 918, 918, 22 + 4 + 10]);
		expect(files.every(({ packets }) => packets === 1)).toBe(true);

		await current.disconnect();
		expect(accessory.eaStops).toBe(1);
		expect(mock.calls.closes).toBe(1);
		expect(current.notice).toMatch(/^Disconnected\./);
	});
});

/* ------------------------- the serial route: the address from the accessory channel (Android) */

describe("the serial route, no address known: the printer's own, from its accessory channel", () => {
	/** A phone: the serial route, no bridge, no address remembered or typed. */
	function phone() {
		const printer = printerOn({ address: '' });
		printer.bridgeSupported = false;
		return printer;
	}

	/** The printer's accessory channel names `address` (its own, unless told otherwise). */
	function accessoryNames(address: string | null = TEST_BLUETOOTH_MAC) {
		serial.accessory = serialPort();
		iap2.readAddress.mockResolvedValue({ address, problem: address ? null : 'no Bluetooth address in the transport component' });
	}

	it('a printer not added to Mi Home connects in legacy with the address it names, nothing typed', async () => {
		const stored = rememberedStorage();
		current = phone();
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = serialLinks();
		accessoryNames();
		let probeClosedFirst: boolean | null = null;
		iap2.readAddress.mockImplementation(async () => {
			probeClosedFirst = links[0]?.closed ?? null;
			return { address: TEST_BLUETOOTH_MAC, problem: null };
		});
		await current.connectBluetooth();

		expect(current.connection).toBe('connected');
		expect(current.bluetoothRoute).toBe('direct');
		expect(current.bluetoothPath).toBe('legacy');
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toBeNull();
		expect(current.connectStep).toBeNull();
		expect(serial.request).toHaveBeenCalledTimes(1);
		// Only the address is read there (identification only), after the probe's link closed.
		expect(iap2.readAddress).toHaveBeenCalledExactlyOnceWith(serial.accessory, expect.anything());
		expect(iap2.open).not.toHaveBeenCalled();
		expect(probeClosedFirst).toBe(true);
		// The probe on its own link, then legacy on a fresh one, keyed (and checked) with that address.
		expect(serial.reopen).toHaveBeenCalledExactlyOnceWith(port, TEST_BLUETOOTH_MAC);
		expect(links.map(encryptions)).toEqual([[ENCRYPTION.none], expect.arrayContaining([ENCRYPTION.legacyRc4])]);
		expect(encryptions(links[1]).every((type) => type === ENCRYPTION.legacyRc4)).toBe(true);
		expect(logged(current, /reading its Bluetooth address from the printer's accessory channel/)).toBe(true);
		expect(logged(current, /legacy path, with the address the printer named on its accessory channel/)).toBe(true);
		// The address worked: remembered, so the next connection needs no accessory channel.
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(TEST_BLUETOOTH_MAC);
	});

	it('says what it is doing while it reads the address', async () => {
		current = phone();
		serialLinks();
		accessoryNames();
		let step: string | null = null;
		iap2.readAddress.mockImplementation(async () => {
			step = current?.connectStep ?? null;
			return { address: TEST_BLUETOOTH_MAC, problem: null };
		});
		await current.connectBluetooth();
		expect(step).toBe("Getting the printer's Bluetooth address from it…");
		expect(current.connection).toBe('connected');
		expect(current.connectStep).toBeNull();
	});

	it('without the accessory port: asks for the address, as before', async () => {
		current = phone();
		const links = serialLinks();
		await current.connectBluetooth();
		expect(iap2.readAddress).not.toHaveBeenCalled();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(links).toHaveLength(1);
	});

	it('when the accessory channel fails: asks for the address, saying why in the log', async () => {
		current = phone();
		serial.accessory = serialPort();
		const links = serialLinks();
		iap2.readAddress.mockRejectedValue(new Iap2Error('detect', 'timeout', 'Nothing came back on the Bluetooth port (no iAP2 detect or SYN).'));
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(current.connectStep).toBeNull();
		expect(links).toHaveLength(1);
		expect(logged(current, /could not read the printer's Bluetooth address from its accessory channel: Nothing came back/)).toBe(true);
	});

	it('when the identification names no address: asks for it, saying why in the log', async () => {
		current = phone();
		const links = serialLinks();
		accessoryNames(null);
		await current.connectBluetooth();
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toBe(ADDRESS_NEEDED);
		expect(links).toHaveLength(1);
		expect(logged(current, /named no usable Bluetooth address \(no Bluetooth address in the transport component\)/)).toBe(true);
	});

	it('a wrong address there (another device): refused on legacy, the field shown, nothing remembered', async () => {
		const stored = rememberedStorage();
		current = phone();
		serialLinks();
		accessoryNames(OTHER_MAC);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(current.message).toMatch(/-8201/);
		expect(stored.has(MAC_STORAGE_KEY)).toBe(false);
		expect(current.bluetoothMac).toBe('');
	});

	it('the address read, but the serial port does not open again: no address field, the next press tries again', async () => {
		const stored = rememberedStorage();
		current = phone();
		serialLinks();
		accessoryNames();
		serial.reopen.mockRejectedValue(
			new PrinterError('transport', "The browser could not open the printer's Bluetooth serial port (NetworkError). Nothing was sent.")
		);
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		// The address was never refused: asking the user to type it would send them hunting for nothing.
		expect(current.addressNeeded).toBe(false);
		expect(current.message).toMatch(/could not open the printer's Bluetooth serial port/);
		expect(stored.has(MAC_STORAGE_KEY)).toBe(false);
	});

	it('the address read, but the legacy reply has an unknown shape: it decrypted, so no address field', async () => {
		current = phone();
		serialLinks({ status: [] as unknown as FakePrinterOptions['status'] });
		accessoryNames();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/mixed_status came back in an unknown shape/);
		expect(current.addressNeeded).toBe(false);
	});

	it('a field left from an earlier attempt goes once the address the printer names fails some other way', async () => {
		current = phone();
		serialLinks();
		// First the accessory channel of another device: refused, the field shown.
		accessoryNames(OTHER_MAC);
		await current.connectBluetooth();
		expect(current.addressNeeded).toBe(true);
		// Then the printer's own, but the serial port does not open again: nothing to type.
		accessoryNames();
		serial.reopen.mockRejectedValue(new PrinterError('transport', "The browser could not open the printer's Bluetooth serial port. Nothing was sent."));
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(false);
	});

	it('a remembered or typed address whose legacy link goes quiet: the field, so it can be corrected', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serialLinks({ silentMethods: ['mixed_status'] });
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/did not answer over Bluetooth/);
		expect(current.addressNeeded).toBe(true);
		expect(iap2.readAddress).not.toHaveBeenCalled();
	});

	it('a remembered wrong address after a probe that got no answer: the printer refuses the key, so the field', async () => {
		current = printerOn({ address: OTHER_MAC });
		current.bridgeSupported = false;
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		const links = serialLinks({ silentToPlaintext: true });
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		// The probe went unanswered, then legacy with the remembered address was refused (-8201).
		expect(links.map(encryptions)).toEqual([[ENCRYPTION.none], [ENCRYPTION.legacyRc4]]);
		expect(current.message).toMatch(/-8201/);
		expect(current.addressNeeded).toBe(true);
		// It was the printer that refused: its port stays allowed, and no "pick the printer" advice.
		expect(port.forget).not.toHaveBeenCalled();
		expect(current.message).not.toMatch(/picked the printer in the list/);
	});

	it('after an unanswered probe, any answer on the legacy link comes from the printer: its port is kept', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		const port = serialPort();
		serial.request.mockResolvedValue(port);
		serialLinks({ silentToPlaintext: true, status: [] as unknown as FakePrinterOptions['status'] });
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/mixed_status came back in an unknown shape/);
		expect(current.message).not.toMatch(/picked the printer in the list/);
		expect(port.forget).not.toHaveBeenCalled();
		// It answered under the key: the address is not in question.
		expect(current.addressNeeded).toBe(false);
	});

	it('a remembered address the printer answered under (a reply of an unknown shape): proven, so no field', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serialLinks({ status: [] as unknown as FakePrinterOptions['status'] });
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/mixed_status came back in an unknown shape/);
		expect(current.addressNeeded).toBe(false);
	});

	it('the address the printer named, then silence on the legacy link: the field, as a way out', async () => {
		current = phone();
		serialLinks({ silentMethods: ['mixed_status'] });
		accessoryNames();
		await current.connectBluetooth();
		expect(current.connection).toBe('disconnected');
		expect(current.message).toMatch(/did not answer over Bluetooth/);
		expect(current.addressNeeded).toBe(true);
	});

	it('a typed address the port could not even be reopened for: the field stays as it was', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serialLinks();
		serial.reopen.mockRejectedValue(new PrinterError('transport', "The browser could not open the printer's Bluetooth serial port. Nothing was sent."));
		await current.connectBluetooth();
		// Remembered, field hidden: the address was never tried, so it is not put in question.
		expect(current.addressNeeded).toBe(false);
		// Typed into the visible field: it stays, with what was typed.
		current.addressNeeded = true;
		await current.connectBluetooth();
		expect(current.addressNeeded).toBe(true);
		expect(current.bluetoothMac).toBe(TEST_BLUETOOTH_MAC);
	});

	it('the letter O typed for the digit 0 (copied text can mix them up): read as 0, connects, and the field shows it corrected', async () => {
		// A made-up, locally administered address with zeros in it, for a printer of its own.
		const withZeros = '02:A0:3C:95:B1:40';
		expect(addressFromInput('O2:aO:3c:95:b1:4o')).toBe(withZeros);
		expect(addressFromInput('O2-AO-3C-95-B1-4O')).toBe(withZeros);
		expect(addressFromInput('G2:A0:3C:95:B1:40')).toBeNull();
		expect(addressFromInput('')).toBeNull();

		const stored = rememberedStorage();
		current = phone();
		current.addressNeeded = true;
		current.bluetoothMac = 'O2:AO:3C:95:B1:4O';
		serialLinks({ bluetoothMac: withZeros });
		await current.connectBluetooth();
		expect(current.message).toBeNull();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(serial.reopen).toHaveBeenCalledWith(expect.anything(), withZeros);
		expect(current.bluetoothMac).toBe(withZeros);
		expect(stored.get(MAC_STORAGE_KEY)).toBe(withZeros);
	});

	it('a malformed address typed into the field: says so, and tries nothing', async () => {
		current = phone();
		current.addressNeeded = true;
		current.bluetoothMac = '12:34:56:78:9A:B';
		serialLinks();
		accessoryNames();
		await current.connectBluetooth();
		expect(current.message).toBe(INVALID_ADDRESS);
		expect(current.connection).toBe('disconnected');
		expect(current.addressNeeded).toBe(true);
		expect(serial.request).not.toHaveBeenCalled();
		expect(serial.open).not.toHaveBeenCalled();
		expect(iap2.readAddress).not.toHaveBeenCalled();

		// Corrected: the typed address is used, and the accessory channel is not needed.
		current.bluetoothMac = TEST_BLUETOOTH_MAC;
		await current.connectBluetooth();
		expect(current.connection).toBe('connected');
		expect(current.bluetoothPath).toBe('legacy');
		expect(iap2.readAddress).not.toHaveBeenCalled();
	});

	it('not consulted with an address known, nor for a printer added to Mi Home', async () => {
		current = printerOn();
		current.bridgeSupported = false;
		serialLinks();
		accessoryNames();
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('legacy');
		await current.disconnect();

		current = phone();
		serialLinks({ activated: true });
		await current.connectBluetooth();
		expect(current.bluetoothPath).toBe('plain');
		expect(iap2.readAddress).not.toHaveBeenCalled();
	});

	it('not consulted through the bridge, which has the address from the pairing', async () => {
		current = printerOn({ mac: true, address: '' });
		accessoryNames();
		runningBridge();
		await current.connectBluetooth();
		expect(current.bluetoothRoute).toBe('bridge');
		expect(current.bluetoothPath).toBe('legacy');
		expect(iap2.readAddress).not.toHaveBeenCalled();
	});
});

describe('which Bluetooth route the browser gets', () => {
	function detect(navigatorStub: Record<string, unknown>) {
		vi.stubGlobal('window', { isSecureContext: true, addEventListener() {}, removeEventListener() {} });
		vi.stubGlobal('navigator', { maxTouchPoints: 0, platform: '', userAgent: '', ...navigatorStub });
		const printer = new Printer();
		const stop = printer.init();
		stop();
		return printer;
	}
	const brands = (...names: string[]) => names.map((brand) => ({ brand, version: '1' }));

	it('Chrome and Edge on a Mac: the accessory channel', () => {
		const chrome = detect({ userAgentData: { platform: 'macOS', mobile: false, brands: brands('Chromium', 'Google Chrome', 'Not_A Brand') } });
		expect(chrome).toMatchObject({ isMac: true, isChromium: true, browserName: 'Chrome' });
		expect(chrome.accessoryBluetooth).toBe(true);
		expect(chrome.directBluetooth).toBe(false);
		const edge = detect({ userAgentData: { platform: 'macOS', mobile: false, brands: brands('Microsoft Edge', 'Chromium') } });
		expect(edge.browserName).toBe('Edge');
		expect(edge.accessoryBluetooth).toBe(true);
	});

	it('Firefox on a Mac: the bridge (its Web Serial reaches a port that passes no bytes)', () => {
		const firefox = detect({
			platform: 'MacIntel',
			userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:162.0) Gecko/20100101 Firefox/162.0'
		});
		expect(firefox.isMac).toBe(true);
		expect(firefox.isChromium).toBe(false);
		expect(firefox.accessoryBluetooth).toBe(false);
		expect(firefox.directBluetooth).toBe(false);
	});

	it('an empty platform hint falls back to navigator.platform', () => {
		const mac = detect({ platform: 'MacIntel', userAgentData: { platform: '', mobile: false, brands: brands('Chromium', 'Google Chrome') } });
		expect(mac.isMac).toBe(true);
		expect(mac.accessoryBluetooth).toBe(true);
	});

	it('offers Bluetooth wherever a route exists, the Mac\'s direct one included', () => {
		const mac = detect({ userAgentData: { platform: 'macOS', mobile: false, brands: brands('Chromium', 'Google Chrome') } });
		mac.bridgeSupported = false;
		expect(mac.bluetoothOffered).toBe(true);
		mac.isChromium = false;
		expect(mac.bluetoothOffered).toBe(false);
	});

	it('a USB printer connecting clears a Bluetooth notice', async () => {
		const usb = Object.assign(new EventTarget(), { getDevices: async () => [] });
		const printer = detect({ usb, userAgentData: { platform: 'macOS', mobile: false, brands: brands('Chromium') } });
		const stop = printer.init();
		printer.notice = 'Connected through the Pocket Print bridge. Quitting Chrome (⌘Q) and reopening it lets it connect directly again.';
		const device = {
			vendorId: 0x302c,
			productId: 0x4012,
			opened: false,
			open: async () => {
				throw new DOMException('Unable to claim interface.', 'NetworkError');
			}
		};
		usb.dispatchEvent(Object.assign(new Event('connect'), { device }));
		await new Promise((resolve) => setTimeout(resolve, 10));
		expect(printer.notice).toBeNull();
		expect(printer.message).toMatch(/^Found the printer but could not connect/);
		stop();
	});

	it('Chrome elsewhere: the serial port, as before', () => {
		const windows = detect({ userAgentData: { platform: 'Windows', mobile: false, brands: brands('Chromium', 'Google Chrome') } });
		expect(windows.directBluetooth).toBe(true);
		expect(windows.accessoryBluetooth).toBe(false);
	});
});

describe('Cancel and Resume under a print', () => {
	/** Short waits, so a job left pending stops being followed quickly. */
	const QUICK = { rpcMs: 300, jobInfoMs: 300, pollIntervalMs: 5, jobTimeoutMs: 300, maxPendingMs: 150 };

	/**
	 * Connected directly to a fake printer whose job stays `pending` (out of paper) until
	 * Resume (then it prints and finishes) or Cancel (then it is cancelled).
	 */
	async function pendingPrint(extra: FakePrinterOptions = {}) {
		const states = ['pending'];
		const links = serialLinks({
			activated: true,
			jobStates: states,
			methods: {
				resume_printer: () => {
					states.push('printing', 'finished');
					return ['OK'];
				},
				cancel_job: () => {
					states.push('cancelled');
					return ['OK'];
				}
			},
			...extra
		});
		const printer = new Printer({ timing: QUICK });
		printer.bluetoothSupported = true;
		printer.bridgeSupported = true;
		printer.isMac = false;
		printer.bluetoothMac = TEST_BLUETOOTH_MAC;
		current = printer;
		await printer.connectBluetooth();
		expect(printer.connection).toBe('connected');
		return { printer, links };
	}

	it('offers them on a job left waiting for paper, and following it again after Resume shows it finish', async () => {
		const { printer, links } = await pendingPrint();
		await printer.print(async () => jpeg(3000));
		expect(printer.job).toMatchObject({ phase: 'error', failedIn: 'printing', jobState: 'pending' });
		expect(printer.job.message).toMatch(/out of paper.*Resume/);
		expect(printer.jobControls).toBe(true);

		await printer.applySetting('resume_printer', null);
		await vi.waitFor(() => expect(printer.job.phase).toBe('finished'));
		expect(printer.jobControls).toBe(false);
		expect(links[0].commands.map((command) => command.method)).toContain('resume_printer');
	});

	it('after Cancel on a stopped job, follows it to "cancelled" and stops offering the controls', async () => {
		const { printer } = await pendingPrint();
		await printer.print(async () => jpeg(3000));
		const jobId = printer.job.jobId;
		await printer.applySetting('cancel_job', jobId ?? null);
		await vi.waitFor(() => expect(printer.job.message).toBe('The print was cancelled.'));
		expect(printer.job.phase).toBe('error');
		expect(printer.jobControls).toBe(false);
	});

	it('does not offer them for a job from an earlier connection', async () => {
		const { printer } = await pendingPrint();
		await printer.print(async () => jpeg(3000));
		expect(printer.jobControls).toBe(true);
		await printer.disconnect();
		expect(printer.jobControls).toBe(false);
		await printer.connectBluetooth();
		expect(printer.connection).toBe('connected');
		// The panel still shows that job, but this printer may never have had it.
		expect(printer.job.jobId).toBeDefined();
		expect(printer.jobControls).toBe(false);
	});

	it('does not offer them after a transfer that stopped part way', async () => {
		const { printer } = await pendingPrint({ errorEventAfterFileFrames: 2 });
		await printer.print(async () => jpeg(20000));
		expect(printer.job).toMatchObject({ phase: 'error', failedIn: 'sending' });
		expect(printer.job.jobId).toBeDefined();
		expect(printer.jobControls).toBe(false);
	});

	it('drops a setting error from a connection that went away meanwhile', async () => {
		const { printer } = await pendingPrint({ silentMethods: ['clean_data'] });
		const pending = printer.applySetting('clean_data', null);
		await printer.disconnect();
		await pending;
		expect(printer.settingError).toBeNull();
	});
});

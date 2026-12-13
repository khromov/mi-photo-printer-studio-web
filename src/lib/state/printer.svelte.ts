/**
 * Reactive view of the printer connection for the UI. All protocol work is delegated to
 * `PrinterClient`; this file only owns connection lifecycle and what the panels display.
 *
 * Two links: USB (WebUSB) and Bluetooth, reached either through the Pocket Print bridge on this
 * computer (the address comes from the pairing) or, where the browser can open the port,
 * directly through Web Serial. Over Bluetooth a printer added to the Mi Home app takes
 * plaintext and needs no address; one that was not needs the legacy, address-keyed path (see
 * `connectBluetooth`). The same client and allowlist serve all of them.
 */
import {
	isNotActivatedRefusal,
	legacyWireFormat,
	plainWireFormat,
	type BluetoothPath
} from '../printer/bluetooth';
import type { PairedPrinter } from '../printer/bridge-protocol';
import { TIMING } from '../printer/config';
import { PrinterError, isPrinterError } from '../printer/errors';
import { normalizeMac } from '../printer/hannto';
import { PrinterClient, isReadyToPrint, type Timing, type WireFormat } from '../printer/protocol';
import type { SettingValue, SettingValues } from '../printer/settings';
import type { Transport } from '../printer/transport';
import type { DeviceInfo, MixedStatus, PrintProgress, WireLogEntry } from '../printer/types';
import { BridgeSession } from '../printer/local-bridge';
import {
	WebSerialTransport,
	grantedBluetoothPort,
	isWebSerialSupported,
	requestBluetoothPort,
	type SerialPortLike
} from '../printer/webserial';
import {
	WebUsbTransport,
	findPermittedPrinter,
	isPrinter,
	isWebUsbSupported,
	requestPrinter
} from '../printer/webusb';

export type Connection = 'disconnected' | 'connecting' | 'connected';

export type Link = WireFormat['link'];

/**
 * Where the Bluetooth address is remembered, in this browser only, after a successful
 * connection (from the pairing, from the printer's own device_info, or as typed). Only the
 * address: the legacy key is recomputed from it every time.
 */
const MAC_STORAGE_KEY = 'pocket-print.bluetooth-address';

function loadMac(): string {
	try {
		return normalizeMac(localStorage.getItem(MAC_STORAGE_KEY) ?? '') ?? '';
	} catch {
		return '';
	}
}

function saveMac(mac: string): void {
	try {
		localStorage.setItem(MAC_STORAGE_KEY, mac);
	} catch {
		// storage blocked: the field still works for this visit
	}
}

export type JobPhase = 'idle' | 'preparing' | 'checking' | 'sending' | 'printing' | 'finished' | 'error';

export interface JobView {
	phase: JobPhase;
	startedAt: number;
	/** When the current phase began. */
	phaseSince: number;
	endedAt?: number;
	/** For `error`: the phase that failed. */
	failedIn?: JobPhase;
	message?: string;
	jobId?: number;
	/** Raw `job_state` from the printer while printing. */
	jobState?: string | null;
	chunk?: number;
	totalChunks?: number;
	bytesSent?: number;
	totalBytes?: number;
}

/**
 * Thrown by the plaintext probe when the printer refused it (not added to Mi Home) and no
 * address is known for the legacy path. Not a failure of the port: the printer answered on it.
 */
class AddressNeeded extends Error {}

/**
 * Thrown by the plaintext probe when the address is known and the probe failed: the link is
 * closed, and a fresh one is opened for the legacy path.
 */
class ReconnectForLegacy extends Error {}

/** Shown when the address is needed. The field appears with it. */
export const ADDRESS_NEEDED =
	"This printer hasn't been added to the Mi Home app, so Bluetooth needs its address. Enter it below (it's in your Bluetooth settings) and connect again. Adding the printer in Mi Home skips this step.";

const IDLE: JobView = { phase: 'idle', startedAt: 0, phaseSince: 0 };
const ACTIVE: readonly JobPhase[] = ['preparing', 'checking', 'sending', 'printing'];
const LOG_LIMIT = 200;

const PATH_NAME: Record<BluetoothPath, string> = { plain: 'plaintext', legacy: 'legacy path' };

/** What the plaintext probe found out about the device behind a link. */
interface ProbeOutcome {
	/** It answered (a reply or -8201): it is the printer. */
	printer: boolean;
	/** It refused plaintext: not added to Mi Home, so the legacy path and its address. */
	refused: boolean;
}

function describe(error: unknown): string {
	if (error instanceof PrinterError) return error.message;
	if (error instanceof DOMException && error.name === 'SecurityError') {
		return 'The browser blocked access to the printer. Check the site permissions and try again.';
	}
	return error instanceof Error ? error.message : String(error);
}

function describeConnectFailure(error: unknown, link: Link): string {
	if (link === 'bluetooth') {
		if (isPrinterError(error, 'timeout')) {
			return 'The printer did not answer over Bluetooth. Check that it is switched on (its light blinks blue while it waits for a connection) and that no other app or phone is connected to it.';
		}
		return describe(error);
	}
	if (isPrinterError(error, 'timeout')) {
		return 'The printer did not answer. Is it switched on? Its light blinks blue while it waits for a connection.';
	}
	if (error instanceof DOMException && error.name === 'NetworkError') {
		return `Could not claim the printer's USB interface (${error.message}) Another program or browser tab may be using it: close that, then connect again.`;
	}
	return describe(error);
}

function fromProgress(progress: PrintProgress): Partial<JobView> {
	switch (progress.phase) {
		case 'checking':
			return { phase: 'checking' };
		case 'creating':
			return { phase: 'checking', totalBytes: progress.totalBytes };
		case 'sending':
			return {
				phase: 'sending',
				jobId: progress.jobId,
				chunk: progress.chunk,
				totalChunks: progress.totalChunks,
				bytesSent: progress.bytesSent,
				totalBytes: progress.totalBytes
			};
		case 'printing':
			return { phase: 'printing', jobId: progress.jobId, jobState: progress.jobState };
	}
}

/** Exported for tests; the app uses the `printer` instance below. */
export class Printer {
	/** WebUSB is available. */
	usbSupported = $state(true);
	/** Web Serial is available: the direct Bluetooth route. */
	bluetoothSupported = $state(false);
	/** WebSockets are available: the Bluetooth route through the local bridge. */
	bridgeSupported = $state(true);
	secureContext = $state(true);
	/** At least one way to reach the printer. */
	readonly supported = $derived(this.usbSupported || this.bridgeSupported || this.bluetoothSupported);
	/** macOS: Web Serial cannot reach the print channel there, so Bluetooth goes via the bridge. */
	isMac = $state(false);
	/** Try the printer's serial port directly before the bridge. */
	readonly directBluetooth = $derived(this.bluetoothSupported && !this.isMac);
	/** The bridge was needed and is not running: show how to start it. */
	bridgeHelp = $state(false);
	/** Several paired printers: the user picks one (the bridge session waits meanwhile). */
	bluetoothChoices = $state.raw<PairedPrinter[] | null>(null);

	connection = $state<Connection>('disconnected');
	/** The link in use, or being connected. Null while disconnected. */
	link = $state<Link | null>(null);
	/** For Bluetooth: straight through the browser's serial port, or via the local bridge. */
	bluetoothRoute = $state<'direct' | 'bridge' | null>(null);
	/** For Bluetooth: plaintext (the printer is added to Mi Home) or the legacy, address-keyed path. */
	bluetoothPath = $state<BluetoothPath | null>(null);
	/**
	 * The printer's Bluetooth address (the field binds to it). Not needed for a printer added to
	 * Mi Home. Remembered after a successful Bluetooth connection; filled in from USB
	 * `device_info` when still empty.
	 */
	bluetoothMac = $state('');
	/**
	 * The direct route found a printer that is not added to Mi Home: its address is needed (or
	 * the one given did not work). Shows the address field.
	 */
	addressNeeded = $state(false);
	info = $state.raw<DeviceInfo | null>(null);
	status = $state.raw<MixedStatus | null>(null);
	/** Parsed values for the settings panel, keyed by registry id. */
	settings = $state.raw<SettingValues>({});
	/** A connection-level problem worth showing. */
	message = $state<string | null>(null);
	settingError = $state<{ id: string; message: string } | null>(null);
	settingBusy = $state<string | null>(null);

	job = $state.raw<JobView>(IDLE);
	log = $state.raw<WireLogEntry[]>([]);

	readonly connected = $derived(this.connection === 'connected');
	readonly jobActive = $derived(ACTIVE.includes(this.job.phase));
	/** `mixed_status` says idle with error 0. The protocol re-checks this before every job. */
	readonly ready = $derived(this.connected && isReadyToPrint(this.status));

	#client: PrinterClient | null = null;
	/** A bridge session waiting for the user to pick one of several printers. */
	#bridge: BridgeSession | null = null;
	/** Timeout overrides for every client (tests); the app uses TIMING as is. */
	readonly #timing: Partial<Timing>;
	/** The USB device in use, to match `disconnect` events. */
	#device: USBDevice | null = null;
	#pollTimer: ReturnType<typeof setInterval> | undefined;
	#refreshing = false;
	#messageFromPoll = false;

	constructor(options: { timing?: Partial<Timing> } = {}) {
		this.#timing = options.timing ?? {};
	}

	/** Call once from the page. Returns a cleanup function. */
	init(): () => void {
		this.secureContext = window.isSecureContext;
		this.usbSupported = isWebUsbSupported();
		this.bluetoothSupported = isWebSerialSupported();
		const nav = navigator as Navigator & { userAgentData?: { platform?: string; mobile?: boolean } };
		const platform = nav.userAgentData?.platform ?? navigator.platform ?? '';
		// The bridge is a desktop program: phones and tablets never fall back to it. iPadOS
		// Safari says "Macintosh" by default; a touch screen gives it away.
		// Android tablets (and "desktop site" mode) report mobile: false, so check the rest too.
		const mobile =
			nav.userAgentData?.mobile === true ||
			/android/i.test(platform) ||
			/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
			(/mac/i.test(platform) && navigator.maxTouchPoints > 1);
		this.isMac = /mac/i.test(platform) && !mobile;
		this.bridgeSupported = typeof WebSocket !== 'undefined' && !mobile;
		this.bluetoothMac ||= loadMac();

		// The browser releases the interface or port on unload anyway; this makes it immediate.
		const onPageHide = () => void this.#client?.close().catch(() => {});
		window.addEventListener('pagehide', onPageHide);
		const stop = () => {
			window.removeEventListener('pagehide', onPageHide);
			this.#stopPolling();
			void this.#client?.close().catch(() => {});
		};
		if (!this.usbSupported) return stop;

		const onDisconnect = (event: USBConnectionEvent) => {
			if (event.device === this.#device) this.#lost('The printer was switched off or unplugged.');
		};
		const onConnect = (event: USBConnectionEvent) => {
			if (this.connection === 'disconnected' && isPrinter(event.device)) {
				void this.#open(event.device, true);
			}
		};
		navigator.usb.addEventListener('disconnect', onDisconnect);
		navigator.usb.addEventListener('connect', onConnect);

		// Reconnect to a printer this origin was already allowed to use.
		findPermittedPrinter()
			.then((device) => {
				if (device && this.connection === 'disconnected') return this.#open(device, true);
			})
			.catch(() => {});

		return () => {
			navigator.usb.removeEventListener('disconnect', onDisconnect);
			navigator.usb.removeEventListener('connect', onConnect);
			stop();
		};
	}

	/** Must be called from a click: shows the browser's USB device chooser. */
	async connect(): Promise<void> {
		if (this.connection !== 'disconnected' || !this.usbSupported) return;
		this.message = null;

		let device: USBDevice;
		try {
			device = await requestPrinter();
		} catch (error) {
			// NotFoundError = the chooser was closed without picking a device. Not an error.
			if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
				this.message = describe(error);
			}
			return;
		}
		await this.#open(device, false);
	}

	/**
	 * Connect over Bluetooth. Where the browser has Web Serial and it can work (not macOS: there
	 * its service lookup lands on the printer's Apple accessory channel), first try the
	 * printer's serial port directly; no address is needed for that. If the chooser is closed
	 * without a port, the port does not open, or the printer does not answer through it, fall
	 * back to the Pocket Print bridge on this computer, which finds the printer from its
	 * pairing. `bridgeHelp` asks the user to start the bridge only when it was needed and is not
	 * running.
	 *
	 * Once a link is open, the path is detected (`#attachBluetooth`): `device_info` in plaintext
	 * first. A printer added to the Mi Home app answers it, and the connection stays plaintext.
	 * One that was not answers `event.rpt_err` -8201. If the address is known (the bridge's
	 * pairing, remembered, from USB, or typed), the app then closes that link and opens a fresh
	 * one for legacy (the printer fixes each link's mode with its first frame), and so it does
	 * after any other failed probe but a closed link. If it is not known, -8201 stops the
	 * connection and asks for it (`addressNeeded`); the next press reuses the port without the
	 * chooser.
	 *
	 * Must be called from a click: the direct route may show the browser's port chooser.
	 */
	async connectBluetooth(): Promise<void> {
		if (this.connection !== 'disconnected') return;
		this.cancelBluetoothChoice();
		this.message = null;
		this.bridgeHelp = false;

		let directFailure: string | null = null;
		if (this.directBluetooth) {
			// Only the legacy path needs it, and only for a printer not added to Mi Home.
			const mac = normalizeMac(this.bluetoothMac);
			let port: SerialPortLike;
			try {
				port = (await grantedBluetoothPort()) ?? (await requestBluetoothPort());
			} catch (error) {
				// NotFoundError = the chooser was closed without picking a port. Not an error,
				// but the printer may not have been in the list: the bridge can still reach it.
				if (!(error instanceof DOMException && error.name === 'NotFoundError')) {
					this.message = describe(error);
				} else if (this.bridgeSupported && this.connection === 'disconnected') {
					await this.#connectThroughBridge(null);
				}
				return;
			}
			// A USB printer may have connected while the chooser was open. The port is not open yet.
			if (this.connection !== 'disconnected') return;

			this.connection = 'connecting';
			this.link = 'bluetooth';
			/** What the probe found out on this port, should the connection fail after it. */
			const seen: ProbeOutcome = { printer: false, refused: false };
			try {
				// Legacy after a failed probe needs a fresh link: the same port, opened again.
				const open = (fresh: boolean) =>
					fresh ? WebSerialTransport.reopen(port, mac) : WebSerialTransport.open(port, mac);
				const path = await this.#attachBluetooth(open, mac, true, seen);
				this.bluetoothRoute = 'direct';
				this.#record({
					at: Date.now(),
					dir: 'note',
					text: `connected over Bluetooth directly (Web Serial, ${PATH_NAME[path]})`
				});
				if (path === 'legacy' && mac) {
					// The address worked: remember it.
					this.bluetoothMac = mac;
					saveMac(mac);
				} else if (!loadMac()) {
					// The printer named its own Bluetooth address in device_info. It fills a gap, for
					// a later legacy connection; it never replaces an address a connection proved.
					const reported = normalizeMac(String(this.info?.mac ?? ''));
					if (reported) {
						saveMac(reported);
						this.bluetoothMac = reported;
					}
				}
				return;
			} catch (error) {
				if (error instanceof AddressNeeded) {
					this.connection = 'disconnected';
					this.link = null;
					this.addressNeeded = true;
					this.message = ADDRESS_NEEDED;
					return;
				}
				// Not added to Mi Home, and the address did not work: show it, to be corrected.
				if (seen.refused) this.addressNeeded = true;
				// The browser cannot tell us which device a port belongs to, so the port may be the
				// wrong one (another paired device). Forget it, so the next try shows the list,
				// unless the printer has answered on it.
				if (!seen.printer) void port.forget?.().catch(() => {});
				directFailure =
					`${describeConnectFailure(error, 'bluetooth')}` +
					(seen.printer ? '' : ' Check that you picked the printer in the list (its Bluetooth name).');
				this.#record({
					at: Date.now(),
					dir: 'note',
					text: `direct Bluetooth (Web Serial) did not work: ${directFailure}${this.bridgeSupported ? ' Trying the bridge.' : ''}`
				});
			}
		}

		if (!this.bridgeSupported) {
			this.connection = 'disconnected';
			this.link = null;
			this.message = directFailure;
			return;
		}
		await this.#connectThroughBridge(directFailure ? `Could not connect directly. ${directFailure}` : null);
	}

	/** After `connectBluetooth` offered several printers: connect to this one. */
	async chooseBluetoothPrinter(printer: PairedPrinter): Promise<void> {
		const session = this.#bridge;
		this.#bridge = null;
		this.bluetoothChoices = null;
		if (!session || this.connection !== 'disconnected') {
			session?.close();
			return;
		}
		this.message = null;
		this.connection = 'connecting';
		this.link = 'bluetooth';
		try {
			await this.#openThroughBridge(session, printer);
		} catch (error) {
			session.close();
			this.connection = 'disconnected';
			this.link = null;
			this.message = describeConnectFailure(error, 'bluetooth');
		}
	}

	cancelBluetoothChoice(): void {
		this.#bridge?.close();
		this.#bridge = null;
		this.bluetoothChoices = null;
	}

	/** `notRunning`: what to say, besides the bridge instructions, if the bridge is not running. */
	async #connectThroughBridge(notRunning: string | null): Promise<void> {
		this.connection = 'connecting';
		this.link = 'bluetooth';
		let session: BridgeSession;
		try {
			session = await BridgeSession.connect();
		} catch {
			// Not running (or the browser blocked it): now, and only now, explain the bridge.
			this.connection = 'disconnected';
			this.link = null;
			this.bridgeHelp = true;
			this.message = notRunning;
			return;
		}
		try {
			const printers = await session.list();
			if (printers.length === 0) {
				throw new PrinterError(
					'transport',
					'No paired photo printer found. Pair the printer with this computer in its Bluetooth settings, then try again.'
				);
			}
			if (printers.length > 1) {
				this.#bridge = session;
				this.bluetoothChoices = printers;
				this.connection = 'disconnected';
				this.link = null;
				return;
			}
			await this.#openThroughBridge(session, printers[0]);
		} catch (error) {
			session.close();
			this.connection = 'disconnected';
			this.link = null;
			this.message = describeConnectFailure(error, 'bluetooth');
		}
	}

	async #openThroughBridge(session: BridgeSession, printer: PairedPrinter): Promise<void> {
		// A bridge before 0.2.0 ends the session on a plaintext frame: legacy only, through it.
		// Legacy after a failed probe needs a fresh link: the bridge takes one open per session,
		// so `reopen` goes through a new session (waiting while the old link closes).
		let reopened: BridgeSession | null = null;
		const open = async (fresh: boolean) => {
			if (!fresh) return session.open(printer.address);
			const next = await session.reopen(printer.address);
			reopened = next.session;
			return next.transport;
		};
		const path = await this.#attachBluetooth(open, printer.address, session.plaintext);
		this.bluetoothRoute = 'bridge';
		this.#record({
			at: Date.now(),
			dir: 'note',
			text:
				`connected over Bluetooth through the bridge ${session.version} (${PATH_NAME[path]}` +
				`${reopened ? ', on a fresh link' : ''}` +
				`${session.plaintext ? '' : '; this bridge version takes only the legacy path'})`
		});
		// From the pairing, so it is right: the direct route can use it next time.
		this.bluetoothMac = printer.address;
		saveMac(printer.address);
	}

	/** Close the connection (USB: release the interface so another program can use it). */
	async disconnect(): Promise<void> {
		await this.#client?.close().catch(() => {});
	}

	/**
	 * Re-read `mixed_status` (the idle poll). With `everything`, also re-read the other
	 * verified settings rows: counters, time left.
	 */
	async refresh(everything = false): Promise<void> {
		const client = this.#client;
		if (!client || this.#refreshing || this.jobActive) return;
		this.#refreshing = true;
		try {
			const status = await client.getStatus();
			if (everything) await client.refreshSettings({ maxAgeMs: 1000 });
			if (client !== this.#client) return;
			this.status = status;
			this.settings = client.settingValues();
			if (this.#messageFromPoll) {
				this.message = null;
				this.#messageFromPoll = false;
			}
		} catch (error) {
			if (client === this.#client && !client.closed) {
				this.message = `The printer is not answering. ${describe(error)}`;
				this.#messageFromPoll = true;
			}
		} finally {
			this.#refreshing = false;
		}
	}

	/**
	 * Print. `prepare` renders the JPEG; the protocol layer then checks the printer is idle,
	 * sends the job and waits for it to finish.
	 */
	async print(prepare: () => Promise<Uint8Array>): Promise<void> {
		const client = this.#client;
		if (!client || this.jobActive) return;

		const startedAt = Date.now();
		let view: JobView = { phase: 'preparing', startedAt, phaseSince: startedAt };
		const update = (patch: Partial<JobView>) => {
			const phaseChanged = patch.phase !== undefined && patch.phase !== view.phase;
			view = { ...view, ...patch, phaseSince: phaseChanged ? Date.now() : view.phaseSince };
			this.job = view;
		};
		this.job = view;

		try {
			const jpeg = await prepare();
			update({ totalBytes: jpeg.length });
			const result = await client.print(jpeg, (progress) => update(fromProgress(progress)));
			if (result.status && client === this.#client) {
				this.status = result.status;
				this.settings = client.settingValues();
			}
			update({ phase: 'finished', endedAt: Date.now(), totalChunks: result.chunks });
			void this.refresh(true); // the counters have moved
		} catch (error) {
			update({
				phase: 'error',
				failedIn: view.phase,
				message: describe(error),
				endedAt: Date.now()
			});
			void this.refresh();
		}
	}

	/** Back to the idle print panel after a finished or failed job. */
	clearJob(): void {
		if (!this.jobActive) this.job = IDLE;
	}

	/**
	 * Change a setting or run an action from the registry. The protocol layer only sends it
	 * if the entry is marked 'verified'; otherwise it throws and nothing reaches the printer.
	 */
	async applySetting(id: string, value: SettingValue): Promise<void> {
		const client = this.#client;
		if (!client || this.settingBusy) return;
		this.settingBusy = id;
		this.settingError = null;
		try {
			await client.writeSetting(id, value);
		} catch (error) {
			this.settingError = { id, message: describe(error) };
		} finally {
			if (client === this.#client) this.settings = client.settingValues();
			this.settingBusy = null;
		}
	}

	async #open(device: USBDevice, automatic: boolean): Promise<void> {
		if (this.connection !== 'disconnected') return;
		this.connection = 'connecting';
		this.link = 'usb';
		this.message = null;
		try {
			await this.#attach(await WebUsbTransport.open(device));
			this.#device = device;
		} catch (error) {
			this.connection = 'disconnected';
			this.link = null;
			const reason = describeConnectFailure(error, 'usb');
			this.message = automatic ? `Found the printer but could not connect. ${reason}` : reason;
		}
	}

	/**
	 * Connect over Bluetooth and return the path taken. `open(false)` opens the first link,
	 * `open(true)` a fresh one to the same printer.
	 *
	 * The printer fixes each link's mode with the first frame it gets on it and refuses frames
	 * of the other kind there (a plaintext -8201), so a link never carries both: the probe gets
	 * a link of its own. With `plaintext`, `device_info` in plaintext first; a reply keeps that
	 * link, plaintext. With `mac`, any other outcome but the link closing (-8201 from a printer
	 * not added to Mi Home, silence, an unreadable answer) closes it and opens a fresh link in
	 * legacy from its first frame, whose own requests then decide. Without `mac`, -8201 throws
	 * AddressNeeded and anything else fails the connection, as a port that is not the printer.
	 * `seen` records what the probe found, for the caller to act on if the connection fails
	 * later. Without `plaintext` (an old bridge), legacy from the first frame; `mac` is then
	 * required.
	 */
	async #attachBluetooth(
		open: (fresh: boolean) => Promise<Transport>,
		mac: string | null,
		plaintext: boolean,
		seen: ProbeOutcome = { printer: false, refused: false }
	): Promise<BluetoothPath> {
		if (!plaintext && !mac) throw new AddressNeeded();
		let fresh = false;
		if (plaintext) {
			try {
				await this.#attach(await open(false), plainWireFormat(), (client) => this.#probe(client, mac, seen));
				this.bluetoothPath = 'plain';
				return 'plain';
			} catch (error) {
				if (!(error instanceof ReconnectForLegacy)) throw error;
			}
			// #attach closed the probe's link before passing that on.
			fresh = true;
		}
		await this.#attach(await open(fresh), legacyWireFormat(mac as string));
		this.bluetoothPath = 'legacy';
		return 'legacy';
	}

	/** The plaintext probe on a link of its own; see `#attachBluetooth`. */
	async #probe(client: PrinterClient, mac: string | null, seen: ProbeOutcome): Promise<DeviceInfo> {
		try {
			const info = await client.getDeviceInfo();
			seen.printer = true;
			return info;
		} catch (error) {
			const refused = isNotActivatedRefusal(error);
			if (client.closed || (!mac && !refused)) throw error;
			seen.printer ||= refused;
			seen.refused ||= refused;
			const why = refused
				? 'the printer refused plaintext (-8201): it is not added to the Mi Home app'
				: `the plaintext probe did not work (${describe(error)})`;
			const next = mac ? 'reconnecting for the legacy path' : 'its Bluetooth address is needed';
			this.#record({ at: Date.now(), dir: 'note', text: `${why}; ${next}` });
			throw mac ? new ReconnectForLegacy() : new AddressNeeded();
		}
	}

	/**
	 * Talk to the printer through `transport`; USB unless `wire` says otherwise. For Bluetooth,
	 * `probe` runs first and may already bring `device_info`.
	 */
	async #attach(
		transport: Transport,
		wire?: WireFormat,
		probe?: (client: PrinterClient) => Promise<DeviceInfo | null>
	): Promise<void> {
		const client = new PrinterClient(transport, {
			wire,
			timing: this.#timing,
			log: (entry) => this.#record(entry)
		});
		const link = client.link;
		client.onClose = (error) => {
			if (this.#client === client) {
				const lost =
					link === 'usb'
						? 'The printer was switched off or unplugged.'
						: 'The Bluetooth connection to the printer was lost.';
				this.#lost(error ? lost : null);
			}
		};
		try {
			let info: DeviceInfo | null;
			let status: MixedStatus;
			if (link === 'usb') {
				info = await client.getDeviceInfo();
				status = await client.getStatus();
			} else {
				// The probe first, if any. Then mixed_status, verified on both paths, and
				// device_info if the probe did not bring it, without failing the connection over it.
				info = (await probe?.(client)) ?? null;
				status = await client.getStatus();
				info ??= await client.getDeviceInfo().catch((error: unknown) => {
					if (client.closed) throw error;
					return null;
				});
			}
			await client.refreshSettings({ maxAgeMs: Infinity });
			// onClose ignores a client that is not this.#client yet: check by hand.
			if (client.closed) throw new PrinterError('closed', 'The printer disconnected while connecting.');
			this.info = info;
			this.status = status;
			this.settings = client.settingValues();
		} catch (error) {
			client.onClose = null;
			await client.close().catch(() => {});
			throw error;
		}
		this.#client = client;
		this.connection = 'connected';
		this.bridgeHelp = false;
		this.addressNeeded = false;
		// Connected some other way (USB plugged in, say) while a Bluetooth pick was open.
		this.cancelBluetoothChoice();
		if (link === 'usb' && !this.bluetoothMac) {
			// Very likely the Bluetooth address too; only a suggestion, shown in the field.
			this.bluetoothMac = normalizeMac(String(this.info?.mac ?? '')) ?? '';
		}
		this.#startPolling();
	}

	#lost(message: string | null): void {
		this.#stopPolling();
		this.#client = null;
		this.#device = null;
		this.link = null;
		this.bluetoothRoute = null;
		this.bluetoothPath = null;
		this.connection = 'disconnected';
		this.info = null;
		this.status = null;
		this.settings = {};
		this.settingError = null;
		this.#messageFromPoll = false;
		if (message) this.message = message;
	}

	#startPolling(): void {
		this.#stopPolling();
		this.#pollTimer = setInterval(() => {
			if (document.visibilityState === 'visible') void this.refresh();
		}, TIMING.statusPollMs);
	}

	#stopPolling(): void {
		clearInterval(this.#pollTimer);
		this.#pollTimer = undefined;
	}

	#record(entry: WireLogEntry): void {
		this.log = [...this.log.slice(-(LOG_LIMIT - 1)), entry];
	}
}

export const printer = new Printer();

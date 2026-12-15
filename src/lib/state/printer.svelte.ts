/**
 * Reactive view of the printer connection for the UI. All protocol work is delegated to
 * `PrinterClient`; this file only owns connection lifecycle and what the panels display.
 *
 * Two links: USB (WebUSB) and Bluetooth, reached either through the Pocket Print bridge on this
 * computer (the address comes from the pairing) or, where the browser can open the port,
 * directly through Web Serial: the printer's serial port, or on a Mac (Chrome, Edge) its Apple
 * accessory channel through iAP2. On the serial port and through the bridge, a printer added to
 * the Mi Home app takes plaintext and needs no address, and one that was not needs the legacy,
 * address-keyed path (on the serial port the address can come from the printer's accessory
 * channel too, where the browser allows it: Chrome on Android); on the Mac's route every printer
 * uses the legacy path, keyed from the address the printer names there (see `connectBluetooth`).
 * The same client and allowlist serve all of them.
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
import { Iap2Error } from '../printer/iap2-link';
import { Iap2Transport, iap2WireFormat, type Iap2Step, type Iap2Timing } from '../printer/iap2-transport';
import {
	PrinterClient,
	UnreadableReplyError,
	isEndedJobState,
	isReadyToPrint,
	type Timing,
	type WireFormat
} from '../printer/protocol';
import { getSetting, type SettingValue, type SettingValues } from '../printer/settings';
import type { Transport } from '../printer/transport';
import type { DeviceInfo, MixedStatus, PrintProgress, WireLogEntry } from '../printer/types';
import { BridgeSession } from '../printer/local-bridge';
import {
	WebSerialTransport,
	grantedAccessoryPort,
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
	"This printer hasn't been added to the Mi Home app, and its Bluetooth address couldn't be read automatically. Enter the address below, then press Connect over Bluetooth again.";

/**
 * On a Mac, Chrome opens the printer's Bluetooth port only once per run (a macOS quirk): after
 * the port is closed, a direct connection needs the browser restarted.
 */
export function restartHint(browser: string): string {
	return `Quitting ${browser} (⌘Q) and reopening it lets it connect directly again.`;
}

function oncePerRun(browser: string): string {
	return (
		`On a Mac, ${browser} can open the printer's Bluetooth connection only once per run, so ` +
		`Connect over Bluetooth now uses the Pocket Print bridge. ${restartHint(browser)}`
	);
}

/** What the Mac's direct route is doing; it can take a while, so the panel says so. */
const ACCESSORY_STEP: Record<'opening' | Iap2Step | 'checking', string> = {
	opening: 'Opening the Bluetooth connection. On a Mac this can take about 15 seconds.',
	retrying: 'Still opening the Bluetooth connection…',
	linking: 'Setting up the connection…',
	checking: 'Checking the printer…'
};

const BRIDGE_STEP = 'Trying the Pocket Print bridge…';

/**
 * The address typed into the field, normalised ("AA:BB:CC:DD:EE:FF"), or null if it is not one.
 * The letter O counts as the digit 0: it never occurs in an address, and copying text off the
 * screen (Android's text selection) can turn a 0 into an O.
 */
export function addressFromInput(text: string): string | null {
	return normalizeMac(text.replace(/o/gi, '0'));
}

/** The address field holds something that is not an address. */
export const INVALID_ADDRESS =
	"That doesn't look like a Bluetooth address. It's six pairs of the digits 0–9 and the letters A–F, like 12:34:56:78:9A:BC.";

/** While the serial route reads the address of a printer not added to Mi Home from the printer. */
const ADDRESS_STEP = "Getting the printer's Bluetooth address from it…";

/**
 * Why the Mac's direct route did not work when the printer refused its first command (-8201).
 * The user typed no address there, so the general advice ("check the address") does not apply:
 * the bridge, which the app tries next, connects to every 1S.
 */
const REFUSED_DIRECT =
	"The printer refused the direct connection's first command (-8201). The Pocket Print bridge connects to every 1S instead.";

/**
 * Right after the Mac's direct route tried the port, how often a refused bridge open is tried
 * again. Each refusal took about 3.5 s live; one retry was not always enough.
 */
const BRIDGE_RETRIES_AFTER_DIRECT = 3;

/**
 * That refusal, in the bridge's words: its macOS helper failing at the RFCOMM stage with IOKit's
 * general error. The bridge sends no code, so the text is matched exactly; anything else (the
 * printer off, the printer busy, an unknown address, a timeout) is not retried.
 */
const REFUSED_AFTER_DIRECT = /^The printer refused the Bluetooth channel \(0xe00002bc\)\./;

function isRefusedAfterDirect(error: unknown): boolean {
	return isPrinterError(error, 'transport') && REFUSED_AFTER_DIRECT.test(error.message);
}

/** How a bridge connection after the Mac's direct route is to be treated; see `#connectThroughBridge`. */
interface BridgeAfterDirect {
	afterDirect?: boolean;
	hint?: string | null;
	notice?: string | null;
}

/** How the Mac's direct route ended. */
type AccessoryOutcome =
	| { kind: 'connected' }
	/** Something else connected meanwhile: nothing more to do. */
	| { kind: 'stopped' }
	/** The port chooser was closed without a port. */
	| { kind: 'chooser-closed' }
	/**
	 * Why it did not work; what to say if the bridge then connects (`notice`) or fails too
	 * (`hint`); and whether the port was tried, which the bridge's first open may trip over.
	 */
	| { kind: 'failed'; reason: string; notice: string | null; hint: string | null; triedPort: boolean };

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
	/** After the probe, a legacy link was opened with an address: its own requests decided. */
	legacy: boolean;
}

function describe(error: unknown): string {
	if (error instanceof PrinterError) return error.message;
	if (error instanceof DOMException && error.name === 'SecurityError') {
		return 'The browser blocked access to the printer. Check the site permissions and try again.';
	}
	return error instanceof Error ? error.message : String(error);
}

/**
 * Whether a failed legacy attempt, on a link after the printer refused the plaintext probe, puts
 * the address keying it in question (so the field to correct it is shown). `typed`: the address
 * was typed or remembered, not named by the printer itself.
 *
 *   yes   the printer refused it (-8201), its answer did not decrypt, or it stayed silent
 *   no    the link itself failed (the port did not open, a write failed: `transport`), or the
 *         printer answered under the key (an answer that decrypted, whatever its shape, or an
 *         error other than -8201): the address is right, whatever went wrong
 *   else  (a dropped link, say) only an address the user gave: one the printer named would
 *         send them hunting for nothing, and the next press reads it again
 */
function questionsAddress(error: unknown, typed: boolean): boolean {
	if (isNotActivatedRefusal(error) || error instanceof UnreadableReplyError) return true;
	if (isPrinterError(error, 'transport') || isPrinterError(error, 'unexpected-reply') || isPrinterError(error, 'rpc')) {
		return false;
	}
	if (isPrinterError(error, 'timeout')) return true;
	return typed;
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
	/** macOS: Web Serial cannot reach the print channel there (see `accessoryBluetooth`). */
	isMac = $state(false);
	/** Chrome, Edge or another Chromium: on a Mac its Web Serial reaches the printer's iAP2 channel. */
	isChromium = $state(false);
	/** The browser, as the restart hint names it: "Chrome", "Edge" or "the browser". */
	browserName = $state('Chrome');
	/** Try the printer's serial port directly before the bridge. */
	readonly directBluetooth = $derived(this.bluetoothSupported && !this.isMac);
	/**
	 * On a Mac in Chromium: try the printer's Apple accessory channel (iAP2) directly before the
	 * bridge, on the legacy path for every printer. Firefox's Web Serial on macOS reaches a port
	 * that passes no bytes, so not there.
	 */
	readonly accessoryBluetooth = $derived(this.bluetoothSupported && this.isMac && this.isChromium);
	/** Some Bluetooth route exists: the panel offers "Connect over Bluetooth". */
	readonly bluetoothOffered = $derived(this.bridgeSupported || this.directBluetooth || this.accessoryBluetooth);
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
	/** Something worth knowing about the connection that is not a problem. */
	notice = $state<string | null>(null);
	/** While connecting over Bluetooth: what is happening (the Mac's direct route takes a while). */
	connectStep = $state<string | null>(null);
	settingError = $state<{ id: string; message: string } | null>(null);
	settingBusy = $state<string | null>(null);

	job = $state.raw<JobView>(IDLE);
	log = $state.raw<WireLogEntry[]>([]);

	readonly connected = $derived(this.connection === 'connected');
	readonly jobActive = $derived(ACTIVE.includes(this.job.phase));
	/**
	 * The job in the print panel is on the printer this connection talks to: set when a print
	 * starts, cleared when the connection ends, so no control reaches a printer that never had it.
	 */
	#jobHere = $state(false);
	/**
	 * Offer Cancel and Resume: a job on this connection's printer, with its whole photo (the
	 * transfer holds the link until then), that the printer has not reported as ended. Also
	 * after the app stopped following it (an error report, a timeout).
	 */
	readonly jobControls = $derived.by(() => {
		const job = this.job;
		if (!this.#jobHere || !this.connected || job.jobId === undefined) return false;
		if (isEndedJobState(job.jobState)) return false;
		if (job.phase === 'printing') return true;
		if (job.phase !== 'error') return false;
		return (
			job.failedIn === 'printing' || (job.totalChunks !== undefined && job.chunk === job.totalChunks)
		);
	});
	/** `mixed_status` says idle with error 0. The protocol re-checks this before every job. */
	readonly ready = $derived(this.connected && isReadyToPrint(this.status));

	#client: PrinterClient | null = null;
	/** A bridge session waiting for the user to pick one of several printers. */
	#bridge: BridgeSession | null = null;
	/** How to treat the connection through that session (after the Mac's direct route). */
	#bridgeOptions: BridgeAfterDirect = {};
	/** Timeout overrides for every client (tests); the app uses TIMING as is. */
	readonly #timing: Partial<Timing>;
	/** Timing overrides for the iAP2 route (tests); the app uses IAP2.timing as is. */
	readonly #iap2Timing: Partial<Iap2Timing>;
	/** The port of the Mac's direct route while it is connected. */
	#accessoryPort: SerialPortLike | null = null;
	/** Ports this page has opened on the Mac's direct route: macOS lets Chrome open one only once per run. */
	readonly #spentPorts = new WeakSet<SerialPortLike>();
	/** The USB device in use, to match `disconnect` events. */
	#device: USBDevice | null = null;
	#pollTimer: ReturnType<typeof setInterval> | undefined;
	#refreshing = false;
	#messageFromPoll = false;

	constructor(options: { timing?: Partial<Timing>; iap2Timing?: Partial<Iap2Timing> } = {}) {
		this.#timing = options.timing ?? {};
		this.#iap2Timing = options.iap2Timing ?? {};
	}

	/** Call once from the page. Returns a cleanup function. */
	init(): () => void {
		this.secureContext = window.isSecureContext;
		this.usbSupported = isWebUsbSupported();
		this.bluetoothSupported = isWebSerialSupported();
		const nav = navigator as Navigator & {
			userAgentData?: { platform?: string; mobile?: boolean; brands?: { brand: string }[] };
		};
		// An empty value means unknown, in the client hints as in navigator.platform.
		const platform = nav.userAgentData?.platform || navigator.platform || '';
		// The bridge is a desktop program: phones and tablets never fall back to it. iPadOS
		// Safari says "Macintosh" by default; a touch screen gives it away.
		// Android tablets (and "desktop site" mode) report mobile: false, so check the rest too.
		const mobile =
			nav.userAgentData?.mobile === true ||
			/android/i.test(platform) ||
			/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) ||
			(/mac/i.test(platform) && navigator.maxTouchPoints > 1);
		this.isMac = /mac/i.test(platform) && !mobile;
		// Client hints exist in Chromium only; without them, the user agent string.
		const brands = nav.userAgentData?.brands?.map(({ brand }) => brand);
		const ua = navigator.userAgent;
		this.isChromium = brands ? brands.includes('Chromium') : /\b(?:Chrome|Chromium)\//.test(ua) && !/Firefox\//.test(ua);
		this.browserName =
			brands?.includes('Microsoft Edge') || (!brands && /\bEdg\//.test(ua))
				? 'Edge'
				: brands?.includes('Google Chrome') || (!brands && /\bChrome\//.test(ua))
					? 'Chrome'
					: 'the browser';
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
		this.notice = null;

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
	 * printer's serial port directly; no address is needed for that. On a Mac in Chrome or Edge,
	 * first try that Apple accessory channel instead, through iAP2 (`#connectAccessory`): legacy
	 * from the first frame, keyed from the address the printer names there (or, failing that, one
	 * an earlier connection proved; with neither, plaintext). If the chooser is closed without a
	 * port, the port does not open, or the printer does not answer through it, fall back to the
	 * Pocket Print bridge on this computer, which finds the printer from its pairing.
	 * `bridgeHelp` asks the user to start the bridge only when it was needed and is not running.
	 *
	 * On the serial port and through the bridge, once a link is open the path is detected
	 * (`#attachBluetooth`): `device_info` in plaintext first. A printer added to the Mi Home app answers it, and the connection stays plaintext.
	 * One that was not answers `event.rpt_err` -8201. If the address is known (the bridge's
	 * pairing, remembered, from USB, or typed), the app then closes that link and opens a fresh
	 * one for legacy (the printer fixes each link's mode with its first frame), and so it does
	 * after any other failed probe but a closed link. If it is not known, on the serial port the
	 * app reads it from the printer's Apple accessory channel, where the browser allows that
	 * (`#addressFromAccessory`: Chrome on Android), and goes on in legacy with it. If that does
	 * not work either, -8201 stops the connection and asks for it (`addressNeeded`); the next
	 * press reuses the port without the chooser.
	 *
	 * Must be called from a click: the direct route may show the browser's port chooser.
	 */
	async connectBluetooth(): Promise<void> {
		if (this.connection !== 'disconnected') return;
		this.cancelBluetoothChoice();
		this.message = null;
		this.notice = null;
		this.bridgeHelp = false;
		try {
			await this.#connectBluetooth();
		} finally {
			this.connectStep = null;
		}
	}

	async #connectBluetooth(): Promise<void> {
		let directFailure: string | null = null;
		/** After the Mac's direct route did not work: what to tell the user, and how to treat the bridge. */
		let accessory: Extract<AccessoryOutcome, { kind: 'failed' }> | null = null;
		if (this.directBluetooth) {
			// Only the legacy path needs it, and only for a printer not added to Mi Home.
			const mac = addressFromInput(this.bluetoothMac);
			if (this.addressNeeded && mac === null && this.bluetoothMac.trim() !== '') {
				// Typed into the field, but not an address: say so rather than go on without it.
				this.message = INVALID_ADDRESS;
				return;
			}
			// Show the address as it is used (an O typed for a 0 corrected, the format tidied).
			if (mac !== null) this.bluetoothMac = mac;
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
			const seen: ProbeOutcome = { printer: false, refused: false, legacy: false };
			try {
				// Legacy after a failed probe needs a fresh link: the same port, opened again.
				const open = (fresh: boolean, address: string | null) =>
					fresh ? WebSerialTransport.reopen(port, address) : WebSerialTransport.open(port, address);
				// With no address known, a printer not added to Mi Home names its own on its
				// accessory channel (Chrome on Android allows that port along with this one).
				const findAddress = mac ? undefined : () => this.#addressFromAccessory();
				const { path, address } = await this.#attachBluetooth(open, mac, true, seen, findAddress);
				this.bluetoothRoute = 'direct';
				this.#note(
					`connected over Bluetooth directly (Web Serial, ${PATH_NAME[path]}` +
						`${path === 'legacy' && address !== mac ? ', with the address the printer named on its accessory channel' : ''})`
				);
				if (path === 'legacy' && address) {
					// The address worked: remember it.
					this.bluetoothMac = address;
					saveMac(address);
				} else {
					this.#rememberReportedMac();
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
				// Not added to Mi Home, and the legacy link with the address failed: show the field if that
				// puts the address in question, so it can be corrected (`questionsAddress`). For the address
				// the printer named, also hide a field left from an earlier attempt: nothing typed to keep.
				// An answer on the legacy link, whatever it said, came from the printer.
				if (seen.legacy && (isPrinterError(error, 'rpc') || isPrinterError(error, 'unexpected-reply'))) seen.printer = true;
				if (seen.refused) {
					const questioned = questionsAddress(error, mac !== null);
					if (mac === null) this.addressNeeded = questioned;
					else if (questioned) this.addressNeeded = true;
				} else if (seen.legacy && (isNotActivatedRefusal(error) || error instanceof UnreadableReplyError)) {
					// The probe failed some other way (silence, say), and then the printer refused the
					// legacy key or answered in a way it did not decrypt: the address is wrong.
					this.addressNeeded = true;
				}
				// The browser cannot tell us which device a port belongs to, so the port may be the
				// wrong one (another paired device). Forget it, so the next try shows the list,
				// unless the printer has answered on it.
				if (!seen.printer) void port.forget?.().catch(() => {});
				directFailure =
					`${describeConnectFailure(error, 'bluetooth')}` +
					(seen.printer ? '' : ' Check that you picked the printer in the list (its Bluetooth name).');
				this.#note(
					`direct Bluetooth (Web Serial) did not work: ${directFailure}${this.bridgeSupported ? ' Trying the bridge.' : ''}`
				);
			}
		} else if (this.accessoryBluetooth) {
			const outcome = await this.#connectAccessory();
			if (outcome.kind === 'connected' || outcome.kind === 'stopped') return;
			if (outcome.kind === 'chooser-closed') {
				// Not an error, but the printer may not have been in the list: the bridge can still reach it.
				if (this.bridgeSupported && this.connection === 'disconnected') await this.#connectThroughBridge(null);
				return;
			}
			directFailure = outcome.reason;
			accessory = outcome;
		}

		// A USB printer may have connected meanwhile: leave that connection alone.
		if (this.#connectedElsewhere()) return;
		if (!this.bridgeSupported) {
			this.connection = 'disconnected';
			this.link = null;
			this.message = directFailure;
			return;
		}
		await this.#connectThroughBridge(directFailure ? `Could not connect directly. ${directFailure}` : null, {
			afterDirect: accessory?.triedPort ?? false,
			hint: accessory?.hint ?? null,
			notice: accessory?.notice ?? null
		});
	}

	/** Something other than this Bluetooth attempt has connected, or is connecting (USB). */
	#connectedElsewhere(): boolean {
		return this.connection === 'connected' || (this.connection === 'connecting' && this.link !== 'bluetooth');
	}

	/**
	 * The direct route on a Mac in Chromium: iAP2 on the printer's Apple accessory channel
	 * (Iap2Transport), through the port this site was already allowed or the one picked in the
	 * chooser, then the legacy path from the first frame, keyed from the Bluetooth address the
	 * printer names in its iAP2 identification. No plaintext probe: the printer fixes the link's
	 * mode with its first frame, and a second link would need a browser restart here, while
	 * legacy works on every 1S, added to Mi Home or not. Anything that fails (no address in the
	 * identification, a refusal, no answer) is left to the bridge; the outcome says why, for the
	 * log and the user.
	 *
	 * macOS lets Chrome open the port once per run: once this page has opened it, it is not
	 * tried again (closing it, on a failure here or on Disconnect, spends it), and the bridge
	 * takes over with a hint that restarting the browser brings the direct route back. The
	 * first open often fails after ~10 s and an immediate second one works (Iap2Transport.open
	 * does both), so `connectStep` tells the user it is still going.
	 */
	async #connectAccessory(): Promise<AccessoryOutcome> {
		const browser = this.browserName;
		let port: SerialPortLike;
		try {
			const granted = await grantedBluetoothPort();
			// A USB printer may have connected meanwhile (here and after every await until the port
			// is opened): then there is nothing more to do.
			if (this.connection !== 'disconnected') return { kind: 'stopped' };
			if (granted && this.#spentPorts.has(granted)) return this.#accessorySpent();
			port = granted ?? (await requestBluetoothPort());
		} catch (error) {
			if (this.connection !== 'disconnected') return { kind: 'stopped' };
			if (error instanceof DOMException && error.name === 'NotFoundError') return { kind: 'chooser-closed' };
			return this.#accessoryFailed(describe(error));
		}
		if (this.connection !== 'disconnected') return { kind: 'stopped' };
		if (this.#spentPorts.has(port)) return this.#accessorySpent();

		this.connection = 'connecting';
		this.link = 'bluetooth';
		this.connectStep = ACCESSORY_STEP.opening;
		let transport: Iap2Transport;
		try {
			transport = await Iap2Transport.open(port, {
				timing: this.#iap2Timing,
				log: (text) => this.#note(text),
				onStep: (step) => (this.connectStep = ACCESSORY_STEP[step]),
				// Saved only after a connection worked, so a proven one; used only if the printer's
				// identification names no usable address.
				rememberedAddress: loadMac() || null
			});
		} catch (error) {
			const stage = error instanceof Iap2Error ? error.stage : 'setup';
			// It opened, and was closed again: this run of the browser cannot open it again.
			if (!(error instanceof Iap2Error) || error.portOpened) this.#spentPorts.add(port);
			const reason = describeConnectFailure(error, 'bluetooth');
			if (stage === 'detect') {
				// Nothing iAP2 came back: most likely not the printer. Forget the port, so the next
				// try shows the list again.
				void port.forget?.().catch(() => {});
				return this.#accessoryFailed(`${reason} Check that you picked the printer in the list (its Bluetooth name).`, {
					triedPort: true
				});
			}
			if (stage === 'open') {
				// The printer may be off, or this run of the browser has used the port before.
				return this.#accessoryFailed(
					`${reason} If ${browser} connected to the printer directly before, ${restartHint(browser).replace(/^Q/, 'q')}`,
					{
						notice: `Connected through the Pocket Print bridge: ${browser} could not open the printer's Bluetooth connection. ${restartHint(browser)}`,
						hint: `If ${browser} connected to the printer directly before, ${restartHint(browser).replace(/^Q/, 'q')}`,
						triedPort: true
					}
				);
			}
			return this.#accessoryFailed(reason, { triedPort: true });
		}
		this.#spentPorts.add(port);
		this.connectStep = ACCESSORY_STEP.checking;
		// Set before the client is attached, so a link lost the moment it is connected is still
		// reported as this route's (with the restart hint).
		const { address, addressSource } = transport;
		this.#accessoryPort = port;
		this.bluetoothRoute = 'direct';
		this.bluetoothPath = address === null ? 'plain' : 'legacy';
		try {
			// mixed_status first. A -8201 here means the key (legacy) or plaintext (a printer not
			// added to Mi Home) was refused: the bridge may still get through.
			await this.#attach(transport, iap2WireFormat(address));
		} catch (error) {
			// #attach closed the transport, and with it the port.
			this.#accessoryPort = null;
			this.bluetoothRoute = null;
			this.bluetoothPath = null;
			// The refusal itself is in the wire log (the printer's event.rpt_err).
			const reason = isNotActivatedRefusal(error) ? REFUSED_DIRECT : describeConnectFailure(error, 'bluetooth');
			return this.#accessoryFailed(reason, { triedPort: true });
		}
		const how =
			address === null
				? 'plaintext, with no address named or remembered'
				: `legacy path, with the address ${addressSource === 'identification' ? 'from its identification' : 'remembered from an earlier connection'}`;
		this.#note(`connected over Bluetooth directly (Web Serial, iAP2 on the printer's accessory channel, ${how})`);
		if (address !== null) {
			// The address worked: remember it, as the other routes do (it replaces a stale one).
			this.bluetoothMac = address;
			saveMac(address);
		} else {
			this.#rememberReportedMac();
		}
		return { kind: 'connected' };
	}

	#accessorySpent(): AccessoryOutcome {
		const browser = this.browserName;
		this.#note(`direct Bluetooth (iAP2) skipped: this page already opened the printer's port, and macOS lets ${browser} open it only once per run`);
		return {
			kind: 'failed',
			reason: `On a Mac, ${browser} can open the printer's Bluetooth connection only once per run. ${restartHint(browser)}`,
			notice: `Connected through the Pocket Print bridge. ${restartHint(browser)}`,
			hint: restartHint(browser),
			triedPort: false
		};
	}

	#accessoryFailed(
		reason: string,
		extra: { notice?: string; hint?: string; triedPort?: boolean } = {}
	): AccessoryOutcome {
		this.#note(`direct Bluetooth (iAP2) did not work: ${reason}${this.bridgeSupported ? ' Trying the bridge.' : ''}`);
		return { kind: 'failed', reason, notice: extra.notice ?? null, hint: extra.hint ?? null, triedPort: extra.triedPort ?? false };
	}

	/**
	 * The printer named its own Bluetooth address in device_info. It fills a gap, for a later
	 * legacy connection; it never replaces an address a connection proved.
	 */
	#rememberReportedMac(): void {
		if (loadMac()) return;
		const reported = normalizeMac(String(this.info?.mac ?? ''));
		if (reported) {
			saveMac(reported);
			this.bluetoothMac = reported;
		}
	}

	/** After `connectBluetooth` offered several printers: connect to this one. */
	async chooseBluetoothPrinter(printer: PairedPrinter): Promise<void> {
		const session = this.#bridge;
		const options = this.#bridgeOptions;
		this.#bridge = null;
		this.#bridgeOptions = {};
		this.bluetoothChoices = null;
		if (!session || this.connection !== 'disconnected') {
			session?.close();
			return;
		}
		this.message = null;
		this.connection = 'connecting';
		this.link = 'bluetooth';
		await this.#openChosenThroughBridge(session, printer, options);
	}

	cancelBluetoothChoice(): void {
		this.#bridge?.close();
		this.#bridge = null;
		this.#bridgeOptions = {};
		this.bluetoothChoices = null;
	}

	/**
	 * `notRunning`: what to say, besides the bridge instructions, if the bridge is not running.
	 * After the Mac's direct route: `afterDirect`, it has just tried the printer's port (see
	 * `#openThroughBridge`); `hint`, added to the message if the bridge is running but fails
	 * too; `notice`, shown once connected. They also hold if the user first has to pick one of
	 * several printers.
	 */
	async #connectThroughBridge(notRunning: string | null, options: BridgeAfterDirect = {}): Promise<void> {
		this.connection = 'connecting';
		this.link = 'bluetooth';
		this.connectStep = BRIDGE_STEP;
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
		let printers: PairedPrinter[];
		try {
			printers = await session.list();
			if (printers.length === 0) {
				throw new PrinterError(
					'transport',
					'No paired photo printer found. Pair the printer with this computer in its Bluetooth settings, then try again.'
				);
			}
		} catch (error) {
			session.close();
			this.connection = 'disconnected';
			this.link = null;
			this.message = describeConnectFailure(error, 'bluetooth');
			return;
		}
		if (printers.length > 1) {
			this.#bridge = session;
			this.#bridgeOptions = options;
			this.bluetoothChoices = printers;
			this.connection = 'disconnected';
			this.link = null;
			return;
		}
		await this.#openChosenThroughBridge(session, printers[0], options);
	}

	/** Open `printer` through `session`; on failure say why (with the hint), on success the notice. */
	async #openChosenThroughBridge(session: BridgeSession, printer: PairedPrinter, options: BridgeAfterDirect): Promise<void> {
		try {
			await this.#openThroughBridge(session, printer, options.afterDirect ?? false);
		} catch (error) {
			session.close();
			this.connection = 'disconnected';
			this.link = null;
			const failure = describeConnectFailure(error, 'bluetooth');
			this.message = options.hint ? `${failure} ${options.hint}` : failure;
			return;
		}
		if (options.notice) this.notice = options.notice;
	}

	/**
	 * Open the printer through the bridge and detect the path. With `afterDirect`, the Mac's
	 * direct route has just tried the printer's port, and the bridge's opens may be refused for
	 * a few seconds while macOS lets go of that attempt (seen live, right after Chrome's failed
	 * opens: "The printer refused the Bluetooth channel (0xe00002bc)"; a new session seconds later
	 * opened), so that refusal, and only that one, is tried again, through a new session each
	 * time, up to BRIDGE_RETRIES_AFTER_DIRECT times.
	 */
	async #openThroughBridge(session: BridgeSession, printer: PairedPrinter, afterDirect = false): Promise<void> {
		// A bridge before 0.2.0 ends the session on a plaintext frame: legacy only, through it.
		// Legacy after a failed probe needs a fresh link: the bridge takes one open per session,
		// so `reopen` goes through a new session (waiting while the old link closes).
		let current = session;
		let reopened = false;
		const reopen = async () => {
			const next = await current.reopen(printer.address);
			current = next.session;
			return next.transport;
		};
		const open = async (fresh: boolean) => {
			if (fresh) {
				reopened = true;
				return reopen();
			}
			let tries = 0;
			for (;;) {
				try {
					return tries === 0 ? await current.open(printer.address) : await reopen();
				} catch (error) {
					if (!afterDirect || !isRefusedAfterDirect(error) || tries >= BRIDGE_RETRIES_AFTER_DIRECT) throw error;
					tries++;
					this.#note(
						`the bridge could not open the printer right after the direct attempt (${describe(error)}); ` +
							`trying again (${tries}/${BRIDGE_RETRIES_AFTER_DIRECT})`
					);
				}
			}
		};
		const { path } = await this.#attachBluetooth(open, printer.address, session.plaintext);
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
		// A failed cancel / resume belongs to the previous job.
		if (this.settingError && getSetting(this.settingError.id)?.jobControl) this.settingError = null;

		const startedAt = Date.now();
		const { update, phase } = this.#trackJob({ phase: 'preparing', startedAt, phaseSince: startedAt });
		this.#jobHere = true;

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
				failedIn: phase(),
				message: describe(error),
				endedAt: Date.now()
			});
			void this.refresh();
		}
	}

	/**
	 * Show `initial` in the print panel and return how to update it: `update` merges a patch
	 * (restarting the phase clock when the phase changes), `phase` reads the current one.
	 */
	#trackJob(initial: JobView): { update: (patch: Partial<JobView>) => void; phase: () => JobPhase } {
		let view = initial;
		this.job = view;
		return {
			update: (patch) => {
				const phaseChanged = patch.phase !== undefined && patch.phase !== view.phase;
				view = { ...view, ...patch, phaseSince: phaseChanged ? Date.now() : view.phaseSince };
				this.job = view;
			},
			phase: () => view.phase
		};
	}

	/**
	 * Follow a stopped job again (the person just pressed Cancel or Resume on it), so the panel
	 * shows what the printer does with it: printing and finished, or cancelled.
	 */
	async #follow(client: PrinterClient, jobId: number): Promise<void> {
		const { update } = this.#trackJob({
			...this.job,
			phase: 'printing',
			phaseSince: Date.now(),
			jobState: null,
			failedIn: undefined,
			message: undefined,
			endedAt: undefined
		});
		try {
			const result = await client.followJob(jobId, (progress) => update(fromProgress(progress)));
			if (result.status && client === this.#client) {
				this.status = result.status;
				this.settings = client.settingValues();
			}
			update({ phase: 'finished', endedAt: Date.now() });
			void this.refresh(true);
		} catch (error) {
			update({ phase: 'error', failedIn: 'printing', message: describe(error), endedAt: Date.now() });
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
		let sent = false;
		try {
			await client.writeSetting(id, value);
			sent = true;
		} catch (error) {
			// Not if the connection went meanwhile: that cleared it, and this one is stale.
			if (client === this.#client) this.settingError = { id, message: describe(error) };
		} finally {
			if (client === this.#client) this.settings = client.settingValues();
			this.settingBusy = null;
		}
		if (!sent || client !== this.#client) return;
		const { jobId } = this.job;
		if (getSetting(id)?.jobControl && this.job.phase === 'error' && this.jobControls && jobId !== undefined) {
			void this.#follow(client, jobId);
		} else {
			void this.refresh(true); // an action can move what the panel shows ("Prints until cleaning")
		}
	}

	async #open(device: USBDevice, automatic: boolean): Promise<void> {
		if (this.connection !== 'disconnected') return;
		this.connection = 'connecting';
		this.link = 'usb';
		this.message = null;
		this.notice = null;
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
	 * Connect over Bluetooth and return the path taken, with the address keying it on the
	 * legacy path. `open(false, address)` opens the first link, `open(true, address)` a fresh one
	 * to the same printer; `address` is the one the link's legacy frames are keyed with, if any.
	 *
	 * The printer fixes each link's mode with the first frame it gets on it and refuses frames
	 * of the other kind there (a plaintext -8201), so a link never carries both: the probe gets
	 * a link of its own. With `plaintext`, `device_info` in plaintext first; a reply keeps that
	 * link, plaintext. With `mac`, any other outcome but the link closing (-8201 from a printer
	 * not added to Mi Home, silence, an unreadable answer) closes it and opens a fresh link in
	 * legacy from its first frame, whose own requests then decide. Without `mac`, -8201 asks
	 * `findAddress` for the printer's address, after the probe's link has closed, and goes on in
	 * legacy with it on a fresh link; without `findAddress`, or when it finds none, -8201 throws
	 * AddressNeeded. Anything else fails the connection, as a port that is not the printer.
	 * `seen` records what the probe found, for the caller to act on if the connection fails
	 * later. Without `plaintext` (an old bridge), legacy from the first frame; `mac` is then
	 * required.
	 */
	async #attachBluetooth(
		open: (fresh: boolean, address: string | null) => Promise<Transport>,
		mac: string | null,
		plaintext: boolean,
		seen: ProbeOutcome = { printer: false, refused: false, legacy: false },
		findAddress?: () => Promise<string | null>
	): Promise<{ path: BluetoothPath; address: string | null }> {
		if (!plaintext && !mac) throw new AddressNeeded();
		let address = mac;
		let fresh = false;
		if (plaintext) {
			try {
				const probe = (client: PrinterClient) => this.#probe(client, mac, seen, findAddress !== undefined);
				await this.#attach(await open(false, null), plainWireFormat(), probe);
				this.bluetoothPath = 'plain';
				return { path: 'plain', address: null };
			} catch (error) {
				if (error instanceof AddressNeeded && findAddress) {
					// #attach closed the probe's link: only now is the printer asked on another channel.
					address = await findAddress();
					if (!address) throw error;
				} else if (!(error instanceof ReconnectForLegacy)) {
					throw error;
				}
			}
			// #attach closed the probe's link before passing that on.
			fresh = true;
		}
		seen.legacy = true;
		await this.#attach(await open(fresh, address), legacyWireFormat(address as string));
		this.bluetoothPath = 'legacy';
		return { path: 'legacy', address };
	}

	/**
	 * The serial route's way to the address of a printer not added to Mi Home: its Apple
	 * accessory channel (iAP2), where the printer names its own Bluetooth address in its
	 * identification, as on the Mac's route. Chrome on Android allows that port along with the
	 * serial port picked in the chooser (`grantedAccessoryPort`); without it, or should anything
	 * fail there, null, and the user is asked for the address. `Iap2Transport.readAddress` opens
	 * the port, sets up iAP2 up to the identification and closes it again: no External Accessory
	 * session, no Hannto frame. The legacy connection then proves the address.
	 */
	async #addressFromAccessory(): Promise<string | null> {
		let port: SerialPortLike | null;
		try {
			port = await grantedAccessoryPort();
		} catch {
			port = null;
		}
		if (!port) {
			this.#note("its Bluetooth address can't be read from the printer here: this site may not use its accessory channel");
			return null;
		}
		this.connectStep = ADDRESS_STEP;
		try {
			const { address, problem } = await Iap2Transport.readAddress(port, {
				timing: this.#iap2Timing,
				log: (text) => this.#note(text)
			});
			this.#note(
				address
					? "read the printer's Bluetooth address from its accessory channel (iAP2 identification)"
					: `the printer's accessory channel named no usable Bluetooth address (${problem ?? 'none'})`
			);
			return address;
		} catch (error) {
			this.#note(`could not read the printer's Bluetooth address from its accessory channel: ${describe(error)}`);
			return null;
		} finally {
			this.connectStep = null;
		}
	}

	/** The plaintext probe on a link of its own; see `#attachBluetooth`. */
	async #probe(client: PrinterClient, mac: string | null, seen: ProbeOutcome, canFindAddress = false): Promise<DeviceInfo> {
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
			const next = mac
				? 'reconnecting for the legacy path'
				: canFindAddress
					? "reading its Bluetooth address from the printer's accessory channel"
					: 'its Bluetooth address is needed';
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
		// The Mac's direct route: its port is closed now, and this run of the browser cannot open
		// it again. Say so, whether the user disconnected or the link went away.
		const spent = this.#accessoryPort !== null;
		this.#accessoryPort = null;
		if (spent && message) message = `${message} ${oncePerRun(this.browserName)}`;
		// A notice describes the connection that just ended ("Connected through the bridge…"):
		// it goes with it, unless this is the Mac's Disconnect, which gets its own.
		this.notice = spent && !message ? `Disconnected. ${oncePerRun(this.browserName)}` : null;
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
		this.#jobHere = false;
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

	#note(text: string): void {
		this.#record({ at: Date.now(), dir: 'note', text });
	}
}

export const printer = new Printer();

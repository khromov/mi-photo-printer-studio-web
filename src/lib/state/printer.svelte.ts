/**
 * Reactive view of the printer connection for the UI. All protocol work is delegated to
 * `PrinterClient`; this file only owns connection lifecycle and what the panels display.
 */
import { TIMING } from '../printer/config';
import { PrinterError, isPrinterError } from '../printer/errors';
import { PrinterClient, isReadyToPrint } from '../printer/protocol';
import type { SettingValue, SettingValues } from '../printer/settings';
import { SimulatedPrinter } from '../printer/sim';
import type { Transport } from '../printer/transport';
import type { DeviceInfo, MixedStatus, PrintProgress, WireLogEntry } from '../printer/types';
import {
	WebUsbTransport,
	findPermittedPrinter,
	isPrinter,
	isWebUsbSupported,
	requestPrinter
} from '../printer/webusb';

export type Connection = 'disconnected' | 'connecting' | 'connected';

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

const IDLE: JobView = { phase: 'idle', startedAt: 0, phaseSince: 0 };
const ACTIVE: readonly JobPhase[] = ['preparing', 'checking', 'sending', 'printing'];
const LOG_LIMIT = 200;

function describe(error: unknown): string {
	if (error instanceof PrinterError) return error.message;
	if (error instanceof DOMException && error.name === 'SecurityError') {
		return 'The browser blocked access to the printer. Check the site permissions and try again.';
	}
	return error instanceof Error ? error.message : String(error);
}

function describeConnectFailure(error: unknown): string {
	if (isPrinterError(error, 'timeout')) {
		return 'The printer did not answer. Is it switched on (solid white LED)?';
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

class Printer {
	/** WebUSB is available (or demo mode is on). */
	supported = $state(true);
	secureContext = $state(true);
	/** `?demo`: a simulated printer, nothing is sent over USB. */
	demo = $state(false);

	connection = $state<Connection>('disconnected');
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
	#device: USBDevice | null = null;
	#pollTimer: ReturnType<typeof setInterval> | undefined;
	#refreshing = false;
	#messageFromPoll = false;

	/** Call once from the page. Returns a cleanup function. */
	init(): () => void {
		this.demo = new URLSearchParams(location.search).has('demo');
		this.secureContext = window.isSecureContext;
		this.supported = this.demo || isWebUsbSupported();
		// Demo mode never touches navigator.usb.
		if (this.demo || !isWebUsbSupported()) return () => {};

		const onDisconnect = (event: USBConnectionEvent) => {
			if (event.device === this.#device) this.#lost('The printer was switched off or unplugged.');
		};
		const onConnect = (event: USBConnectionEvent) => {
			if (this.connection === 'disconnected' && isPrinter(event.device)) {
				void this.#open(event.device, true);
			}
		};
		// The browser releases the interface on unload anyway; this makes it immediate.
		const onPageHide = () => void this.#client?.close().catch(() => {});

		navigator.usb.addEventListener('disconnect', onDisconnect);
		navigator.usb.addEventListener('connect', onConnect);
		window.addEventListener('pagehide', onPageHide);

		// Reconnect to a printer this origin was already allowed to use.
		findPermittedPrinter()
			.then((device) => {
				if (device && this.connection === 'disconnected') return this.#open(device, true);
			})
			.catch(() => {});

		return () => {
			navigator.usb.removeEventListener('disconnect', onDisconnect);
			navigator.usb.removeEventListener('connect', onConnect);
			window.removeEventListener('pagehide', onPageHide);
			this.#stopPolling();
			void this.#client?.close().catch(() => {});
		};
	}

	/** Must be called from a click: shows the browser's device chooser. */
	async connect(): Promise<void> {
		if (this.connection !== 'disconnected' || !this.supported) return;
		this.message = null;

		if (this.demo) {
			this.connection = 'connecting';
			try {
				await this.#attach(new SimulatedPrinter({ replyDelayMs: 60, printMs: 14000 }), null);
			} catch (error) {
				this.connection = 'disconnected';
				this.message = describeConnectFailure(error);
			}
			return;
		}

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

	/** Release the USB interface so another program can use the printer. */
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
		this.message = null;
		try {
			await this.#attach(await WebUsbTransport.open(device), device);
		} catch (error) {
			this.connection = 'disconnected';
			const reason = describeConnectFailure(error);
			this.message = automatic ? `Found the printer but could not connect. ${reason}` : reason;
		}
	}

	async #attach(transport: Transport, device: USBDevice | null): Promise<void> {
		const client = new PrinterClient(transport, { log: (entry) => this.#record(entry) });
		client.onClose = (error) => {
			if (this.#client === client) {
				this.#lost(error ? 'The printer was switched off or unplugged.' : null);
			}
		};
		try {
			const info = await client.getDeviceInfo();
			const status = await client.getStatus();
			await client.refreshSettings({ maxAgeMs: Infinity });
			this.info = info;
			this.status = status;
			this.settings = client.settingValues();
		} catch (error) {
			client.onClose = null;
			await client.close().catch(() => {});
			throw error;
		}
		this.#client = client;
		this.#device = device;
		this.connection = 'connected';
		this.#startPolling();
	}

	#lost(message: string | null): void {
		this.#stopPolling();
		this.#client = null;
		this.#device = null;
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

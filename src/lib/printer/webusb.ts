/**
 * WebUSB transport for interface 2 ("HanntoUSB") of the printer.
 *
 * `transferIn` has no timeout and cannot be cancelled, so individual reads are never raced.
 * One reader loop runs for the lifetime of the connection and pushes whatever arrives to the
 * protocol layer, which does its own waiting and timing out.
 */
import { USB } from './config';
import { PrinterError } from './errors';
import { assertSafeFrame } from './guard';
import type { Transport } from './transport';

/** WebUSB exists (Chromium) and the page is a secure context (https or localhost). */
export function isWebUsbSupported(): boolean {
	return typeof navigator !== 'undefined' && 'usb' in navigator && navigator.usb !== undefined;
}

export function isPrinter(device: USBDevice): boolean {
	return device.vendorId === USB.vendorId && device.productId === USB.productId;
}

/** Show the browser's device chooser. Must be called from a click handler. */
export function requestPrinter(): Promise<USBDevice> {
	return navigator.usb.requestDevice({
		filters: [{ vendorId: USB.vendorId, productId: USB.productId }]
	});
}

/** A printer this origin was already granted, if one is plugged in. Shows no prompt. */
export async function findPermittedPrinter(): Promise<USBDevice | null> {
	const devices = await navigator.usb.getDevices();
	return devices.find(isPrinter) ?? null;
}

function assertExpectedInterface(device: USBDevice): void {
	const iface = device.configuration?.interfaces.find(
		(candidate) => candidate.interfaceNumber === USB.interfaceNumber
	);
	const endpoints = iface?.alternate?.endpoints ?? [];
	const has = (direction: USBDirection, endpointNumber: number) =>
		endpoints.some(
			(endpoint) =>
				endpoint.direction === direction &&
				endpoint.endpointNumber === endpointNumber &&
				endpoint.type === 'bulk'
		);
	if (!has('out', USB.endpointOut) || !has('in', USB.endpointIn)) {
		throw new PrinterError(
			'transport',
			`This device does not expose the expected interface ${USB.interfaceNumber} ` +
				`with bulk endpoints ${USB.endpointOut} OUT / ${USB.endpointIn} IN. Not talking to it.`
		);
	}
}

export class WebUsbTransport implements Transport {
	readonly device: USBDevice;

	#onData: ((chunk: Uint8Array) => void) | null = null;
	#onClose: ((error?: Error) => void) | null = null;
	#closing = false;
	#ended = false;

	private constructor(device: USBDevice) {
		this.device = device;
	}

	/** open → selectConfiguration(1) only if none is active → claimInterface(2). */
	static async open(device: USBDevice): Promise<WebUsbTransport> {
		if (!isPrinter(device)) {
			throw new PrinterError('transport', 'That USB device is not the photo printer.');
		}
		if (!device.opened) await device.open();
		try {
			if (device.configuration === null) await device.selectConfiguration(USB.configuration);
			assertExpectedInterface(device);
			await device.claimInterface(USB.interfaceNumber);
		} catch (error) {
			await device.close().catch(() => {});
			throw error;
		}
		return new WebUsbTransport(device);
	}

	start(onData: (chunk: Uint8Array) => void, onClose: (error?: Error) => void): void {
		if (this.#onData) throw new Error('transport already started');
		this.#onData = onData;
		this.#onClose = onClose;
		void this.#readLoop();
	}

	async send(data: Uint8Array<ArrayBuffer>): Promise<void> {
		// Hard denylist: refuse firmware/OTA/reset-type commands, debug-shell text and
		// job_type ≠ 0 here, whatever the layers above asked for.
		assertSafeFrame(data);
		if (this.#closing || this.#ended) {
			throw new PrinterError('closed', 'The printer is no longer connected.');
		}
		// One transferOut per frame, exactly like the reference script's single ep_out.write().
		const result = await this.device.transferOut(USB.endpointOut, data);
		if (result.status !== 'ok' || result.bytesWritten !== data.length) {
			throw new PrinterError(
				'transport',
				`USB write ended with status "${result.status}" after ${result.bytesWritten} of ${data.length} bytes.`
			);
		}
	}

	/**
	 * `USBDevice.close()` aborts the pending transferIn, releases the claimed interface and
	 * closes the device, so that single call is all that is needed (and all that is safe to
	 * fire from a `pagehide` handler without waiting).
	 */
	async close(): Promise<void> {
		if (this.#closing) return;
		this.#closing = true;
		try {
			if (this.device.opened) await this.device.close();
		} catch {
			// already gone
		}
		this.#end();
	}

	async #readLoop(): Promise<void> {
		while (!this.#closing) {
			let result: USBInTransferResult;
			try {
				result = await this.device.transferIn(USB.endpointIn, USB.readLength);
			} catch (error) {
				// Rejects when the device is unplugged or switched off, or when close() aborts it.
				this.#end(this.#closing ? undefined : toError(error));
				return;
			}
			if (this.#closing) break;
			if (result.status === 'stall') {
				try {
					await this.device.clearHalt('in', USB.endpointIn);
				} catch (error) {
					this.#end(toError(error));
					return;
				}
				continue;
			}
			const view = result.data;
			if (view && view.byteLength > 0) {
				this.#onData?.(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
			} else {
				// Zero-length read: yield so a chatty device cannot spin this loop.
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		}
		this.#end();
	}

	#end(error?: Error): void {
		if (this.#ended) return;
		this.#ended = true;
		this.#onClose?.(error);
		// The reader failed but the device may still be attached: release the interface, or
		// this tab keeps it claimed and no other program can use the printer.
		if (error && !this.#closing) void this.close();
	}
}

function toError(error: unknown): Error {
	return error instanceof Error ? error : new Error(String(error));
}

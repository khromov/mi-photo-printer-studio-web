/**
 * Test-only: a Platform whose "Bluetooth" is the app's fake printer in Bluetooth mode. Nothing
 * here touches a radio. The CLI must not import this file.
 */
import { FakePrinter, TEST_BLUETOOTH_MAC, type FakePrinterOptions } from '../../src/lib/printer/test-utils';
import { BridgeError, type Link, type PairedDevice, type Platform } from './platform';

export interface FakePlatform extends Platform {
	/** The printer behind the most recent open(), if any. */
	printer: FakePrinter | null;
	/** Every printer connection opened, in order: one FakePrinter per RFCOMM link. */
	printers: FakePrinter[];
	/** What happened to the links, in order: "open", "close", "closed" (helper gone). */
	events: string[];
	/** How long a closing link's helper takes to exit. */
	closeDelayMs: number;
	opens: Array<{ address: string; channel: number }>;
	/** Make the next open() fail like a sleeping printer. */
	failNextOpen: string | null;
	/** Make link.write report a full buffer until drain() is called. */
	backpressure: boolean;
	/** How many drain listeners are waiting. */
	drainListeners: number;
	drain(): void;
}

export const FAKE_DEVICES: PairedDevice[] = [
	{ name: 'Studio Headphones', address: '02:00:00:00:00:01' },
	// macOS reports lowercase, hyphenated addresses through some APIs; the bridge normalises.
	{ name: 'Xiaomi...Photo Printer 1S-B146', address: TEST_BLUETOOTH_MAC.toLowerCase().replaceAll(':', '-') }
];

export function fakePlatform(printerOptions: FakePrinterOptions = {}): FakePlatform {
	const drainCallbacks: Array<() => void> = [];
	const platform: FakePlatform = {
		name: 'fake',
		printer: null,
		printers: [],
		events: [],
		closeDelayMs: 0,
		opens: [],
		failNextOpen: null,
		backpressure: false,
		drainListeners: 0,
		drain: () => {
			const waiting = drainCallbacks.splice(0);
			platform.drainListeners = 0;
			waiting.forEach((callback) => callback());
		},
		listPaired: async () => FAKE_DEVICES.map((device) => ({ ...device })),
		open: async (address, channel, events): Promise<Link> => {
			platform.opens.push({ address, channel });
			if (platform.failNextOpen) {
				const reason = platform.failNextOpen;
				platform.failNextOpen = null;
				throw new BridgeError(reason);
			}
			const printer = new FakePrinter({ bluetoothMac: TEST_BLUETOOTH_MAC, ...printerOptions });
			platform.printer = printer;
			platform.printers.push(printer);
			platform.events.push('open');
			let closing = false;
			printer.start(
				(chunk) => events.data(chunk.slice()),
				() => {
					if (!closing) events.closed('The printer closed the Bluetooth connection.');
				}
			);
			return {
				write: (bytes) => {
					void printer.send(bytes.slice() as Uint8Array<ArrayBuffer>);
					return !platform.backpressure;
				},
				onDrain: (callback) => {
					drainCallbacks.push(callback);
					platform.drainListeners = drainCallbacks.length;
				},
				close: async () => {
					closing = true;
					platform.events.push('close');
					void printer.close();
					await new Promise((resolve) => setTimeout(resolve, platform.closeDelayMs));
					platform.events.push('closed');
				}
			};
		}
	};
	return platform;
}

/**
 * WebUsbTransport against a mock USBDevice (a plain object; nothing here can reach real USB).
 * The mock's endpoints are wired to the fake printer from test-utils.ts, so the last test runs
 * the whole stack: client → guard → transferOut / reader loop on transferIn → client.
 */
import { describe, expect, it, vi } from 'vitest';
import { encodeJsonCommand, PrinterClient } from './protocol';
import { FakePrinter, SAMPLE_DEVICE_INFO, SAMPLE_STATUS } from './test-utils';
import { WebUsbTransport } from './webusb';

const text = (value: string) => new TextEncoder().encode(value);

function endpoints(numbers: Array<[number, 'in' | 'out']>) {
	return numbers.map(([endpointNumber, direction]) => ({
		endpointNumber,
		direction,
		type: 'bulk',
		packetSize: 512
	}));
}

const CONFIGURATION = {
	configurationValue: 1,
	interfaces: [
		{ interfaceNumber: 0, alternate: { endpoints: endpoints([[1, 'out'], [1, 'in']]) } },
		{ interfaceNumber: 1, alternate: { endpoints: endpoints([[7, 'out'], [7, 'in']]) } },
		{ interfaceNumber: 2, alternate: { endpoints: endpoints([[6, 'out'], [6, 'in']]) } }
	]
};

function mockDevice(options: { configured?: boolean; configuration?: unknown; productId?: number } = {}) {
	const printer = new FakePrinter();
	const inbox: Uint8Array[] = [];
	let pendingRead: { resolve: (r: unknown) => void; reject: (e: Error) => void } | null = null;

	const deliver = () => {
		if (!pendingRead || inbox.length === 0) return;
		const chunk = inbox.shift()!;
		const { resolve } = pendingRead;
		pendingRead = null;
		resolve({ status: 'ok', data: new DataView(chunk.buffer, chunk.byteOffset, chunk.byteLength) });
	};
	printer.start(
		(chunk) => {
			inbox.push(chunk.slice());
			deliver();
		},
		() => {}
	);

	const configuration = options.configuration ?? CONFIGURATION;
	const device = {
		vendorId: 0x302c,
		productId: options.productId ?? 0x4012,
		opened: false,
		configuration: options.configured === false ? null : configuration,
		open: vi.fn(async () => {
			device.opened = true;
		}),
		close: vi.fn(async () => {
			device.opened = false;
			pendingRead?.reject(new DOMException('The transfer was cancelled.', 'AbortError'));
			pendingRead = null;
		}),
		selectConfiguration: vi.fn(async () => {
			device.configuration = configuration;
		}),
		claimInterface: vi.fn(async () => {}),
		releaseInterface: vi.fn(async () => {}),
		clearHalt: vi.fn(async () => {}),
		transferIn: vi.fn(
			(_endpoint: number, _length: number) =>
				new Promise((resolve, reject) => {
					pendingRead = { resolve, reject };
					deliver();
				})
		),
		transferOut: vi.fn(async (_endpoint: number, data: Uint8Array<ArrayBuffer>) => {
			await printer.send(data);
			return { status: 'ok', bytesWritten: data.byteLength };
		})
	};

	/** Simulate the printer being switched off: the pending read fails. */
	const unplug = () => {
		pendingRead?.reject(new DOMException('The device was disconnected.', 'NetworkError'));
		pendingRead = null;
	};

	return { device, usb: device as unknown as USBDevice, printer, unplug };
}

describe('WebUsbTransport', () => {
	it('opens, selects configuration 1 only when none is active, and claims interface 2', async () => {
		const fresh = mockDevice({ configured: false });
		await WebUsbTransport.open(fresh.usb);
		expect(fresh.device.open).toHaveBeenCalledTimes(1);
		expect(fresh.device.selectConfiguration).toHaveBeenCalledExactlyOnceWith(1);
		expect(fresh.device.claimInterface).toHaveBeenCalledExactlyOnceWith(2);

		const configured = mockDevice();
		await WebUsbTransport.open(configured.usb);
		expect(configured.device.selectConfiguration).not.toHaveBeenCalled();
		expect(configured.device.claimInterface).toHaveBeenCalledExactlyOnceWith(2);
	});

	it('refuses other devices and devices without the HanntoUSB endpoints', async () => {
		const other = mockDevice({ productId: 0x1234 });
		await expect(WebUsbTransport.open(other.usb)).rejects.toThrow(/not the photo printer/);
		expect(other.device.open).not.toHaveBeenCalled();

		const odd = mockDevice({
			configuration: { configurationValue: 1, interfaces: CONFIGURATION.interfaces.slice(0, 2) }
		});
		await expect(WebUsbTransport.open(odd.usb)).rejects.toMatchObject({ code: 'transport' });
		expect(odd.device.claimInterface).not.toHaveBeenCalled();
		expect(odd.device.close).toHaveBeenCalled();
	});

	it('closes the device again when the interface cannot be claimed', async () => {
		const busy = mockDevice();
		busy.device.claimInterface.mockRejectedValueOnce(
			new DOMException('Unable to claim interface.', 'NetworkError')
		);
		await expect(WebUsbTransport.open(busy.usb)).rejects.toThrow(/claim/);
		expect(busy.device.close).toHaveBeenCalledTimes(1);
	});

	it('writes to OUT 6 and keeps one transferIn(6, 16384) pending in a reader loop', async () => {
		const { device, usb, printer } = mockDevice();
		const transport = await WebUsbTransport.open(usb);
		const received: string[] = [];
		transport.start(
			(chunk) => received.push(new TextDecoder().decode(chunk)),
			() => {}
		);
		expect(device.transferIn).toHaveBeenCalledExactlyOnceWith(6, 16384);

		const frame = encodeJsonCommand('mixed_status', {}, 5);
		await transport.send(frame);
		expect(device.transferOut).toHaveBeenCalledExactlyOnceWith(6, frame);
		await vi.waitFor(() => expect(received).toHaveLength(1));
		expect(JSON.parse(received[0])).toEqual({ result: SAMPLE_STATUS, id: 5 });
		expect(device.transferIn).toHaveBeenCalledTimes(2); // the loop is already waiting again

		printer.inject('unsolicited');
		await vi.waitFor(() => expect(received).toEqual([received[0], 'unsolicited']));
		await transport.close();
	});

	it.each([
		['a firmware upgrade', encodeJsonCommand('upgrade-firmware', {}, 1)],
		['an OTA query', encodeJsonCommand('ota-info', {}, 1)],
		['a factory reset', encodeJsonCommand('set_prop', ['factory_reset'], 1)],
		['a debug-shell line', text('help\n')],
		['producttest', text('producttest\n')],
		['job_type 1', encodeJsonCommand('print_job', { job_type: 1, file_size: 10 }, 1)]
	])('never passes %s to transferOut', async (_name, frame) => {
		const { device, usb } = mockDevice();
		const transport = await WebUsbTransport.open(usb);
		transport.start(
			() => {},
			() => {}
		);
		await expect(transport.send(frame)).rejects.toMatchObject({ code: 'forbidden' });
		expect(device.transferOut).not.toHaveBeenCalled();
		await transport.close();
	});

	it('close() closes the device, ends the reader loop and reports a clean close', async () => {
		const { device, usb } = mockDevice();
		const transport = await WebUsbTransport.open(usb);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		await transport.close();
		await transport.close();
		expect(device.close).toHaveBeenCalledTimes(1);
		expect(onClose).toHaveBeenCalledExactlyOnceWith(undefined);
		await expect(transport.send(encodeJsonCommand('mixed_status', {}, 1))).rejects.toMatchObject({
			code: 'closed'
		});
		const reads = device.transferIn.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(device.transferIn).toHaveBeenCalledTimes(reads);
	});

	it('reports an error when the printer is switched off or unplugged', async () => {
		const { usb, unplug } = mockDevice();
		const transport = await WebUsbTransport.open(usb);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		unplug();
		await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
		expect(onClose.mock.calls[0][0]).toBeInstanceOf(Error);
	});

	it('releases the device when the reader fails, so no claim is left behind', async () => {
		const { device, usb, unplug } = mockDevice();
		const transport = await WebUsbTransport.open(usb);
		const onClose = vi.fn();
		transport.start(() => {}, onClose);
		unplug(); // transferIn rejects; the device may still be attached
		await vi.waitFor(() => expect(device.close).toHaveBeenCalledTimes(1));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it('carries a whole print through the mock device', async () => {
		const { device, usb, printer } = mockDevice();
		const client = new PrinterClient(await WebUsbTransport.open(usb), {
			timing: { pollIntervalMs: 5 }
		});
		expect(await client.getDeviceInfo()).toEqual(SAMPLE_DEVICE_INFO);

		const jpeg = new Uint8Array(23456).map((_, i) => (i * 7) & 0xff);
		jpeg.set([0xff, 0xd8, 0xff, 0xe0]);
		const result = await client.print(jpeg);

		expect(result).toMatchObject({ jobState: 'finished', chunks: 3 });
		expect(printer.receivedImage.length).toBe(jpeg.length);
		expect(printer.receivedImage.every((byte, i) => byte === jpeg[i])).toBe(true);
		expect(device.transferOut.mock.calls.every(([endpoint]) => endpoint === 6)).toBe(true);
		expect(device.transferIn.mock.calls.every(([endpoint, length]) => endpoint === 6 && length === 16384)).toBe(true);
		await client.close();
		expect(device.close).toHaveBeenCalledTimes(1);
	});
});

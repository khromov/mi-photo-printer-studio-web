/**
 * The control session's order of business: everything the app needs from the printer's
 * identification (the protocol id, the Bluetooth address) is read before the identification is
 * accepted. `readBluetoothAddress` is wrapped to record what the accessory had received when
 * the address was read.
 */
import { describe, expect, it, vi } from 'vitest';
import { IAP2 } from './config';
import { MESSAGE } from './iap2';
import { Iap2Control } from './iap2-control';
import { Iap2Link } from './iap2-link';
import { FakeAccessory, TEST_BLUETOOTH_MAC } from './test-utils';

const seen = vi.hoisted(() => ({ before: [] as number[][], accessory: null as { controlMessages: { id: number }[] } | null }));

vi.mock('./iap2', async (importOriginal) => {
	const actual = await importOriginal<typeof import('./iap2')>();
	return {
		...actual,
		readBluetoothAddress: (params: Parameters<typeof actual.readBluetoothAddress>[0]) => {
			seen.before.push(seen.accessory?.controlMessages.map((message) => message.id) ?? []);
			return actual.readBluetoothAddress(params);
		}
	};
});

describe('identification', () => {
	it('reads the Bluetooth address before accepting the identification', async () => {
		const accessory = new FakeAccessory();
		seen.accessory = accessory;
		const link = new Iap2Link({
			write: async (bytes) => accessory.receive(bytes),
			timing: { detectMs: 80, synMs: 80, synAckMs: 80, retransmitMs: 30, maxRetransmissions: 3 },
			eaSessionId: IAP2.eaSessionId,
			initialPsn: IAP2.initialPsn
		});
		accessory.connect((bytes) => link.receive(bytes));
		const control = new Iap2Control(link, 10, { timing: { controlReplyMs: 150, settleMs: 1 } });
		await link.handshake();
		const result = await control.identify(IAP2.protocolName);
		expect(result.address).toBe(TEST_BLUETOOTH_MAC);
		expect(seen.before).toHaveLength(1);
		expect(seen.before[0]).toContain(MESSAGE.startIdentification);
		expect(seen.before[0]).not.toContain(MESSAGE.identificationAccepted);
		expect(accessory.controlMessages.map((message) => message.id)).toContain(MESSAGE.identificationAccepted);
	});
});

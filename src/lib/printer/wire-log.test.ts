import { describe, expect, it } from 'vitest';
import { formatWireLog, redactIdentifiers } from './wire-log';
import { TEST_BLUETOOTH_MAC } from './test-utils';

const DEVICE_INFO =
	'{"result":[{"fw_ver":"2.1.2_0015","hw_ver":"REVB","sn_pcba":"M0000000000000","sn_all":"00000/AAAAAAAA",' +
	'"sn_alps":"00000000000000000000","sku":"BHR9974GL","mac":"' +
	TEST_BLUETOOTH_MAC +
	'","did":"1234567890","bt-phone-mac":"02:11:22:33:44:55"}],"id":7}';

describe('wire log for bug reports', () => {
	it('redacts serial numbers, device id and Bluetooth addresses, keeping the rest', () => {
		const text = redactIdentifiers(DEVICE_INFO);
		expect(text).not.toMatch(/M0000000000000|AAAAAAAA|1234567890|02:11:22|DA:7E:3C/);
		expect(text).toContain('"sn_pcba":"<redacted>"');
		expect(text).toContain('"did":"<redacted>"');
		expect(text).toContain('"mac":"<redacted>"');
		expect(text).toContain('"fw_ver":"2.1.2_0015"');
		expect(text).toContain('"sku":"BHR9974GL"');
		expect(redactIdentifiers(`opening ${TEST_BLUETOOTH_MAC.toLowerCase().replaceAll(':', '-')} now`)).toBe(
			'opening <address> now'
		);
	});

	it('redacts the per-unit code in the event the printer sends after a print', () => {
		const event =
			'{"method":"event.big_data","params":{"mijia":{"0":{"finished":3}},"total":{"finished":3,"printed":3},' +
			'"TMD_code":"000000000000000000000000000000000042","did":"1234567890"}}';
		const text = redactIdentifiers(event);
		expect(text).not.toMatch(/0042|1234567890/);
		expect(text).toContain('"TMD_code":"<redacted>"');
		expect(text).toContain('"total":{"finished":3,"printed":3}');
	});

	it('starts with the build and browser, then one timestamped line per entry', () => {
		const at = new Date(2026, 11, 11, 20, 12, 18, 5).getTime();
		const text = formatWireLog(
			[
				{ at, dir: 'tx', text: 'bt json {"method":"mixed_status","params":{},"id":1}' },
				{ at, dir: 'rx', text: DEVICE_INFO },
				{ at, dir: 'note', text: 'connection closed' }
			],
			{ commit: 'aa55273f00000000000000000000000000000000', userAgent: 'TestBrowser/1.0', link: 'bluetooth (bridge)' }
		);
		const lines = text.split('\n');
		expect(lines.slice(0, 4)).toEqual([
			'Pocket Print aa55273',
			'Browser: TestBrowser/1.0',
			'Link: bluetooth (bridge)',
			'Entries: 3'
		]);
		expect(lines[5]).toBe('[20:12:18.005] TX bt json {"method":"mixed_status","params":{},"id":1}');
		expect(lines[6]).toMatch(/^\[20:12:18\.005\] RX .*"mac":"<redacted>"/);
		expect(lines[7]).toBe('[20:12:18.005] ·· connection closed');
	});
});

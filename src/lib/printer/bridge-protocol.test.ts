/** Which bridge versions take plaintext frames (older ones end the session on one). */
import { describe, expect, it } from 'vitest';
import { BRIDGE, bridgeTakesPlaintext, parseBridgeEvent } from './bridge-protocol';

describe('bridge versions', () => {
	it('takes plaintext from 0.2.0 on, never before', () => {
		// A release: the comparison below relies on it.
		expect(BRIDGE.plaintextSince).toBe('0.2.0');
		for (const version of ['0.2.0', '0.2.1', '0.3.0', '0.10.0', '1.0.0', '0.2.0+build.5']) {
			expect(bridgeTakesPlaintext(version), version).toBe(true);
		}
		for (const version of ['0.1.2', '0.1.99', '0.0.0-test', '0.1', '', 'latest', 'v0.2.0', '0.2.0.1', '0.2.0 ']) {
			expect(bridgeTakesPlaintext(version), version).toBe(false);
		}
	});

	it('orders prereleases the semver way: before their own release, after the one below', () => {
		// A prerelease of 0.2.0 is older than 0.2.0, so it may still have the old floor.
		for (const version of ['0.2.0-beta.1', '0.2.0-rc.1', '0.2.0-0', '0.2.0-alpha']) {
			expect(bridgeTakesPlaintext(version), version).toBe(false);
		}
		for (const version of ['0.2.1-beta', '0.3.0-rc.1', '1.0.0-alpha.1']) {
			expect(bridgeTakesPlaintext(version), version).toBe(true);
		}
	});

	it('reads the version from the hello', () => {
		const hello = parseBridgeEvent('{"type":"hello","bridge":"pocket-print-bridge","version":"0.1.2","platform":"darwin"}');
		expect(hello).toMatchObject({ type: 'hello', version: '0.1.2' });
		expect(bridgeTakesPlaintext(hello?.type === 'hello' ? hello.version : '')).toBe(false);
	});
});

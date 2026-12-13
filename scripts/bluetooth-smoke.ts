/**
 * Dev-only live check of the app's Bluetooth codecs. Not part of the app or its build.
 *
 * Sends ONE read-only `mixed_status` to a real Xiaomi Portable Photo Printer 1S over Classic
 * Bluetooth (RFCOMM channel 1), using the app's own codec (src/lib/printer/hannto.ts, loaded
 * as-is), through the bridge's macOS RFCOMM helper (`bridge/dist/pocket-print-rfcomm`, built by
 * `npm run bridge:build`; IOBluetooth: bytes on stdin/stdout, status on stderr). By default on
 * the legacy path (type 2, RC4 keyed from the address); with `--plain` in plaintext (type 0),
 * which only a printer added to the Mi Home app takes (one that was not answers -8201).
 * No DH handshake, no BLE, no registration, no network. Nothing else can be sent: the command
 * is fixed.
 *
 *   node scripts/bluetooth-smoke.ts --mac <AA:BB:CC:DD:EE:FF>                       offline only
 *   node scripts/bluetooth-smoke.ts --mac <…> --live [--helper <path>]   default: the built helper
 *   … --live --plain            plaintext instead of legacy (the helper still needs the address
 *                               to open the link; the frame does not use it)
 *   … --live --channel 2        another RFCOMM channel (default 1, the one verified)
 *
 * Needs Node 23.6+ (runs TypeScript directly). The printer must be on and paired with the Mac.
 * Exit code 0 only if a valid status reply (decrypted, for legacy) with the request's id came back.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
	ENCRYPTION,
	FrameReader,
	buildLegacyJsonFrame,
	buildPlainJsonFrame,
	decodeLegacyResponse,
	decodePlainResponse,
	deriveLegacyKey,
	hexPreview,
	legacyRc4,
	normalizeMac
} from '../src/lib/printer/hannto.ts';

const REQUEST = '{"method":"mixed_status","params":{},"id":1}';
/** macOS gives up on a baseband connection after about 20 s; wait a little longer. */
const READY_TIMEOUT_MS = 30000;
const REPLY_TIMEOUT_MS = 5000;

function fail(message: string): never {
	console.error(`error: ${message}`);
	process.exit(1);
}

function arg(name: string): string | undefined {
	const at = process.argv.indexOf(`--${name}`);
	return at >= 0 ? process.argv[at + 1] : undefined;
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');

/** The offline vectors; the device is never contacted unless these pass. */
function selfTest(): void {
	const enc = new TextEncoder();
	if (hex(legacyRc4(enc.encode('Key'), enc.encode('Plaintext'))) !== 'bbf316e8d940af0ad3') {
		fail('RC4 public vector failed');
	}
	const fake = deriveLegacyKey('DA:7E:3C:95:B1:46');
	if (hex(fake) !== '3c46950a90da7eb1') fail('key derivation vector failed');
	const frame = buildLegacyJsonFrame(REQUEST, fake);
	const expected =
		'7e64000106030000000001000000010001002c0878409a09e634db0962165487773b18eebbb9522d35b3490145e2a006b19825d2ec34f66394b139c6ce7a5f5dfc7e';
	if (hex(frame) !== expected) fail('66-byte request frame vector failed');
	const plain =
		'7e64000106030100000001000000010001002c00' + hex(enc.encode(REQUEST)) + 'c17e';
	if (hex(buildPlainJsonFrame(REQUEST, 1)) !== plain) fail('66-byte plaintext request frame vector failed');
	console.log('offline vectors OK (RC4, key derivation, 66-byte legacy and plaintext frames); no device contacted');
}

async function live(bridge: string, mac: string, channel: number, plaintext: boolean): Promise<boolean> {
	const key = deriveLegacyKey(mac);
	const frame = plaintext ? buildPlainJsonFrame(REQUEST, 1) : buildLegacyJsonFrame(REQUEST, key, 1);
	if (!existsSync(bridge)) fail(`no helper at ${bridge}: run npm run bridge:build first (on a Mac), or pass --helper <path>`);
	const child = spawn(bridge, ['connect', mac, String(channel)], { stdio: ['pipe', 'pipe', 'pipe'] });
	child.on('error', (error) => fail(`could not start the helper: ${error.message}`));
	const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));

	// Log the bridge's status lines; wait for it to open RFCOMM channel 1.
	const ready = await new Promise<boolean>((resolve) => {
		let pending = '';
		const timer = setTimeout(() => resolve(false), READY_TIMEOUT_MS);
		child.stderr.on('data', (data: Uint8Array) => {
			pending += new TextDecoder().decode(data);
			const lines = pending.split('\n');
			pending = lines.pop() ?? '';
			for (const line of lines) {
				console.log(`[bridge] ${line}`);
				if (line.startsWith('READY')) {
					clearTimeout(timer);
					resolve(true);
				}
			}
		});
		child.on('exit', () => {
			clearTimeout(timer);
			resolve(false);
		});
	});
	if (!ready) {
		child.kill();
		console.log(
			`the bridge did not open RFCOMM channel ${channel} within ${READY_TIMEOUT_MS / 1000} s; nothing was sent. ` +
				'Is the printer switched on (its light blinks blue while it waits for a connection), paired, and not connected to a phone?'
		);
		return false;
	}

	const reader = new FrameReader();
	const raw: string[] = []; // bounded diagnostics
	let ok = false;
	const done = new Promise<void>((resolve) => {
		const timer = setTimeout(() => {
			console.log(`no valid reply within ${REPLY_TIMEOUT_MS / 1000} s`);
			resolve();
		}, REPLY_TIMEOUT_MS);
		child.stdout.on('data', (data: Uint8Array) => {
			if (raw.length < 8) raw.push(hexPreview(data, 48));
			for (const event of reader.push(data)) {
				if (event.kind === 'skipped') {
					console.log(`RX skipped ${event.bytes} byte(s): ${event.reason}`);
					continue;
				}
				const { frame: reply } = event;
				console.log(
					`RX frame channel=${reply.channel} interactive=${reply.interactive} encoding=${reply.encoding} ` +
						`encryption=${reply.encryption} msg_sn=${reply.msgSn} packages=${reply.packageNumber}/${reply.packageTotal} ` +
						`body=${reply.body.length} bytes`
				);
				let text: string;
				try {
					const body =
						plaintext && reply.encryption === ENCRYPTION.none
							? decodePlainResponse(reply)
							: decodeLegacyResponse(reply, key);
					text = new TextDecoder('utf-8', { fatal: true }).decode(body);
				} catch (error) {
					console.log(`RX could not decode: ${(error as Error).message}`);
					continue;
				}
				console.log(`RX decoded: ${text}`);
				try {
					const json = JSON.parse(text) as { id?: unknown; result?: unknown; method?: unknown; params?: unknown };
					if (json.method === 'event.rpt_err') {
						console.log(`printer reported an error: ${JSON.stringify(json.params)}`);
						if (plaintext) console.log('(-8201 to plaintext: the printer is not added to the Mi Home app; try without --plain)');
					} else if (json.id === 1 && typeof json.result === 'object' && json.result !== null) {
						ok = true;
					}
				} catch {
					console.log('RX body is not JSON');
				}
				if (ok) {
					clearTimeout(timer);
					resolve();
					return;
				}
			}
		});
	});

	console.log(
		`TX one read-only mixed_status on RFCOMM channel ${channel}: frame channel=1 ` +
			`encryption=${plaintext ? '0 arc_msg_sn=1' : '2 arc_msg_sn=0'} msg_sn=1 packages=1/1, ${frame.length} bytes, no DH`
	);
	child.stdin.write(frame);
	await done;

	// Close: the bridge closes the channel and the baseband connection when stdin ends.
	child.stdin.end();
	const code = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 3000))]);
	if (code === null && child.exitCode === null) child.kill();
	if (!ok && raw.length > 0) console.log(`raw RX (first reads, clipped): ${raw.join(' | ')}`);
	return ok;
}

if (process.argv.includes('--bridge')) fail('--bridge is gone: the bridge\'s own helper is used; --helper <path> picks another');
const mac = normalizeMac(arg('mac') ?? '');
if (!mac) fail('pass --mac with the printer\'s Bluetooth address, e.g. --mac AA:BB:CC:DD:EE:FF');
selfTest();
const plaintext = process.argv.includes('--plain');
const pathName = plaintext ? 'plaintext (type 0)' : 'legacy (type 2)';
if (!process.argv.includes('--live')) {
	console.log(`would send ${REQUEST} to ${mac} on the ${pathName} path; add --live to send it`);
	process.exit(0);
}
const bridge = arg('helper') ?? fileURLToPath(new URL('../bridge/dist/pocket-print-rfcomm', import.meta.url));
const channel = Number(arg('channel') ?? '1');
if (!Number.isInteger(channel) || channel < 1 || channel > 30) fail('--channel must be an RFCOMM channel, 1 to 30');
const ok = await live(bridge, mac, channel, plaintext);
console.log(ok ? `RESULT: valid status reply over the ${pathName} path` : 'RESULT: no valid status reply');
console.log('(this checks read-only JSON only; it says nothing about printing over Bluetooth)');
process.exit(ok ? 0 : 1);

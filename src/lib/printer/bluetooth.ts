/**
 * The Bluetooth wire for `PrinterClient`: the legacy "encryption type 2" path of hannto.ts.
 *
 *   command  one type-2 frame on channel 1: RC4(compact JSON) under the MAC-derived key
 *   reply    type-2 frames, found in the byte stream by FrameReader, decrypted back to JSON
 *            text; the client then matches the `id` exactly as it does over USB
 *   error    an id-less `{"method":"event.rpt_err","params":{"code":…,"message":…}}`, which
 *            fails the request waiting for a reply (the client's `errorEvents`)
 *   image    file frames on channel 2 (RC4(job id + 892 bytes) each, split flag, packages
 *            1..N), a few per write, acknowledged by nothing; then `job_info` polling as on USB
 *
 * Verified on a real 1S (macOS, through the bridge): status, device info, and printing a photo.
 * The file frames, `print_job` channel and pacing follow Hannto's SDK and the official plugin,
 * and live in config.ts (BLUETOOTH).
 */
import { BLUETOOTH, JOB } from './config';
import {
	FrameReader,
	buildLegacyFileFrames,
	buildLegacyJsonFrame,
	decodeLegacyResponse,
	deriveLegacyKey,
	hexPreview
} from './hannto';
import type { ImageWrite, WireFormat } from './protocol';

/** Log every this-many-th image write (plus the first and the last). */
const LOG_EVERY_WRITES = 25;

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/**
 * The wire format for the printer with Bluetooth address `mac` (the key is derived from it; a wrong
 * address means the printer cannot decrypt anything). Throws a RangeError for a malformed
 * address. One instance per connection: it holds the frame parser and the request sequence.
 */
export function bluetoothWireFormat(
	mac: string,
	options: { chunkSize?: number; framesPerWrite?: number } = {}
): WireFormat {
	const key = deriveLegacyKey(mac);
	const chunkSize = options.chunkSize ?? BLUETOOTH.fileChunkSize;
	const framesPerWrite = Math.max(1, options.framesPerWrite ?? BLUETOOTH.framesPerWrite);
	const reader = new FrameReader();
	const decoder = new TextDecoder('utf-8', { fatal: true });
	let sequence = 0;

	return {
		link: 'bluetooth',
		job: { ...JOB, channel: BLUETOOTH.printJobChannel },
		errorEvents: true,
		commandLabel: 'bt json',

		command(method, params, id) {
			sequence = sequence >= 0xffffffff ? 1 : sequence + 1;
			return buildLegacyJsonFrame(JSON.stringify({ method, params, id }), key, sequence);
		},

		receive(chunk) {
			let text = '';
			let unreadable: string | undefined;
			const notes: string[] = [];
			for (const event of reader.push(chunk)) {
				if (event.kind === 'skipped') {
					notes.push(`skipped ${event.bytes} received byte(s): ${event.reason}`);
					continue;
				}
				const { frame } = event;
				let reason: string;
				try {
					const json = decoder.decode(decodeLegacyResponse(frame, key));
					// Every reply and event is a JSON object; anything else did not decrypt.
					if (json.trimStart().startsWith('{')) {
						text += json;
						continue;
					}
					reason = 'not JSON after decryption';
				} catch (error) {
					reason = error instanceof Error ? error.message : String(error);
				}
				// Almost always a wrong Bluetooth address: the key does not match the printer's.
				unreadable =
					`unreadable frame (channel ${frame.channel}, encryption ${frame.encryption}, ` +
					`${frame.body.length}-byte body): ${reason}; ${hexPreview(frame.raw)}`;
				notes.push(unreadable);
			}
			return { text, notes, unreadable };
		},

		imageWrites(jobId, jpeg) {
			const frames = buildLegacyFileFrames(jobId, jpeg, key, chunkSize);
			const writes: ImageWrite[] = [];
			for (let first = 0; first < frames.length; first += framesPerWrite) {
				const group = frames.slice(first, first + framesPerWrite);
				const last = first + group.length;
				const imageBytes = Math.min(jpeg.length, last * chunkSize) - first * chunkSize;
				const index = writes.length;
				const logged = index === 0 || last === frames.length || (index + 1) % LOG_EVERY_WRITES === 0;
				writes.push({
					bytes: concat(group),
					imageBytes,
					log: logged
						? `file frames ${first + 1}–${last}/${frames.length} [job ${jobId}, ${imageBytes} bytes]`
						: undefined
				});
			}
			return writes;
		}
	};
}

/**
 * The Bluetooth wires for `PrinterClient`, on the two paths of hannto.ts:
 *
 *   plaintext  for a printer added to the Mi Home app ("activated"); no address needed
 *     command  one type-0 frame on channel 1: the compact JSON as is, its `id` the frame's
 *              sequence number (arc_msg_sn = msg_sn), exactly as the official plugin numbers it
 *     image    file frames on channel 2 (job id + 988 bytes each, split flag when N > 1, the
 *              sequence running on), a few per write, acknowledged by nothing
 *
 *   legacy     works on every 1S; the key is derived from the printer's Bluetooth address
 *     command  one type-2 frame on channel 1: RC4(compact JSON) under the MAC-derived key
 *     image    file frames on channel 2 (RC4(job id + 892 bytes) each, split flag, packages
 *              1..N), a few per write, acknowledged by nothing
 *
 * On both, replies are frames found in the byte stream by FrameReader and turned back into
 * JSON text; the client then matches the `id` exactly as it does over USB. An error comes as
 * an id-less `{"method":"event.rpt_err","params":{"code":…,"message":…}}`, which fails the
 * request waiting for a reply (the client's `errorEvents`). After the image, `job_info`
 * polling as on USB.
 *
 * Which path: `autoBluetoothWire` starts in plaintext. A printer that was never added to
 * Mi Home answers that with `event.rpt_err` -8201 (`isNotActivatedRefusal`); the connection
 * then switches to legacy on the same link, if the address is known.
 *
 * Verified on a real 1S (firmware 2.1.2_0015): status, device info and printing a photo on
 * both paths (macOS, through the bridge's RFCOMM helper), and on the legacy path from the app
 * itself (through the bridge on macOS, and over Web Serial in Chrome on Android). The file
 * frames, `print_job` channel and pacing follow Hannto's SDK and the official plugin, and live
 * in config.ts (BLUETOOTH).
 */
import { BLUETOOTH, JOB } from './config';
import { isPrinterError } from './errors';
import {
	ENCRYPTION,
	FrameReader,
	buildLegacyFileFrames,
	buildLegacyJsonFrame,
	buildPlainFileFrames,
	buildPlainJsonFrame,
	decodeLegacyResponse,
	decodePlainResponse,
	deriveLegacyKey,
	hexPreview,
	nextSequence,
	type Frame
} from './hannto';
import type { ImageWrite, WireFormat } from './protocol';

/** Log every this-many-th image write (plus the first and the last). */
const LOG_EVERY_WRITES = 25;

/** The `event.rpt_err` code an unactivated 1S answers every plaintext command with. */
export const NOT_ACTIVATED_CODE = -8201;

export type BluetoothPath = 'plain' | 'legacy';

export interface BluetoothWireOptions {
	/** Image bytes per file frame (default: the path's value in BLUETOOTH). */
	chunkSize?: number;
	/** File frames per write (default BLUETOOTH.framesPerWrite). */
	framesPerWrite?: number;
}

function concat(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

/** Group the file frames `framesPerWrite` at a time, with progress and sparse log lines. */
function groupWrites(
	frames: readonly Uint8Array[],
	imageLength: number,
	chunkSize: number,
	framesPerWrite: number,
	jobId: number
): ImageWrite[] {
	const writes: ImageWrite[] = [];
	for (let first = 0; first < frames.length; first += framesPerWrite) {
		const group = frames.slice(first, first + framesPerWrite);
		const last = first + group.length;
		const imageBytes = Math.min(imageLength, last * chunkSize) - first * chunkSize;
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

/** A UTF-8 decoder for frame bodies: text that is a JSON object (every reply and event is one), or null. */
function jsonReader(): (bytes: Uint8Array) => string | null {
	const decoder = new TextDecoder('utf-8', { fatal: true });
	return (bytes) => {
		try {
			const text = decoder.decode(bytes);
			return text.trimStart().startsWith('{') ? text : null;
		} catch {
			return null;
		}
	};
}

function unreadableNote(frame: Frame, reason: string): string {
	return (
		`unreadable frame (channel ${frame.channel}, encryption ${frame.encryption}, ` +
		`${frame.body.length}-byte body): ${reason}; ${hexPreview(frame.raw)}`
	);
}

/**
 * The legacy wire for the printer with Bluetooth address `mac` (the key is derived from it; a
 * wrong address means the printer cannot decrypt anything). Throws a RangeError for a malformed
 * address. One instance per connection: it holds the frame parser and the request sequence.
 */
export function legacyWireFormat(mac: string, options: BluetoothWireOptions = {}): WireFormat {
	const key = deriveLegacyKey(mac);
	const chunkSize = options.chunkSize ?? BLUETOOTH.legacyFileChunkSize;
	const framesPerWrite = Math.max(1, options.framesPerWrite ?? BLUETOOTH.framesPerWrite);
	const reader = new FrameReader();
	const asJson = jsonReader();
	let sequence = 0;
	/** A frame has decrypted on this connection: the key is right. */
	let decryptedAny = false;

	return {
		link: 'bluetooth',
		job: { ...JOB, channel: BLUETOOTH.printJobChannel },
		errorEvents: true,
		commandLabel: 'bt legacy',
		writeTimeoutMs: BLUETOOTH.writeTimeoutMs,

		command(method, params, id) {
			sequence = nextSequence(sequence);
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
				let reason = 'not JSON after decryption';
				let json: string | null = null;
				try {
					json = asJson(decodeLegacyResponse(frame, key));
				} catch (error) {
					reason = error instanceof Error ? error.message : String(error);
				}
				// Seen live: mid-print the 1S sends some events in plain text while the frame
				// still says type 2. A JSON body that is already plain text is taken as is.
				json ??= asJson(frame.body);
				if (json !== null) {
					text += json;
					decryptedAny = true;
					continue;
				}
				const note = unreadableNote(frame, reason);
				notes.push(note);
				// Before anything has decrypted, this almost always means a wrong address (the key
				// does not match). After that the key is proven, so it is only worth a note.
				if (!decryptedAny) unreadable = note;
			}
			return { text, notes, unreadable };
		},

		imageWrites(jobId, jpeg) {
			const frames = buildLegacyFileFrames(jobId, jpeg, key, chunkSize);
			return groupWrites(frames, jpeg.length, chunkSize, framesPerWrite, jobId);
		}
	};
}

/**
 * The plaintext wire, for a printer added to the Mi Home app. Needs no address. One instance
 * per connection: it holds the frame parser and the sequence that numbers every frame, JSON
 * and file alike, and that is also each request's `id`.
 */
export function plainWireFormat(options: BluetoothWireOptions = {}): WireFormat {
	const chunkSize = options.chunkSize ?? BLUETOOTH.plainFileChunkSize;
	const framesPerWrite = Math.max(1, options.framesPerWrite ?? BLUETOOTH.framesPerWrite);
	const reader = new FrameReader();
	const asJson = jsonReader();
	let sequence = 0;

	return {
		link: 'bluetooth',
		job: { ...JOB, channel: BLUETOOTH.printJobChannel },
		errorEvents: true,
		commandLabel: 'bt plain',
		writeTimeoutMs: BLUETOOTH.writeTimeoutMs,

		nextId() {
			sequence = nextSequence(sequence);
			return sequence;
		},

		command(method, params, id) {
			// The id is this frame's sequence number (nextId); file frames carry on after it.
			sequence = id;
			return buildPlainJsonFrame(JSON.stringify({ method, params, id }), id);
		},

		receive(chunk) {
			let text = '';
			const notes: string[] = [];
			for (const event of reader.push(chunk)) {
				if (event.kind === 'skipped') {
					notes.push(`skipped ${event.bytes} received byte(s): ${event.reason}`);
					continue;
				}
				const { frame } = event;
				let json: string | null = null;
				let reason = 'not JSON';
				if (frame.encryption === ENCRYPTION.none) {
					json = asJson(decodePlainResponse(frame));
				} else {
					// Not expected on this path; a frame labelled otherwise that holds plain JSON
					// (seen on the legacy path mid-print) is still read.
					json = asJson(frame.body);
					reason = `encryption type ${frame.encryption} is not the plaintext path`;
				}
				if (json !== null) text += json;
				// Nothing on this path depends on an address, so an unreadable frame is only noted:
				// the request it might have answered times out instead.
				else notes.push(unreadableNote(frame, reason));
			}
			return { text, notes };
		},

		imageWrites(jobId, jpeg) {
			const frames = buildPlainFileFrames(jobId, jpeg, nextSequence(sequence), chunkSize);
			for (let i = 0; i < frames.length; i++) sequence = nextSequence(sequence);
			return groupWrites(frames, jpeg.length, chunkSize, framesPerWrite, jobId);
		}
	};
}

/** A Bluetooth wire that starts in plaintext and can fall back to legacy on the same link. */
export interface AutoBluetoothWire extends WireFormat {
	/** The path in use now. */
	readonly path: BluetoothPath;
	/**
	 * Carry on in legacy, with the key from `mac` (the printer refused plaintext). Call it only
	 * between requests. Throws a RangeError for a malformed address.
	 */
	useLegacy(mac: string): void;
}

/**
 * The wire for a Bluetooth connection whose path is not known yet: plaintext first (the
 * official plugin starts every connection that way), legacy once `useLegacy` is called. The
 * client holds this one object throughout; it hands everything to the wire of the current path.
 */
export function autoBluetoothWire(options: BluetoothWireOptions = {}): AutoBluetoothWire {
	let path: BluetoothPath = 'plain';
	let current = plainWireFormat(options);
	return {
		link: 'bluetooth',
		get job() {
			return current.job;
		},
		get errorEvents() {
			return current.errorEvents;
		},
		get commandLabel() {
			return current.commandLabel;
		},
		get writeTimeoutMs() {
			return current.writeTimeoutMs;
		},
		get nextId() {
			return current.nextId;
		},
		get path() {
			return path;
		},
		useLegacy(mac) {
			current = legacyWireFormat(mac, options);
			path = 'legacy';
		},
		command: (method, params, id) => current.command(method, params, id),
		receive: (chunk) => current.receive(chunk),
		imageWrites: (jobId, jpeg) => current.imageWrites(jobId, jpeg)
	};
}

/**
 * True for the answer an unactivated printer (never added to Mi Home) gives a well-formed
 * plaintext command: the request failed with `event.rpt_err` -8201 "json parse error".
 */
export function isNotActivatedRefusal(error: unknown): boolean {
	if (!isPrinterError(error, 'rpc')) return false;
	const event = error.detail as { method?: unknown; params?: { code?: unknown } } | null | undefined;
	return event?.method === 'event.rpt_err' && event.params?.code === NOT_ACTIVATED_CODE;
}

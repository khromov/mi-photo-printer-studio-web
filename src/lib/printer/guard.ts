/**
 * Hard floor under everything else. The USB transport runs every outgoing frame through
 * `assertSafeFrame`, whatever built it, so no code path (and no settings-registry entry,
 * verified or not) can ever put one of these on the wire:
 *
 *   - anything whose command text matches DENYLIST (firmware, OTA, reset, factory, reboot,
 *     service/manufacturing modes, log upload, …) or names a method in DENIED_METHODS
 *   - a debug-shell line (the interface also accepts newline-terminated shell commands such
 *     as `help`, `bt …`, `producttest`, `otp`): only "cmd json" and "cmd data" frames pass
 *   - a `job_type` other than 0 (job_type 100 is a firmware upload)
 *
 * Over Bluetooth the Web Serial and bridge transports (and the bridge itself) run every write
 * through `assertSafeBluetoothFrames` instead: only well-formed plaintext (type 0) or legacy
 * (type 2) Hannto frames, JSON commands on channel 1 and image data on channel 2, and the
 * command inside (decrypted, for type 2) gets exactly the same checks.
 *
 * On the iAP2 route (macOS), the transport checks every Hannto frame that way before wrapping
 * it, limited to the link's path (legacy frames, the JSON commands decrypting under the key of
 * the address in use; or plaintext frames), and the link runs every packet it writes through
 * `assertSafeIap2Packet`: the detect sequence, a SYN+ACK that echoes the printer's own link
 * parameters, bare ACKs, the few control-session messages in IAP2_DEVICE_MESSAGES, and External
 * Accessory data on the app's own session. Nothing else.
 *
 * This is a denylist, not the policy. The policy (which commands are sent at all) is the
 * allowlist in protocol.ts plus the `status: 'verified'` gate of the settings registry.
 */
import { BLUETOOTH, TRANSFER } from './config';
import { PrinterError } from './errors';
import {
	CHANNEL,
	ENCODING,
	ENCRYPTION,
	INTERACTIVE,
	decodeLegacyResponse,
	parseFrames,
	type Frame
} from './hannto';
import {
	EA_SESSION_ID_LENGTH,
	IAP2_DETECT,
	LINK_CONTROL,
	MESSAGE,
	describeControl,
	encodeControlMessage,
	parseControlMessage,
	parseLinkPacket,
	type ControlMessage,
	type LinkPacket
} from './iap2';

export const DENYLIST =
	/ota|upgrade|firmware|update|reset|factory|restore|erase|format|producttest|otp|i2c|calib|reboot|mfg|service_mode|engine_init|log_file|upload/i;

/**
 * Methods from Hannto's SDK that must never be sent. The pattern above already matches every
 * one of them; they are listed by name so the intent survives a future edit of the pattern.
 */
export const DENIED_METHODS: readonly string[] = [
	'factory_reset',
	'user_reset',
	'miIO.reboot',
	'set_mfg_mode',
	'service_mode',
	'engine_init',
	'reset_timing',
	'log_file',
	'upload_log'
];

/** `print_job` with this job_type uploads firmware. Only job_type 0 (a photo) is allowed. */
export const FIRMWARE_JOB_TYPE = 100;

const JSON_PREFIX = 'cmd json\n';
const DATA_HEADER = /^cmd data EXTLEN=(\d{1,6})\n/;

export function isDenylisted(text: string): boolean {
	const lower = text.toLowerCase();
	return DENYLIST.test(text) || DENIED_METHODS.some((method) => lower.includes(method.toLowerCase()));
}

function refuse(reason: string, detail?: unknown): never {
	throw new PrinterError('forbidden', `Blocked before reaching the printer: ${reason}.`, detail);
}

/**
 * True if `value` contains a `job_type` key (at any depth, in any case: the printer's parser
 * may match keys case-insensitively) that is not exactly 0.
 */
function hasForbiddenJobType(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasForbiddenJobType);
	if (typeof value !== 'object' || value === null) return false;
	return Object.entries(value).some(([key, inner]) =>
		key.toLowerCase() === 'job_type' ? inner !== 0 : hasForbiddenJobType(inner)
	);
}

/** True if some object in `value` has two keys that differ only in case. */
function hasCaseTwinKeys(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(hasCaseTwinKeys);
	if (typeof value !== 'object' || value === null) return false;
	const keys = Object.keys(value);
	return (
		new Set(keys.map((key) => key.toLowerCase())).size !== keys.length ||
		Object.values(value).some(hasCaseTwinKeys)
	);
}

/** Throws unless `method` + `params` stay clear of the denylist and the job_type rule. */
export function assertNotDenylisted(method: string, params: unknown): void {
	const text = `${method} ${JSON.stringify(params) ?? ''}`;
	if (isDenylisted(text)) refuse(`${JSON.stringify(method)} is on the hard denylist`, { method, params });
	if (method === 'print_job' && !(typeof params === 'object' && params !== null && 'job_type' in params)) {
		refuse('print_job without job_type 0', { method, params });
	}
	if (hasForbiddenJobType(params)) refuse('job_type must be 0', { method, params });
}

function asciiPrefix(frame: Uint8Array, length: number): string {
	let text = '';
	for (let i = 0; i < Math.min(length, frame.length); i++) text += String.fromCharCode(frame[i]);
	return text;
}

/**
 * The checks every JSON command gets, whatever carries it: one line of UTF-8, a JSON object
 * with a method and an integer id, and clear of the denylist and the job_type rule.
 */
function assertSafeJsonCommand(bytes: Uint8Array, what: string): void {
	let json: string;
	try {
		json = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
	} catch {
		refuse(`a ${what} that is not text`);
	}
	// A second line would be read by the printer's debug shell (USB); over Bluetooth there is
	// no reason for one either.
	if (/[\r\n]/.test(json)) refuse(`a ${what} with more than one line`);
	let parsed: unknown;
	try {
		parsed = JSON.parse(json);
	} catch {
		refuse(`a ${what} that is not valid JSON`);
	}
	if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
		refuse(`a ${what} that is not a JSON object`);
	}
	// Read the text exactly as the printer's (C, cJSON-style) parser will. Only what
	// JSON.stringify makes, which is all the app ever sends: JSON.parse keeps the last of two
	// equal keys and the printer may take the first, so `"job_type":100,"job_type":0` would
	// otherwise pass as 0. Printable ASCII only and no escapes at all: a C parser may cut a
	// string at an escaped NUL ("re\u0000boot"), which the denylist would not see. And no keys
	// that differ only in case: lookups there may ignore case ("JOB_TYPE").
	if (JSON.stringify(parsed) !== json) refuse(`a ${what} that is not in canonical JSON form`);
	if (!/^[\x20-\x7e]*$/.test(json) || json.includes('\\')) {
		refuse(`a ${what} with escapes or characters outside printable ASCII`);
	}
	if (hasCaseTwinKeys(parsed)) refuse(`a ${what} with keys that differ only in case`);
	const { method, params, id } = parsed as Record<string, unknown>;
	if (typeof method !== 'string' || method === '') refuse('a command without a method');
	if (typeof id !== 'number' || !Number.isInteger(id)) refuse('a command without a numeric id');
	if (isDenylisted(json)) refuse(`${JSON.stringify(method)} is on the hard denylist`, parsed);
	assertNotDenylisted(method, params);
}

/** Throws a `forbidden` PrinterError unless `frame` is a well-formed, non-denylisted frame. */
export function assertSafeFrame(frame: Uint8Array): void {
	const head = asciiPrefix(frame, 32);

	if (head.startsWith(JSON_PREFIX)) {
		assertSafeJsonCommand(frame.subarray(JSON_PREFIX.length), '"cmd json" frame');
		return;
	}

	const data = DATA_HEADER.exec(head);
	if (data) {
		const extLen = Number(data[1]);
		const body = frame.length - data[0].length;
		if (extLen < 5 || extLen > TRANSFER.chunkSize + 4) refuse(`a data packet with EXTLEN=${extLen}`);
		if (body !== extLen) refuse(`a data packet whose length (${body}) is not its EXTLEN (${extLen})`);
		return;
	}

	refuse('not a "cmd json" or "cmd data" frame (raw debug-shell text is never sent)');
}

/* ---------------------------------------------------------------- Bluetooth */

/**
 * What each Bluetooth path may send, beyond the shape both share:
 *
 *   plaintext (type 0)  arc_msg_sn = msg_sn on every frame (one running sequence, as the
 *                       official plugin sends it); file frames split only when N > 1
 *   legacy (type 2)     arc_msg_sn 0 on every frame (as Hannto's SDK sends it); file frames
 *                       always split; the body is RC4 under the address's key
 */
const BLUETOOTH_PATHS = {
	[ENCRYPTION.none]: { name: 'plaintext', maxFileBody: BLUETOOTH.plainFileChunkSize + 4 },
	[ENCRYPTION.legacyRc4]: { name: 'legacy', maxFileBody: BLUETOOTH.legacyFileChunkSize + 4 }
} as const;

function assertBluetoothFrame(frame: Frame, key: Uint8Array | null): void {
	const where = `channel ${frame.channel}`;
	const plain = frame.encryption === ENCRYPTION.none;
	if (!plain && frame.encryption !== ENCRYPTION.legacyRc4) {
		// 1 and 3 to 7 belong to the registration-gated DH/AES path (and token modes).
		refuse(`a Bluetooth frame with encryption type ${frame.encryption} (only plaintext 0 and legacy 2 are sent)`);
	}
	const path = BLUETOOTH_PATHS[frame.encryption as 0 | 2];
	if (!plain && key === null) refuse('a legacy Bluetooth frame without the printer address to check it with');
	if (frame.interactive !== INTERACTIVE.request) refuse(`a Bluetooth ${where} frame that is not a request`);
	if (frame.raw[2] !== 0 || (frame.attribute & 0xc000) !== 0) refuse('a Bluetooth frame with reserved bits set');
	if (plain ? frame.arcMsgSn !== frame.msgSn : frame.arcMsgSn !== 0) {
		refuse(
			`a ${path.name} Bluetooth frame with arc_msg_sn ${frame.arcMsgSn} ` +
				`(${plain ? 'it must equal msg_sn' : 'it must be 0'})`
		);
	}

	if (frame.channel === CHANNEL.json) {
		if (frame.encoding !== ENCODING.json) refuse('a Bluetooth JSON frame without JSON encoding');
		if (frame.split || frame.packageTotal !== 1 || frame.packageNumber !== 1) {
			refuse('a Bluetooth JSON command that is not a single package');
		}
		// The printer reads a plaintext body as it stands: no NUL or anything else may trail it.
		const body = plain ? frame.body : decodeLegacyResponse(frame, key as Uint8Array);
		assertSafeJsonCommand(body, `${path.name} Bluetooth JSON command`);
		return;
	}

	if (frame.channel === CHANNEL.file) {
		if (frame.encoding !== ENCODING.file) refuse('a Bluetooth file frame without file encoding');
		if (frame.packageNumber < 1 || frame.packageNumber > frame.packageTotal) {
			refuse('a Bluetooth file frame with impossible package numbers');
		}
		if (frame.split !== (plain ? frame.packageTotal > 1 : true)) {
			refuse(`a ${path.name} Bluetooth file frame with the split flag ${frame.split ? 'set' : 'clear'}`);
		}
		if (frame.body.length < 5 || frame.body.length > path.maxFileBody) {
			refuse(`a ${path.name} Bluetooth file frame with a ${frame.body.length}-byte body`);
		}
		return;
	}

	// 255 is the DH handshake, 3 and 4 the registration-gated AES channels, 0 is unused.
	refuse(`a Bluetooth frame on ${where} (only JSON on 1 and image data on 2 are sent)`);
}

/**
 * Throws a `forbidden` PrinterError unless `bytes` is nothing but whole, well-formed Hannto
 * frames of the two paths this app speaks: plaintext (type 0) or legacy (type 2), each either a
 * JSON command on channel 1, whose body (decrypted, for type 2) passes exactly the checks a USB
 * "cmd json" frame gets, or image data on channel 2. Image data is opaque here: a file frame's
 * shape is checked (channel, file encoding, package numbers, split flag, body size, arc_msg_sn)
 * but not its content, so a legacy file frame is not checked against the key. Each frame is
 * checked on its own: the printer itself refuses a frame of the other mode on a link
 * (bluetooth.ts), so keeping a link to one mode is the wires' job, not this floor's, unless a
 * transport asks for it with `only`.
 *
 * `key` is the legacy key of the printer the transport is talking to, or null when its address
 * is not known: then every legacy frame is refused, JSON and file frames alike, since there is
 * no way to read it. `only` limits a transport to one path, by encryption type, for every
 * frame: the iAP2 route sends the path its link took (legacy, or plaintext when no address is
 * known) and nothing else.
 */
export function assertSafeBluetoothFrames(
	bytes: Uint8Array,
	key: Uint8Array | null,
	only?: 'plaintext' | 'legacy'
): void {
	let frames: Frame[];
	try {
		frames = parseFrames(bytes);
	} catch (error) {
		refuse(`malformed Bluetooth frames (${error instanceof Error ? error.message : String(error)})`);
	}
	if (frames.length === 0) refuse('an empty Bluetooth write');
	for (const frame of frames) {
		const legacy = frame.encryption === ENCRYPTION.legacyRc4;
		if (only === 'legacy' && !legacy) refuse('a frame other than legacy on a link that takes only the legacy path');
		if (only === 'plaintext' && frame.encryption !== ENCRYPTION.none) {
			refuse('a frame other than plaintext on a link that takes only plaintext');
		}
		assertBluetoothFrame(frame, key);
	}
}

/* ---------------------------------------------------------------- iAP2 */

/** What the iAP2 floor needs to know about the link it guards (iap2-link.ts keeps it current). */
export interface Iap2FloorContext {
	/** The printer's SYN payload once it arrived: the only payload a SYN+ACK may carry (an echo). */
	synParams: Uint8Array | null;
	/** The control and External Accessory session ids from those parameters. */
	controlSession: number | null;
	eaSession: number | null;
	/** The printer's maximum packet length. */
	maxPacketLength: number | null;
	/** The External Accessory session id this app starts (IAP2.eaSessionId). */
	eaSessionId: number;
	/** The protocol id the printer gave `com.hannto.mint` in its identification; null before. */
	eaProtocolId: number | null;
	/** The External Accessory session has been started (and not stopped). */
	eaStarted: boolean;
}

interface Iap2ParamRule {
	id: number;
	length: number;
	/** The parameter is the app's External Accessory session id (u16). */
	isEaSession?: true;
	/** The parameter is the protocol id identified as `com.hannto.mint` (u8). */
	isEaProtocol?: true;
}

/** When a message may be sent: before the session (and after identification), or during it. */
type Iap2MessageWhen = 'any' | 'to start the session' | 'during the session';

/**
 * The control-session messages the app may send on the iAP2 route, each with exactly these
 * parameters, in this order. The app plays the iPhone's part and needs only this much of it:
 * ask for the accessory's certificate and a challenge response (32 random bytes; the answers
 * are never checked), report authentication as succeeded, start and accept identification,
 * and start and stop the External Accessory session. Every other message is refused.
 */
export const IAP2_DEVICE_MESSAGES: ReadonlyMap<
	number,
	{ name: string; params: readonly Iap2ParamRule[]; when?: Iap2MessageWhen }
> = new Map<number, { name: string; params: readonly Iap2ParamRule[]; when?: Iap2MessageWhen }>([
		[MESSAGE.requestAuthenticationCertificate, { name: 'RequestAuthenticationCertificate', params: [] }],
		[
			MESSAGE.requestAuthenticationChallengeResponse,
			{ name: 'RequestAuthenticationChallengeResponse', params: [{ id: 0, length: 32 }] }
		],
		[MESSAGE.authenticationSucceeded, { name: 'AuthenticationSucceeded', params: [] }],
		[MESSAGE.startIdentification, { name: 'StartIdentification', params: [] }],
		[MESSAGE.identificationAccepted, { name: 'IdentificationAccepted', params: [] }],
		[
			MESSAGE.startExternalAccessoryProtocolSession,
			{
				name: 'StartExternalAccessoryProtocolSession',
				params: [
					{ id: 0, length: 1, isEaProtocol: true },
					{ id: 1, length: 2, isEaSession: true }
				],
				when: 'to start the session'
			}
		],
		[
			MESSAGE.stopExternalAccessoryProtocolSession,
			{
				name: 'StopExternalAccessoryProtocolSession',
				params: [{ id: 0, length: 2, isEaSession: true }],
				when: 'during the session'
			}
		]
	]);

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function hex16(value: number): string {
	return `0x${value.toString(16).toUpperCase().padStart(4, '0')}`;
}

function assertAllowedIap2Control(payload: Uint8Array, context: Iap2FloorContext): void {
	let message: ControlMessage;
	try {
		message = parseControlMessage(payload);
	} catch {
		refuse('a control-session packet that is not exactly one iAP2 control message');
	}
	const rule = IAP2_DEVICE_MESSAGES.get(message.id);
	if (!rule) refuse(`iAP2 control message ${hex16(message.id)} (not on the iAP2 allowlist)`);
	if (rule.when === 'to start the session' && (context.eaProtocolId === null || context.eaStarted)) {
		refuse(`${rule.name} ${context.eaStarted ? 'while the session is already started' : 'before identification'}`);
	}
	if (rule.when === 'during the session' && !context.eaStarted) refuse(`${rule.name} without a started session`);
	const shaped =
		message.params.length === rule.params.length &&
		message.params.every(([id, data], i) => {
			const expected = rule.params[i];
			if (id !== expected.id || data.length !== expected.length) return false;
			if (expected.isEaProtocol && data[0] !== context.eaProtocolId) return false;
			return !expected.isEaSession || ((data[0] << 8) | data[1]) === context.eaSessionId;
		}) &&
		// Exactly the bytes these parameters encode to: nothing trailing, nothing hidden.
		sameBytes(encodeControlMessage(message.id, message.params), payload);
	if (!shaped) refuse(`${rule.name} with other parameters than the app sends`);
}

/**
 * Throws a `forbidden` PrinterError unless `bytes` is exactly one of the writes the iAP2 route
 * makes: the detect sequence; a SYN+ACK whose payload is the printer's own link parameters
 * (`context.synParams`, so nothing is negotiated that the printer did not propose); a bare ACK;
 * or one data packet (ACK flag, valid checksums, within the printer's maximum length) that
 * holds either exactly one control message from IAP2_DEVICE_MESSAGES on the control session,
 * or data for the app's own External Accessory session on that session while it is started.
 * The session may only be started for the protocol the printer identified as
 * `com.hannto.mint`, and only stopped while started. Never RST, EAK, SLP or a SYN of its own,
 * and nothing before the printer has proposed the link.
 *
 * The External Accessory data is Hannto frames in pieces, which a single packet cannot show
 * whole: the transport runs every frame through `assertSafeBluetoothFrames` (legacy only, under
 * the printer's key) before it is split into packets.
 */
export function assertSafeIap2Packet(bytes: Uint8Array, context: Iap2FloorContext): void {
	if (sameBytes(bytes, IAP2_DETECT)) return;
	let packet: LinkPacket;
	try {
		packet = parseLinkPacket(bytes);
	} catch (error) {
		refuse(`a malformed iAP2 write (${error instanceof Error ? error.message : String(error)})`);
	}
	const { control, session, payload } = packet;
	if (context.synParams === null) refuse('an iAP2 packet before the printer proposed the link');

	if (control === (LINK_CONTROL.syn | LINK_CONTROL.ack)) {
		if (session !== 0 || !sameBytes(payload, context.synParams)) {
			refuse("an iAP2 SYN+ACK that does not echo the printer's link parameters");
		}
		return;
	}
	if (control !== LINK_CONTROL.ack) refuse(`an iAP2 ${describeControl(control)} packet (only SYN+ACK and ACK are sent)`);
	if (payload.length === 0) {
		if (session !== 0) refuse('a bare iAP2 ACK with a session id');
		return;
	}

	if (context.maxPacketLength === null) refuse('iAP2 data before the link is set up');
	if (bytes.length > context.maxPacketLength) {
		refuse(`an iAP2 packet of ${bytes.length} bytes (the printer takes at most ${context.maxPacketLength})`);
	}
	if (session === context.controlSession) {
		assertAllowedIap2Control(payload, context);
		return;
	}
	if (session === context.eaSession) {
		if (!context.eaStarted) refuse('External Accessory data without a started session');
		if (payload.length <= EA_SESSION_ID_LENGTH || ((payload[0] << 8) | payload[1]) !== context.eaSessionId) {
			refuse("External Accessory data that is not for the app's own session");
		}
		return;
	}
	refuse(`iAP2 data on session ${session}`);
}

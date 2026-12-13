/**
 * The iAP2 control session, the device side: what an iPhone says to the 1S before it may use
 * the printer's External Accessory protocol (formats in iap2.ts).
 *
 *   RequestAuthenticationCertificate  →  AuthenticationCertificate (the printer's MFi chip)
 *   RequestAuthenticationChallengeResponse (32 random bytes)  →  AuthenticationResponse
 *   AuthenticationSucceeded
 *   StartIdentification  →  IdentificationInformation (names, protocols, …)
 *   IdentificationAccepted
 *   StartExternalAccessoryProtocolSession (protocol id, session id)  …  Stop…Session
 *
 * The certificate and the challenge response prove the accessory to an iPhone; this app has no
 * use for that and checks neither (it only notes their sizes): the printer is the one the user
 * picked. The protocol id is taken from the identification by name (`com.hannto.mint`), never
 * assumed, and so is the printer's Bluetooth address (the Bluetooth transport component), which
 * keys the legacy path on this route. Identification also carries serial-like strings, so none
 * of its content is logged beyond the protocol names, and the address is never logged.
 *
 * Every message sent here is on the floor's allowlist (IAP2_DEVICE_MESSAGES in guard.ts),
 * which the link enforces on every packet. This class keeps the floor told which protocol id
 * the printer identified and whether the session is started, so the floor allows starting only
 * that protocol, and External Accessory data and the stop only during the session.
 */
import {
	ControlReader,
	MESSAGE,
	encodeControlMessage,
	findExternalAccessoryProtocol,
	listExternalAccessoryProtocols,
	readBluetoothAddress,
	startSessionParams,
	stopSessionParams,
	type ControlMessage,
	type Iap2Param
} from './iap2';
import { Iap2Error, type Iap2Link } from './iap2-link';

export interface Iap2ControlTiming {
	/** How long to wait for each answer. */
	controlReplyMs: number;
	/** Pause after identification is accepted. */
	settleMs: number;
}

/** What the printer said about itself, as far as the app uses it. */
export interface Iap2Accessory {
	/** The External Accessory protocol id of the protocol asked for. */
	protocolId: number;
	/** Sizes only, for the log: the app checks neither. */
	certificateBytes: number;
	responseBytes: number;
	/** Every External Accessory protocol offered, as "name (id)". */
	protocols: string[];
	/** The printer's Bluetooth address ("AA:BB:CC:DD:EE:FF"), or null with the reason. */
	address: string | null;
	addressProblem: string | null;
}

const NAMES = new Map<number, string>(Object.entries(MESSAGE).map(([name, id]) => [id, name]));

function describeMessage(id: number): string {
	const name = NAMES.get(id);
	const hex = `0x${id.toString(16).toUpperCase().padStart(4, '0')}`;
	return name ? `${name[0].toUpperCase()}${name.slice(1)} (${hex})` : hex;
}

function dataBytes(message: ControlMessage | null): number {
	return message ? message.params.reduce((sum, [, data]) => sum + data.length, 0) : 0;
}

export class Iap2Control {
	readonly #link: Iap2Link;
	readonly #session: number;
	readonly #timing: Iap2ControlTiming;
	readonly #log: (text: string) => void;
	readonly #reader = new ControlReader();
	/** Messages from the printer not yet taken by a `#receive`. */
	#inbox: ControlMessage[] = [];
	#wake: (() => void) | null = null;
	/** Ids `#receive` will ask for: any other message from the printer is noted as it comes. */
	readonly #expected = new Set<number>([
		MESSAGE.authenticationCertificate,
		MESSAGE.authenticationResponse,
		MESSAGE.identificationInformation
	]);

	constructor(link: Iap2Link, session: number, options: { timing: Iap2ControlTiming; log?: (text: string) => void }) {
		this.#link = link;
		this.#session = session;
		this.#timing = options.timing;
		this.#log = options.log ?? (() => {});
		link.onSession(session, (payload) => this.#onPayload(payload));
	}

	/**
	 * Authentication and identification, as an iPhone does them. Returns the id of the External
	 * Accessory protocol named `protocolName`. Throws an Iap2Error ('setup') if the printer does
	 * not identify itself or does not offer that protocol.
	 */
	async identify(protocolName: string): Promise<Iap2Accessory> {
		const { controlReplyMs, settleMs } = this.#timing;
		await this.#send(MESSAGE.requestAuthenticationCertificate);
		const certificate = await this.#receive(MESSAGE.authenticationCertificate, controlReplyMs);
		const challenge = new Uint8Array(32);
		globalThis.crypto.getRandomValues(challenge);
		await this.#send(MESSAGE.requestAuthenticationChallengeResponse, [[0, challenge]]);
		const response = await this.#receive(MESSAGE.authenticationResponse, controlReplyMs);
		await this.#send(MESSAGE.authenticationSucceeded);

		await this.#send(MESSAGE.startIdentification);
		const identification = await this.#receive(MESSAGE.identificationInformation, controlReplyMs, { required: true });
		if (!identification) {
			throw new Iap2Error(
				'setup',
				'timeout',
				`The printer did not identify itself on its accessory link within ${Math.round(controlReplyMs / 100) / 10} s. Nothing was printed.`
			);
		}
		const protocols = listExternalAccessoryProtocols(identification.params);
		const protocolId = findExternalAccessoryProtocol(identification.params, protocolName);
		if (protocolId === null) {
			throw new Iap2Error(
				'setup',
				'transport',
				`The printer's accessory link does not offer ${protocolName} (it offers: ${protocols.join(', ') || 'nothing'}). Nothing was printed.`
			);
		}
		// Everything the app needs from the identification is read before accepting it.
		const found = readBluetoothAddress(identification.params);
		const address =
			'address' in found ? [...found.address].map((byte) => byte.toString(16).padStart(2, '0')).join(':').toUpperCase() : null;
		await this.#send(MESSAGE.identificationAccepted);
		this.#link.floor.eaProtocolId = protocolId;
		this.#log(
			`authentication: certificate ${dataBytes(certificate)} bytes, challenge response ${dataBytes(response)} bytes ` +
				`(neither checked); identification offers ${protocols.join(', ')}` +
				(address ? " and names the printer's Bluetooth address" : `, but no usable Bluetooth address (${(found as { problem: string }).problem})`)
		);
		await new Promise((resolve) => setTimeout(resolve, settleMs));
		return {
			protocolId,
			certificateBytes: dataBytes(certificate),
			responseBytes: dataBytes(response),
			protocols,
			address,
			addressProblem: 'problem' in found ? found.problem : null
		};
	}

	/** StartExternalAccessoryProtocolSession: once acknowledged, the protocol's bytes go on the EA session. */
	async startSession(protocolId: number, sessionId: number): Promise<void> {
		await this.#send(MESSAGE.startExternalAccessoryProtocolSession, startSessionParams(protocolId, sessionId));
		this.#link.floor.eaStarted = true;
	}

	/** StopExternalAccessoryProtocolSession: no more External Accessory data from here on. */
	async stopSession(sessionId: number): Promise<void> {
		const { floor } = this.#link;
		await this.#send(MESSAGE.stopExternalAccessoryProtocolSession, stopSessionParams(sessionId));
		floor.eaStarted = false;
	}

	async #send(id: number, params: Iap2Param[] = []): Promise<void> {
		await this.#link.sendMessage(this.#session, [encodeControlMessage(id, params)]);
	}

	/**
	 * The first message `id` from the printer, waiting up to `ms`; null if none came. Without
	 * `required` the caller carries on without it, which is noted.
	 */
	async #receive(id: number, ms: number, options: { required?: boolean } = {}): Promise<ControlMessage | null> {
		const deadline = Date.now() + ms;
		for (;;) {
			const index = this.#inbox.findIndex((message) => message.id === id);
			if (index >= 0) return this.#inbox.splice(index, 1)[0];
			const failure = this.#link.failure;
			if (failure) throw failure;
			const left = deadline - Date.now();
			if (left <= 0) {
				if (!options.required) {
					this.#log(`no ${describeMessage(id)} from the printer within ${Math.round(ms / 100) / 10} s; carrying on`);
				}
				return null;
			}
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, Math.min(left, 100));
				this.#wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.#wake = null;
		}
	}

	#onPayload(payload: Uint8Array): void {
		const { messages, problems } = this.#reader.push(payload);
		for (const problem of problems) this.#log(`control session: ${problem}`);
		for (const message of messages) {
			if (!this.#expected.has(message.id)) {
				this.#log(`control session: the printer sent ${describeMessage(message.id)}, not used here`);
				continue;
			}
			this.#inbox.push(message);
		}
		this.#wake?.();
	}
}

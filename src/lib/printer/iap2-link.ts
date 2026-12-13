/**
 * The iAP2 link layer, the device side (formats in iap2.ts): the detect exchange, the
 * printer's SYN answered with a SYN+ACK that echoes its link parameters, then reliable,
 * in-order delivery both ways over a byte pipe (here, the Web Serial port).
 *
 *   out  every data packet gets the next sequence number and waits in a window of at most the
 *        printer's "max outstanding" packets; an ACK clears every packet up to its PAN, an EAK
 *        (the printer got later packets but not these) resends the ones sent before the latest
 *        it lists, once per hold-off, and a packet unacknowledged `retransmitMs` after the port
 *        took it is resent, up to `maxRetransmissions` times, after which the link has failed
 *   in   every data packet in order is acknowledged at once and handed to its session's
 *        handler; a duplicate is acknowledged again and dropped; one out of order is dropped
 *        and the last in-order one acknowledged, so the printer resends
 *
 * A RST from the printer, or a new SYN once the link is up, fails the link; so does a write
 * that fails. After that every send rejects with the reason, and `onFailure` listeners are
 * told once.
 *
 * Every packet the link writes goes through `assertSafeIap2Packet` (guard.ts) first, whatever
 * produced it; the link keeps the floor's context (the printer's parameters, the sessions) up
 * to date as the link is set up.
 */
import { PrinterError } from './errors';
import { assertSafeIap2Packet, type Iap2FloorContext } from './guard';
import {
	IAP2_DETECT,
	Iap2Reader,
	LINK_CONTROL,
	PACKET_OVERHEAD,
	SESSION_TYPE,
	encodeLinkPacket,
	isAcknowledgedBy,
	nextPsn,
	parseLinkParams,
	sessionOfType,
	type LinkPacket,
	type LinkParams
} from './iap2';

/** How far the iAP2 route got before it failed: what the app does next depends on it. */
export type Iap2Stage =
	/** The port did not open: nothing was sent. */
	| 'open'
	/** The port opened but nothing iAP2 came back: most likely not the printer. */
	| 'detect'
	/** The printer started iAP2 but the link did not come up, or failed later. */
	| 'link'
	/** The link came up; authentication, identification or the session did not. */
	| 'setup';

export class Iap2Error extends PrinterError {
	readonly stage: Iap2Stage;
	/**
	 * The port was opened (and closed again): on a Mac, Chrome cannot open it again this run.
	 * True from the 'detect' stage on, and for a port that opened without streams.
	 */
	readonly portOpened: boolean;

	constructor(stage: Iap2Stage, code: 'transport' | 'timeout', message: string, detail?: unknown, portOpened = stage !== 'open') {
		super(code, message, detail);
		this.name = 'Iap2Error';
		this.stage = stage;
		this.portOpened = portOpened;
	}
}

export interface Iap2LinkTiming {
	detectMs: number;
	synMs: number;
	synAckMs: number;
	retransmitMs: number;
	maxRetransmissions: number;
}

export interface Iap2LinkOptions {
	/** Write bytes to the port. The link checks them against the floor before calling this. */
	write: (bytes: Uint8Array<ArrayBuffer>) => Promise<void>;
	timing: Iap2LinkTiming;
	/** The External Accessory session id the app will start, for the floor. */
	eaSessionId: number;
	/** This side's first packet sequence number. */
	initialPsn: number;
	log?: (text: string) => void;
}

/** What it took to get one message's packets acknowledged. */
export interface MessageResult {
	packets: number;
	retransmissions: number;
	/** From the first packet written to the last one acknowledged. */
	ms: number;
}

export interface Iap2LinkStats {
	/** Every write: detect, SYN+ACK, ACKs, data packets and resends. */
	writes: number;
	/** Data packets sent, not counting resends. */
	dataPackets: number;
	packetsReceived: number;
	retransmissions: number;
	eaks: number;
	duplicates: number;
	outOfOrder: number;
	corrupt: number;
	peakOutstanding: number;
}

interface Outgoing {
	psn: number;
	session: number;
	payload: Uint8Array;
	/**
	 * When the port took the last write of it: the retransmission clock. Infinity while a write
	 * is under way, so the port's back-pressure is never mistaken for a missing ACK.
	 */
	sentAt: number;
	/** When it was last resent (null: never), so a series of EAKs resends it only once. */
	resentAt: number | null;
	retransmissions: number;
	acked: () => void;
	failed: (error: Error) => void;
}

interface Waiter {
	ready: () => boolean;
	resolve: () => void;
	reject: (error: Error) => void;
}

export class Iap2Link {
	/** The floor's view of this link; see guard.ts. */
	readonly floor: Iap2FloorContext;
	readonly stats: Iap2LinkStats = {
		writes: 0,
		dataPackets: 0,
		packetsReceived: 0,
		retransmissions: 0,
		eaks: 0,
		duplicates: 0,
		outOfOrder: 0,
		corrupt: 0,
		peakOutstanding: 0
	};

	readonly #options: Iap2LinkOptions;
	readonly #reader = new Iap2Reader();
	readonly #sessions = new Map<number, (payload: Uint8Array) => void>();
	readonly #failureListeners: ((error: Iap2Error) => void)[] = [];
	#waiters: Waiter[] = [];
	#unacked: Outgoing[] = [];
	#timer: ReturnType<typeof setInterval> | undefined;
	#params: LinkParams | null = null;
	/** The last sequence number this side used: the SYN+ACK's, then each data packet's. */
	#psn: number;
	/** The last in-order sequence number received from the printer. */
	#received = 0;
	/** A data packet from the printer has been taken: from then on its numbers must run on. */
	#receivedData = false;
	#detected = false;
	#syn: LinkPacket | null = null;
	#synAckSent = false;
	#synAcked = false;
	#established = false;
	#failure: Iap2Error | null = null;

	constructor(options: Iap2LinkOptions) {
		this.#options = options;
		this.#psn = options.initialPsn & 0xff;
		this.floor = {
			synParams: null,
			controlSession: null,
			eaSession: null,
			maxPacketLength: null,
			eaSessionId: options.eaSessionId,
			eaProtocolId: null,
			eaStarted: false
		};
	}

	/** The printer's link parameters, once the link is up. */
	get params(): LinkParams | null {
		return this.#established ? this.#params : null;
	}

	/** Why the link failed (or that it was closed), or null while it works. */
	get failure(): Iap2Error | null {
		return this.#failure;
	}

	/** Packets sent and not yet acknowledged. */
	get outstanding(): number {
		return this.#unacked.length;
	}

	/** Called once if the link fails (not after `close()`). */
	onFailure(listener: (error: Iap2Error) => void): void {
		this.#failureListeners.push(listener);
	}

	/** Hand every in-order data packet on `session` to `handler`. */
	onSession(session: number, handler: (payload: Uint8Array) => void): void {
		this.#sessions.set(session, handler);
	}

	/** Bytes from the port. */
	receive(chunk: Uint8Array): void {
		if (this.#failure) return;
		for (const event of this.#reader.push(chunk)) {
			if (event.kind === 'detect') {
				this.#detected = true;
			} else if (event.kind === 'skipped') {
				this.#log(`skipped ${event.bytes} received byte(s): ${event.reason}`);
			} else if (event.kind === 'corrupt') {
				this.stats.corrupt++;
				this.#log(`dropped packet ${event.psn} from the printer: bad payload checksum`);
			} else {
				this.#onPacket(event.packet);
			}
			if (this.#failure) return;
		}
		this.#check();
	}

	/**
	 * Set the link up: wait up to `detectMs` for the printer's detect (it sends one as soon as
	 * the channel opens), send ours, wait up to `synMs` for its SYN, accept its parameters with
	 * a SYN+ACK that echoes them, and wait up to `synAckMs` for that to be acknowledged (if it
	 * is not, carry on: its first data packet acknowledges it too).
	 */
	async handshake(): Promise<LinkParams> {
		const { detectMs, synMs, synAckMs } = this.#options.timing;
		if (!(await this.#until(() => this.#detected || this.#syn !== null, detectMs))) {
			this.#log(`no iAP2 detect from the printer within ${seconds(detectMs)}; sending ours anyway`);
		}
		await this.#write(IAP2_DETECT);
		if (!(await this.#until(() => this.#syn !== null, synMs))) {
			throw this.#detected
				? new Iap2Error('link', 'timeout', 'The printer started its accessory link but did not propose it (no iAP2 SYN). Nothing was printed.')
				: new Iap2Error(
						'detect',
						'timeout',
						'Nothing came back on the Bluetooth port (no iAP2 detect or SYN): it may not be the printer. No print command was sent.'
					);
		}
		const syn = this.#syn as LinkPacket;
		const params = this.#accept(syn);
		await this.#sendSynAck();
		if (!(await this.#until(() => this.#synAcked, synAckMs))) {
			this.#log('the printer did not acknowledge the SYN+ACK; carrying on');
		}
		this.#established = true;
		return params;
	}

	/**
	 * Send one message on `session`: each payload in a packet of its own, as the window allows,
	 * then wait until all of them are acknowledged. Every packet is checked (size, floor) before
	 * the first is written, so a refused message writes nothing. Rejects if the link fails.
	 */
	async sendMessage(session: number, payloads: readonly Uint8Array[]): Promise<MessageResult> {
		this.#assertUp();
		const params = this.#params as LinkParams;
		for (const payload of payloads) {
			if (PACKET_OVERHEAD + payload.length > params.maxPacketLength) {
				throw new RangeError(`An iAP2 payload of ${payload.length} bytes does not fit a ${params.maxPacketLength}-byte packet.`);
			}
			// Sequence numbers do not change what the floor allows.
			assertSafeIap2Packet(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: 0, pan: 0, session, payload }), this.floor);
		}
		const window = Math.max(1, params.maxOutstanding);
		const started = Date.now();
		const sent: Outgoing[] = [];
		const acks: Promise<void>[] = [];
		for (const payload of payloads) {
			// Others may be waiting for the window too: take a slot only while one is free, with
			// nothing awaited between the check and taking it.
			while (this.#unacked.length >= window) await this.#until(() => this.#unacked.length < window, Infinity);
			const psn = nextPsn(this.#psn);
			const packet = encodeLinkPacket({ control: LINK_CONTROL.ack, psn, pan: this.#received, session, payload });
			this.#psn = psn;
			let outgoing!: Outgoing;
			const acked = new Promise<void>((resolve, reject) => {
				outgoing = { psn, session, payload, sentAt: Infinity, resentAt: null, retransmissions: 0, acked: resolve, failed: reject };
			});
			acked.catch(() => {}); // the failure also reaches the caller through Promise.all below
			this.#unacked.push(outgoing);
			sent.push(outgoing);
			acks.push(acked);
			this.stats.dataPackets++;
			this.stats.peakOutstanding = Math.max(this.stats.peakOutstanding, this.#unacked.length);
			this.#arm();
			this.#sendData(outgoing, packet);
		}
		await Promise.all(acks);
		return {
			packets: sent.length,
			retransmissions: sent.reduce((sum, outgoing) => sum + outgoing.retransmissions, 0),
			ms: Date.now() - started
		};
	}

	/** Stop the timers and fail whatever is pending. Writes nothing; safe to call more than once. */
	close(): void {
		this.#stop(new Iap2Error('link', 'transport', 'The Bluetooth link was closed.'), false);
	}

	/* ------------------------------------------------------------ receiving */

	#onPacket(packet: LinkPacket): void {
		this.stats.packetsReceived++;
		const { control, psn, pan, payload } = packet;
		if (control & LINK_CONTROL.rst) {
			this.#fail('the printer reset the link (RST)');
			return;
		}
		if (control & LINK_CONTROL.syn) {
			this.#onSyn(packet);
			return;
		}
		if (control & LINK_CONTROL.ack) this.#acknowledged(pan);
		if (control & LINK_CONTROL.eak) {
			this.#extendedAck(payload);
			return;
		}
		if (control & LINK_CONTROL.slp) this.#log('the printer announced it is going to sleep (SLP)');
		if (payload.length === 0) return;
		if (!this.#synAckSent) {
			this.#log(`ignored data packet ${psn} that came before the link was set up`);
			return;
		}

		if (!this.#receivedData && psn === this.#received) {
			// iAP2 numbers the first data packet after the SYN (as the 1S does). One numbered like
			// the SYN itself is taken as the first, not as a duplicate. Anything else out of order
			// is dropped below, so a lost first packet is resent, never skipped.
			this.#log(`the printer's first data packet is numbered ${psn}, like its SYN; taking it as the first`);
			this.#received = (psn - 1) & 0xff;
		}
		if (psn === nextPsn(this.#received)) {
			this.#receivedData = true;
			this.#received = psn;
			this.#sendAck();
			const handler = this.#sessions.get(packet.session);
			if (handler) handler(payload);
			else this.#log(`ignored ${payload.length} byte(s) on session ${packet.session}, which this app does not use`);
		} else if (isAcknowledgedBy(psn, this.#received)) {
			// Our ACK of it was lost: acknowledge again, but do not deliver it twice.
			this.stats.duplicates++;
			this.#sendAck();
		} else {
			this.stats.outOfOrder++;
			this.#log(`dropped packet ${psn} from the printer: expected ${nextPsn(this.#received)}`);
			this.#sendAck();
		}
	}

	#onSyn(packet: LinkPacket): void {
		if (packet.control & LINK_CONTROL.ack) {
			this.#log('ignored a SYN+ACK from the printer (this side answers the SYN)');
			return;
		}
		if (this.#established) {
			this.#fail('the printer started the link over (a new SYN)');
			return;
		}
		if (this.#syn === null) {
			this.#syn = packet;
			return;
		}
		// Our SYN+ACK did not arrive: the printer proposes again; answer again.
		if (this.#synAckSent && sameBytes(packet.payload, this.#syn.payload)) {
			void this.#sendSynAck().catch(() => {});
		}
	}

	#acknowledged(pan: number): void {
		if (this.#synAckSent && pan === (this.#options.initialPsn & 0xff)) this.#synAcked = true;
		const done = this.#unacked.filter((outgoing) => isAcknowledgedBy(outgoing.psn, pan));
		if (done.length === 0) return;
		// Any acknowledged data packet also acknowledges the SYN+ACK before it.
		this.#synAcked = true;
		this.#unacked = this.#unacked.filter((outgoing) => !done.includes(outgoing));
		for (const outgoing of done) outgoing.acked();
		if (this.#unacked.length === 0) this.#disarm();
	}

	/**
	 * EAK: the printer lists the packets it got beyond its cumulative ACK. Unacknowledged packets
	 * sent before the latest one listed, and not listed themselves, were lost: resend them at
	 * once, unless already resent within the hold-off (an earlier EAK asked for them, and the
	 * resend is still on its way). Packets sent after the latest listed one may simply still be
	 * in flight; the retransmission timer looks after them.
	 */
	#extendedAck(listed: Uint8Array): void {
		this.stats.eaks++;
		const got = new Set(listed);
		// #unacked is in sending order, so this is the modular order of the sequence numbers.
		let latest = -1;
		this.#unacked.forEach((outgoing, i) => {
			if (got.has(outgoing.psn)) latest = i;
		});
		const now = Date.now();
		const holdOff = this.#eakHoldOffMs();
		for (const outgoing of this.#unacked.slice(0, Math.max(0, latest))) {
			if (got.has(outgoing.psn)) continue;
			if (outgoing.resentAt !== null && now - outgoing.resentAt < holdOff) continue;
			this.#retransmit(outgoing, 'the printer reported it missing');
			if (this.#failure) return;
		}
	}

	/** How long a resend answers later EAKs: the printer's cumulative ACK timeout, at most the retransmission timeout. */
	#eakHoldOffMs(): number {
		const { retransmitMs } = this.#options.timing;
		return Math.min(retransmitMs, this.#params?.cumulativeAckTimeoutMs || retransmitMs);
	}

	/* --------------------------------------------------------------- sending */

	#accept(syn: LinkPacket): LinkParams {
		let params: LinkParams;
		try {
			params = parseLinkParams(syn.payload);
		} catch (error) {
			throw new Iap2Error('link', 'transport', `The printer proposed an iAP2 link this app cannot read (${messageOf(error)}).`);
		}
		const controlSession = sessionOfType(params, SESSION_TYPE.control);
		const eaSession = sessionOfType(params, SESSION_TYPE.externalAccessory);
		if (controlSession === null || eaSession === null) {
			throw new Iap2Error('link', 'transport', 'The printer proposed an iAP2 link without a control or External Accessory session.');
		}
		if (params.maxOutstanding < 1 || params.maxPacketLength < 64) {
			throw new Iap2Error(
				'link',
				'transport',
				`The printer proposed unusable iAP2 link parameters (${params.maxOutstanding} outstanding, ${params.maxPacketLength}-byte packets).`
			);
		}
		this.#params = params;
		this.#received = syn.psn;
		this.#reader.maxPacketLength = params.maxPacketLength;
		Object.assign(this.floor, {
			synParams: syn.payload.slice(),
			controlSession,
			eaSession,
			maxPacketLength: params.maxPacketLength
		});
		return params;
	}

	async #sendSynAck(): Promise<void> {
		const syn = this.#syn as LinkPacket;
		this.#synAckSent = true;
		await this.#write(
			encodeLinkPacket({
				control: LINK_CONTROL.syn | LINK_CONTROL.ack,
				psn: this.#options.initialPsn & 0xff,
				pan: syn.psn,
				session: 0,
				payload: syn.payload
			})
		);
	}

	#sendAck(): void {
		this.#writeChecked(encodeLinkPacket({ control: LINK_CONTROL.ack, psn: this.#psn, pan: this.#received, session: 0 }));
	}

	#retransmit(outgoing: Outgoing, why: string): void {
		const cap = Math.min(this.#options.timing.maxRetransmissions, this.#params?.maxRetransmissions ?? Infinity);
		if (outgoing.retransmissions >= cap) {
			this.#fail(`the printer stopped acknowledging (packet ${outgoing.psn} resent ${outgoing.retransmissions} times)`);
			return;
		}
		outgoing.retransmissions++;
		outgoing.resentAt = Date.now();
		this.stats.retransmissions++;
		this.#log(`resent packet ${outgoing.psn} (${why}, ${outgoing.retransmissions}/${cap})`);
		this.#sendData(
			outgoing,
			encodeLinkPacket({
				control: LINK_CONTROL.ack,
				psn: outgoing.psn,
				pan: this.#received,
				session: outgoing.session,
				payload: outgoing.payload
			})
		);
	}

	/** Write a data packet (first time or resend); its retransmission clock starts once the port took it. */
	#sendData(outgoing: Outgoing, packet: Uint8Array<ArrayBuffer>): void {
		outgoing.sentAt = Infinity;
		this.#write(packet).then(
			() => {
				outgoing.sentAt = Date.now();
			},
			(error: unknown) => {
				if (!this.#failure) this.#fail(messageOf(error));
			}
		);
	}

	#arm(): void {
		if (this.#timer !== undefined) return;
		const tick = Math.max(5, Math.min(100, Math.floor(this.#options.timing.retransmitMs / 4)));
		this.#timer = setInterval(() => {
			const now = Date.now();
			for (const outgoing of [...this.#unacked]) {
				if (now - outgoing.sentAt >= this.#options.timing.retransmitMs) this.#retransmit(outgoing, 'no acknowledgement');
				if (this.#failure) return;
			}
		}, tick);
	}

	#disarm(): void {
		clearInterval(this.#timer);
		this.#timer = undefined;
	}

	/** Check against the floor, then write. A floor refusal throws; a failed write fails the link. */
	async #write(bytes: Uint8Array<ArrayBuffer>): Promise<void> {
		assertSafeIap2Packet(bytes, this.floor);
		this.stats.writes++;
		try {
			await this.#options.write(bytes);
		} catch (error) {
			this.#fail(`writing to the Bluetooth port failed (${messageOf(error)})`);
			throw this.#failure;
		}
	}

	/** For writes nobody waits on (ACKs, resends): a floor refusal fails the link too. */
	#writeChecked(bytes: Uint8Array<ArrayBuffer>): void {
		this.#write(bytes).catch((error: unknown) => {
			if (!this.#failure) this.#fail(messageOf(error));
		});
	}

	/* ------------------------------------------------------------- plumbing */

	#assertUp(): void {
		if (this.#failure) throw this.#failure;
		if (!this.#established) throw new Iap2Error('link', 'transport', 'The iAP2 link is not set up.');
	}

	/** Resolves true once `ready()` holds, false after `ms`; rejects if the link fails meanwhile. */
	#until(ready: () => boolean, ms: number): Promise<boolean> {
		if (this.#failure) return Promise.reject(this.#failure);
		if (ready()) return Promise.resolve(true);
		return new Promise<boolean>((resolve, reject) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const waiter: Waiter = {
				ready,
				resolve: () => {
					clearTimeout(timer);
					resolve(true);
				},
				reject: (error) => {
					clearTimeout(timer);
					reject(error);
				}
			};
			if (Number.isFinite(ms)) {
				timer = setTimeout(() => {
					this.#waiters = this.#waiters.filter((other) => other !== waiter);
					resolve(false);
				}, ms);
			}
			this.#waiters.push(waiter);
		});
	}

	/** Wake every waiter whose condition now holds. */
	#check(): void {
		const ready = this.#waiters.filter((waiter) => waiter.ready());
		if (ready.length === 0) return;
		this.#waiters = this.#waiters.filter((waiter) => !ready.includes(waiter));
		for (const waiter of ready) waiter.resolve();
	}

	#fail(reason: string): void {
		this.#stop(new Iap2Error('link', 'transport', `The Bluetooth accessory link failed: ${reason}.`), true);
	}

	#stop(error: Iap2Error, notify: boolean): void {
		if (this.#failure) return;
		this.#failure = error;
		this.#disarm();
		const unacked = this.#unacked;
		const waiters = this.#waiters;
		this.#unacked = [];
		this.#waiters = [];
		for (const outgoing of unacked) outgoing.failed(error);
		for (const waiter of waiters) waiter.reject(error);
		if (notify) {
			this.#log(error.message);
			for (const listener of this.#failureListeners) listener(error);
		}
	}

	#log(text: string): void {
		this.#options.log?.(`iap2: ${text}`);
	}
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
	return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

function seconds(ms: number): string {
	return `${Math.round(ms / 100) / 10} s`;
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
